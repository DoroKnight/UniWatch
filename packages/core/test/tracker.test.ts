import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  beginSubscription, commitAcquisition, createPageFetcher, openTrackerDatabase, readActiveDigest,
  readAcquisitionSnapshot, readTrackerStatus, refreshTracker, retryTrackerDigest, runInitialScan,
  type DigestModel, type TrackerDatabase,
} from '../src/index.ts';
import { migrate, migrations } from '../src/storage/migrations.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
const anchor = '2026-11-22T06:30:00Z';
const mock: DigestModel = {
  id: 'mock',
  async generate({ items }) {
    return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '请核对原文。' })) };
  },
};

test.each([
  { label: 'the same', variant: undefined, changes: [] },
  { label: 'an updated', variant: 'updated', changes: [{ kind: 'deadline', before: '2026-11-24', after: '2026-11-28' }] },
])('upgrades a v1 snapshot before refreshing $label notice', async ({ variant, changes }) => {
  const replay = await createSyntheticReplayFixture({ variant });
  const filename = join(folder, 'legacy.sqlite');
  const legacy = new Database(filename);
  const url = new URL('/cs/detail/scholarship', replay.entryUrl).href;
  let job;
  try {
    legacy.pragma('foreign_keys = ON');
    migrate(legacy, migrations.slice(0, 1));
    job = beginSubscription(legacy, { entryUrl: replay.entryUrl, scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai' });
    commitAcquisition(legacy, {
      ...job, status: 'acquired', finishedAt: anchor, coverage: {},
      materials: [{ key: url, originalUrl: url, payload: {
        title: '本科生奖学金申请', publishedAt: '2026-11-22', publishedEvidence: 'detail:meta',
        bodyText: '请在申请截止日 2026 年 11 月 24 日前提交材料。',
        contentScope: 'full_body', attachmentUrls: [], sourceChannels: [replay.entryUrl],
      } }],
    });
  } finally {
    legacy.close();
  }
  const upgraded = openTrackerDatabase(filename);
  try {
    expect((await retryTrackerDigest(upgraded, job.subscriptionId, mock)).status).toBe('ready');
    const scan = await refreshTracker(upgraded, {
      subscriptionId: job.subscriptionId, model: mock, scanAnchorUtc: '2026-11-23T06:30:00Z',
      fetcher: createPageFetcher({ network: replay.network, timeoutMs: 250 }),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
    const material = readAcquisitionSnapshot(upgraded, scan.scanRunId)?.materials.find(({ originalUrl }) => originalUrl === url);
    expect(material?.payload).toMatchObject({ publishedAt: '2026-11-22', isNew: false, changes });
  } finally {
    upgraded.close();
  }
});
let folder: string;
let db: TrackerDatabase;

test('retains a successful channel checkpoint when the next fetch fails', async () => {
  const replay = await createSyntheticReplayFixture();
  const job = beginSubscription(db, { entryUrl: replay.entryUrl, scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai' });
  const options = { model: mock, rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 } };
  const original = createPageFetcher({ network: replay.network, timeoutMs: 250 });
  await runInitialScan(db, { ...job, ...options, fetcher: original });
  const fetcher = createPageFetcher({ timeoutMs: 250, network: {
    ...replay.network,
    async transport(request) {
      if (request.url.pathname === '/cs/slow') {
        return { status: 504, headers: {}, body: (async function* () {})() };
      }
      return replay.network.transport!(request);
    },
  } });
  await refreshTracker(db, {
    ...options, subscriptionId: job.subscriptionId, fetcher, scanAnchorUtc: '2026-11-23T06:30:00Z',
  });
  expect(db.prepare(`SELECT last_success_at, last_error_code FROM channel_checkpoints
    WHERE subscription_id = ? AND channel_url = ?`).get(job.subscriptionId, new URL('/cs/slow', replay.entryUrl).href))
    .toEqual({ last_success_at: anchor, last_error_code: 'http_504' });
});

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'tracker-'));
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

test('registers a queryable scan and retries a failed generation from the same replay snapshot', async () => {
  const replay = await createSyntheticReplayFixture();
  const job = beginSubscription(db, {
    entryUrl: replay.entryUrl + '#top', scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai', preference: '奖学金',
  });
  expect(readTrackerStatus(db, job.subscriptionId)).toMatchObject({
    entryUrl: replay.entryUrl, scan: { id: job.scanRunId, status: 'running' }, latestDigest: null,
  });
  expect(replay.requestCount()).toBe(0);

  await runInitialScan(db, {
    ...job, fetcher: createPageFetcher({ network: replay.network, timeoutMs: 250 }),
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    model: { id: 'mock', generate: async () => { throw { status: 429 }; } },
  });
  expect(readTrackerStatus(db, job.subscriptionId)).toMatchObject({
    scan: { id: job.scanRunId, status: 'partial_acquired' },
    latestDigest: { status: 'model_failed', errorCode: 'rate_limited' },
    activeDigestId: null,
  });
  expect(readActiveDigest(db, job.subscriptionId)).toBeUndefined();

  db.close();
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
  replay.reset();
  const retry = await retryTrackerDigest(db, job.subscriptionId, mock);
  expect(retry.status).toBe('ready');
  expect(replay.requestCount()).toBe(0);
  expect(readTrackerStatus(db, job.subscriptionId)).toMatchObject({
    scan: { id: job.scanRunId, status: 'partial_acquired' },
    latestDigest: { status: 'ready' }, activeDigestId: retry.id,
  });
  expect(readActiveDigest(db, job.subscriptionId)?.fullMarkdown).toContain(
    'https://campus.example/cs/detail/scholarship',
  );
});

test('persists a distinct acquisition failure and refuses to retry generation without a snapshot', async () => {
  const job = beginSubscription(db, { entryUrl: 'https://campus.example/cs/', scanAnchorUtc: anchor });
  await runInitialScan(db, {
    ...job, model: mock,
    fetcher: { fetchPage: async () => { throw new Error('Unavailable'); } },
  });
  expect(readTrackerStatus(db, job.subscriptionId)).toMatchObject({
    scan: { id: job.scanRunId, status: 'acquire_failed' }, latestDigest: null, activeDigestId: null,
  });
  await expect(retryTrackerDigest(db, job.subscriptionId, mock)).rejects.toThrow(/completed acquisition/i);
});

test('publishes one deadline revision for a known notice, keeping its identity and publication date', async () => {
  const original = await createSyntheticReplayFixture();
  const updated = await createSyntheticReplayFixture({ variant: 'updated' });
  const job = beginSubscription(db, {
    entryUrl: original.entryUrl, scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai',
  });
  const options = { model: mock, rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 } };
  await runInitialScan(db, {
    ...options, ...job, fetcher: createPageFetcher({ network: original.network, timeoutMs: 250 }),
  });
  const url = new URL('/cs/detail/scholarship', original.entryUrl).href;
  const scholarship = (scanId: string) => readAcquisitionSnapshot(db, scanId, job.subscriptionId)
    ?.materials.find(({ originalUrl }) => originalUrl === url)?.payload;
  const first = scholarship(job.scanRunId);
  expect(first).toMatchObject({ messageId: expect.any(String), publishedAt: '2026-11-22' });

  db.close();
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
  const refresh = (scanAnchorUtc: string) => refreshTracker(db, {
    ...options, subscriptionId: job.subscriptionId, scanAnchorUtc,
    fetcher: createPageFetcher({ network: updated.network, timeoutMs: 250 }),
  });
  const revised = await refresh('2026-11-23T06:30:00Z');
  expect(scholarship(revised.scanRunId)).toMatchObject({
    messageId: first?.messageId, publishedAt: '2026-11-22',
    changes: [{ kind: 'deadline', before: '2026-11-24', after: '2026-11-28' }],
  });
  const digest = readActiveDigest(db, job.subscriptionId);
  expect(digest?.brief).toMatchObject({ newCount: 0, updatedCount: 1 });
  expect(digest?.fullMarkdown).toContain('已更新');
  expect(digest?.fullMarkdown).toContain('2026-11-24 → 2026-11-28');
  expect(updated.requestedPaths.filter((path) => path === '/cs/detail/scholarship')).toHaveLength(1);

  const unchanged = await refresh('2026-11-23T07:30:00Z');
  expect(scholarship(unchanged.scanRunId)).toMatchObject({ messageId: first?.messageId, changes: [] });
  expect(readActiveDigest(db, job.subscriptionId)?.brief).toMatchObject({ newCount: 0, updatedCount: 0 });
});

test('records a cancelled scan without starting an acquisition or publishing an empty digest', async () => {
  const job = beginSubscription(db, { entryUrl: 'https://campus.example/cs/', scanAnchorUtc: anchor });
  const abort = new AbortController();
  abort.abort();
  let requests = 0;
  await runInitialScan(db, {
    ...job, model: mock, signal: abort.signal,
    fetcher: { fetchPage: async () => { requests += 1; throw new Error('Unexpected request'); } },
  });
  expect(requests).toBe(0);
  expect(readTrackerStatus(db, job.subscriptionId)?.scan?.status).toBe('cancelled');
  expect(readActiveDigest(db, job.subscriptionId)).toBeUndefined();
});

test('keeps older notices in the 14-day archive and reports a ten-day reopen gap', async () => {
  const replay = await createSyntheticReplayFixture();
  const job = beginSubscription(db, { entryUrl: replay.entryUrl, scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai' });
  const modelItems = vi.fn(mock.generate);
  const options = {
    fetcher: createPageFetcher({ network: replay.network, timeoutMs: 250 }),
    model: { id: 'mock', generate: modelItems },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  };
  await runInitialScan(db, { ...job, ...options });
  modelItems.mockClear();
  const reopen = await refreshTracker(db, {
    ...options, subscriptionId: job.subscriptionId, trigger: 'reopen_catchup', scanAnchorUtc: '2026-12-02T06:30:00Z',
  });
  const snapshot = readAcquisitionSnapshot(db, reopen.scanRunId);
  expect(snapshot?.window).toEqual({ start: '2026-11-30', end: '2026-12-02' });
  expect(snapshot?.coverage).toMatchObject({ unscannedInterval: { start: '2026-11-23', end: '2026-11-29' } });
  expect(modelItems).not.toHaveBeenCalled();
  const published = readActiveDigest(db, job.subscriptionId);
  expect(published?.brief).toMatchObject({ confirmedCount: 0, newCount: 0, updatedCount: 0 });
  expect(published?.fullMarkdown).toContain('本科生奖学金申请');
  expect(published?.fullMarkdown).toContain('2026-11-23 至 2026-11-29');

  await refreshTracker(db, { ...options, subscriptionId: job.subscriptionId, scanAnchorUtc: '2026-12-06T06:30:00Z' });
  expect(readActiveDigest(db, job.subscriptionId)?.fullMarkdown).not.toContain('本科生奖学金申请');
});

test('rejects a live competing scan and fences an expired owner after recovery', async () => {
  const replay = await createSyntheticReplayFixture();
  const job = beginSubscription(db, { entryUrl: replay.entryUrl, scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai' });
  const original = createPageFetcher({ network: replay.network, timeoutMs: 250 });
  const fetchGate = Promise.withResolvers<void>();
  const fetching = Promise.withResolvers<void>();
  let now = Date.now();
  const clock = () => now;
  const options = { model: mock, rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 }, clock };
  const oldScan = runInitialScan(db, {
    ...job, ...options,
    fetcher: { async fetchPage(request) { fetching.resolve(); await fetchGate.promise; return original.fetchPage(request); } },
  });
  const other = openTrackerDatabase(join(folder, 'tracker.sqlite'));
  try {
    await fetching.promise;
    const refresh = () => refreshTracker(other, {
      ...options, subscriptionId: job.subscriptionId, fetcher: original, scanAnchorUtc: '2026-11-23T06:30:00Z',
    });
    await expect(refresh()).rejects.toThrow(/already running/i);
    now += 30_001;
    const replacement = await refresh();
    fetchGate.resolve();
    await oldScan;
    expect(readAcquisitionSnapshot(other, job.scanRunId)).toBeUndefined();
    expect(readActiveDigest(other, job.subscriptionId)?.scanRunId).toBe(replacement.scanRunId);
  } finally {
    fetchGate.resolve();
    await oldScan;
    other.close();
  }
});
