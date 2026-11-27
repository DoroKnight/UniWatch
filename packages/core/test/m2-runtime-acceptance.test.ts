import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  beginSubscription,
  createHostRateLimiter,
  createPageFetcher,
  createParseWorkerPool,
  openTrackerDatabase,
  readAcquisitionSnapshot,
  readActiveDigest,
  readTrackerStatus,
  recoverPendingGeneration,
  refreshTracker,
  runInitialScan,
  type DigestModel,
  type DigestUpdatedEvent,
  type FetchTransport,
  type TrackerDatabase,
} from '../src/index.ts';
import { startGenerationAttempt } from '../src/storage/generation-attempts.ts';
import { claimScan, recoverStalledScan, renewScan } from '../src/storage/scan-lease.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));

let folder: string;
let db: TrackerDatabase;

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'm2-rt-'));
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

async function* chunk(html: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(html, 'utf8');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeFetcher(
  pages: Map<string, { body: string; delayMs?: number }>,
  opts?: { onStart?: (url: URL) => void; onEnd?: (url: URL) => void; timeoutMs?: number },
) {
  const transport: FetchTransport = async ({ url, signal }) => {
    opts?.onStart?.(url);
    try {
      const entry = pages.get(url.pathname + url.search) ?? pages.get(url.pathname);
      if (!entry) return { status: 404, headers: {} };
      if (entry.delayMs && entry.delayMs > 0) {
        await sleep(entry.delayMs, signal);
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: chunk(entry.body),
      };
    } finally {
      opts?.onEnd?.(url);
    }
  };
  return createPageFetcher({
    timeoutMs: opts?.timeoutMs ?? 500,
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });
}

test('applies local-calendar-day read decay, invalidates multi-item summary groups, preserves static export, and emits no digest.updated on expiry', async () => {
  const pages = new Map<string, { body: string }>([
    ['/', {
      body: `<!doctype html><html><body><main><ul>
        <li><a href="/a">秋季奖学金评审</a><time>2026-11-22</time></li>
        <li><a href="/b">助研岗位申报</a><time>2026-11-20</time></li>
      </ul></main></body></html>`,
    }],
    ['/a', { body: '<article><h1>秋季奖学金评审</h1><p>发布日期：2026-11-22</p><p>内容 A。</p></article>' }],
    ['/b', { body: '<article><h1>助研岗位申报</h1><p>发布日期：2026-11-20</p><p>内容 B。</p></article>' }],
  ]);

  const events: DigestUpdatedEvent[] = [];
  let activeIdDuringCallback: string | null | undefined;
  const model: DigestModel = {
    id: 'group-mock',
    async generate({ items }) {
      return {
        items: items.map(({ id }) => ({ id, decision: 'included', summary: `摘要 ${id}。` })),
        groups: [
          {
            title: '资助与奖学金汇总',
            summary: '本周共有两项学生资助申报通知。',
            itemIds: items.map(({ id }) => id),
          },
        ],
      };
    },
  };

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  await runInitialScan(db, {
    ...job,
    fetcher: makeFetcher(pages),
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    onDigestUpdated: (event) => {
      events.push(event);
      // Verify active_digest_id is ALREADY committed in SQLite when digest.updated fires!
      activeIdDuringCallback = readTrackerStatus(db, job.subscriptionId)?.activeDigestId;
    },
  });

  expect(events).toHaveLength(1);
  expect(events[0].type).toBe('digest.updated');
  expect(activeIdDuringCallback).toBe(events[0].digestId);

  // Static persisted digest contains both items and the multi-item summary group.
  const staticBefore = readActiveDigest(db, job.subscriptionId)!;
  expect(staticBefore.brief).toMatchObject({ confirmedCount: 2 });
  expect(staticBefore.fullMarkdown).toContain('资助与奖学金汇总');

  // Read on 2026-11-27 (Asia/Shanghai expanded window [2026-11-21, 2026-11-27]):
  // Notice B (2026-11-20) leaves the 7-day expanded window -> moves to 8-14 day archive!
  // Multi-item summary group referencing [M1, M2] MUST be invalidated and dropped!
  const decayedDay7 = readActiveDigest(db, job.subscriptionId, { asOfUtc: '2026-11-27T06:00:00Z' })!;
  expect(decayedDay7.brief).toMatchObject({ confirmedCount: 1 });
  expect(decayedDay7.fullMarkdown).toContain('秋季奖学金评审');
  expect(decayedDay7.fullMarkdown).toContain('## 近第 8 至 14 天公告');
  expect(decayedDay7.fullMarkdown).toContain('助研岗位申报');
  expect(decayedDay7.fullMarkdown).not.toContain('资助与奖学金汇总');

  // Read on 2026-12-06 (>14 days after 2026-11-22): both notices expire completely.
  const decayedDay15 = readActiveDigest(db, job.subscriptionId, { asOfUtc: '2026-12-06T06:00:00Z' })!;
  expect(decayedDay15.brief).toMatchObject({ confirmedCount: 0 });
  expect(decayedDay15.fullMarkdown).not.toContain('秋季奖学金评审');
  expect(decayedDay15.fullMarkdown).not.toContain('助研岗位申报');

  // Static Markdown persisted in DB is untouched, and natural expiry NEVER emits digest.updated!
  const staticAfter = readActiveDigest(db, job.subscriptionId)!;
  expect(staticAfter.fullMarkdown).toBe(staticBefore.fullMarkdown);
  expect(events).toHaveLength(1);
});

test('enforces distinct local-calendar-day midnight and month boundaries across Asia/Shanghai and America/Los_Angeles', async () => {
  const pages = new Map<string, { body: string }>([
    ['/', { body: '<!doctype html><html><body><main><ul><li><a href="/n">月末通知</a><time>2026-11-24</time></li></ul></main></body></html>' }],
    ['/n', { body: '<article><h1>月末通知</h1><p>发布日期：2026-11-24</p><p>内容。</p></article>' }],
  ]);
  const model: DigestModel = {
    id: 'tz-mock',
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '月末通知。' })) };
    },
  };

  const shJob = beginSubscription(db, {
    entryUrl: 'https://shanghai.example/',
    scanAnchorUtc: '2026-11-25T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  const laJob = beginSubscription(db, {
    entryUrl: 'https://la.example/',
    scanAnchorUtc: '2026-11-25T06:00:00Z',
    siteTimezone: 'America/Los_Angeles',
  });
  await runInitialScan(db, { ...shJob, fetcher: makeFetcher(pages), model, rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 } });
  await runInitialScan(db, { ...laJob, fetcher: makeFetcher(pages), model, rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 } });

  // At 2026-11-30T17:00:00Z:
  // - Asia/Shanghai (UTC+8) is 2026-12-01 01:00 -> 7-day expanded window is [2026-11-25, 2026-12-01] -> 2026-11-24 has decayed to archive!
  // - America/Los_Angeles (UTC-8) is 2026-11-30 09:00 -> 7-day expanded window is [2026-11-24, 2026-11-30] -> 2026-11-24 is STILL expanded!
  const shAtBoundary = readActiveDigest(db, shJob.subscriptionId, { asOfUtc: '2026-11-30T17:00:00Z' })!;
  const laAtBoundary = readActiveDigest(db, laJob.subscriptionId, { asOfUtc: '2026-11-30T17:00:00Z' })!;
  expect(shAtBoundary.brief).toMatchObject({ confirmedCount: 0 });
  expect(shAtBoundary.fullMarkdown).toContain('## 近第 8 至 14 天公告');
  expect(laAtBoundary.brief).toMatchObject({ confirmedCount: 1 });
  expect(laAtBoundary.fullMarkdown).not.toContain('## 近第 8 至 14 天公告');

  // At 2026-12-01T09:00:00Z: Los Angeles crosses midnight to 2026-12-01 01:00 -> now decays to archive too!
  const laAfterMidnight = readActiveDigest(db, laJob.subscriptionId, { asOfUtc: '2026-12-01T09:00:00Z' })!;
  expect(laAfterMidnight.brief).toMatchObject({ confirmedCount: 0 });
  expect(laAfterMidnight.fullMarkdown).toContain('## 近第 8 至 14 天公告');
});

test('recovers an interrupted generation_attempts row without re-fetching webpages and emits digest.updated only post-commit', async () => {
  const pages = new Map<string, { body: string }>([
    ['/', { body: '<!doctype html><html><body><main><ul><li><a href="/n">招生简章</a><time>2026-11-22</time></li></ul></main></body></html>' }],
    ['/n', { body: '<article><h1>招生简章</h1><p>发布日期：2026-11-22</p><p>内容。</p></article>' }],
  ]);

  let fetchCount = 0;
  const fetcher = makeFetcher(pages, { onStart: () => { fetchCount += 1; } });
  const events: DigestUpdatedEvent[] = [];

  let now = Date.parse('2026-11-22T06:00:00Z');
  const clock = () => now;

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });

  // First run fails with 429: digest.updated MUST NOT be emitted.
  await runInitialScan(db, {
    ...job,
    fetcher,
    clock,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    model: { id: 'fail-429', generate: async () => { throw { status: 429 }; } },
    onDigestUpdated: (event) => events.push(event),
  });
  expect(events).toHaveLength(0);
  expect(readActiveDigest(db, job.subscriptionId)).toBeUndefined();

  // Also simulate a process crash leaving a stale 'running' generation_attempts row.
  const status = readTrackerStatus(db, job.subscriptionId)!;
  startGenerationAttempt(db, {
    subscriptionId: job.subscriptionId,
    scanRunId: job.scanRunId,
    preferenceVersionId: status.preferenceVersionId,
  }, now);

  // Before lease expires: recovery sees active live attempt and returns undefined.
  expect(await recoverPendingGeneration(db, job.subscriptionId, {
    id: 'recover-mock',
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '已恢复。' })) };
    },
  }, { clock, onDigestUpdated: (event) => events.push(event) })).toBeUndefined();

  // Advance clock past 30s lease expiry: recovery marks stale attempt interrupted and completes with 0 fetches!
  fetchCount = 0;
  now += 31_000;
  const recovered = await recoverPendingGeneration(db, job.subscriptionId, {
    id: 'recover-mock',
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '已恢复。' })) };
    },
  }, { clock, onDigestUpdated: (event) => events.push(event) });

  expect(recovered?.status).toBe('ready');
  expect(fetchCount).toBe(0);
  expect(events).toHaveLength(1);
  expect(readActiveDigest(db, job.subscriptionId)?.id).toBe(recovered?.id);

  const attemptStatuses = db.prepare(`SELECT status FROM generation_attempts WHERE subscription_id = ? ORDER BY rowid`)
    .all(job.subscriptionId) as Array<{ status: string }>;
  expect(attemptStatuses.map((r) => r.status)).toEqual(['failed', 'interrupted', 'completed']);
});

test('shares host rate limits across concurrent scans and applies CPU worker pool backpressure without throwing', async () => {
  const pages = new Map<string, { body: string; delayMs?: number }>([
    ['/site1/', {
      delayMs: 30,
      body: '<!doctype html><html><body><main><ul><li><a href="/site1/d1">通知一</a><time>2026-11-22</time></li><li><a href="/site1/d2">通知二</a><time>2026-11-22</time></li></ul></main></body></html>',
    }],
    ['/site1/d1', { delayMs: 30, body: '<article><h1>通知一</h1><p>发布日期：2026-11-22</p><p>内容1。</p></article>' }],
    ['/site1/d2', { delayMs: 30, body: '<article><h1>通知二</h1><p>发布日期：2026-11-22</p><p>内容2。</p></article>' }],
    ['/site2/', {
      delayMs: 30,
      body: '<!doctype html><html><body><main><ul><li><a href="/site2/d1">通知三</a><time>2026-11-22</time></li><li><a href="/site2/d2">通知四</a><time>2026-11-22</time></li></ul></main></body></html>',
    }],
    ['/site2/d1', { delayMs: 30, body: '<article><h1>通知三</h1><p>发布日期：2026-11-22</p><p>内容3。</p></article>' }],
    ['/site2/d2', { delayMs: 30, body: '<article><h1>通知四</h1><p>发布日期：2026-11-22</p><p>内容4。</p></article>' }],
  ]);

  let inFlight = 0;
  let maxObservedInFlight = 0;
  const fetcher = makeFetcher(pages, {
    onStart: () => {
      inFlight += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
    },
    onEnd: () => {
      inFlight -= 1;
    },
  });
  const sharedLimiter = createHostRateLimiter();
  const tinyPool = createParseWorkerPool({
    maxWorkers: 1,
    maxQueuedTasks: 0,
    workerUrl: new URL('../src/parse/parse-worker.ts', import.meta.url),
  });
  const model: DigestModel = {
    id: 'mock',
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '正常。' })) };
    },
  };

  try {
    const job1 = beginSubscription(db, { entryUrl: 'https://shared.example/site1/', scanAnchorUtc: '2026-11-22T06:00:00Z', siteTimezone: 'Asia/Shanghai' });
    const job2 = beginSubscription(db, { entryUrl: 'https://shared.example/site2/', scanAnchorUtc: '2026-11-22T06:00:00Z', siteTimezone: 'Asia/Shanghai' });
    await Promise.all([
      runInitialScan(db, {
        ...job1, fetcher, model, hostRateLimiter: sharedLimiter, parsePool: tinyPool,
        rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 },
      }),
      runInitialScan(db, {
        ...job2, fetcher, model, hostRateLimiter: sharedLimiter, parsePool: tinyPool,
        rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 },
      }),
    ]);

    expect(maxObservedInFlight).toBe(1);
    expect(readActiveDigest(db, job1.subscriptionId)?.brief).toMatchObject({ confirmedCount: 2 });
    expect(readActiveDigest(db, job2.subscriptionId)?.brief).toMatchObject({ confirmedCount: 2 });
  } finally {
    await tinyPool.close();
  }
}, 20_000);

test('handles 10 concurrent sites (2 slow 8s pages, 1 timeout 15s channel, 1 20-page channel) with real worker pool and event-loop P99 <= 50ms', async () => {
  const sharedLimiter = createHostRateLimiter();
  const pool = createParseWorkerPool({
    maxWorkers: 2,
    maxQueuedTasks: 16,
    workerUrl: new URL('../src/parse/parse-worker.ts', import.meta.url),
  });
  const model: DigestModel = {
    id: 'stress-mock',
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '并发压测摘要。' })) };
    },
  };

  const sitePages = new Map<string, Map<string, { body: string; delayMs?: number }>>();
  const jobs: Array<{ host: string; subscriptionId: string; scanRunId: string; timeoutMs: number }> = [];

  for (let i = 1; i <= 10; i += 1) {
    const host = `site-${i}.example`;
    const pages = new Map<string, { body: string; delayMs?: number }>();
    let timeoutMs = 10_000;

    if (i <= 2) {
      // 2 sites with an 8-second slow page!
      pages.set('/', {
        body: `<!doctype html><html><body><nav><a href="/ch">学院通知</a></nav><main></main></body></html>`,
      });
      pages.set('/ch', {
        delayMs: 8_000,
        body: `<!doctype html><html><body><main><ul><li><a href="/d1">慢页通知 ${i}</a><time>2026-11-22</time></li></ul></main></body></html>`,
      });
      pages.set('/d1', {
        body: `<article><h1>慢页通知 ${i}</h1><p>发布日期：2026-11-22</p><p>内容 ${i}。</p></article>`,
      });
    } else if (i === 3) {
      // 1 site with a 15-second timeout channel (exceeds per-request timeout 1200ms) + 1 healthy sibling channel.
      timeoutMs = 1_200;
      pages.set('/', {
        body: `<!doctype html><html><body><nav><a href="/hang">超时栏目</a><a href="/ok">正常栏目</a></nav><main></main></body></html>`,
      });
      pages.set('/hang', {
        delayMs: 15_000,
        body: '<!doctype html><html><body></body></html>',
      });
      pages.set('/ok', {
        body: `<!doctype html><html><body><main><ul><li><a href="/d-ok">正常公告</a><time>2026-11-22</time></li></ul></main></body></html>`,
      });
      pages.set('/d-ok', {
        body: `<article><h1>正常公告</h1><p>发布日期：2026-11-22</p><p>在超时栏目之外仍正常收录。</p></article>`,
      });
    } else if (i === 4) {
      // 1 site with a 20-page paginated channel!
      pages.set('/', {
        body: `<!doctype html><html><body><nav><a href="/p/1">二十页栏目</a></nav><main></main></body></html>`,
      });
      for (let p = 1; p <= 20; p += 1) {
        const nextLink = p < 20 ? `<a rel="next" href="/p/${p + 1}">下一页</a>` : '';
        pages.set(`/p/${p}`, {
          body: `<!doctype html><html><body><main><ul><li><a href="/item-${p}">分页公告 ${p}</a><time>2026-11-22</time></li></ul>${nextLink}</main></body></html>`,
        });
        pages.set(`/item-${p}`, {
          body: `<article><h1>分页公告 ${p}</h1><p>发布日期：2026-11-22</p><p>第 ${p} 页正文。</p></article>`,
        });
      }
    } else {
      // 6 normal sites with multiple items and heavier HTML payload to exercise Worker Thread parsing.
      const pad = '<div>' + '高校官网背景介绍与栏目导航说明。'.repeat(20) + '</div>';
      pages.set('/', {
        body: `<!doctype html><html><body><main>${pad}<ul>
          <li><a href="/d1">常规通知 ${i}-1</a><time>2026-11-22</time></li>
          <li><a href="/d2">常规通知 ${i}-2</a><time>2026-11-21</time></li>
        </ul></main></body></html>`,
      });
      pages.set('/d1', {
        body: `<article><h1>常规通知 ${i}-1</h1><p>发布日期：2026-11-22</p>${pad}<p>截止日期：2026-11-28。</p></article>`,
      });
      pages.set('/d2', {
        body: `<article><h1>常规通知 ${i}-2</h1><p>发布日期：2026-11-21</p>${pad}<p>常规正文。</p></article>`,
      });
    }

    sitePages.set(host, pages);
    const job = beginSubscription(db, {
      entryUrl: `https://${host}/`,
      scanAnchorUtc: '2026-11-22T06:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    });
    jobs.push({ host, ...job, timeoutMs });
  }

  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  try {
    await Promise.all(
      jobs.map((job) =>
        runInitialScan(db, {
          subscriptionId: job.subscriptionId,
          scanRunId: job.scanRunId,
          fetcher: makeFetcher(sitePages.get(job.host)!, { timeoutMs: job.timeoutMs }),
          model,
          hostRateLimiter: sharedLimiter,
          parsePool: pool,
          rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
          requestTimeoutMs: job.timeoutMs,
        }),
      ),
    );
  } finally {
    histogram.disable();
    await pool.close();
  }

  const p99Ms = histogram.percentile(99) / 1e6;
  // Report P99 in stdout for verification evidence.
  console.log(`[M2 10-site stress] Event loop delay P99 = ${p99Ms.toFixed(2)} ms (max = ${(histogram.max / 1e6).toFixed(2)} ms)`);
  expect(p99Ms).toBeLessThanOrEqual(50);

  // Verify every single site produced an active digest:
  // - Sites 1..2 (8s slow pages): 1 notice each
  // - Site 3 (15s timeout channel + ok channel): partial_acquired, 1 notice, failed channel recorded
  // - Site 4 (20-page channel): truncated by max_pagination_depth, 6 notices (p/1..p/6)
  // - Sites 5..10: 2 notices each
  for (let idx = 0; idx < jobs.length; idx += 1) {
    const job = jobs[idx];
    const digest = readActiveDigest(db, job.subscriptionId);
    expect(digest).toBeDefined();
    if (idx < 2) {
      expect(digest?.brief).toMatchObject({ confirmedCount: 1 });
    } else if (idx === 2) {
      const snap = readAcquisitionSnapshot(db, job.scanRunId);
      expect(snap?.status).toBe('partial_acquired');
      expect(snap?.coverage.failedChannels).toEqual([
        expect.objectContaining({ url: 'https://site-3.example/hang', reason: 'timeout' }),
      ]);
      expect(digest?.brief).toMatchObject({ confirmedCount: 1 });
    } else if (idx === 3) {
      const snap = readAcquisitionSnapshot(db, job.scanRunId);
      expect(snap?.coverage.truncatedByBudget).toBe(true);
      expect(snap?.coverage.budgetReasons).toContain('max_pagination_depth');
      expect(digest?.brief).toMatchObject({ confirmedCount: 6 });
    } else {
      expect(digest?.brief).toMatchObject({ confirmedCount: 2 });
    }
  }
}, 30_000);

test('makes repeated stalled-scan recovery idempotent, fences old lease renewals, and records skippedTasks when scan duration expires under worker backpressure', async () => {
  // 1) Duplicate recoverStalledScan and renew-vs-prune race across two SQLite connections
  const job = beginSubscription(db, {
    entryUrl: 'https://race.example/',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  let now = Date.parse('2026-11-22T06:00:00Z');
  const owner = claimScan(db, job, now);
  expect(renewScan(db, job, owner, now + 10_000)).toBe(true);
  const other = openTrackerDatabase(join(folder, 'tracker.sqlite'));
  try {
    // Before lease expiry: recovery fails.
    expect(recoverStalledScan(other, job, now + 39_000)).toBe(false);
    // Past lease expiry (last renew was now+10_000 -> expires at now+40_000): first recovery succeeds, duplicate recovery returns false.
    expect(recoverStalledScan(other, job, now + 40_000)).toBe(true);
    expect(recoverStalledScan(other, job, now + 40_000)).toBe(false);
    // Old owner can no longer renew after prune.
    expect(renewScan(db, job, owner, now + 40_001)).toBe(false);
    expect(readTrackerStatus(other, job.subscriptionId)?.scan?.status).toBe('cancelled');
  } finally {
    other.close();
  }

  // 2) Full worker pool backpressure + maxScanDurationMs expiry records remaining tasks in skippedTasks
  const slowWorker = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', ({ id, kind, input }) => {
      if (kind === 'list') {
        parentPort.postMessage({
          id,
          value: {
            finalUrl: input.finalUrl,
            navigationLinks: [],
            channelLinks: [],
            items: [
              { title: '慢解析一', url: 'https://bp.example/d1', publishedAt: '2026-11-22', publishedEvidence: 'list:time', isPinned: false },
              { title: '慢解析二', url: 'https://bp.example/d2', publishedAt: '2026-11-22', publishedEvidence: 'list:time', isPinned: false },
              { title: '慢解析三', url: 'https://bp.example/d3', publishedAt: '2026-11-22', publishedEvidence: 'list:time', isPinned: false },
            ],
          },
        });
        return;
      }
      // Occupy the single worker slot longer than maxScanDurationMs.
      setTimeout(() => {
        parentPort.postMessage({
          id,
          value: { title: '详情', bodyText: '正文', attachmentUrls: [], dateEvidence: [] },
        });
      }, 400);
    });
  `));
  const bpPool = createParseWorkerPool({ maxWorkers: 1, maxQueuedTasks: 0, workerUrl: slowWorker });
  const pages = new Map<string, { body: string }>([
    ['/', { body: '<html><body></body></html>' }],
    ['/d1', { body: '<html><body>d1</body></html>' }],
    ['/d2', { body: '<html><body>d2</body></html>' }],
    ['/d3', { body: '<html><body>d3</body></html>' }],
  ]);
  const model: DigestModel = {
    id: 'bp-mock',
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '背压测试。' })) };
    },
  };
  try {
    const bpJob = beginSubscription(db, {
      entryUrl: 'https://bp.example/',
      scanAnchorUtc: '2026-11-22T06:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    });
    await runInitialScan(db, {
      ...bpJob,
      fetcher: makeFetcher(pages),
      model,
      parsePool: bpPool,
      budget: { maxScanDurationMs: 250 },
      rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
    });
    const snap = readAcquisitionSnapshot(db, bpJob.scanRunId);
    expect(snap?.status).toBe('partial_acquired');
    expect(snap?.coverage.truncatedByBudget).toBe(true);
    expect(snap?.coverage.budgetReasons).toContain('max_scan_duration');
    expect(Array.isArray(snap?.coverage.skippedTasks) && snap.coverage.skippedTasks.length).toBeGreaterThan(0);
  } finally {
    await bpPool.close();
  }
});
