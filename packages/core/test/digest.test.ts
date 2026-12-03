import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  commitAcquisition, commitParsedAcquisition, generateAndPublishDigest,
  openTrackerDatabase, readActiveDigest, type DigestModel, type TrackerDatabase,
} from '../src/index.ts';
import { createPageFetcher } from '../src/acquire/fetcher.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
const anchor = '2026-11-22T06:30:00Z';
const site = 'site';
const recent = 'new-scan';
const old = 'old-scan';
const accountPreference = '关注奖学金';
let folder: string;
let db: TrackerDatabase;

function seedSubscription(subscriptionId: string, preferenceId: string, text: string) {
  db.transaction(() => {
    db.prepare('INSERT INTO subscriptions (id, entry_url, scope_kind, scope_origin, scope_path_prefix,' +
      ' site_timezone, timezone_source, active_preference_version_id, created_at, updated_at)' +
      ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(subscriptionId, 'https://campus.example/cs/', 'path_prefix', 'https://campus.example',
        '/cs/', 'Asia/Shanghai', 'explicit', preferenceId, anchor, anchor);
    db.prepare('INSERT INTO preference_versions (id, subscription_id, version_no, raw_text, created_at)' +
      ' VALUES (?, ?, 1, ?, ?)').run(preferenceId, subscriptionId, text, anchor);
  })();
}

function startScan(scanRunId: string, subscriptionId = site) {
  db.prepare("INSERT INTO scan_runs (id, subscription_id, trigger_kind, status, anchor_utc," +
    " window_start_local_date, window_end_local_date, coverage_json, started_at)" +
    " VALUES (?, ?, 'initial', 'running', ?, '2026-11-20', '2026-11-22', '{}', ?)")
    .run(scanRunId, subscriptionId, anchor, anchor);
}

function commitMaterials(scanRunId: string, count = 2) {
  const rows = [
    { date: '2026-11-22', slug: 'scholarship', title: '本科生奖学金申请', body: '提交申请表。' },
    { date: '2026-11-20', slug: 'summer', title: '暑期学校预告', body: '具体申请方式另行公告。' },
  ].slice(0, count);
  commitAcquisition(db, {
    scanRunId, status: 'acquired', finishedAt: anchor, coverage: {},
    materials: rows.map(({ date, slug, title, body }) => ({
      key: slug,
      originalUrl: 'https://campus.example/cs/detail/' + slug,
      payload: {
        title, publishedAt: date, publishedEvidence: 'detail:meta', bodyText: body,
        attachmentUrls: [], sourceChannels: ['https://campus.example/cs/'], contentScope: 'full_body',
      },
    })),
  });
}

function runDigest(model: DigestModel, scanRunId = recent) {
  return generateAndPublishDigest(db, {
    subscriptionId: site, scanRunId, preferenceVersionId: 'pref', model,
  });
}

const validDraft = {
  items: [
    { id: 'M1', decision: 'included', focus: true, summary: '可提交奖学金申请。' },
    { id: 'M2', decision: 'uncertain', summary: '具体申请方式尚待公布。' },
  ],
};

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'digest-'));
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
  seedSubscription(site, 'pref', accountPreference);
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

test('publishes both views from a replay snapshot and retries a 429 without any webpage requests', async () => {
  startScan(old);
  commitMaterials(old, 0);
  const oldRun = await runDigest({
    id: 'mock', generate: async () => { throw new Error('an empty snapshot does not need the model'); },
  }, old);
  expect(oldRun.status).toBe('ready');

  const fixture = await createSyntheticReplayFixture();
  startScan(recent);
  const scan = await runParsedAcquisition({
    entryUrl: fixture.entryUrl,
    fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 250 }),
    scanAnchorUtc: anchor,
    siteTimezone: 'Asia/Shanghai',
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  commitParsedAcquisition(db, recent, scan, anchor);
  fixture.reset();

  const model: DigestModel = {
    id: 'mock',
    generate: async () => { throw Object.assign(new Error('remote error'), { status: 429 }); },
  };
  expect(await runDigest(model)).toMatchObject({ status: 'model_failed', errorCode: 'rate_limited' });
  db.close();
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
  expect(readActiveDigest(db, site)?.id).toBe(oldRun.id);

  const ready = await runDigest({
    id: 'mock',
    generate: async (request) => {
      expect(request.preference).toBe(accountPreference);
      expect(request.items.map(({ id, title }) => [id, title])).toEqual([
        ['M1', '本科生奖学金申请'], ['M2', '暑期学校预告'],
      ]);
      expect(JSON.stringify(request)).not.toContain('https://campus.example');
      return validDraft;
    },
  });
  expect(ready.status).toBe('ready');
  const active = readActiveDigest(db, site);
  expect(active).toMatchObject({
    id: ready.id,
    scanRunId: recent,
    brief: { confirmedCount: 1, uncertainCount: 1, items: [{ id: 'M1', fullReference: '#m1' }] },
    citedMessageIds: ['M1', 'M2'],
  });
  expect(active?.fullMarkdown).toContain('### 本科生奖学金申请（2026-11-22）');
  expect(active?.fullMarkdown).not.toContain('### M1');
  expect(active?.fullMarkdown).toContain('[查看原文](<https://campus.example/cs/detail/scholarship>)');
  expect(active?.fullMarkdown).toContain('[附件 1](<https://campus.example/cs/files/apply.pdf>)');
  expect(active?.fullMarkdown).toContain('## 待核实');
  expect(active?.fullMarkdown).toContain('## 本次未覆盖的范围');
  expect(active?.fullMarkdown).toContain('https://campus.example/cs/hang');
  expect(active?.fullMarkdown).not.toMatch(/实验室安全规定|\/engineering\//);
  expect(fixture.requestCount()).toBe(0);
});

test.each([
  { label: 'unknown ID', draft: { items: [validDraft.items[0], { ...validDraft.items[1], id: 'M99' }] } },
  { label: 'duplicated ID', draft: { items: [validDraft.items[0], validDraft.items[0]] } },
  { label: 'omitted ID', draft: { items: [validDraft.items[0]] } },
  { label: 'model-supplied count', draft: { ...validDraft, confirmedCount: 99 } },
  { label: 'fabricated URL', draft: { items: [
    { ...validDraft.items[0], summary: '详情见 https://invalid.example/notice' }, validDraft.items[1],
  ] } },
  { label: 'model-supplied link', draft: { items: [
    { ...validDraft.items[0], sourceUrl: 'https://invalid.example/notice' }, validDraft.items[1],
  ] } },
  { label: 'arbitrary markup', draft: { items: [
    { ...validDraft.items[0], summary: '<img src="fake">公告' }, validDraft.items[1],
  ] } },
  { label: 'unknown decision', draft: { items: [validDraft.items[0], { ...validDraft.items[1], decision: 'maybe' }] } },
])('rejects $label while keeping the previous active digest', async ({ draft }) => {
  startScan(recent);
  commitMaterials(recent);
  const original = await runDigest({ id: 'mock', generate: async () => validDraft });
  expect(original.status).toBe('ready');
  const failed = await runDigest({ id: 'mock', generate: async () => draft });
  expect(failed).toMatchObject({ status: 'model_failed', errorCode: 'invalid_model_output' });
  expect(readActiveDigest(db, site)?.id).toBe(original.id);
});

test('checks snapshot ownership before invoking a model', async () => {
  seedSubscription('other', 'other-pref', '');
  startScan(recent, 'other');
  commitMaterials(recent);
  let called = false;
  await expect(runDigest({
    id: 'mock', generate: async () => { called = true; return validDraft; },
  })).rejects.toThrow(/completed acquisition/i);
  expect(called).toBe(false);
  expect(readActiveDigest(db, site)).toBeUndefined();
});

test('leaves a concurrently published digest active when an earlier model call completes late', async () => {
  startScan(recent);
  commitMaterials(recent);
  let release!: (draft: unknown) => void;
  const delayedDraft = new Promise((resolve) => { release = resolve; });
  const delayed = runDigest({ id: 'mock', generate: () => delayedDraft });
  const published = await runDigest({ id: 'mock', generate: async () => validDraft });
  release(validDraft);
  await expect(delayed).rejects.toThrow(/active digest changed/i);
  expect(readActiveDigest(db, site)?.id).toBe(published.id);
});

test('excludes declined materials from both views and their citation count', async () => {
  startScan(recent);
  commitMaterials(recent);
  const ready = await runDigest({
    id: 'mock',
    generate: async () => ({ items: [validDraft.items[0], { id: 'M2', decision: 'excluded' }] }),
  });
  const active = readActiveDigest(db, site);
  expect(active).toMatchObject({
    id: ready.id, brief: { confirmedCount: 1, uncertainCount: 0 }, citedMessageIds: ['M1'],
  });
  expect(active?.fullMarkdown).not.toMatch(/暑期学校预告|\/detail\/summer/);
});

test('renders empty-preference title-only CS SJTU award updates without uncertain or eligibility boilerplate', async () => {
  seedSubscription('cs-sjtu', 'cs-pref', '');
  db.prepare("INSERT INTO scan_runs (id, subscription_id, trigger_kind, status, anchor_utc," +
    " window_start_local_date, window_end_local_date, coverage_json, started_at)" +
    " VALUES (?, ?, 'initial', 'running', ?, '2026-11-24', '2026-11-26', '{}', ?)")
    .run('cs-scan', 'cs-sjtu', '2026-11-26T12:28:00Z', '2026-11-26T12:28:00Z');
  commitAcquisition(db, {
    scanRunId: 'cs-scan',
    status: 'partial_acquired',
    finishedAt: '2026-11-26T12:28:00Z',
    coverage: {
      failedTasks: [
        {
          url: 'https://www.cs.sjtu.edu.cn/news/2075.html',
          kind: 'detail',
          label: '计算机学院合作成果 SceneReVis 获 ACM MM 2026 杰出论文奖',
          reason: 'verification_required',
        },
        {
          url: 'https://www.cs.sjtu.edu.cn/news/2074.html',
          kind: 'detail',
          label: '喜报｜上海交通大学计算机学院成果荣获IEEE ISCSLP 2026最佳论文奖',
          reason: 'verification_required',
        },
        {
          url: 'https://www.cs.sjtu.edu.cn/news/2073.html',
          kind: 'detail',
          label: "计算机学院并行与分布式系统研究所两篇论文获ATC'26最佳论文奖",
          reason: 'verification_required',
        },
      ],
    },
    materials: [
      {
        key: '2073',
        originalUrl: 'https://www.cs.sjtu.edu.cn/news/2073.html',
        payload: {
          title: "计算机学院并行与分布式系统研究所两篇论文获ATC'26最佳论文奖",
          publishedAt: '2026-11-24',
          publishedEvidence: 'list:date_element',
          bodyText: '',
          attachmentUrls: [],
          sourceChannels: ['https://www.cs.sjtu.edu.cn/news.html'],
          contentScope: 'title_only',
        },
      },
      {
        key: '2074',
        originalUrl: 'https://www.cs.sjtu.edu.cn/news/2074.html',
        payload: {
          title: '喜报｜上海交通大学计算机学院成果荣获IEEE ISCSLP 2026最佳论文奖',
          publishedAt: '2026-11-24',
          publishedEvidence: 'list:date_element',
          bodyText: '',
          attachmentUrls: [],
          sourceChannels: ['https://www.cs.sjtu.edu.cn/news.html'],
          contentScope: 'title_only',
        },
      },
      {
        key: '2075',
        originalUrl: 'https://www.cs.sjtu.edu.cn/news/2075.html',
        payload: {
          title: '计算机学院合作成果 SceneReVis 获 ACM MM 2026 杰出论文奖',
          publishedAt: '2026-11-24',
          publishedEvidence: 'list:date_element',
          bodyText: '',
          attachmentUrls: [],
          sourceChannels: ['https://www.cs.sjtu.edu.cn/news.html'],
          contentScope: 'title_only',
        },
      },
    ],
  });

  // Even if a model mistakenly marks title_only items as uncertain under empty preference, core normalizes them to included.
  const ready = await generateAndPublishDigest(db, {
    subscriptionId: 'cs-sjtu',
    scanRunId: 'cs-scan',
    preferenceVersionId: 'cs-pref',
    model: {
      id: 'misbehaving-mock',
      async generate(prompt) {
        expect(prompt.preference).toBe('');
        return {
          items: prompt.items.map(({ id, title }) => ({
            id,
            decision: 'uncertain',
            summary: `标题称${title}，发布日期在窗口内，但仅有标题、无正文，无法确认具体资格与条件。`,
          })),
        };
      },
    },
  });
  expect(ready.status).toBe('ready');

  const active = readActiveDigest(db, 'cs-sjtu');
  expect(active?.brief).toMatchObject({
    confirmedCount: 0,
    titleOnlyCount: 3,
    wechatAuthCount: 3,
    discoveredCount: 3,
    uncertainCount: 0,
    text: '发现 3 条官网动态，均跳转至微信公众号文章，正文需授权后查看（当前仅取得标题和发布日期）。',
  });
  expect(active?.citedMessageIds).toEqual(['M1', 'M2', 'M3']);
  expect(active?.fullMarkdown).toContain('发现 3 条官网动态，均跳转至微信公众号文章，正文需授权后查看（当前仅取得标题和发布日期）。');
  expect(active?.fullMarkdown).toContain('## 微信公众号文章（需授权查看正文）');
  expect(active?.fullMarkdown).toContain('以下条目由官网跳转至微信公众号，正文需微信授权后查看，当前已保留官网标题、发布日期与原文入口。');
  expect(active?.fullMarkdown).toContain('### 计算机学院并行与分布式系统研究所两篇论文获ATC\'26最佳论文奖（2026-11-24）');
  expect(active?.fullMarkdown).toContain('[查看原文](<https://www.cs.sjtu.edu.cn/news/2073.html>)');
  expect(active?.fullMarkdown).toContain('[查看原文](<https://www.cs.sjtu.edu.cn/news/2074.html>)');
  expect(active?.fullMarkdown).toContain('[查看原文](<https://www.cs.sjtu.edu.cn/news/2075.html>)');
  expect(active?.fullMarkdown).not.toContain('## 本次未覆盖的范围');
  expect(active?.fullMarkdown).not.toContain('暂无可展示');
  expect(active?.fullMarkdown).not.toContain('资格与条件');
  expect(active?.fullMarkdown).not.toContain('### M1');
  expect(active?.fullMarkdown).not.toContain('信息范围：仅取得标题和发布日期');
});

test('marks lecture with unknown eligibility uncertain under conditional preference and excludes unrelated awards', async () => {
  seedSubscription('cs-lec', 'cs-lec-pref', '只看本科生可报名的讲座');
  startScan('lec-scan', 'cs-lec');
  commitAcquisition(db, {
    scanRunId: 'lec-scan',
    status: 'partial_acquired',
    finishedAt: anchor,
    coverage: {},
    materials: [
      {
        key: 'lecture',
        originalUrl: 'https://www.cs.sjtu.edu.cn/xshd/2090.html',
        payload: {
          title: '前沿学术讲座：大模型推理优化实践',
          publishedAt: '2026-11-22',
          publishedEvidence: 'list:date_element',
          bodyText: '',
          attachmentUrls: [],
          sourceChannels: ['https://www.cs.sjtu.edu.cn/news.html'],
          contentScope: 'title_only',
        },
      },
      {
        key: 'award',
        originalUrl: 'https://www.cs.sjtu.edu.cn/news/2073.html',
        payload: {
          title: "计算机学院并行与分布式系统研究所两篇论文获ATC'26最佳论文奖",
          publishedAt: '2026-11-22',
          publishedEvidence: 'list:date_element',
          bodyText: '',
          attachmentUrls: [],
          sourceChannels: ['https://www.cs.sjtu.edu.cn/news.html'],
          contentScope: 'title_only',
        },
      },
    ],
  });

  const ready = await generateAndPublishDigest(db, {
    subscriptionId: 'cs-lec',
    scanRunId: 'lec-scan',
    preferenceVersionId: 'cs-lec-pref',
    model: {
      id: 'pref-lecture-mock',
      async generate(prompt) {
        return {
          items: prompt.items.map((item) =>
            item.title.includes('讲座')
              ? { id: item.id, decision: 'uncertain', summary: '仅取得标题，未说明本科生能否报名。' }
              : { id: item.id, decision: 'excluded' },
          ),
        };
      },
    },
  });
  expect(ready.status).toBe('ready');
  const active = readActiveDigest(db, 'cs-lec');
  expect(active?.brief).toMatchObject({
    confirmedCount: 0,
    titleOnlyCount: 0,
    discoveredCount: 0,
    uncertainCount: 1,
    text: '暂未确认符合条件的消息，另有 1 条待核实。',
  });
  expect(active?.citedMessageIds).toEqual(['M2']);
  expect(active?.fullMarkdown).toContain('## 待核实');
  expect(active?.fullMarkdown).toContain('仅取得标题，未说明本科生能否报名。');
  expect(active?.fullMarkdown).not.toContain('ATC\'26');
});

test('shows empty state text when there are truly no recent notices', async () => {
  seedSubscription('empty-site', 'empty-pref', '');
  startScan('empty-scan', 'empty-site');
  commitMaterials('empty-scan', 0);
  const ready = await generateAndPublishDigest(db, {
    subscriptionId: 'empty-site',
    scanRunId: 'empty-scan',
    preferenceVersionId: 'empty-pref',
    model: { id: 'mock', async generate() { throw new Error('unused'); } },
  });
  expect(ready.status).toBe('ready');
  const active = readActiveDigest(db, 'empty-site');
  expect(active?.brief).toMatchObject({
    confirmedCount: 0,
    titleOnlyCount: 0,
    discoveredCount: 0,
    uncertainCount: 0,
    text: '暂无可展示的消息。',
  });
  expect(active?.fullMarkdown).toContain('暂无可展示的消息。');
});

test('filters non-digest alumni bio failures and static skipped channels from coverageLines while retaining genuine notice gaps', async () => {
  seedSubscription('cs-cov', 'cs-cov-pref', '');
  startScan('cov-scan', 'cs-cov');
  commitAcquisition(db, {
    scanRunId: 'cov-scan',
    status: 'partial_acquired',
    finishedAt: anchor,
    coverage: {
      truncatedByBudget: true,
      failedTasks: [
        {
          url: 'https://www.cs.sjtu.edu.cn/zmxy-xsj/660.html',
          kind: 'detail',
          label: '夏培肃 1947届硕士校友 1991年当选中国科学院院士。电子计算机专家，中国计算机事业的奠基人之一，被誉为“中国计算机之母”。',
          reason: 'http_403',
          httpStatus: 403,
        },
        {
          url: 'https://www.cs.sjtu.edu.cn/zmxy-xsj/760.html',
          kind: 'detail',
          label: '滕尚华 1985届本科校友 南加州大学维特比工程学院计算机科学系教授，曾获“哥德尔奖”与“CCF海外科技人物奖”。',
          reason: 'network_error',
        },
        {
          url: 'https://www.cs.sjtu.edu.cn/tzgg/999.html',
          kind: 'detail',
          label: '关于开展2026年本科生科研立项申报的通知',
          reason: 'timeout',
        },
      ],
      skippedTasks: [
        {
          url: 'https://www.cs.sjtu.edu.cn/xygk.html',
          kind: 'channel',
          label: '学院概况',
          reason: 'max_list_pages',
        },
        {
          url: 'https://www.cs.sjtu.edu.cn/xyjj.html',
          kind: 'channel',
          label: '学院简介',
          reason: 'max_list_pages',
        },
        {
          url: 'https://www.cs.sjtu.edu.cn/news/2.html',
          kind: 'pagination',
          label: '学院新闻第 2 页',
          reason: 'max_list_pages',
        },
      ],
    },
    materials: [],
  });

  const ready = await generateAndPublishDigest(db, {
    subscriptionId: 'cs-cov',
    scanRunId: 'cov-scan',
    preferenceVersionId: 'cs-cov-pref',
    model: { id: 'mock', async generate() { throw new Error('unused'); } },
  });
  expect(ready.status).toBe('ready');
  const active = readActiveDigest(db, 'cs-cov');
  expect(active?.fullMarkdown).toContain('## 本次未覆盖的范围');
  expect(active?.fullMarkdown).toContain('关于开展2026年本科生科研立项申报的通知');
  expect(active?.fullMarkdown).toContain('学院新闻第 2 页');
  expect(active?.fullMarkdown).not.toContain('夏培肃');
  expect(active?.fullMarkdown).not.toContain('滕尚华');
  expect(active?.fullMarkdown).not.toContain('学院概况');
  expect(active?.fullMarkdown).not.toContain('学院简介');

  // When only static non-digest tasks were skipped/failed, do not emit the coverage section or budget fallback.
  startScan('cov-scan-clean', 'cs-cov');
  commitAcquisition(db, {
    scanRunId: 'cov-scan-clean',
    status: 'partial_acquired',
    finishedAt: anchor,
    coverage: {
      truncatedByBudget: true,
      failedTasks: [
        {
          url: 'https://www.cs.sjtu.edu.cn/zmxy-xsj/660.html',
          kind: 'detail',
          label: '夏培肃 1947届硕士校友',
          reason: 'http_403',
          httpStatus: 403,
        },
      ],
      skippedTasks: [
        {
          url: 'https://www.cs.sjtu.edu.cn/xygk.html',
          kind: 'channel',
          label: '学院概况',
          reason: 'max_list_pages',
        },
      ],
    },
    materials: [],
  });

  const cleanRun = await generateAndPublishDigest(db, {
    subscriptionId: 'cs-cov',
    scanRunId: 'cov-scan-clean',
    preferenceVersionId: 'cs-cov-pref',
    model: { id: 'mock', async generate() { throw new Error('unused'); } },
  });
  expect(cleanRun.status).toBe('ready');
  const cleanActive = readActiveDigest(db, 'cs-cov');
  expect(cleanActive?.fullMarkdown).not.toContain('## 本次未覆盖的范围');
  expect(cleanActive?.fullMarkdown).not.toContain('本轮抓取预算已用完');
});

test('readActiveDigest exposes persisted renderData and applies asOfUtc decay to renderData', async () => {
  startScan(recent);
  commitAcquisition(db, {
    scanRunId: recent,
    status: 'acquired',
    finishedAt: anchor,
    coverage: {},
    materials: [
      {
        key: 'scholarship',
        originalUrl: 'https://campus.example/cs/detail/scholarship',
        payload: {
          title: '本科生奖学金申请',
          publishedAt: '2026-11-22',
          publishedEvidence: 'detail:meta',
          bodyText: '提交申请表。',
          attachmentUrls: ['https://campus.example/cs/files/apply.pdf'],
          sourceChannels: ['https://campus.example/cs/'],
          contentScope: 'full_body',
        },
      },
      {
        key: 'summer',
        originalUrl: 'https://campus.example/cs/detail/summer',
        payload: {
          title: '暑期学校预告',
          publishedAt: '2026-11-20',
          publishedEvidence: 'detail:meta',
          bodyText: '具体申请方式另行公告。',
          attachmentUrls: [],
          sourceChannels: ['https://campus.example/cs/'],
          contentScope: 'full_body',
        },
      },
    ],
  });
  await runDigest({
    id: 'mock',
    generate: async () => ({
      items: [
        { id: 'M1', decision: 'included', focus: true, summary: '可提交奖学金申请。' },
        { id: 'M2', decision: 'included', focus: false, summary: '暑期学校预告。' },
      ],
      groups: [{ title: '学生项目', summary: '奖学金与暑期项目汇总。', itemIds: ['M1', 'M2'] }],
    }),
  });

  const active = readActiveDigest(db, site);
  expect(active?.renderData?.groups).toHaveLength(1);
  expect(active?.renderData?.materials.map((m) => ({
    title: m.title,
    publishedAt: m.publishedAt,
    archiveOnly: m.archiveOnly,
    decision: m.decision?.decision,
    focus: m.decision?.focus,
  }))).toEqual([
    {
      title: '本科生奖学金申请',
      publishedAt: '2026-11-22',
      archiveOnly: false,
      decision: 'included',
      focus: true,
    },
    {
      title: '暑期学校预告',
      publishedAt: '2026-11-20',
      archiveOnly: false,
      decision: 'included',
      focus: false,
    },
  ]);

  // As of 2026-11-28 (local Shanghai): 11-22 is 7d window (expanded), 11-20 is 8-14d archive.
  const decayed = readActiveDigest(db, site, { asOfUtc: '2026-11-28T06:00:00Z' });
  expect(decayed?.renderData?.materials).toEqual([
    expect.objectContaining({
      title: '本科生奖学金申请',
      archiveOnly: false,
      attachmentUrls: ['https://campus.example/cs/files/apply.pdf'],
    }),
    expect.objectContaining({
      title: '暑期学校预告',
      archiveOnly: true,
      attachmentUrls: [],
    }),
  ]);
});

test('generateAndPublishDigest renews generation_attempts lease during long-running model calls', async () => {
  startScan(recent);
  commitMaterials(recent, 1);

  let nowMs = Date.parse('2026-11-22T06:30:00Z');
  const { findRecoverableGeneration } = await import('../src/storage/generation-attempts.ts');

  const slowModel: DigestModel = {
    id: 'slow-heartbeat-model',
    async generate({ items }) {
      // Advance clock past initial 30s lease while the model call runs, allowing heartbeat renewal to keep it alive.
      nowMs += 20_000;
      await new Promise((resolve) => setTimeout(resolve, 25));
      nowMs += 20_000;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(findRecoverableGeneration(db, site, nowMs)).toBeUndefined();
      return {
        items: items.map(({ id }) => ({ id, decision: 'included', summary: '慢响应摘要。', focus: false })),
      };
    },
  };

  const result = await generateAndPublishDigest(db, {
    subscriptionId: site,
    scanRunId: recent,
    preferenceVersionId: 'pref',
    model: slowModel,
    clock: () => nowMs,
    leaseHeartbeatMs: 15,
  });

  expect(result.status).toBe('ready');
  const attempt = db.prepare<[string], { status: string; expiresMs: number }>(
    'SELECT status, expires_ms AS expiresMs FROM generation_attempts WHERE scan_run_id = ?',
  ).get(recent);
  expect(attempt?.status).toBe('completed');
  expect(attempt!.expiresMs).toBeGreaterThan(Date.parse('2026-11-22T06:30:00Z') + 30_000);
});
