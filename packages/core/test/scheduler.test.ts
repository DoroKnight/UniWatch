import { expect, test } from 'vitest';
import { createPageFetcher, type FetchTransport } from '../src/acquire/fetcher.ts';
import {
  runAcquisitionSchedule,
  type DiscoveredLinks,
  type ScheduledTask,
} from '../src/acquire/scheduler.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

async function* chunkOf(text: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(text, 'utf8');
}

function extractSyntheticLinks(task: ScheduledTask, html: string): DiscoveredLinks {
  const navMatch = /<nav>([\s\S]*?)<\/nav>/i.exec(html);
  const navigationLinks: string[] = [];
  const channelLinks: Array<{ url: string; label?: string }> = [];

  if (navMatch) {
    for (const match of navMatch[1].matchAll(/<a\s+href="([^"]+)">([^<]*)<\/a>/gi)) {
      navigationLinks.push(match[1]);
      channelLinks.push({ url: match[1], label: match[2].trim() });
    }
  }

  const nextMatch = /<a\s+rel="next"\s+href="([^"]+)">/i.exec(html);
  const mainMatch = /<main>([\s\S]*?)<\/main>/i.exec(html);
  const detailLinks: Array<{ url: string; title?: string }> = [];
  if (mainMatch) {
    for (const match of mainMatch[1].matchAll(/<li>[\s\S]*?<a\s+href="([^"]+)">([^<]*)<\/a>[\s\S]*?<\/li>/gi)) {
      detailLinks.push({ url: match[1], title: match[2].trim() });
    }
  }

  if (task.kind === 'detail' || task.kind === 'external_detail') {
    return {};
  }

  return {
    ...(task.kind === 'entry' ? { navigationLinks } : {}),
    channelLinks,
    ...(nextMatch ? { nextPageUrl: nextMatch[1] } : {}),
    detailLinks,
  };
}

test('runs synthetic site acquisition: excludes sibling path, deduplicates details, and isolates hanging/504 channels', async () => {
  const replay = await createSyntheticReplayFixture();
  const fetcher = createPageFetcher({
    timeoutMs: 120,
    network: replay.network,
  });

  const visited: Array<{ kind: ScheduledTask['kind']; url: string }> = [];
  const startedAt = performance.now();

  const result = await runAcquisitionSchedule({
    entryUrl: replay.entryUrl,
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    onPage: (task, page) => {
      visited.push({ kind: task.kind, url: page.finalUrl });
      return page.status === 'ok' ? extractSyntheticLinks(task, page.body) : {};
    },
  });

  const elapsedMs = performance.now() - startedAt;

  expect(result.status).toBe('partial_acquired');
  expect(result.scope.kind).toBe('path_prefix');
  expect(result.scope.pathPrefix).toBe('/cs/');

  // Sibling path /engineering/ must never be fetched and must appear in out-of-scope records.
  expect(replay.requestedPaths).not.toContain('/engineering/');
  expect(result.coverage.outOfScopeLinks).toContain('https://campus.example/engineering/');

  // Cross-channel duplicate (/cs/detail/scholarship from /cs/ and /cs/slow) is requested only once.
  expect(replay.requestedPaths.filter((p) => p === '/cs/detail/scholarship')).toHaveLength(1);
  expect(result.detailSourceChannels.get('https://campus.example/cs/detail/scholarship')).toEqual([
    'https://campus.example/cs/',
    'https://campus.example/cs/slow',
  ]);

  // All reachable synthetic pages were fetched despite /cs/hang timing out and /cs/gateway-timeout returning 504.
  const fetchedUrls = visited.map((entry) => entry.url);
  expect(fetchedUrls).toEqual(expect.arrayContaining([
    'https://campus.example/cs/',
    'https://campus.example/cs/slow',
    'https://campus.example/cs/news?page=2',
    'https://campus.example/cs/detail/pinned',
    'https://campus.example/cs/detail/scholarship',
    'https://campus.example/cs/detail/lecture',
    'https://campus.example/cs/detail/summer',
  ]));

  // Hanging channel did not serialize or stall the rest of the site beyond its own timeout window.
  expect(elapsedMs).toBeLessThan(1_000);

  expect(result.coverage.failedChannels).toEqual(expect.arrayContaining([
    expect.objectContaining({ url: 'https://campus.example/cs/gateway-timeout', reason: 'http_504' }),
    expect.objectContaining({ url: 'https://campus.example/cs/hang', reason: 'timeout' }),
  ]));
  expect(result.coverage.truncatedByBudget).toBe(false);
});

test('enforces per-host concurrency and minimum start interval while keeping non-hanging tasks moving', async () => {
  let inFlight = 0;
  let maxObservedInFlight = 0;
  const startTimes: number[] = [];
  let finishedNonHangBeforeHangTimeout = false;
  let hangTimedOut = false;

  const transport: FetchTransport = ({ url, signal }) => new Promise((resolve, reject) => {
    inFlight += 1;
    maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
    startTimes.push(performance.now());

    if (url.pathname === '/hang') {
      signal.addEventListener('abort', () => {
        inFlight -= 1;
        hangTimedOut = true;
        reject(signal.reason ?? new DOMException('Timeout', 'TimeoutError'));
      }, { once: true });
      return;
    }

    setTimeout(() => {
      inFlight -= 1;
      if (url.pathname === '/fast-b' && !hangTimedOut) {
        finishedNonHangBeforeHangTimeout = true;
      }
      resolve({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: chunkOf(`<p>${url.pathname}</p>`),
      });
    }, 10);
  });

  const fetcher = createPageFetcher({
    timeoutMs: 180,
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  const result = await runAcquisitionSchedule({
    entryUrl: 'https://univ.example/',
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 25 },
    onPage: (task) => {
      if (task.kind === 'entry') {
        return {
          channelLinks: [
            { url: '/hang', label: '挂起栏目' },
            { url: '/fast-a', label: '栏目A' },
            { url: '/fast-b', label: '栏目B' },
          ],
        };
      }
      return {};
    },
  });

  expect(result.status).toBe('partial_acquired');
  expect(maxObservedInFlight).toBeLessThanOrEqual(2);
  expect(finishedNonHangBeforeHangTimeout).toBe(true);

  // Consecutive request starts on the same host are spaced by at least ~minIntervalMsPerHost (allow small timer jitter).
  for (let i = 1; i < startTimes.length; i += 1) {
    expect(startTimes[i] - startTimes[i - 1]).toBeGreaterThanOrEqual(18);
  }
});

test('stops cleanly at hard list, detail, pagination depth, and duration budgets with observable coverage gaps', async () => {
  const requested: string[] = [];
  const transport: FetchTransport = async ({ url }) => {
    requested.push(url.pathname + url.search);
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: chunkOf('<html></html>'),
    };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  // 1. maxListPages and maxDetailPages budgets (breadth-first channels before pagination)
  const budgeted = await runAcquisitionSchedule({
    entryUrl: 'https://univ.example/',
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 },
    budget: {
      maxListPages: 2, // entry + 1 channel
      maxDetailPages: 2,
      maxPaginationDepthPerChannel: 5,
      maxScanDurationMs: 10_000,
    },
    onPage: (task, page) => {
      const path = new URL(page.finalUrl).pathname;
      if (task.kind === 'entry') {
        return {
          channelLinks: [
            { url: '/ch1', label: '栏目一' },
            { url: '/ch2', label: '栏目二' },
          ],
          detailLinks: [
            { url: '/d1' },
            { url: '/d2' },
            { url: '/d3' },
          ],
        };
      }
      if (path === '/ch1') {
        return { nextPageUrl: '/ch1?page=2' };
      }
      if (path === '/ch1' && page.finalUrl.includes('page=2')) {
        return { nextPageUrl: '/ch1?page=3' };
      }
      return {};
    },
  });

  expect(budgeted.status).toBe('partial_acquired');
  expect(budgeted.coverage.truncatedByBudget).toBe(true);
  expect(budgeted.coverage.budgetReasons).toEqual(expect.arrayContaining([
    'max_list_pages',
    'max_detail_pages',
  ]));
  expect(budgeted.coverage.skippedTasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ url: 'https://univ.example/ch2', kind: 'channel', reason: 'max_list_pages' }),
    expect.objectContaining({ url: 'https://univ.example/d3', kind: 'detail', reason: 'max_detail_pages' }),
  ]));

  // 2. Pagination depth cap specifically
  requested.length = 0;
  const deepPagination = await runAcquisitionSchedule({
    entryUrl: 'https://univ.example/',
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 },
    budget: {
      maxListPages: 10,
      maxDetailPages: 10,
      maxPaginationDepthPerChannel: 2,
      maxScanDurationMs: 10_000,
    },
    onPage: (_task, page) => {
      const url = new URL(page.finalUrl);
      const currentPage = Number(url.searchParams.get('page') ?? '1');
      if (currentPage < 5) return { nextPageUrl: `/?page=${currentPage + 1}` };
      return {};
    },
  });

  expect(requested).toEqual(['/', '/?page=2', '/?page=3']);
  expect(deepPagination.coverage.truncatedByBudget).toBe(true);
  expect(deepPagination.coverage.budgetReasons).toContain('max_pagination_depth');
  expect(deepPagination.coverage.skippedTasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ url: 'https://univ.example/?page=4', kind: 'pagination', reason: 'max_pagination_depth' }),
  ]));

  // 3. Overall scan duration budget
  const slowTransport: FetchTransport = ({ signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: chunkOf('<p>slow</p>'),
      });
    }, 30);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
  const slowFetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: slowTransport,
    },
  });

  const timedOutScan = await runAcquisitionSchedule({
    entryUrl: 'https://univ.example/',
    fetcher: slowFetcher,
    rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 },
    budget: { maxScanDurationMs: 50 },
    onPage: (task) => (task.kind === 'entry'
      ? { channelLinks: [{ url: '/a' }, { url: '/b' }, { url: '/c' }] }
      : {}),
  });

  expect(timedOutScan.status).toBe('partial_acquired');
  expect(timedOutScan.coverage.truncatedByBudget).toBe(true);
  expect(timedOutScan.coverage.budgetReasons).toContain('max_scan_duration');
  expect(timedOutScan.coverage.skippedTasks.length).toBeGreaterThan(0);
});

test('allows single-hop D1 external details without generating discovery tasks and records out-of-scope linked sites', async () => {
  const requested: string[] = [];
  const transport: FetchTransport = async ({ url }) => {
    requested.push(url.href);
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: chunkOf('<p>ok</p>'),
    };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  const result = await runAcquisitionSchedule({
    entryUrl: 'https://cs.univ.example/',
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    onPage: (task) => {
      if (task.kind === 'entry') {
        return {
          channelLinks: [
            { url: 'https://bkjw.cs.univ.example/', label: '本科教务子站' },
          ],
          detailLinks: [
            { url: 'https://jwc.univ.example/info/123.htm', title: '校级教务通知' },
          ],
        };
      }
      // Even if a parser returns links from a D1 external detail page, the scheduler must ignore them.
      if (task.kind === 'external_detail') {
        return {
          channelLinks: [{ url: 'https://jwc.univ.example/tzgg/' }],
          nextPageUrl: 'https://jwc.univ.example/info/124.htm',
          detailLinks: [
            { url: 'https://jwc.univ.example/info/125.htm' },
            { url: 'https://cs.univ.example/detail/sneaky' },
          ],
        };
      }
      return {};
    },
  });

  expect(result.status).toBe('acquired');
  expect(requested).toEqual([
    'https://cs.univ.example/',
    'https://jwc.univ.example/info/123.htm',
  ]);
  expect(result.coverage.outOfScopeLinkedSites).toEqual(['https://bkjw.cs.univ.example/']);
});

test('returns acquire_failed when entry page fails and cancelled when external signal aborts', async () => {
  const replay = await createSyntheticReplayFixture();
  const fetcher = createPageFetcher({
    timeoutMs: 80,
    network: replay.network,
  });

  const failed = await runAcquisitionSchedule({
    entryUrl: 'https://campus.example/cs/gateway-timeout',
    fetcher,
    onPage: () => ({}),
  });
  expect(failed.status).toBe('acquire_failed');
  expect(failed.coverage.failedChannels).toEqual([
    expect.objectContaining({ url: 'https://campus.example/cs/gateway-timeout', reason: 'http_504' }),
  ]);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const cancelled = await runAcquisitionSchedule({
    entryUrl: 'https://campus.example/cs/hang',
    fetcher,
    signal: controller.signal,
    onPage: () => ({}),
  });
  expect(cancelled.status).toBe('cancelled');
});

test('does not narrow to channel path prefix in scheduler when entry detailLinks live outside that prefix', async () => {
  const fetcher = createPageFetcher({
    timeoutMs: 120,
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async ({ url }) => {
        if (url.pathname === '/wzsy/zyxw.htm') {
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: chunkOf('<nav><a href="/wzsy/zxdt.htm">最新</a><a href="/wzsy/zhxw.htm">综合</a><a href="/wzsy/xsky.htm">学术</a></nav><main><ul><li><a href="/info/1476/836427.htm">校内新闻</a></li></ul></main>'),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: chunkOf('<p>ok</p>'),
        };
      },
    },
  });

  const visited: string[] = [];
  const res = await runAcquisitionSchedule({
    entryUrl: 'https://news.example.edu.cn/wzsy/zyxw.htm',
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    onPage: (task, page) => {
      visited.push(page.finalUrl);
      return page.status === 'ok' ? extractSyntheticLinks(task, page.body) : {};
    },
  });

  expect(res.status).toBe('acquired');
  expect(res.scope.kind).toBe('same_origin');
  expect(visited).toContain('https://news.example.edu.cn/info/1476/836427.htm');
});

test('prioritizes entry pagination before discovered channel links so nav links cannot starve entry pages under maxListPages', async () => {
  const requested: string[] = [];
  const transport: FetchTransport = async ({ url }) => {
    requested.push(url.pathname + url.search);
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: chunkOf('<html></html>'),
    };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  const manyChannels = Array.from({ length: 10 }, (_, idx) => ({
    url: `/ch/${idx + 1}`,
    label: `栏目${idx + 1}`,
  }));

  const res = await runAcquisitionSchedule({
    entryUrl: 'https://univ.example/',
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 },
    budget: {
      maxListPages: 3, // entry + entry?page=2 + 1 channel
      maxDetailPages: 10,
      maxPaginationDepthPerChannel: 2,
      maxScanDurationMs: 10_000,
    },
    onPage: (task, page) => {
      const path = new URL(page.finalUrl).pathname + new URL(page.finalUrl).search;
      if (task.kind === 'entry') {
        return {
          channelLinks: manyChannels,
          nextPageUrl: '/?page=2',
        };
      }
      if (path === '/?page=2') {
        return { detailLinks: [{ url: '/d-page2' }] };
      }
      if (path === '/ch/1') {
        return { nextPageUrl: '/ch/1?page=2' };
      }
      return {};
    },
  });

  expect(requested).toContain('/?page=2');
  expect(requested).toContain('/d-page2');
  expect(requested).toContain('/ch/1');
  expect(requested).not.toContain('/ch/1?page=2');
  expect(res.coverage.truncatedByBudget).toBe(true);
  expect(res.coverage.budgetReasons).toContain('max_list_pages');
});
