import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  beginSubscription,
  createPageFetcher,
  FetchError,
  openTrackerDatabase,
  readAcquisitionSnapshot,
  readActiveDigest,
  refreshTracker,
  runInitialScan,
  type DigestModel,
  type FetchTransport,
  type TrackerDatabase,
} from '../src/index.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
const mockModel: DigestModel = {
  id: 'mock',
  async generate({ items }) {
    return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '已核对原文。' })) };
  },
};

let folder: string;
let db: TrackerDatabase;

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'm2-inc-'));
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

async function* chunk(html: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(html, 'utf8');
}

function makeStaticFetcher(
  pages: Map<string, { status?: number; body?: string; etag?: string }>,
  requested: string[],
  check304 = false,
) {
  const transport: FetchTransport = async ({ url, headers }) => {
    const path = url.pathname + url.search;
    requested.push(path);
    const entry = pages.get(path);
    if (!entry) return { status: 404, headers: {} };
    if (check304 && entry.etag && headers['if-none-match'] === entry.etag) {
      return { status: 304, headers: { etag: entry.etag } };
    }
    const status = entry.status ?? 200;
    if (status !== 200) return { status, headers: {} };
    return {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        ...(entry.etag ? { etag: entry.etag } : {}),
      },
      body: chunk(entry.body ?? ''),
    };
  };
  return createPageFetcher({
    timeoutMs: 250,
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });
}

test('applies distinct per-channel discovery lower bounds from checkpoints and reports per-channel offline gaps', async () => {
  const entry = 'https://univ.example/';
  const pages = new Map<string, { status?: number; body?: string }>([
    ['/', {
      body: `<!doctype html><html><body><nav>
        <a href="/ch-a">学院通知</a>
        <a href="/ch-b">学术动态</a>
      </nav><main></main></body></html>`,
    }],
    ['/ch-a', {
      body: `<!doctype html><html><body><main><ul>
        <li><a href="/a-22">A-22 通知</a><time>2026-11-22</time></li>
        <li><a href="/a-21">A-21 通知</a><time>2026-11-21</time></li>
        <li><a href="/a-20">A-20 通知</a><time>2026-11-20</time></li>
      </ul></main></body></html>`,
    }],
    ['/ch-b', {
      body: `<!doctype html><html><body><main><ul>
        <li><a href="/b-22">B-22 通知</a><time>2026-11-22</time></li>
        <li><a href="/b-21">B-21 通知</a><time>2026-11-21</time></li>
        <li><a href="/b-20">B-20 通知</a><time>2026-11-20</time></li>
      </ul></main></body></html>`,
    }],
    ['/a-22', { body: '<article><h1>A-22 通知</h1><p>发布日期：2026-11-22</p><p>内容 A22。</p></article>' }],
    ['/a-21', { body: '<article><h1>A-21 通知</h1><p>发布日期：2026-11-21</p><p>内容 A21。</p></article>' }],
    ['/a-20', { body: '<article><h1>A-20 通知</h1><p>发布日期：2026-11-20</p><p>内容 A20。</p></article>' }],
    ['/b-22', { body: '<article><h1>B-22 通知</h1><p>发布日期：2026-11-22</p><p>内容 B22。</p></article>' }],
    ['/b-21', { body: '<article><h1>B-21 通知</h1><p>发布日期：2026-11-21</p><p>内容 B21。</p></article>' }],
    ['/b-20', { body: '<article><h1>B-20 通知</h1><p>发布日期：2026-11-20</p><p>内容 B20。</p></article>' }],
  ]);

  // Seed subscription with an initial scan on 2026-11-21 where /ch-a later succeeded on 2026-11-22 and /ch-b on 2026-11-21.
  const job = beginSubscription(db, {
    entryUrl: entry,
    scanAnchorUtc: '2026-11-21T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  db.prepare(`UPDATE scan_runs SET status = 'acquired', finished_at = '2026-11-21T06:00:00Z' WHERE id = ?`).run(job.scanRunId);
  db.prepare(`
    INSERT INTO channel_checkpoints (id, subscription_id, channel_url, last_success_at)
    VALUES ('cp-entry', ?, 'https://univ.example/', '2026-11-22T01:00:00Z'),
           ('cp-a', ?, 'https://univ.example/ch-a', '2026-11-22T01:00:00Z'),
           ('cp-b', ?, 'https://univ.example/ch-b', '2026-11-21T01:00:00Z')
  `).run(job.subscriptionId, job.subscriptionId, job.subscriptionId);

  const requested: string[] = [];
  const scan = await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-22T08:00:00Z',
    fetcher: makeStaticFetcher(pages, requested),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  // Channel A had checkpoint on Nov 22 -> fetches /a-22, skips /a-21 and /a-20.
  expect(requested).toContain('/a-22');
  expect(requested).not.toContain('/a-21');
  expect(requested).not.toContain('/a-20');
  // Channel B had checkpoint on Nov 21 -> fetches /b-22 and /b-21, skips /b-20.
  expect(requested).toContain('/b-22');
  expect(requested).toContain('/b-21');
  expect(requested).not.toContain('/b-20');

  const snapshot = readAcquisitionSnapshot(db, scan.scanRunId);
  expect(snapshot?.materials.map((m) => m.originalUrl).sort()).toEqual([
    'https://univ.example/a-22',
    'https://univ.example/b-21',
    'https://univ.example/b-22',
  ]);

  // Now simulate distinct >72h offline gaps on /ch-a (last ok Nov 12) vs /ch-b (last ok Nov 16) when reopening Nov 22.
  const job2 = beginSubscription(db, {
    entryUrl: entry,
    scanAnchorUtc: '2026-11-16T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  db.prepare(`UPDATE scan_runs SET status = 'acquired', finished_at = '2026-11-16T06:00:00Z' WHERE id = ?`).run(job2.scanRunId);
  db.prepare(`
    INSERT INTO channel_checkpoints (id, subscription_id, channel_url, last_success_at)
    VALUES ('cp2-entry', ?, 'https://univ.example/', '2026-11-16T06:00:00Z'),
           ('cp2-a', ?, 'https://univ.example/ch-a', '2026-11-12T06:00:00Z'),
           ('cp2-b', ?, 'https://univ.example/ch-b', '2026-11-16T06:00:00Z')
  `).run(job2.subscriptionId, job2.subscriptionId, job2.subscriptionId);

  const requested2: string[] = [];
  const reopen = await refreshTracker(db, {
    subscriptionId: job2.subscriptionId,
    trigger: 'reopen_catchup',
    scanAnchorUtc: '2026-11-22T08:00:00Z',
    fetcher: makeStaticFetcher(pages, requested2),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  const reopenSnap = readAcquisitionSnapshot(db, reopen.scanRunId);
  expect(reopenSnap?.coverage.unscannedInterval).toBeUndefined();
  expect(reopenSnap?.coverage.channelUnscannedIntervals).toEqual(expect.arrayContaining([
    { channelUrl: 'https://univ.example/ch-a', start: '2026-11-13', end: '2026-11-19' },
    { channelUrl: 'https://univ.example/ch-b', start: '2026-11-17', end: '2026-11-19' },
  ]));
  const digest = readActiveDigest(db, job2.subscriptionId);
  expect(digest?.fullMarkdown).toContain('2026-11-13 至 2026-11-19');
  expect(digest?.fullMarkdown).toContain('2026-11-17 至 2026-11-19');
});

test('merges same-site, same-date, identical-body notices across distinct URLs into aliases and preserves stable primary', async () => {
  const sharedBody = '<article><h1>秋季奖学金评审通知</h1><p>发布日期：2026-11-22</p><p>申请截止日期：2026-11-28。适用对象：全体本科生。</p></article>';
  const distinctBody = '<article><h1>实验室开放通知</h1><p>发布日期：2026-11-22</p><p>申请截止日期：2026-11-30。地点：软件楼 201。</p></article>';

  const pages = new Map<string, { status?: number; body?: string }>([
    ['/', {
      body: `<!doctype html><html><body><nav>
        <a href="/ch-1">学院通知</a>
        <a href="/ch-2">学生工作</a>
      </nav><main></main></body></html>`,
    }],
    ['/ch-1', {
      body: `<!doctype html><html><body><main><ul>
        <li><a href="/detail/a">秋季奖学金评审通知</a><time>2026-11-22</time></li>
        <li><a href="/detail/c">实验室开放通知</a><time>2026-11-22</time></li>
      </ul></main></body></html>`,
    }],
    ['/ch-2', {
      body: `<!doctype html><html><body><main><ul>
        <li><a href="/mirror/b">秋季奖学金评审通知</a><time>2026-11-22</time></li>
      </ul></main></body></html>`,
    }],
    ['/detail/a', { body: sharedBody }],
    ['/mirror/b', { body: sharedBody }],
    ['/detail/c', { body: distinctBody }],
  ]);

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  const requested: string[] = [];
  await runInitialScan(db, {
    ...job,
    fetcher: makeStaticFetcher(pages, requested),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  const digest1 = readActiveDigest(db, job.subscriptionId);
  expect(digest1?.brief).toMatchObject({ confirmedCount: 2, newCount: 2, updatedCount: 0 });

  const messages = db.prepare(`SELECT id, canonical_url, source_channels_json FROM messages WHERE subscription_id = ? ORDER BY canonical_url`).all(job.subscriptionId) as Array<{
    id: string; canonical_url: string; source_channels_json: string;
  }>;
  expect(messages.map((m) => m.canonical_url)).toEqual([
    'https://univ.example/detail/a',
    'https://univ.example/detail/c',
  ]);
  expect(JSON.parse(messages[0].source_channels_json)).toEqual([
    'https://univ.example/ch-1',
    'https://univ.example/ch-2',
  ]);

  const alias = db.prepare(`SELECT message_id FROM message_url_aliases WHERE subscription_id = ? AND alias_url = ?`)
    .get(job.subscriptionId, 'https://univ.example/mirror/b') as { message_id: string } | undefined;
  expect(alias?.message_id).toBe(messages[0].id);

  // Refresh when mirror/b diverges while primary detail/a stays unchanged: primary remains stable and divergence is recorded.
  pages.set('/mirror/b', {
    body: '<article><h1>秋季奖学金评审通知</h1><p>发布日期：2026-11-22</p><p>申请截止日期：2026-12-05。适用对象：全体本科生。</p></article>',
  });
  const scan2 = await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-23T06:00:00Z',
    fetcher: makeStaticFetcher(pages, requested),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  const snap2 = readAcquisitionSnapshot(db, scan2.scanRunId);
  const primaryMat = snap2?.materials.find((m) => m.originalUrl === 'https://univ.example/detail/a');
  expect(primaryMat?.payload).toMatchObject({ isNew: false, changes: [] });
  expect(snap2?.coverage.mirrorDivergences).toEqual([
    expect.objectContaining({
      primaryUrl: 'https://univ.example/detail/a',
      aliasUrl: 'https://univ.example/mirror/b',
    }),
  ]);
});

test('rotates active detail rechecks fairly without starvation and records failed or bodyless rechecks in coverage', async () => {
  const pages = new Map<string, { status?: number; body?: string; etag?: string }>();
  const listItems: string[] = [];
  for (let i = 1; i <= 18; i += 1) {
    const id = String(i).padStart(2, '0');
    listItems.push(`<li><a href="/d/${id}">通知 ${id}</a><time>2026-11-22</time></li>`);
    pages.set(`/d/${id}`, {
      etag: `"e-${id}"`,
      body: `<article><h1>通知 ${id}</h1><p>发布日期：2026-11-22</p><p>申请截止日期：2026-11-28。</p></article>`,
    });
  }
  pages.set('/', { body: `<!doctype html><html><body><main><ul>${listItems.join('')}</ul></main></body></html>` });

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  const req1: string[] = [];
  await runInitialScan(db, {
    ...job,
    fetcher: makeStaticFetcher(pages, req1, true),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  // On Scan 2, homepage no longer lists d/01..d/18; all 18 are eligible for active detail recheck (max 15/scan).
  // Make d/01 return 500, d/02 return empty body (title-only), and d/03..d/15 return 304 Not Modified!
  pages.set('/', { body: '<!doctype html><html><body><main><ul></ul></main></body></html>' });
  pages.set('/d/01', { status: 500 });
  pages.set('/d/02', { etag: '"e-02-empty"', body: '<!doctype html><html><head><title>通知 02</title></head><body></body></html>' });

  const req2: string[] = [];
  const scan2 = await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-23T06:00:00Z',
    fetcher: makeStaticFetcher(pages, req2, true),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  const rechecked2 = req2.filter((p) => p.startsWith('/d/'));
  expect(rechecked2).toHaveLength(15);
  expect(rechecked2).toContain('/d/01');
  expect(rechecked2).toContain('/d/02');
  expect(rechecked2).not.toContain('/d/16');
  expect(rechecked2).not.toContain('/d/17');
  expect(rechecked2).not.toContain('/d/18');

  const snap2 = readAcquisitionSnapshot(db, scan2.scanRunId);
  expect(snap2?.coverage.incompleteRechecks).toEqual(expect.arrayContaining([
    expect.objectContaining({ url: 'https://univ.example/d/01', reason: 'http_500' }),
    expect.objectContaining({ url: 'https://univ.example/d/02', reason: 'missing_body' }),
  ]));
  expect(snap2?.coverage.deferredRecheckCount).toBe(3);
  const digest2 = readActiveDigest(db, job.subscriptionId);
  expect(digest2?.fullMarkdown).toContain('https://univ.example/d/01');
  expect(digest2?.fullMarkdown).toContain('https://univ.example/d/02');

  // On Scan 3, rotation MUST visit d/16, d/17, d/18 (not starved by d/01 failure or d/03..d/15 304s!).
  const req3: string[] = [];
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-23T08:00:00Z',
    fetcher: makeStaticFetcher(pages, req3, true),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  const rechecked3 = req3.filter((p) => p.startsWith('/d/'));
  expect(rechecked3).toEqual(expect.arrayContaining(['/d/16', '/d/17', '/d/18']));
});

test('replaces a legacy verification link in the next digest without rechecking it', async () => {
  const entryUrl = 'https://univ.example/';
  const articleUrl = entryUrl + 'news/2075.html';
  const verificationUrl = 'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=legacy';
  const rateLimit = { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 };
  const pages = new Map([
    ['/', { body: '<ul><li><a href="/news/2075.html">合作成果获奖</a><time>2026-11-24</time></li></ul>' }],
    ['/news/2075.html', { status: 503 }],
  ]);
  const job = beginSubscription(db, {
    entryUrl, scanAnchorUtc: '2026-11-26T04:00:00Z', siteTimezone: 'Asia/Shanghai',
  });
  await runInitialScan(db, {
    ...job, fetcher: makeStaticFetcher(pages, []), model: mockModel, rateLimit,
  });
  db.prepare('UPDATE messages SET canonical_url = ? WHERE canonical_url = ?').run(verificationUrl, articleUrl);

  const requested: string[] = [];
  const listingFetcher = makeStaticFetcher(pages, []);
  const scan = await refreshTracker(db, {
    subscriptionId: job.subscriptionId, scanAnchorUtc: '2026-11-26T05:00:00Z',
    fetcher: {
      async fetchPage(request) {
        requested.push(request.url);
        if (request.url === articleUrl) {
          throw new FetchError('verification_required', 'The page requires human verification.', { url: articleUrl });
        }
        return listingFetcher.fetchPage(request);
      },
    },
    model: mockModel, rateLimit,
  });

  expect(requested).toContain(articleUrl);
  expect(requested).not.toContain(verificationUrl);
  const snapshot = readAcquisitionSnapshot(db, scan.scanRunId);
  expect(snapshot?.materials.map(({ originalUrl }) => originalUrl)).toEqual([articleUrl]);
  const digest = readActiveDigest(db, job.subscriptionId);
  expect(digest?.fullMarkdown).toContain('[查看原文](<' + articleUrl + '>)');
  expect(digest?.fullMarkdown).toContain('## 微信公众号文章（需授权查看正文）');
  expect(digest?.fullMarkdown).not.toContain('## 本次未覆盖的范围');
  expect(digest?.fullMarkdown).not.toContain(verificationUrl);
});

test('re-filters a 304 cached listing against the new discovery date window on a later day', async () => {
  const pages = new Map<string, { status?: number; body?: string; etag?: string }>([
    ['/', {
      etag: '"list-v1"',
      body: `<!doctype html><html><body><main><ul>
        <li><a href="/d-new">新通知</a><time>2026-11-22</time></li>
        <li><a href="/d-old">较早通知</a><time>2026-11-20</time></li>
      </ul></main></body></html>`,
    }],
    ['/d-new', { etag: '"d-new"', body: '<article><h1>新通知</h1><p>发布日期：2026-11-22</p><p>内容新。</p></article>' }],
    ['/d-old', { etag: '"d-old"', body: '<article><h1>较早通知</h1><p>发布日期：2026-11-20</p><p>内容旧。</p></article>' }],
  ]);

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  const req1: string[] = [];
  await runInitialScan(db, {
    ...job,
    fetcher: makeStaticFetcher(pages, req1, true),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  expect(req1).toEqual(expect.arrayContaining(['/', '/d-new', '/d-old']));

  // Advance to 2026-11-25 (new discovery window [2026-11-23, 2026-11-25]).
  // Listing returns 304 Not Modified -> cached HTML is re-parsed and filtered against [2026-11-23, 2026-11-25],
  // so list discovery does NOT enqueue /d-old or /d-new as new candidates (only active detail recheck visits them if eligible;
  // here mark /d-old expired/out of active window by aging to 2026-11-27 where /d-old is 8 days old!).
  const req2: string[] = [];
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-27T06:00:00Z',
    fetcher: makeStaticFetcher(pages, req2, true),
    model: mockModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  // On 2026-11-27, discovery window is [2026-11-25, 2026-11-27], expanded active window is [2026-11-21, 2026-11-27].
  // /d-old (2026-11-20) is outside BOTH discovery window AND active 7-day recheck window -> MUST NOT be requested!
  expect(req2).toContain('/');
  expect(req2).not.toContain('/d-old');
  expect(req2).toContain('/d-new');
});

test('re-evaluates legacy frozenDecision without policyVersion on refresh and freezes policy v2 decisions afterwards', async () => {
  const entryUrl = 'https://univ.example/news.html';
  const rateLimit = { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 };
  const pages = new Map<string, { status?: number; body?: string }>([
    ['/news.html', {
      body: `<!doctype html><html><body><ul>
        <li><a href="/news/2073.html">计算机学院并行与分布式系统研究所两篇论文获ATC'26最佳论文奖</a><time>2026-11-24</time></li>
        <li><a href="/news/2074.html">喜报｜上海交通大学计算机学院成果荣获IEEE ISCSLP 2026最佳论文奖</a><time>2026-11-24</time></li>
        <li><a href="/news/2075.html">计算机学院合作成果 SceneReVis 获 ACM MM 2026 杰出论文奖</a><time>2026-11-24</time></li>
      </ul></body></html>`,
    }],
  ]);
  const baseFetcher = makeStaticFetcher(pages, []);
  const fetcher = {
    async fetchPage(request: Parameters<typeof baseFetcher.fetchPage>[0]) {
      if (/\/news\/207[345]\.html$/.test(request.url)) {
        throw new FetchError('verification_required', 'The page requires human verification.', { url: request.url });
      }
      return baseFetcher.fetchPage(request);
    },
  };

  let generateCalls = 0;
  const model: DigestModel = {
    id: 'policy-mock',
    async generate({ items }) {
      generateCalls += 1;
      return {
        items: items.map(({ id }) => ({ id, decision: 'included', summary: '', focus: false })),
      };
    },
  };

  const job = beginSubscription(db, {
    entryUrl,
    preference: '',
    scanAnchorUtc: '2026-11-26T04:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  await runInitialScan(db, { ...job, fetcher, model, rateLimit });

  // Simulate legacy v1 frozen_decision_json (uncertain + "无法确认具体资格与条件", missing policyVersion).
  db.prepare(`
    UPDATE messages
    SET admission_status = 'uncertain',
        frozen_decision_json = '{"decision":"uncertain","summary":"标题称获奖，但仅有标题、无正文，无法确认具体资格与条件。","focus":false}'
    WHERE subscription_id = ?
  `).run(job.subscriptionId);

  generateCalls = 0;
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-26T05:00:00Z',
    fetcher,
    model,
    rateLimit,
  });
  expect(generateCalls).toBe(1);

  const refreshed = readActiveDigest(db, job.subscriptionId);
  expect(refreshed?.brief).toMatchObject({
    confirmedCount: 0,
    titleOnlyCount: 3,
    wechatAuthCount: 3,
    discoveredCount: 3,
    uncertainCount: 0,
    text: '发现 3 条官网动态，均跳转至微信公众号文章，正文需授权后查看（当前仅取得标题和发布日期）。',
  });
  expect(refreshed?.fullMarkdown).toContain('## 微信公众号文章（需授权查看正文）');
  expect(refreshed?.fullMarkdown).not.toContain('## 本次未覆盖的范围');
  expect(refreshed?.fullMarkdown).not.toContain('资格与条件');
  expect(refreshed?.fullMarkdown).not.toContain('暂无可展示');

  // Second refresh reuses policyVersion: 2 frozen decisions without calling the model again.
  generateCalls = 0;
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-26T06:00:00Z',
    fetcher,
    model,
    rateLimit,
  });
  expect(generateCalls).toBe(0);

  // When a previously title_only notice later obtains full_body, frozen decision clears and triggers re-evaluation.
  pages.set('/news/2075.html', {
    body: '<article><h1>计算机学院合作成果 SceneReVis 获 ACM MM 2026 杰出论文奖</h1><p>发布日期：2026-11-24</p><p>完整正文内容：团队提出自反思场景生成框架并获杰出论文奖。</p></article>',
  });
  const upgradedFetcher = {
    async fetchPage(request: Parameters<typeof baseFetcher.fetchPage>[0]) {
      if (/\/news\/207[34]\.html$/.test(request.url)) {
        throw new FetchError('verification_required', 'The page requires human verification.', { url: request.url });
      }
      return baseFetcher.fetchPage(request);
    },
  };
  let upgradedModelCalledWith: string[] = [];
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-26T07:00:00Z',
    fetcher: upgradedFetcher,
    model: {
      id: 'policy-mock-2',
      async generate({ items }) {
        upgradedModelCalledWith = items.map((i) => `${i.title}:${i.contentScope}`);
        return {
          items: items.map(({ id, contentScope }) => ({
            id,
            decision: 'included',
            summary: contentScope === 'full_body' ? '团队提出自反思场景生成框架并获杰出论文奖。' : '',
            focus: false,
          })),
        };
      },
    },
    rateLimit,
  });
  expect(upgradedModelCalledWith).toEqual([
    '计算机学院合作成果 SceneReVis 获 ACM MM 2026 杰出论文奖:full_body',
  ]);
  const afterUpgrade = readActiveDigest(db, job.subscriptionId);
  expect(afterUpgrade?.brief).toMatchObject({
    confirmedCount: 1,
    titleOnlyCount: 2,
    discoveredCount: 3,
    uncertainCount: 0,
  });
});
