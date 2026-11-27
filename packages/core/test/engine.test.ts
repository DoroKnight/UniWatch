import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  createTrackerEngine,
  type DigestModel,
} from '../src/index.ts';

function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'uniwatch-m4-engine-'));
  return { dir, dbPath: join(dir, 'engine.sqlite') };
}

test('createTrackerEngine runs non-blocking subscribe, graceful pauseAndShutdown, reopen recovery, and unsubscribe', async () => {
  const { dir, dbPath } = tempDbPath();
  let updatedCount = 0;
  let markFirstFetchEntered!: () => void;
  const firstFetchEntered = new Promise<void>((resolve) => {
    markFirstFetchEntered = resolve;
  });
  let firstFetchBlocked = true;

  const network = {
    async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
    async transport({ url, signal }: { url: URL; signal: AbortSignal }) {
      if (firstFetchBlocked) {
        firstFetchBlocked = false;
        markFirstFetchEntered();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('Aborted')), { once: true });
        });
      }
      const html = url.pathname === '/list'
        ? `<!doctype html><html><body><ul><li><a href="/info/101">引擎生命周期公告</a><span>2026-11-24</span></li></ul></body></html>`
        : `<!doctype html><html><head><title>引擎生命周期公告</title></head><body><article><h1>引擎生命周期公告</h1><p>发布时间：2026-11-24</p><p>正文。</p></article></body></html>`;
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: (async function* () { yield Buffer.from(html, 'utf8'); })(),
      };
    },
  };

  const model: DigestModel = {
    id: 'mock-engine-model',
    isExternalCloud: false,
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '摘要通过。', focus: true })) };
    },
  };

  try {
    const engine1 = createTrackerEngine({
      dbPath,
      model,
      network,
      clock: () => Date.parse('2026-11-24T08:00:00Z'),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });

    const job = await engine1.subscribe({
      entryUrl: 'https://campus.example/list',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    expect(job.subscriptionId).toBeTruthy();

    // pauseAndShutdown must abort in-flight slow fetch cleanly without throwing.
    await firstFetchEntered;
    await engine1.pauseAndShutdown();

    const engine2 = createTrackerEngine({
      dbPath,
      model,
      network,
      clock: () => Date.parse('2026-11-24T09:00:00Z'),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
    engine2.on('digest.updated', () => {
      updatedCount += 1;
    });

    await engine2.start();
    await engine2.whenIdle();

    expect(updatedCount).toBe(1);
    const active = await engine2.getActiveDigest(job.subscriptionId);
    expect(active?.fullMarkdown).toContain('https://campus.example/info/101');
    const subs = await engine2.listSubscriptions();
    expect(subs).toHaveLength(1);

    await engine2.unsubscribe(job.subscriptionId);
    expect(await engine2.listSubscriptions()).toHaveLength(0);
    await engine2.pauseAndShutdown();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      // Ignore transient Windows file locks on deleted WAL temp directories after db.close().
    }
  }
});
