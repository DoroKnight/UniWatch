import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  computePollingBackoffDelayMs,
  createTextCompletionDigestModel,
  createTrackerEngine,
  DEFAULT_POLLING_ENABLED,
  DEFAULT_POLLING_INTERVAL_MS,
  MAX_POLLING_BACKOFF_MS,
  MIN_POLLING_INTERVAL_MS,
  normalizePollingPolicy,
  type AuthSessionResolver,
  type TrackerEvents,
} from '../src/index.ts';

function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'uniwatch-m3-poll-'));
  return { dir, dbPath: join(dir, 'notices.sqlite') };
}

function htmlResponse(html: string) {
  return {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: (async function* () {
      yield Buffer.from(html, 'utf8');
    })(),
  };
}

function createStaticPages(host = 'www.example.edu.cn') {
  return {
    [`https://${host}/news.html`]: `<!doctype html><html><body><main><ul>
      <li><a href="/news/101.html">关于开展 2026 年秋季学期学术讲座的通知</a><span>2026-12-02</span></li>
    </ul></main></body></html>`,
    [`https://${host}/news/101.html`]: `<!doctype html><html><body><article>
      <h1>关于开展 2026 年秋季学期学术讲座的通知</h1>
      <p>发布日期：2026-12-02</p>
      <p>请各学院同学按时参加本周学术讲座。</p>
    </article></body></html>`,
  };
}

function createFakeModel(isExternalCloud = false) {
  return createTextCompletionDigestModel({
    id: isExternalCloud ? 'gpt-4o-mini' : 'qwen2.5:7b',
    isExternalCloud,
    async complete(req) {
      const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
      return JSON.stringify({
        items: parsed.items.map(({ id }) => ({
          id,
          decision: 'included',
          summary: '学术讲座通知。',
          focus: false,
        })),
      });
    },
  });
}

test('polling policy defaults to disabled 30m and enforces 5m floor / 6h backoff ceiling', async () => {
  expect(DEFAULT_POLLING_ENABLED).toBe(false);
  expect(DEFAULT_POLLING_INTERVAL_MS).toBe(30 * 60 * 1000);
  expect(MIN_POLLING_INTERVAL_MS).toBe(5 * 60 * 1000);
  expect(MAX_POLLING_BACKOFF_MS).toBe(6 * 60 * 60 * 1000);

  const clamped = normalizePollingPolicy({ minIntervalMs: 1_000, intervalMs: 60_000 });
  expect(clamped.enabled).toBe(false);
  expect(clamped.minIntervalMs).toBe(MIN_POLLING_INTERVAL_MS);
  expect(clamped.intervalMs).toBe(MIN_POLLING_INTERVAL_MS);
  expect(clamped.maxBackoffMs).toBe(MAX_POLLING_BACKOFF_MS);

  expect(computePollingBackoffDelayMs(DEFAULT_POLLING_INTERVAL_MS, MIN_POLLING_INTERVAL_MS, MAX_POLLING_BACKOFF_MS, 0, () => 1)).toBe(30 * 60 * 1000);
  expect(computePollingBackoffDelayMs(DEFAULT_POLLING_INTERVAL_MS, MIN_POLLING_INTERVAL_MS, MAX_POLLING_BACKOFF_MS, 1, () => 1)).toBe(60 * 60 * 1000);
  expect(computePollingBackoffDelayMs(DEFAULT_POLLING_INTERVAL_MS, MIN_POLLING_INTERVAL_MS, MAX_POLLING_BACKOFF_MS, 2, () => 1)).toBe(120 * 60 * 1000);
  expect(computePollingBackoffDelayMs(DEFAULT_POLLING_INTERVAL_MS, MIN_POLLING_INTERVAL_MS, MAX_POLLING_BACKOFF_MS, 3, () => 1)).toBe(240 * 60 * 1000);
  expect(computePollingBackoffDelayMs(DEFAULT_POLLING_INTERVAL_MS, MIN_POLLING_INTERVAL_MS, MAX_POLLING_BACKOFF_MS, 4, () => 1)).toBe(360 * 60 * 1000);
  expect(computePollingBackoffDelayMs(DEFAULT_POLLING_INTERVAL_MS, MIN_POLLING_INTERVAL_MS, MAX_POLLING_BACKOFF_MS, 6, () => 0)).toBe(MIN_POLLING_INTERVAL_MS);

  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
  const { dir, dbPath } = tempDbPath();
  let scanCompletedCount = 0;
  const pages = createStaticPages();
  const engine = createTrackerEngine({
    dbPath,
    autoRefreshOnStart: false,
    parseWorkerMode: 'inline',
    clock: () => Date.now(),
    model: createFakeModel(false),
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        const body = pages[url.href];
        return body ? htmlResponse(body) : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
  });
  engine.on('scan.completed', () => {
    scanCompletedCount += 1;
  });

  try {
    await engine.start();
    const statusBefore = engine.getPollingStatus();
    expect(statusBefore.enabled).toBe(false);
    expect(statusBefore.intervalMs).toBe(DEFAULT_POLLING_INTERVAL_MS);
    expect(statusBefore.minIntervalMs).toBe(MIN_POLLING_INTERVAL_MS);
    expect(statusBefore.maxBackoffMs).toBe(MAX_POLLING_BACKOFF_MS);

    await engine.subscribe({
      entryUrl: 'https://www.example.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await engine.whenIdle();
    expect(scanCompletedCount).toBe(1);

    // Disabled by default: advancing 2 hours must not run any periodic scan.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    await engine.whenIdle();
    expect(scanCompletedCount).toBe(1);

    // Runtime configure clamps 60s up to the 5m hard minimum floor.
    const configured = engine.configurePolling({ enabled: true, intervalMs: 60_000 });
    expect(configured.enabled).toBe(true);
    expect(configured.intervalMs).toBe(MIN_POLLING_INTERVAL_MS);

    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(scanCompletedCount).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await engine.whenIdle();
    expect(scanCompletedCount).toBe(2);
  } finally {
    await engine.pauseAndShutdown();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('periodic polling runs at 30m cadence, backs off failures, and resets on recovery', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
  const { dir, dbPath } = tempDbPath();
  const pages = createStaticPages();
  let returnError = false;
  const completedEvents: Array<Parameters<TrackerEvents['scan.completed']>[0]> = [];

  const engine = createTrackerEngine({
    dbPath,
    autoRefreshOnStart: false,
    parseWorkerMode: 'inline',
    polling: { enabled: true },
    clock: () => Date.now(),
    random: () => 1,
    model: createFakeModel(false),
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        if (returnError) return { status: 404, headers: {} };
        const body = pages[url.href];
        return body ? htmlResponse(body) : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
  });
  engine.on('scan.completed', (evt) => {
    completedEvents.push(evt);
  });

  try {
    await engine.start();
    const { subscriptionId } = await engine.subscribe({
      entryUrl: 'https://www.example.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await engine.whenIdle();
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0]).toMatchObject({
      subscriptionId,
      trigger: 'initial',
      status: 'acquired',
      digestStatus: 'ready',
    });
    expect(completedEvents[0]?.checkedListPages).toBeGreaterThanOrEqual(1);
    expect(completedEvents[0]?.checkedDetailPages).toBeGreaterThanOrEqual(1);
    expect(completedEvents[0]?.durationMs).toBeGreaterThanOrEqual(0);

    // Next poll fires at 30m with trigger='periodic'; force failure to inspect backoff.
    returnError = true;
    await vi.advanceTimersByTimeAsync(29 * 60 * 1000);
    expect(completedEvents).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await engine.whenIdle();
    expect(completedEvents).toHaveLength(2);
    expect(completedEvents[1]).toMatchObject({
      subscriptionId,
      trigger: 'periodic',
      status: 'acquire_failed',
    });
    expect(engine.getPollingStatus().subscriptions[0]).toMatchObject({
      consecutiveFailures: 1,
      lastOutcome: 'failed',
    });

    // Failure 1 schedules at +60m (random=1). Advance 59m -> still pending; +1m -> fails (#2).
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    expect(completedEvents).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await engine.whenIdle();
    expect(completedEvents).toHaveLength(3);
    expect(engine.getPollingStatus().subscriptions[0]?.consecutiveFailures).toBe(2);

    // Failure 2 schedules at +120m. Restore service and verify recovery resets consecutiveFailures.
    returnError = false;
    await vi.advanceTimersByTimeAsync(119 * 60 * 1000);
    expect(completedEvents).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await engine.whenIdle();
    expect(completedEvents).toHaveLength(4);
    expect(completedEvents[3]).toMatchObject({
      subscriptionId,
      trigger: 'periodic',
      status: 'acquired',
    });
    expect(engine.getPollingStatus().subscriptions[0]).toMatchObject({
      consecutiveFailures: 0,
      lastOutcome: 'success',
    });
  } finally {
    await engine.pauseAndShutdown();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('auto-pauses on auth_required and auto-resumes after successful refresh', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
  const { dir, dbPath } = tempDbPath();
  const pages = createStaticPages();
  let expireSession = false;
  let fetchCount = 0;
  const pausedEvents: Array<Parameters<TrackerEvents['polling.paused']>[0]> = [];
  const resumedEvents: Array<Parameters<TrackerEvents['polling.resumed']>[0]> = [];

  const authSessionResolver: AuthSessionResolver = {
    match(url) {
      return url.hostname === 'www.example.edu.cn';
    },
    async fetchWithSession({ url }) {
      fetchCount += 1;
      if (expireSession) {
        return { status: 401, headers: {} };
      }
      const body = pages[url.href];
      return body ? htmlResponse(body) : { status: 404, headers: {} };
    },
  };

  const engine = createTrackerEngine({
    dbPath,
    autoRefreshOnStart: false,
    parseWorkerMode: 'inline',
    polling: { enabled: true },
    clock: () => Date.now(),
    model: createFakeModel(false),
    authSessionResolver,
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport() { throw new Error('expected authSessionResolver path'); },
    },
    rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
  });
  engine.on('polling.paused', (evt) => pausedEvents.push(evt));
  engine.on('polling.resumed', (evt) => resumedEvents.push(evt));

  try {
    await engine.start();
    const { subscriptionId } = await engine.subscribe({
      entryUrl: 'https://www.example.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await engine.whenIdle();

    expireSession = true;
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await engine.whenIdle();

    expect(pausedEvents).toContainEqual({ subscriptionId, reason: 'auth_required' });
    expect(engine.getPollingStatus().subscriptions[0]).toMatchObject({
      paused: true,
      pauseReason: 'auth_required',
      nextRunAt: null,
    });

    const fetchesAfterPause = fetchCount;
    await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000);
    await engine.whenIdle();
    expect(fetchCount).toBe(fetchesAfterPause);

    expireSession = false;
    await engine.requestRefresh(subscriptionId);
    await engine.whenIdle();

    expect(resumedEvents.some((e) => e.subscriptionId === subscriptionId && e.nextRunAt !== null)).toBe(true);
    expect(engine.getPollingStatus().subscriptions[0]).toMatchObject({
      paused: false,
      pauseReason: null,
      lastOutcome: 'success',
    });

    const fetchesBeforeNextTick = fetchCount;
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await engine.whenIdle();
    expect(fetchCount).toBeGreaterThan(fetchesBeforeNextTick);
  } finally {
    await engine.pauseAndShutdown();
    expect(() => {
      engine.notifyPowerSuspend();
      engine.notifyPowerResume();
    }).not.toThrow();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('auto-pauses on consent_required and auto-resumes when consent is granted', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
  const { dir, dbPath } = tempDbPath();
  const pages = createStaticPages();
  let fetchCount = 0;
  const pausedEvents: Array<Parameters<TrackerEvents['polling.paused']>[0]> = [];
  const resumedEvents: Array<Parameters<TrackerEvents['polling.resumed']>[0]> = [];

  const authSessionResolver: AuthSessionResolver = {
    match(url) {
      return url.hostname === 'www.example.edu.cn';
    },
    async fetchWithSession({ url }) {
      fetchCount += 1;
      const body = pages[url.href];
      return body ? htmlResponse(body) : { status: 404, headers: {} };
    },
  };

  const engine = createTrackerEngine({
    dbPath,
    autoRefreshOnStart: false,
    parseWorkerMode: 'inline',
    polling: { enabled: true },
    clock: () => Date.now(),
    model: createFakeModel(true),
    authSessionResolver,
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport() { throw new Error('expected authSessionResolver path'); },
    },
    rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
  });
  engine.on('polling.paused', (evt) => pausedEvents.push(evt));
  engine.on('polling.resumed', (evt) => resumedEvents.push(evt));

  try {
    await engine.start();
    const { subscriptionId } = await engine.subscribe({
      entryUrl: 'https://www.example.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await engine.whenIdle();

    expect(pausedEvents).toContainEqual({ subscriptionId, reason: 'consent_required' });
    expect(engine.getPollingStatus().subscriptions[0]).toMatchObject({
      paused: true,
      pauseReason: 'consent_required',
    });

    const fetchesAtConsentGate = fetchCount;
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    await engine.whenIdle();
    expect(fetchCount).toBe(fetchesAtConsentGate);

    await engine.grantExternalLlmConsent(subscriptionId);
    await engine.whenIdle();

    expect(resumedEvents.some((e) => e.subscriptionId === subscriptionId)).toBe(true);
    expect(engine.getPollingStatus().subscriptions[0]).toMatchObject({
      paused: false,
      pauseReason: null,
    });

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await engine.whenIdle();
    expect(fetchCount).toBeGreaterThan(fetchesAtConsentGate);
  } finally {
    await engine.pauseAndShutdown();
    expect(() => {
      engine.notifyPowerSuspend();
      engine.notifyPowerResume();
    }).not.toThrow();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('notifyPowerSuspend aborts active scan and notifyPowerResume triggers overdue reopen_catchup', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
  const { dir, dbPath } = tempDbPath();
  const pages = createStaticPages();
  let holdSecondPoll = false;
  let signalWasAborted = false;
  let releaseHeldPoll: (() => void) | null = null;
  const completedScans: Array<{ trigger: string; status: string }> = [];
  const pausedEvents: Array<Parameters<TrackerEvents['polling.paused']>[0]> = [];

  const engine = createTrackerEngine({
    dbPath,
    autoRefreshOnStart: false,
    parseWorkerMode: 'inline',
    polling: { enabled: true },
    clock: () => Date.now(),
    model: createFakeModel(false),
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url, signal }) {
        if (holdSecondPoll && url.href.endsWith('/news.html')) {
          await new Promise<void>((resolve) => {
            releaseHeldPoll = resolve;
            signal.addEventListener(
              'abort',
              () => {
                signalWasAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return { status: 500, headers: {} };
        }
        const body = pages[url.href];
        return body ? htmlResponse(body) : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
  });
  engine.on('scan.completed', (evt) => completedScans.push({ trigger: evt.trigger, status: evt.status }));
  engine.on('polling.paused', (evt) => pausedEvents.push(evt));

  try {
    await engine.start();
    const { subscriptionId } = await engine.subscribe({
      entryUrl: 'https://www.example.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await engine.whenIdle();
    expect(completedScans).toEqual([{ trigger: 'initial', status: 'acquired' }]);

    // Fire periodic poll at 30m and hold its transport open until suspend aborts it.
    holdSecondPoll = true;
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(releaseHeldPoll).not.toBeNull();

    engine.notifyPowerSuspend();
    await engine.whenIdle();
    expect(signalWasAborted).toBe(true);
    expect(pausedEvents).toContainEqual({ subscriptionId, reason: 'power_suspend' });
    expect(engine.getPollingStatus().powerSuspended).toBe(true);
    expect(completedScans).toEqual([
      { trigger: 'initial', status: 'acquired' },
      { trigger: 'periodic', status: 'cancelled' },
    ]);

    // Stay asleep for 45m: zero additional scans dispatch while suspended.
    holdSecondPoll = false;
    await vi.advanceTimersByTimeAsync(45 * 60 * 1000);
    expect(completedScans).toHaveLength(2);

    // Resume triggers overdue reopen_catchup immediately.
    engine.notifyPowerResume();
    await engine.whenIdle();
    expect(engine.getPollingStatus().powerSuspended).toBe(false);
    expect(completedScans).toEqual([
      { trigger: 'initial', status: 'acquired' },
      { trigger: 'periodic', status: 'cancelled' },
      { trigger: 'reopen_catchup', status: 'acquired' },
    ]);

    // Non-overdue suspend/resume preserves remaining time without immediate catchup.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    engine.notifyPowerSuspend();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    engine.notifyPowerResume();
    await engine.whenIdle();
    expect(completedScans).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await engine.whenIdle();
    expect(completedScans).toEqual([
      { trigger: 'initial', status: 'acquired' },
      { trigger: 'periodic', status: 'cancelled' },
      { trigger: 'reopen_catchup', status: 'acquired' },
      { trigger: 'periodic', status: 'acquired' },
    ]);
  } finally {
    await engine.pauseAndShutdown();
    expect(() => {
      engine.notifyPowerSuspend();
      engine.notifyPowerResume();
    }).not.toThrow();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('maxConcurrentPolls serializes simultaneously due subscriptions', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
  const { dir, dbPath } = tempDbPath();
  const pagesA = createStaticPages('site-a.edu.cn');
  const pagesB = createStaticPages('site-b.edu.cn');
  let gateActive = false;
  let releaseGate: (() => void) | null = null;
  let inFlightEntryCount = 0;
  let maxObservedConcurrentEntries = 0;
  const startedHosts: string[] = [];

  const engine = createTrackerEngine({
    dbPath,
    autoRefreshOnStart: false,
    parseWorkerMode: 'inline',
    polling: { enabled: false, intervalMs: MIN_POLLING_INTERVAL_MS, maxConcurrentPolls: 1 },
    clock: () => Date.now(),
    model: createFakeModel(false),
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        if (gateActive && url.href.endsWith('/news.html')) {
          startedHosts.push(url.hostname);
          inFlightEntryCount += 1;
          maxObservedConcurrentEntries = Math.max(maxObservedConcurrentEntries, inFlightEntryCount);
          if (startedHosts.length === 1) {
            await new Promise<void>((resolve) => {
              releaseGate = resolve;
            });
          }
          inFlightEntryCount -= 1;
        }
        const body = pagesA[url.href] ?? pagesB[url.href];
        return body ? htmlResponse(body) : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
  });

  try {
    await engine.start();
    await engine.subscribe({
      entryUrl: 'https://site-a.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await engine.whenIdle();
    await engine.subscribe({
      entryUrl: 'https://site-b.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await engine.whenIdle();

    // Enabling polling schedules both at the exact same due timestamp.
    gateActive = true;
    engine.configurePolling({ enabled: true });

    await vi.advanceTimersByTimeAsync(MIN_POLLING_INTERVAL_MS);
    expect(startedHosts).toHaveLength(1);
    expect(maxObservedConcurrentEntries).toBe(1);

    releaseGate?.();
    await engine.whenIdle();

    expect(startedHosts).toHaveLength(2);
    expect(maxObservedConcurrentEntries).toBe(1);
  } finally {
    releaseGate?.();
    await engine.pauseAndShutdown();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});
