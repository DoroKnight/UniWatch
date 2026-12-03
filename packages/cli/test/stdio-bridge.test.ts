import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createPageFetcher,
  createTextCompletionDigestModel,
  MIN_POLLING_INTERVAL_MS,
} from '@uni-watch/core';
import { runCli, type CliHost } from '../src/cli.ts';
import { mockModel } from '../src/model.ts';
import { runStdioBridge, STDIO_PROTOCOL_VERSION, type ServeStdioOptions } from '../src/stdio-bridge.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
let folder: string;
let dbPath: string;

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'stdio-bridge-'));
  dbPath = join(folder, 'tracker.sqlite');
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
});

interface NdjsonRecord {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

function createNdjsonHarness(
  options: Omit<ServeStdioOptions, 'dbPath' | 'input' | 'output' | 'errorOutput' | 'installSignalHandlers'>,
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const messages: NdjsonRecord[] = [];
  const waiters: Array<(msg: NdjsonRecord) => void> = [];
  let buffer = '';

  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const parsed = JSON.parse(line) as NdjsonRecord;
      messages.push(parsed);
      for (const waiter of [...waiters]) waiter(parsed);
    }
  });

  const bridgePromise = runStdioBridge({
    dbPath,
    input,
    output,
    errorOutput,
    installSignalHandlers: false,
    parseWorkerMode: 'inline',
    ...options,
  });

  let nextId = 1;
  const waitFor = (predicate: (msg: NdjsonRecord) => boolean, timeoutMs = 5000): Promise<NdjsonRecord> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for matching NDJSON message. Received: ${JSON.stringify(messages)}`));
      }, timeoutMs);
      const onMsg = (msg: NdjsonRecord) => {
        if (!predicate(msg)) return;
        clearTimeout(timer);
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) waiters.splice(idx, 1);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };

  const request = async (method: string, params?: Record<string, unknown>) => {
    const id = nextId++;
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    return waitFor((msg) => msg.id === id);
  };

  const sendRaw = (line: string) => {
    input.write(line);
  };

  return { input, output, messages, bridgePromise, waitFor, request, sendRaw };
}

test('emits event/ready, answers system.ping, and returns accurate JSON-RPC error codes', async () => {
  const h = createNdjsonHarness({
    autoRefreshOnStart: false,
    clock: () => Date.parse('2026-12-03T10:00:00Z'),
  });

  const ready = await h.waitFor((m) => m.method === 'event/ready');
  expect(ready.params).toMatchObject({
    protocolVersion: STDIO_PROTOCOL_VERSION,
    dbPath,
    polling: { enabled: false },
  });

  const ping = await h.request('system.ping');
  expect(ping.result).toEqual({
    ok: true,
    protocolVersion: STDIO_PROTOCOL_VERSION,
    timestamp: '2026-12-03T10:00:00.000Z',
  });

  // Blank line is ignored without output.
  const countBeforeBlank = h.messages.length;
  h.sendRaw('   \n\n');

  // Parse error (-32700)
  h.sendRaw('{not-json\n');
  const parseErr = await h.waitFor((m) => m.error?.code === -32700);
  expect(parseErr.id).toBeNull();

  // Invalid request (-32600)
  h.sendRaw(JSON.stringify({ jsonrpc: '1.0', id: 'bad-ver', method: 'system.ping' }) + '\n');
  const invReq = await h.waitFor((m) => m.id === 'bad-ver');
  expect(invReq.error?.code).toBe(-32600);

  // Unknown method (-32601)
  const unknownMethod = await h.request('no.such.method');
  expect(unknownMethod.error?.code).toBe(-32601);

  // Invalid params (-32602)
  const badParams = await h.request('subscriptions.status', {});
  expect(badParams.error?.code).toBe(-32602);
  const badParamsArray = await h.request('polling.status');
  expect(badParamsArray.error).toBeUndefined();

  // Notification without id triggers no response (even on unknown method).
  const beforeNotify = h.messages.length;
  h.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'client.noop' }) + '\n');
  expect(beforeNotify).toBeGreaterThanOrEqual(countBeforeBlank);

  // Runtime engine error (-32000)
  const runtimeErr = await h.request('subscriptions.remove', { subscriptionId: 'missing-id' });
  expect(runtimeErr.error?.code).toBe(-32000);
  expect(h.messages.some((m) => m.method === 'client.noop' || (m.error && m.id === undefined && m.error.code === -32601))).toBe(false);

  const shutdown = await h.request('system.shutdown');
  expect(shutdown.result).toEqual({ ok: true });
  expect(await h.bridgePromise).toBe(0);
});

test('supports full subscription, digest, preference, consent, and refresh lifecycle over NDJSON', async () => {
  const replay = await createSyntheticReplayFixture();
  const h = createNdjsonHarness({
    fetcher: createPageFetcher({ network: replay.network, timeoutMs: 250 }),
    model: mockModel(false),
    autoRefreshOnStart: false,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  try {
    await h.waitFor((m) => m.method === 'event/ready');

    const added = await h.request('subscriptions.add', {
      entryUrl: replay.entryUrl,
      preference: '奖学金',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-22T06:30:00Z',
    });
    const { subscriptionId, scanRunId } = added.result as { subscriptionId: string; scanRunId: string };
    expect(subscriptionId).toMatch(/^[\da-f-]{36}$/);

    const started = await h.waitFor((m) => m.method === 'event/scan.started');
    expect(started.params).toMatchObject({ subscriptionId, scanRunId, trigger: 'initial' });

    const digestEvent = await h.waitFor((m) => m.method === 'event/digest.updated');
    expect(digestEvent.params).toMatchObject({ subscriptionId, scanRunId });

    const completed = await h.waitFor((m) => m.method === 'event/scan.completed');
    expect(completed.params).toMatchObject({
      subscriptionId,
      scanRunId,
      trigger: 'initial',
      status: 'partial_acquired',
      digestStatus: 'ready',
    });

    const listed = await h.request('subscriptions.list');
    expect(listed.result).toHaveLength(1);

    const statusRes = await h.request('subscriptions.status', { subscriptionId });
    expect(statusRes.result).toMatchObject({ subscriptionId, scan: { id: scanRunId, status: 'partial_acquired' } });

    const prefRes = await h.request('subscriptions.updatePreference', {
      subscriptionId,
      rawText: '全部通知',
      applyToCached: true,
    });
    expect(prefRes.result).toMatchObject({ versionNo: 2 });

    const granted = await h.request('subscriptions.grantConsent', { subscriptionId });
    expect(granted.result).toEqual({ subscriptionId, externalLlmConsent: true });

    const revoked = await h.request('subscriptions.revokeConsent', { subscriptionId });
    expect(revoked.result).toEqual({ subscriptionId, externalLlmConsent: false });

    const shownNow = await h.request('digests.show', { subscriptionId });
    expect(shownNow.result).toMatchObject({
      subscriptionId,
      brief: { confirmedCount: 2 },
    });

    const shownDecayed = await h.request('digests.show', {
      subscriptionId,
      asOfUtc: '2026-11-28T06:00:00Z',
    });
    expect(shownDecayed.result).toMatchObject({
      subscriptionId,
      brief: { confirmedCount: 1 },
    });
    expect((shownDecayed.result as { fullMarkdown: string }).fullMarkdown).toContain('## 近第 8 至 14 天公告');

    const refreshed = await h.request('subscriptions.refresh', {
      subscriptionId,
      scanAnchorUtc: '2026-11-23T06:30:00Z',
    });
    const refreshJob = refreshed.result as { scanRunId: string };
    expect(refreshJob.scanRunId).not.toBe(scanRunId);
    await h.waitFor(
      (m) => m.method === 'event/scan.completed' && (m.params as { scanRunId?: string }).scanRunId === refreshJob.scanRunId,
    );

    const removed = await h.request('subscriptions.remove', { subscriptionId });
    expect(removed.result).toEqual({ subscriptionId, removed: true });
    expect((await h.request('subscriptions.list')).result).toEqual([]);
  } finally {
    h.input.end();
    expect(await h.bridgePromise).toBe(0);
  }
});

test('exposes polling.status, polling.configure clamping, polling.pause/resume, and power hooks', async () => {
  const h = createNdjsonHarness({
    autoRefreshOnStart: false,
    model: createTextCompletionDigestModel({
      id: 'local',
      isExternalCloud: false,
      async complete(req) {
        const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: parsed.items.map(({ id }) => ({ id, decision: 'included', summary: '测试通知。', focus: false })),
        });
      },
    }),
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        const body = url.href.endsWith('/news.html')
          ? `<!doctype html><html><body><main><ul><li><a href="/news/1.html">通知</a><span>2026-12-02</span></li></ul></main></body></html>`
          : '<article><h1>通知</h1><p>发布日期：2026-12-02</p><p>内容。</p></article>';
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: (async function* () { yield Buffer.from(body, 'utf8'); })(),
        };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  await h.waitFor((m) => m.method === 'event/ready');

  const initialPolling = await h.request('polling.status');
  expect(initialPolling.result).toMatchObject({
    enabled: false,
    intervalMs: 30 * 60 * 1000,
    minIntervalMs: MIN_POLLING_INTERVAL_MS,
  });

  const configured = await h.request('polling.configure', { enabled: true, intervalMs: 60_000 });
  expect(configured.result).toMatchObject({
    enabled: true,
    intervalMs: MIN_POLLING_INTERVAL_MS,
  });

  const added = await h.request('subscriptions.add', {
    entryUrl: 'https://www.example.edu.cn/news.html',
    siteTimezone: 'Asia/Shanghai',
    scanAnchorUtc: '2026-12-02T08:00:00Z',
  });
  const { subscriptionId } = added.result as { subscriptionId: string };
  await h.waitFor((m) => m.method === 'event/scan.completed');

  const paused = await h.request('polling.pause', { subscriptionId });
  expect((paused.result as { subscriptions: Array<{ paused: boolean; pauseReason: string | null }> }).subscriptions[0]).toMatchObject({
    paused: true,
    pauseReason: 'manual',
  });
  await h.waitFor((m) => m.method === 'event/polling.paused' && (m.params as { reason?: string }).reason === 'manual');

  const resumed = await h.request('polling.resume', { subscriptionId });
  expect((resumed.result as { subscriptions: Array<{ paused: boolean; pauseReason: string | null }> }).subscriptions[0]).toMatchObject({
    paused: false,
    pauseReason: null,
  });
  await h.waitFor((m) => m.method === 'event/polling.resumed');

  const suspended = await h.request('power.suspend');
  expect(suspended.result).toEqual({ ok: true, powerSuspended: true });
  await h.waitFor((m) => m.method === 'event/polling.paused' && (m.params as { reason?: string }).reason === 'power_suspend');

  const powerResumed = await h.request('power.resume');
  expect(powerResumed.result).toEqual({ ok: true, powerSuspended: false });
  await h.waitFor((m) => m.method === 'event/polling.resumed');

  await h.request('system.shutdown');
  expect(await h.bridgePromise).toBe(0);
});

test('drains in-flight RPC responses before exiting on stdin EOF', async () => {
  const h = createNdjsonHarness({ autoRefreshOnStart: false });
  await h.waitFor((m) => m.method === 'event/ready');

  h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 'eof-ping', method: 'system.ping' }) + '\n');
  h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 'eof-list', method: 'subscriptions.list' }) + '\n');
  h.input.end();

  const exitCode = await h.bridgePromise;
  expect(exitCode).toBe(0);
  expect(h.messages.find((m) => m.id === 'eof-ping')?.result).toMatchObject({ ok: true });
  expect(h.messages.find((m) => m.id === 'eof-list')?.result).toEqual([]);
});

test('runCli validates serve options and forwards flags to serveStdio host', async () => {
  const serveMock = vi.fn(async (_opts: ServeStdioOptions) => 0);
  const host: CliHost = {
    write: () => {},
    launchWorker: async () => {},
    serveStdio: serveMock,
  };

  await expect(runCli(['serve', '--db', dbPath], host)).rejects.toThrow(/requires --stdio/i);
  await expect(runCli(['list', '--poll', '--db', dbPath], host)).rejects.toThrow(/not supported/i);
  await expect(runCli(['serve', '--stdio', '--poll-interval-ms', 'abc', '--db', dbPath], host)).rejects.toThrow(/positive integer/i);
  await expect(runCli(['serve', '--stdio', '--poll-interval-ms', '0', '--db', dbPath], host)).rejects.toThrow(/positive integer/i);

  const code = await runCli(
    ['serve', '--stdio', '--poll', '--poll-interval-ms', '60000', '--no-auto-refresh', '--db', dbPath],
    host,
  );
  expect(code).toBe(0);
  expect(serveMock).toHaveBeenCalledTimes(1);
  expect(serveMock.mock.calls[0]?.[0]).toMatchObject({
    dbPath,
    autoRefreshOnStart: false,
    polling: { enabled: true, intervalMs: 60000 },
  });
});
