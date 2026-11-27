import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  beginSubscription,
  createPageFetcher,
  openTrackerDatabase,
  readAcquisitionSnapshot,
  readActiveDigest,
  refreshTracker,
  retryTrackerDigest,
  runInitialScan,
  updateTrackerPreference,
  type DigestModel,
  type DigestPrompt,
  type FetchTransport,
  type TrackerDatabase,
} from '../src/index.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));

let folder: string;
let db: TrackerDatabase;

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'm2-pref-'));
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

async function* chunk(html: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(html, 'utf8');
}

function makeFetcher(pages: Map<string, string>, counter?: { count: number }) {
  const transport: FetchTransport = async ({ url }) => {
    if (counter) counter.count += 1;
    const body = pages.get(url.pathname);
    if (body === undefined) return { status: 404, headers: {} };
    return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: chunk(body) };
  };
  return createPageFetcher({
    timeoutMs: 250,
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });
}

test('freezes preference version on insert, preserves old decisions after preference update, and re-evaluates revisions under original version', async () => {
  const pages = new Map<string, string>([
    ['/', `<!doctype html><html><body><main><ul>
      <li><a href="/n1">本科生奖学金申请</a><time>2026-11-22</time></li>
      <li><a href="/n2">博士生学术论坛</a><time>2026-11-22</time></li>
    </ul></main></body></html>`],
    ['/n1', '<article><h1>本科生奖学金申请</h1><p>发布日期：2026-11-22</p><p>申请截止日期：2026-11-25。</p><p>适用对象：全体本科生。</p></article>'],
    ['/n2', '<article><h1>博士生学术论坛</h1><p>发布日期：2026-11-22</p><p>适用对象：在读博士生。</p></article>'],
  ]);

  const seenCalls: Array<{ preference: string; titles: string[] }> = [];
  const preferenceAwareModel: DigestModel = {
    id: 'pref-mock',
    async generate(prompt: DigestPrompt) {
      seenCalls.push({ preference: prompt.preference, titles: prompt.items.map((i) => i.title) });
      return {
        items: prompt.items.map((item) => {
          const matchesPref = prompt.preference.includes('本科')
            ? item.title.includes('本科') || item.bodyText.includes('本科')
            : item.title.includes('博士') || item.bodyText.includes('博士');
          return {
            id: item.id,
            decision: matchesPref ? 'included' : 'excluded',
            ...(matchesPref ? { summary: `按偏好「${prompt.preference}」收录。`, focus: true } : {}),
          };
        }),
      };
    },
  };

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    preference: '只看本科生通知',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  await runInitialScan(db, {
    ...job,
    fetcher: makeFetcher(pages),
    model: preferenceAwareModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  // Under pref v1 ("只看本科生通知"), n1 is included and n2 is excluded.
  const digest1 = readActiveDigest(db, job.subscriptionId);
  expect(digest1?.brief).toMatchObject({ confirmedCount: 1, newCount: 1, updatedCount: 0 });
  expect(digest1?.fullMarkdown).toContain('本科生奖学金申请');
  expect(digest1?.fullMarkdown).not.toContain('博士生学术论坛');

  const v1Row = db.prepare(`SELECT id FROM preference_versions WHERE subscription_id = ? AND version_no = 1`)
    .get(job.subscriptionId) as { id: string };
  const boundBefore = db.prepare(`SELECT canonical_url, evaluated_pref_version_id, admission_status FROM messages WHERE subscription_id = ? ORDER BY canonical_url`)
    .all(job.subscriptionId) as Array<{ canonical_url: string; evaluated_pref_version_id: string; admission_status: string }>;
  expect(boundBefore).toEqual([
    { canonical_url: 'https://univ.example/n1', evaluated_pref_version_id: v1Row.id, admission_status: 'included' },
    { canonical_url: 'https://univ.example/n2', evaluated_pref_version_id: v1Row.id, admission_status: 'excluded' },
  ]);

  // Update preference to v2 ("只看博士生通知") with default applyToCached=false (D3).
  const v2 = updateTrackerPreference(db, job.subscriptionId, '只看博士生通知');
  expect(v2.versionNo).toBe(2);

  // Add new notice n3 (博士生补助) AND trigger a major deadline revision on old notice n1 (which is bound to v1!).
  pages.set('/', `<!doctype html><html><body><main><ul>
    <li><a href="/n3">博士生助研津贴通知</a><time>2026-11-23</time></li>
    <li><a href="/n1">本科生奖学金申请</a><time>2026-11-22</time></li>
    <li><a href="/n2">博士生学术论坛</a><time>2026-11-22</time></li>
  </ul></main></body></html>`);
  pages.set('/n3', '<article><h1>博士生助研津贴通知</h1><p>发布日期：2026-11-23</p><p>适用对象：在读博士生。</p></article>');
  pages.set('/n1', '<article><h1>本科生奖学金申请</h1><p>发布日期：2026-11-22</p><p>申请截止日期：2026-11-29。</p><p>适用对象：全体本科生。</p></article>');

  seenCalls.length = 0;
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-23T06:00:00Z',
    fetcher: makeFetcher(pages),
    model: preferenceAwareModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  // n2 was unchanged & frozen as excluded -> NOT sent to model at all!
  // n1 had a major revision -> re-evaluated under its ORIGINAL preference v1 ("只看本科生通知"), so it remains included!
  // n3 is newly discovered -> evaluated under NEW preference v2 ("只看博士生通知"), so it is included!
  expect(seenCalls).toEqual(expect.arrayContaining([
    { preference: '只看本科生通知', titles: ['本科生奖学金申请'] },
    { preference: '只看博士生通知', titles: ['博士生助研津贴通知'] },
  ]));
  expect(seenCalls.flatMap((c) => c.titles)).not.toContain('博士生学术论坛');

  const digest2 = readActiveDigest(db, job.subscriptionId);
  expect(digest2?.brief).toMatchObject({ confirmedCount: 2, newCount: 1, updatedCount: 1 });
  expect(digest2?.fullMarkdown).toContain('本科生奖学金申请');
  expect(digest2?.fullMarkdown).toContain('博士生助研津贴通知');
  expect(digest2?.fullMarkdown).not.toContain('博士生学术论坛');

  // Now explicitly update preference with applyToCached: true -> old cached notices ARE re-evaluated under v3!
  updateTrackerPreference(db, job.subscriptionId, '只看博士生通知', { applyToCached: true });
  seenCalls.length = 0;
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-23T08:00:00Z',
    fetcher: makeFetcher(pages),
    model: preferenceAwareModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  const digest3 = readActiveDigest(db, job.subscriptionId);
  expect(digest3?.brief).toMatchObject({ confirmedCount: 2 });
  expect(digest3?.fullMarkdown).toContain('博士生学术论坛');
  expect(digest3?.fullMarkdown).toContain('博士生助研津贴通知');
  expect(digest3?.fullMarkdown).not.toContain('本科生奖学金申请');
});

test('chunks long notices into preference-independent cached fact cards preserving tail clauses across retries and preference changes', async () => {
  const filler = Array.from({ length: 12 }, (_, i) =>
    `<p>第${i + 1}条 常规背景说明：本条款介绍学院年度综合测评的通用背景与日常管理要求，请各班级做好日常考勤记录与德育档案归档工作，具体流程遵循校级常规管理办法执行。</p>`,
  ).join('\n');
  const tailClause = '<p>第十三条 特别补充条款：仅限2024级软件工程本科生申报国家励志专项奖学金，申请截止日期：2026-11-29，提交方式：登录教务系统上传加盖公章PDF。</p>';
  const pages = new Map<string, string>([
    ['/', '<!doctype html><html><body><main><ul><li><a href="/long">2026年度综合测评与奖学金细则</a><time>2026-11-22</time></li></ul></main></body></html>'],
    ['/long', `<article><h1>2026年度综合测评与奖学金细则</h1><p>发布日期：2026-11-22</p>${filler}\n${tailClause}</article>`],
  ]);

  const fetchCounter = { count: 0 };
  const extractCalls = vi.fn(async (input: { chunkIndex: number; totalChunks: number; chunkText: string }) => ({
    facts: input.chunkText.includes('2026-11-29') ? { deadline: '2026-11-29', eligibility: '2024级软件工程本科生' } : {},
    keyPoints: input.chunkText.includes('国家励志专项奖学金')
      ? ['仅限2024级软件工程本科生申报国家励志专项奖学金，申请截止日期 2026-11-29']
      : [`常规背景块 ${input.chunkIndex + 1}`],
  }));

  let fail429 = true;
  let capturedPromptBody = '';
  const model: DigestModel = {
    id: 'chunk-mock',
    extractFactCard: extractCalls,
    async generate(prompt) {
      capturedPromptBody = prompt.items[0]?.bodyText ?? '';
      if (fail429) {
        fail429 = false;
        throw { status: 429 };
      }
      return {
        items: prompt.items.map(({ id }) => ({
          id,
          decision: 'included',
          summary: '尾段包含2024级软件工程本科生专项奖学金条款，截止2026-11-29。',
        })),
      };
    },
  };

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    preference: '奖学金',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  await runInitialScan(db, {
    ...job,
    fetcher: makeFetcher(pages, fetchCounter),
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  // First attempt extracted chunks (>1 chunk) and preserved tail clause, then hit 429.
  const firstExtractCount = extractCalls.mock.calls.length;
  expect(firstExtractCount).toBeGreaterThan(1);
  expect(capturedPromptBody).toContain('2024级软件工程本科生');
  expect(capturedPromptBody).toContain('2026-11-29');

  // Retry after 429: 0 webpage fetches AND 0 redundant chunk fact-card extractions (all served from SQLite fact_card_cache)!
  fetchCounter.count = 0;
  extractCalls.mockClear();
  const retry = await retryTrackerDigest(db, job.subscriptionId, model);
  expect(retry.status).toBe('ready');
  expect(fetchCounter.count).toBe(0);
  expect(extractCalls).not.toHaveBeenCalled();

  // Even after changing preference with applyToCached=true, fact cards are preference-independent -> 0 re-extractions!
  updateTrackerPreference(db, job.subscriptionId, '软件工程专项奖学金', { applyToCached: true });
  extractCalls.mockClear();
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-23T06:00:00Z',
    fetcher: makeFetcher(pages, fetchCounter),
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  expect(extractCalls).not.toHaveBeenCalled();
});

test('wires hasNoticeTextChanges so pure reorder creates no review flag, non-slot multiplicity change keeps 0 revisions with review evidence, and real fact change creates 1 revision', async () => {
  const baseBody = `<article><h1>校园开放日说明</h1><p>发布日期：2026-11-22</p>
    <p>一、注意事项</p>
    <p>请携带校园卡入场</p>
    <p>场馆内禁止饮食</p>
    <p>申请截止日期：2026-11-26</p>
  </article>`;
  const pages = new Map<string, string>([
    ['/', '<!doctype html><html><body><main><ul><li><a href="/open">校园开放日说明</a><time>2026-11-22</time></li></ul></main></body></html>'],
    ['/open', baseBody],
  ]);

  const model: DigestModel = {
    id: 'mock',
    async generate({ items }) {
      return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '开放日说明。' })) };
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
  });

  // 1) Pure reorder within same heading + click counter bump -> 0 revisions AND no textChangePendingReview.
  pages.set('/open', `<article><h1>校园开放日说明</h1><p>发布日期：2026-11-22</p>
    <p>点击数：999</p>
    <p>一、注意事项</p>
    <p>场馆内禁止饮食</p>
    <p>请携带校园卡入场</p>
    <p>申请截止日期：2026-11-26</p>
  </article>`);
  const reorderScan = await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-22T08:00:00Z',
    fetcher: makeFetcher(pages),
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  const reorderMat = readAcquisitionSnapshot(db, reorderScan.scanRunId)?.materials[0];
  expect(reorderMat?.payload).toMatchObject({ changes: [], textChangePendingReview: false });

  // 2) Non-slot text / multiplicity change -> 0 revisions (no false positive), textChangePendingReview: true!
  pages.set('/open', `<article><h1>校园开放日说明</h1><p>发布日期：2026-11-22</p>
    <p>一、注意事项</p>
    <p>场馆内禁止饮食</p>
    <p>请携带校园卡入场</p>
    <p>请携带校园卡入场</p>
    <p>申请截止日期：2026-11-26</p>
  </article>`);
  const textChangeScan = await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-22T10:00:00Z',
    fetcher: makeFetcher(pages),
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  const textMat = readAcquisitionSnapshot(db, textChangeScan.scanRunId)?.materials[0];
  expect(textMat?.payload).toMatchObject({ changes: [], textChangePendingReview: true });
  expect(db.prepare('SELECT COUNT(*) AS count FROM message_revisions').get()).toEqual({ count: 0 });
  const textDigest = readActiveDigest(db, job.subscriptionId);
  expect(textDigest?.brief).toMatchObject({ updatedCount: 0 });
  expect(textDigest?.fullMarkdown).toContain('待复核');

  // 3) Reorder + real deadline change -> 1 revision recorded!
  pages.set('/open', `<article><h1>校园开放日说明</h1><p>发布日期：2026-11-22</p>
    <p>一、注意事项</p>
    <p>请携带校园卡入场</p>
    <p>场馆内禁止饮食</p>
    <p>申请截止日期：2026-11-30</p>
  </article>`);
  const revScan = await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-22T12:00:00Z',
    fetcher: makeFetcher(pages),
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  const revMat = readAcquisitionSnapshot(db, revScan.scanRunId)?.materials[0];
  expect(revMat?.payload).toMatchObject({
    changes: [{ kind: 'deadline', before: '2026-11-26', after: '2026-11-30' }],
  });
  expect(db.prepare('SELECT COUNT(*) AS count FROM message_revisions').get()).toEqual({ count: 1 });
});

test('binds newly discovered notices to a preference updated mid-scan while preserving frozen old decisions', async () => {
  const pages = new Map<string, string>([
    ['/', '<!doctype html><html><body><main><ul><li><a href="/old">旧本科生通知</a><time>2026-11-22</time></li></ul></main></body></html>'],
    ['/old', '<article><h1>旧本科生通知</h1><p>发布日期：2026-11-22</p><p>适用对象：本科生。</p></article>'],
  ]);

  const seenCalls: Array<{ preference: string; titles: string[] }> = [];
  const model: DigestModel = {
    id: 'midscan-mock',
    async generate(prompt) {
      seenCalls.push({ preference: prompt.preference, titles: prompt.items.map((i) => i.title) });
      return {
        items: prompt.items.map((item) => ({
          id: item.id,
          decision: 'included',
          summary: `偏好:${prompt.preference}`,
        })),
      };
    },
  };

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    preference: '偏好V1',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  await runInitialScan(db, {
    ...job,
    fetcher: makeFetcher(pages),
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  // On Scan 2, add /new and update preference to V2 MID-SCAN while fetching /new!
  pages.set('/', `<!doctype html><html><body><main><ul>
    <li><a href="/new">新研究生通知</a><time>2026-11-23</time></li>
    <li><a href="/old">旧本科生通知</a><time>2026-11-22</time></li>
  </ul></main></body></html>`);
  pages.set('/new', '<article><h1>新研究生通知</h1><p>发布日期：2026-11-23</p><p>适用对象：研究生。</p></article>');

  let v2Id = '';
  const midScanFetcher = createPageFetcher({
    timeoutMs: 250,
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      async transport({ url }) {
        if (url.pathname === '/new' && !v2Id) {
          v2Id = updateTrackerPreference(db, job.subscriptionId, '偏好V2').preferenceVersionId;
        }
        const body = pages.get(url.pathname);
        if (body === undefined) return { status: 404, headers: {} };
        return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: chunk(body) };
      },
    },
  });

  seenCalls.length = 0;
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-23T06:00:00Z',
    fetcher: midScanFetcher,
    model,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  expect(v2Id).toBeTruthy();
  // Only /new is evaluated, using V2; /old keeps its frozen V1 decision and binding!
  expect(seenCalls).toEqual([{ preference: '偏好V2', titles: ['新研究生通知'] }]);
  const v1Row = db.prepare(`SELECT id FROM preference_versions WHERE subscription_id = ? AND version_no = 1`)
    .get(job.subscriptionId) as { id: string };
  const rows = db.prepare(`SELECT canonical_url, evaluated_pref_version_id FROM messages WHERE subscription_id = ? ORDER BY canonical_url`)
    .all(job.subscriptionId) as Array<{ canonical_url: string; evaluated_pref_version_id: string }>;
  expect(rows).toEqual([
    { canonical_url: 'https://univ.example/new', evaluated_pref_version_id: v2Id },
    { canonical_url: 'https://univ.example/old', evaluated_pref_version_id: v1Row.id },
  ]);
});

test('performs one controlled format-correction retry on invalid model output and fails on second mismatch keeping previous digest', async () => {
  const pages = new Map<string, string>([
    ['/', '<!doctype html><html><body><main><ul><li><a href="/a">通知 A</a><time>2026-11-22</time></li></ul></main></body></html>'],
    ['/a', '<article><h1>通知 A</h1><p>发布日期：2026-11-22</p><p>内容 A。</p></article>'],
  ]);

  const job = beginSubscription(db, {
    entryUrl: 'https://univ.example/',
    scanAnchorUtc: '2026-11-22T06:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });

  // Attempt 1 returns invalid format (model-supplied link); controlled retry succeeds on attempt 2.
  let calls = 0;
  let sawRepairHint = false;
  const recoveringModel: DigestModel = {
    id: 'repair-mock',
    async generate(prompt) {
      calls += 1;
      if (calls === 1) {
        return { items: [{ id: prompt.items[0].id, decision: 'included', summary: '见 https://bad.example' }] };
      }
      sawRepairHint = prompt.instructions.includes('上一次输出不符合格式要求');
      return { items: [{ id: prompt.items[0].id, decision: 'included', summary: '已按要求返回纯文本摘要。' }] };
    },
  };

  await runInitialScan(db, {
    ...job,
    fetcher: makeFetcher(pages),
    model: recoveringModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  expect(calls).toBe(2);
  expect(sawRepairHint).toBe(true);
  const active1 = readActiveDigest(db, job.subscriptionId);
  expect(active1?.fullMarkdown).toContain('已按要求返回纯文本摘要');

  // If BOTH attempts fail format validation (max 2 calls, never infinite loop), keep previous digest!
  let badCalls = 0;
  const alwaysInvalidModel: DigestModel = {
    id: 'bad-mock',
    async generate() {
      badCalls += 1;
      return { items: [], extraCount: 99 };
    },
  };
  updateTrackerPreference(db, job.subscriptionId, '新偏好', { applyToCached: true });
  await refreshTracker(db, {
    subscriptionId: job.subscriptionId,
    scanAnchorUtc: '2026-11-22T08:00:00Z',
    fetcher: makeFetcher(pages),
    model: alwaysInvalidModel,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  expect(badCalls).toBe(2);
  expect(readActiveDigest(db, job.subscriptionId)?.id).toBe(active1?.id);
});
