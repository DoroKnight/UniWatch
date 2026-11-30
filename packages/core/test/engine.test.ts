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

test('createTrackerEngine respects parseWorkerMode inline and skips parsePool workers', async () => {
  const { dir, dbPath } = tempDbPath();
  let poolCalls = 0;

  const throwingPool = {
    async parseList(): Promise<never> {
      poolCalls += 1;
      throw new Error('parsePool.parseList must not be called in inline mode');
    },
    async parseDetail(): Promise<never> {
      poolCalls += 1;
      throw new Error('parsePool.parseDetail must not be called in inline mode');
    },
    hasCapacity: () => true,
    onCapacityAvailable: () => () => {},
    waitForCapacity: async () => {},
    close: async () => {},
  };

  const network = {
    async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
    async transport({ url }: { url: URL }) {
      const html = url.pathname === '/list'
        ? `<!doctype html><html><body><ul><li><a href="/info/201">内联解析测试通知</a><span>2026-11-24</span></li></ul></body></html>`
        : `<!doctype html><html><head><title>内联解析测试通知</title></head><body><article><h1>内联解析测试通知</h1><p>发布时间：2026-11-24</p><p>正文内容。</p></article></body></html>`;
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: (async function* () { yield Buffer.from(html, 'utf8'); })(),
      };
    },
  };

  const model: DigestModel = {
    id: 'mock-inline-model',
    isExternalCloud: false,
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '内联摘要通过。', focus: false })) };
    },
  };

  const engine = createTrackerEngine({
    dbPath,
    model,
    network,
    parsePool: throwingPool,
    parseWorkerMode: 'inline',
    clock: () => Date.parse('2026-11-24T08:00:00Z'),
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  try {
    const job = await engine.subscribe({
      entryUrl: 'https://campus.example/list',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await engine.whenIdle();

    expect(poolCalls).toBe(0);
    const active = await engine.getActiveDigest(job.subscriptionId);
    expect(active?.fullMarkdown).toContain('https://campus.example/info/201');
  } finally {
    await engine.pauseAndShutdown();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      // Ignore transient Windows file locks on deleted WAL temp directories after db.close().
    }
  }
});

test('createTrackerEngine defaults to zero-LLM deterministic mode and supports dynamic model switching', async () => {
  const { dir, dbPath } = tempDbPath();
  let fetchCount = 0;

  const network = {
    async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
    async transport({ url }: { url: URL }) {
      fetchCount += 1;
      const html = url.pathname === '/list'
        ? `<!doctype html><html><body><ul><li><a href="/info/301">无模型回退通知</a><span>2026-11-24</span></li></ul></body></html>`
        : `<!doctype html><html><head><title>无模型回退通知</title></head><body><article><h1>无模型回退通知</h1><p>发布时间：2026-11-24</p><p>请同学们按时查看 <a href="https://campus.example/form">系统</a> 并提交申请。</p></article></body></html>`;
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: (async function* () { yield Buffer.from(html, 'utf8'); })(),
      };
    },
  };

  let activeModel: DigestModel | undefined;
  const engine = createTrackerEngine({
    dbPath,
    model: () => activeModel,
    network,
    authSessionResolver: {
      cachePartition: 'campus-auth',
      match: (url) => url.hostname === 'campus.example',
      fetchWithSession: async ({ url }) => network.transport({ url }),
    },
    clock: () => Date.parse('2026-11-24T08:00:00Z'),
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  try {
    const job = await engine.subscribe({
      entryUrl: 'https://campus.example/list',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await engine.whenIdle();

    const deterministicDigest = await engine.getActiveDigest(job.subscriptionId);
    expect(deterministicDigest?.modelId).toBe('deterministic');
    expect(deterministicDigest?.fullMarkdown).toContain('https://campus.example/info/301');
    const fetchesAfterScan = fetchCount;

    activeModel = {
      id: 'mock-dynamic-llm',
      isExternalCloud: false,
      async generate({ items }) {
        return {
          items: items.map(({ id }) => ({ id, decision: 'included', summary: 'AI 已提炼重点。', focus: true })),
        };
      },
    };
    await engine.updatePreference(job.subscriptionId, '重点关注申请', { applyToCached: true });
    const retried = await engine.retryDigestGeneration(job.subscriptionId);
    expect(retried.status).toBe('ready');
    expect(fetchCount).toBe(fetchesAfterScan);

    const llmDigest = await engine.getActiveDigest(job.subscriptionId);
    expect(llmDigest?.modelId).toBe('mock-dynamic-llm');
    expect(llmDigest?.fullMarkdown).toContain('AI 已提炼重点。');
  } finally {
    await engine.pauseAndShutdown();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      // Ignore transient Windows file locks on deleted WAL temp directories after db.close().
    }
  }
});
