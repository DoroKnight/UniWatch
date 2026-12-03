import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createPageFetcher, openTrackerDatabase, runInitialScan } from '@uni-watch/core';
import { runCli, type CliHost, type WorkerLaunch } from '../src/cli.ts';
import { createReplayFetcher, normalizeReplayOrigin } from '../src/replay-fetcher.ts';
import { deriveSiteScope } from '../../core/src/scope/site-scope.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
let folder: string;
let dbPath: string;
let output: string;
let launched: WorkerLaunch | undefined;
const host: CliHost = {
  write: (text) => { output += text; },
  async launchWorker(job) { launched = job; },
};

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'cli-'));
  dbPath = join(folder, 'tracker.sqlite');
  output = '';
  launched = undefined;
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

async function run(...args: string[]) {
  output = '';
  const code = await runCli([...args, '--db', dbPath], host);
  return { code, text: output };
}

test('registers, reports failure, retries from SQLite, and displays both digest views', async () => {
  const replay = await createSyntheticReplayFixture();
  const { code, text } = await run('add', replay.entryUrl, '--pref', '奖学金', '--timezone', 'Asia/Shanghai',
    '--replay', 'http://127.0.0.1:4100', '--anchor', '2026-11-22T06:30:00Z', '--mock-429');
  expect(code).toBe(0);
  const { subscriptionId, scanRunId, status } = JSON.parse(text);
  expect(status).toBe('running');
  expect(launched).toMatchObject({ subscriptionId, scanRunId, dbPath, mock429: true });
  expect(replay.requestCount()).toBe(0);
  expect(JSON.parse((await run('status', subscriptionId)).text).scan.status).toBe('running');
  await expect(run('show', subscriptionId)).rejects.toThrow(/no digest/i);

  const db = openTrackerDatabase(dbPath);
  try {
    await runInitialScan(db, {
      subscriptionId, scanRunId, model: { id: 'mock', generate: async () => { throw { status: 429 }; } },
      fetcher: createPageFetcher({ network: replay.network, timeoutMs: 250 }),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
  } finally {
    db.close();
  }
  expect(JSON.parse((await run('status', subscriptionId)).text).latestDigest).toMatchObject({ status: 'model_failed' });
  replay.reset();
  expect(JSON.parse((await run('retry', subscriptionId)).text)).toMatchObject({ status: 'ready' });
  expect(replay.requestCount()).toBe(0);
  const read = JSON.parse((await run('show', subscriptionId, '--json')).text);
  expect(read.brief.confirmedCount).toBe(2);
  expect(read.fullMarkdown).toContain('https://campus.example/cs/detail/scholarship');
  expect((await run('show', subscriptionId)).text).toContain('## 本次未覆盖的范围');
});

test('routes foreground refresh to the existing subscription with its replay options', async () => {
  const replayOrigin = 'http://127.0.0.1:4100';
  const anchor = '2026-11-22T06:30:00Z';
  const { text } = await run('add', 'https://campus.example/cs/', '--replay', replayOrigin, '--anchor', anchor);
  const { subscriptionId, scanRunId } = JSON.parse(text);
  const originalWorker = launched;

  await expect(run('refresh', subscriptionId, '--anchor', anchor)).rejects.toThrow(/replay/i);
  await expect(run('refresh', subscriptionId, '--mock-429')).rejects.toThrow(/replay/i);
  await expect(run('refresh', subscriptionId, '--timezone', 'Asia/Shanghai')).rejects.toThrow(/option/i);
  await expect(run('refresh', subscriptionId, '--replay', 'https://campus.example')).rejects.toThrow(/loopback/i);
  await expect(run('refresh', 'unknown', '--replay', replayOrigin)).rejects.toThrow(/unknown subscription/i);
  await expect(run('refresh', subscriptionId, '--replay', replayOrigin, '--anchor', anchor, '--mock-429'))
    .rejects.toThrow(/scan is already running/i);
  expect(launched).toBe(originalWorker);
  expect(JSON.parse((await run('status', subscriptionId)).text).scan.id).toBe(scanRunId);
  expect((await run('--help')).text).toContain('refresh <subscription-id>');
});

test('rejects an invalid replay origin and historical anchor outside replay mode', async () => {
  await expect(run('add', 'https://campus.example/cs/', '--replay', 'https://campus.example'))
    .rejects.toThrow(/loopback/i);
  await expect(run('add', 'https://campus.example/cs/', '--anchor', '2026-11-22T06:30:00Z'))
    .rejects.toThrow(/replay/i);
  expect(launched).toBeUndefined();
});

test('marks the registered scan failed if the worker cannot launch', async () => {
  await expect(runCli(['add', 'https://campus.example/', '--db', dbPath], {
    write: host.write,
    async launchWorker(job) {
      launched = job;
      throw new Error('Unable to start');
    },
  })).rejects.toThrow(/worker/i);
  const current = JSON.parse((await run('status', launched!.subscriptionId)).text);
  expect(current.scan).toMatchObject({ status: 'acquire_failed', coverage: { errorCode: 'worker_unavailable' } });
});

test('supports list, pref, consent, show --as-of decay, and remove lifecycle commands', async () => {
  const replay = await createSyntheticReplayFixture();
  const addRes = await run(
    'add', replay.entryUrl, '--pref', '奖学金', '--timezone', 'Asia/Shanghai',
    '--replay', 'http://127.0.0.1:4100', '--anchor', '2026-11-22T06:30:00Z',
  );
  const { subscriptionId, scanRunId } = JSON.parse(addRes.text);

  const db = openTrackerDatabase(dbPath);
  try {
    await runInitialScan(db, {
      subscriptionId,
      scanRunId,
      fetcher: createPageFetcher({ network: replay.network, timeoutMs: 250 }),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
      model: {
        id: 'mock',
        async generate({ items }) {
          return {
            items: items.map(({ id }) => ({
              id, decision: 'included', summary: '奖学金与暑期项目。', focus: id === 'M1',
            })),
          };
        },
      },
    });
  } finally {
    db.close();
  }

  const listed = JSON.parse((await run('list')).text);
  expect(listed).toHaveLength(1);
  expect(listed[0].subscriptionId).toBe(subscriptionId);

  const pref1 = JSON.parse((await run('pref', subscriptionId, '仅看奖学金')).text);
  expect(pref1.versionNo).toBe(2);
  const pref2 = JSON.parse((await run('pref', subscriptionId, '全部通知', '--apply-to-cached')).text);
  expect(pref2.versionNo).toBe(3);

  const granted = JSON.parse((await run('consent', subscriptionId)).text);
  expect(granted).toEqual({ subscriptionId, externalLlmConsent: true });
  expect(JSON.parse((await run('status', subscriptionId)).text).externalLlmConsentAt).toBeTruthy();

  const revoked = JSON.parse((await run('consent', subscriptionId, '--revoke')).text);
  expect(revoked).toEqual({ subscriptionId, externalLlmConsent: false });
  expect(JSON.parse((await run('status', subscriptionId)).text).externalLlmConsentAt).toBeNull();

  // Decay check: on 2026-11-28 (Asia/Shanghai), 11-22 stays expanded while 11-20 moves to 8-14 day archive.
  const decayed = JSON.parse((await run('show', subscriptionId, '--json', '--as-of', '2026-11-28T06:00:00Z')).text);
  expect(decayed.fullMarkdown).toContain('## 近第 8 至 14 天公告');
  expect(decayed.renderData.materials.find((m: { publishedAt: string }) => m.publishedAt === '2026-11-20')?.archiveOnly).toBe(true);

  const removed = JSON.parse((await run('remove', subscriptionId)).text);
  expect(removed).toEqual({ subscriptionId, removed: true });
  expect(JSON.parse((await run('list')).text)).toEqual([]);
});

test('validates CLI arguments, missing database, live-model without keys, and replay fetcher boundaries', async () => {
  await expect(run('list')).rejects.toThrow(/Run add first/i);
  await expect(run('unknown', 'arg')).rejects.toThrow(/Unknown argument/i);
  await expect(run('list', 'unexpected-arg')).rejects.toThrow(/Unknown argument/i);
  await expect(run('add', 'https://campus.example/', '--revoke')).rejects.toThrow(/not supported/i);
  await expect(run('add', 'https://campus.example/', '--apply-to-cached')).rejects.toThrow(/not supported/i);

  await run('add', 'https://campus.example/cs/', '--replay', 'http://127.0.0.1:4100', '--anchor', '2026-11-22T06:30:00Z');
  await expect(run('status', 'x', '--json')).rejects.toThrow(/not supported/i);
  await expect(run('status', 'x', '--as-of', '2026-11-22T06:30:00Z')).rejects.toThrow(/not supported/i);
  await expect(run('show', 'x', '--live-model')).rejects.toThrow(/not supported/i);
  await expect(run('status', 'missing-id')).rejects.toThrow(/Unknown subscription/i);
  await expect(run('retry', 'missing-id')).rejects.toThrow(/completed acquisition/i);

  // Verify --live-model fails clearly when no API keys exist in cwd .env or process.env.
  const prevCwd = process.cwd();
  const savedKeys = {
    UNIWATCH_LLM_API_KEY: process.env.UNIWATCH_LLM_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  };
  delete process.env.UNIWATCH_LLM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  process.chdir(folder);
  try {
    await expect(run('add', 'https://campus.example/cs/', '--foreground', '--live-model'))
      .rejects.toThrow(/No LLM API key configured/i);
  } finally {
    process.chdir(prevCwd);
    for (const [key, value] of Object.entries(savedKeys)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  for (const invalid of [
    'not-a-url',
    'https://127.0.0.1:4100',
    'http://localhost:4100',
    'http://127.0.0.1',
    'http://user:pass@127.0.0.1:4100',
    'http://127.0.0.1:4100/subpath',
    'http://127.0.0.1:4100/?q=1',
    'http://127.0.0.1:4100/#hash',
  ]) {
    expect(() => normalizeReplayOrigin(invalid)).toThrow(/IPv4 loopback HTTP origin/i);
  }
  expect(normalizeReplayOrigin('http://127.0.0.1:4100/')).toBe('http://127.0.0.1:4100');

  const fetcher = createReplayFetcher('https://campus.example/cs/', 'http://127.0.0.1:4100');
  await expect(fetcher.fetchPage({
    url: 'https://other.example/notice.htm',
    scope: deriveSiteScope('https://campus.example/cs/'),
    purpose: 'detail',
    externalDetail: { allow: true },
    signal: new AbortController().signal,
  })).rejects.toThrow(/Failed to resolve host other\.example/i);
});
