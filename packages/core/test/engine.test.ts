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
    const prefUpdated = await engine.updatePreference(job.subscriptionId, '重点关注申请', { applyToCached: true });
    const retried = await engine.retryDigestGeneration(job.subscriptionId);
    expect(retried.status).toBe('ready');
    expect(fetchCount).toBe(fetchesAfterScan);

    const llmDigest = await engine.getActiveDigest(job.subscriptionId);
    expect(llmDigest?.modelId).toBe('mock-dynamic-llm');
    expect(llmDigest?.preferenceVersionId).toBe(prefUpdated.preferenceVersionId);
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

test('createTrackerEngine handles requestRefresh, custom parser, consent/auth events, start catch-up/recovery, unsubscribe-while-running, and shutdown guards', async () => {
  const { dir, dbPath } = tempDbPath();
  let authExpiredOnHost = false;
  let blockSecondFetch = false;
  let markBlockedEntered!: () => void;
  const blockedEntered = new Promise<void>((resolve) => {
    markBlockedEntered = resolve;
  });

  const network = {
    async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
    async transport({ url, signal }: { url: URL; signal: AbortSignal }) {
      if (blockSecondFetch) {
        blockSecondFetch = false;
        markBlockedEntered();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('Aborted')), { once: true });
        });
      }
      if (authExpiredOnHost) {
        return { status: 401, headers: {} };
      }
      const html = url.pathname === '/custom'
        ? '<!doctype html><html><body><div id="custom-list"><span data-href="/info/501" data-title="自定义解析器通知" data-date="2026-11-24"></span></div></body></html>'
        : '<!doctype html><html><head><title>自定义解析器通知</title></head><body><article><h1>自定义解析器通知</h1><p>发布时间：2026-11-24</p><p>详情正文。</p></article></body></html>';
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: (async function* () { yield Buffer.from(html, 'utf8'); })(),
      };
    },
  };

  const cloudModel: DigestModel = {
    id: 'cloud-mock',
    isExternalCloud: true,
    async generate({ items }) {
      return {
        items: items.map(({ id }) => ({ id, decision: 'included', summary: '云端摘要。', focus: true })),
      };
    },
  };

  const localModel: DigestModel = {
    id: 'local-mock',
    isExternalCloud: false,
    async generate({ items }) {
      return {
        items: items.map(({ id }) => ({ id, decision: 'included', summary: '本地覆盖模型摘要。', focus: false })),
      };
    },
  };

  const authSessionResolver = {
    cachePartition: 'campus-auth',
    match: (url: URL) => url.hostname === 'campus.example',
    fetchWithSession: async ({ url, signal }: { url: URL; signal: AbortSignal }) => network.transport({ url, signal }),
  };

  let clockIso = '2026-11-24T08:00:00Z';
  const engine = createTrackerEngine({
    dbPath,
    model: cloudModel,
    network,
    authSessionResolver,
    autoRefreshOnStart: false,
    clock: () => Date.parse(clockIso),
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  const customParser = {
    id: 'custom-attr-list',
    scopes: [{ origin: 'https://campus.example' }],
    handles: ['discover', 'list'] as const,
    parse(page: { stage: 'discover' | 'list' | 'detail'; body: string; finalUrl: string }) {
      if (page.stage === 'detail') return null;
      const match = /data-href="([^"]+)"\s+data-title="([^"]+)"\s+data-date="([^"]+)"/.exec(page.body);
      if (!match) return null;
      return {
        stage: page.stage,
        page: {
          navigationLinks: [],
          channelLinks: [],
          items: [{
            url: new URL(match[1], page.finalUrl).href,
            title: match[2],
            publishedAt: match[3],
            publishedEvidence: 'list:date_block',
            isPinned: false,
          }],
        },
      };
    },
  };
  engine.registerSiteParser(customParser);

  const startedEvents: Array<{ trigger: string; scanRunId: string }> = [];
  const consentEvents: string[] = [];
  const failedEvents: Array<{ stage: string; errorCode: string; canRetryModelOnly: boolean }> = [];
  const authEvents: number[] = [];

  const offStarted = engine.on('scan.started', (ev) => startedEvents.push({ trigger: ev.trigger, scanRunId: ev.scanRunId }));
  engine.on('consent.required', (ev) => consentEvents.push(ev.scanRunId));
  engine.on('scan.failed', (ev) => failedEvents.push({ stage: ev.stage, errorCode: ev.errorCode, canRetryModelOnly: ev.canRetryModelOnly }));
  engine.on('auth.expired', (ev) => authEvents.push(ev.urls.length));

  try {
    // 1. Initial subscribe blocked by D4 consent_required -> events + getScanMaterials + consent grant + retry.
    const job = await engine.subscribe({
      entryUrl: 'https://campus.example/custom',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await engine.whenIdle();

    expect(startedEvents).toEqual([{ trigger: 'initial', scanRunId: job.scanRunId }]);
    expect(consentEvents).toEqual([job.scanRunId]);
    expect(failedEvents[0]).toEqual({ stage: 'model', errorCode: 'consent_required', canRetryModelOnly: true });

    const materials = await engine.getScanMaterials(job.subscriptionId, job.scanRunId);
    expect(materials?.materials).toHaveLength(1);
    expect(materials?.materials[0]?.originalUrl).toBe('https://campus.example/info/501');

    // Revoke/grant round-trip + retry.
    await engine.grantExternalLlmConsent(job.subscriptionId);
    await engine.revokeExternalLlmConsent(job.subscriptionId);
    const stillBlocked = await engine.retryDigestGeneration(job.subscriptionId);
    expect(stillBlocked).toMatchObject({ status: 'model_failed', errorCode: 'consent_required' });

    await engine.grantExternalLlmConsent(job.subscriptionId);
    const ready = await engine.retryDigestGeneration(job.subscriptionId);
    expect(ready.status).toBe('ready');

    // 2. setModelConfig overrides model; rejects unknown subscription.
    await expect(engine.setModelConfig('missing-sub', localModel)).rejects.toThrow(/Unknown subscription/i);
    await engine.setModelConfig(job.subscriptionId, localModel);

    // 3. Unsubscribe scan.started listener and test requestRefresh validation + execution.
    offStarted();
    await expect(engine.requestRefresh(job.subscriptionId, { scanAnchorUtc: '2026-11-24T07:00:00Z' }))
      .rejects.toThrow(/precede/i);

    const refreshJob = await engine.requestRefresh(job.subscriptionId, {
      trigger: 'manual',
      scanAnchorUtc: '2026-11-24T09:00:00Z',
    });
    expect(refreshJob.scanRunId).toBeTruthy();
    expect(refreshJob.scanRunId).not.toBe(job.scanRunId);
    expect(startedEvents).toHaveLength(1);
    await expect(engine.requestRefresh(job.subscriptionId, { scanAnchorUtc: '2026-11-24T09:30:00Z' }))
      .rejects.toThrow(/already running/i);
    await engine.whenIdle();
    expect((await engine.getActiveDigest(job.subscriptionId))?.modelId).toBe('local-mock');

    // 4. Auth expiry on refresh emits auth.expired + scan.failed(acquire).
    authExpiredOnHost = true;
    await engine.requestRefresh(job.subscriptionId, { scanAnchorUtc: '2026-11-24T10:00:00Z' });
    await engine.whenIdle();
    expect(authEvents.length).toBeGreaterThanOrEqual(1);
    expect(failedEvents.at(-1)).toMatchObject({ stage: 'acquire', errorCode: 'auth_required', canRetryModelOnly: false });

    // 5. Unsubscribe while a refresh is actively blocking on network abort.
    authExpiredOnHost = false;
    blockSecondFetch = true;
    await engine.requestRefresh(job.subscriptionId, { scanAnchorUtc: '2026-11-24T11:00:00Z' });
    await blockedEntered;
    await engine.unsubscribe(job.subscriptionId);
    expect(await engine.listSubscriptions()).toHaveLength(0);

    await engine.pauseAndShutdown();
    // Second shutdown is idempotent; subsequent calls reject.
    await engine.pauseAndShutdown();
    await expect(engine.listSubscriptions()).rejects.toThrow(/shut down/i);

    // 6. Reopen with autoRefreshOnStart: true + recoverable pending generation_attempt.
    const engineReopen = createTrackerEngine({
      dbPath,
      model: cloudModel,
      network,
      authSessionResolver,
      autoRefreshOnStart: true,
      clock: () => Date.parse(clockIso),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
    const reopenEvents: string[] = [];
    engineReopen.registerSiteParser(customParser);
    engineReopen.on('scan.started', (ev) => reopenEvents.push(ev.trigger));
    engineReopen.on('consent.required', () => reopenEvents.push('consent'));

    const sub2 = await engineReopen.subscribe({
      entryUrl: 'https://campus.example/custom',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await engineReopen.whenIdle();
    await engineReopen.pauseAndShutdown();

    clockIso = '2026-11-24T12:00:00Z';
    const engineRestarted = createTrackerEngine({
      dbPath,
      model: cloudModel,
      network,
      authSessionResolver,
      autoRefreshOnStart: true,
      clock: () => Date.parse(clockIso),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
    engineRestarted.registerSiteParser(customParser);
    const restartStarted: string[] = [];
    const restartConsents: string[] = [];
    engineRestarted.on('scan.started', (ev) => restartStarted.push(ev.trigger));
    engineRestarted.on('consent.required', (ev) => restartConsents.push(ev.subscriptionId));
    await engineRestarted.start();
    await engineRestarted.whenIdle();
    expect(restartStarted).toContain('reopen_catchup');
    expect(restartConsents).toContain(sub2.subscriptionId);
    await engineRestarted.pauseAndShutdown();
  } finally {
    await engine.pauseAndShutdown();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      // Ignore transient Windows file locks on deleted WAL temp directories after db.close().
    }
  }
});
