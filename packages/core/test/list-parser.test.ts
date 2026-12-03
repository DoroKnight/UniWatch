import { expect, test } from 'vitest';
import { createPageFetcher, type FetchTransport } from '../src/acquire/fetcher.ts';
import { runAcquisitionSchedule } from '../src/acquire/scheduler.ts';
import {
  createListPageHandler,
  parseListPage,
  toDiscoveredLinks,
  type ParsedListPage,
} from '../src/parse/list-parser.ts';
import { deriveSiteScope } from '../src/scope/site-scope.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

async function* chunkOf(text: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(text, 'utf8');
}

test('uses isolated list dates and leaves event, update and description dates unconfirmed', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/cs/',
    contentType: 'text/html; charset=utf-8',
    body: '<ul>' +
      '<li><a href="/cs/detail/one">报告预告</a>活动时间：<time datetime="2026-11-22">2026-11-22</time></li>' +
      '<li><a href="/cs/detail/two">培训通知</a><span class="date">更新时间：2026-11-22</span></li>' +
      '<li><a href="/cs/detail/three">申请简章</a><p>自2026-11-22起可提交材料</p></li>' +
      '<li><a href="/cs/detail/four">合作公告</a><span class="date">2026.11.20</span></li>' +
      '</ul>',
  });
  expect(parsed.items.map(({ publishedAt }) => publishedAt)).toEqual([null, null, null, '2026-11-20']);
});

test('keeps legacy menu links out of the undated detail budget and preserves channel discovery', () => {
  const url = 'https://campus.example/notices/';
  const menuItems = Array.from({ length: 15 }, (_, index) =>
    `<li><a href="/about/${index}.htm">校务导航 ${index}</a></li>`).join('');
  const page = parseListPage({
    finalUrl: url,
    contentType: 'text/html',
    body: `<div id="nav"><ul>${menuItems}<li><a href="/news/list.htm">学校新闻</a></li></ul></div>
      <div class="big-nav"><ul><li><a href="/about/policies.htm">学校章程</a></li></ul></div>
      <main><ul><li><a href="/info/1/1.htm">最新采购公告</a></li></ul></main>`,
  });
  const discovered = toDiscoveredLinks({
    kind: 'entry', url, host: 'campus.example', priority: 0, channelUrl: url, paginationDepth: 0,
  }, page, { windowStart: '2026-11-21' });
  expect(discovered.detailLinks?.map(({ url }) => url)).toEqual(['https://campus.example/info/1/1.htm']);
  expect(discovered.channelLinks).toContainEqual(expect.objectContaining({ url: 'https://campus.example/news/list.htm' }));
});

test('keeps pagination open when undated or current notices interrupt an old streak', () => {
  const finalUrl = 'https://campus.example/cs/news';
  const parsed = parseListPage({
    finalUrl,
    contentType: 'text/html',
    body: '<ul>' +
      '<li><a href="/cs/detail/one">历史通知一</a><time>2026-11-10</time></li>' +
      '<li><a href="/cs/detail/two">历史通知二</a><time>2026-11-11</time></li>' +
      '<li><a href="/cs/detail/three">待核实通知</a></li>' +
      '<li><a href="/cs/detail/four">历史通知三</a><time>2026-11-12</time></li>' +
      '</ul><a rel="next" href="?page=2">下一页</a>',
  });
  const entry = {
    kind: 'entry', url: finalUrl, host: 'campus.example', priority: 0,
    channelUrl: finalUrl, paginationDepth: 0,
  } as const;

  expect(toDiscoveredLinks(entry, parsed, {
    windowStart: '2026-11-20', earlyStopThreshold: 3,
  }).nextPageUrl).toBe('https://campus.example/cs/news?page=2');
  expect(toDiscoveredLinks(entry, {
    ...parsed,
    items: [...parsed.items, {
      url: 'https://campus.example/cs/detail/five', title: '最新通知', publishedAt: '2026-11-22', isPinned: false,
    }],
  }, { windowStart: '2026-11-20', earlyStopThreshold: 2 }).nextPageUrl).toBe('https://campus.example/cs/news?page=2');
});

test('parses synthetic entry, channel and pagination HTML through onPage to find scholarship and page-2 summer notices', async () => {
  const replay = await createSyntheticReplayFixture();
  const fetcher = createPageFetcher({
    timeoutMs: 120,
    network: replay.network,
  });

  const parsedLists = new Map<string, ParsedListPage>();
  const fetchedDetails: string[] = [];
  const listHandler = createListPageHandler({
    onListParsed: (url, parsed) => {
      parsedLists.set(url, parsed);
    },
    onDetailFetched: (task, page) => {
      if (page.status === 'ok') fetchedDetails.push(page.finalUrl);
    },
  });

  const scheduleResult = await runAcquisitionSchedule({
    entryUrl: replay.entryUrl,
    fetcher,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    onPage: listHandler,
  });

  expect(scheduleResult.status).toBe('partial_acquired');
  expect(scheduleResult.scope.kind).toBe('path_prefix');
  expect(scheduleResult.scope.pathPrefix).toBe('/cs/');

  const entryParsed = parsedLists.get('https://campus.example/cs/');
  expect(entryParsed).toBeDefined();
  expect(entryParsed?.nextPageUrl).toBe('https://campus.example/cs/news?page=2');
  expect(entryParsed?.items).toEqual([
    {
      title: '实验室安全规定',
      url: 'https://campus.example/cs/detail/pinned',
      publishedAt: '2025-09-01',
      publishedEvidence: 'list:time',
      isPinned: true,
    },
    {
      title: '本科生奖学金申请',
      url: 'https://campus.example/cs/detail/scholarship',
      publishedAt: null,
      isPinned: false,
    },
    {
      title: '算法讲座',
      url: 'https://campus.example/cs/detail/lecture',
      publishedAt: null,
      isPinned: false,
    },
  ]);

  const page2Parsed = parsedLists.get('https://campus.example/cs/news?page=2');
  expect(page2Parsed?.items).toEqual([
    {
      title: '暑期学校预告',
      url: 'https://campus.example/cs/detail/summer',
      publishedAt: null,
      isPinned: false,
    },
  ]);

  expect(fetchedDetails).toEqual(expect.arrayContaining([
    'https://campus.example/cs/detail/scholarship',
    'https://campus.example/cs/detail/summer',
  ]));
  expect(replay.requestedPaths.filter((p) => p === '/cs/detail/scholarship')).toHaveLength(1);
  expect(replay.requestedPaths).not.toContain('/engineering/');
});

test('resolves relative candidates against finalUrl after redirect and reuses cached list candidates on 304', async () => {
  const scope = deriveSiteScope('https://campus.example/cs/', [
    '/cs/sub/list.html',
    '/cs/sub/page2.html',
    '/cs/detail/item1',
  ]);

  const html = `<!doctype html>
    <html><body>
      <main>
        <ul>
          <li><a href="../detail/item1">重定向后的通知</a> <time>2026-11-21</time></li>
        </ul>
        <a rel="next" href="page2.html">下一页</a>
      </main>
    </body></html>`;

  const transport: FetchTransport = async ({ url, headers }) => {
    if (url.pathname === '/cs/legacy-entry') {
      return { status: 301, headers: { location: '/cs/sub/list.html' } };
    }
    if (url.pathname === '/cs/sub/list.html') {
      if (headers['if-none-match'] === '"list-v1"') {
        return { status: 304, headers: { etag: '"list-v1"' } };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', etag: '"list-v1"' },
        body: chunkOf(html),
      };
    }
    return { status: 404, headers: {} };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  const cache = new Map<string, ParsedListPage>();
  const handler = createListPageHandler({ cache });

  const firstFetch = await fetcher.fetchPage({
    url: 'https://campus.example/cs/legacy-entry',
    scope,
    purpose: 'list',
  });
  expect(firstFetch.finalUrl).toBe('https://campus.example/cs/sub/list.html');

  const firstDiscovered = await handler(
    {
      kind: 'channel',
      url: 'https://campus.example/cs/legacy-entry',
      host: 'campus.example',
      priority: 0,
      channelUrl: 'https://campus.example/cs/legacy-entry',
      paginationDepth: 0,
    },
    firstFetch,
  );

  expect(firstDiscovered?.nextPageUrl).toBe('https://campus.example/cs/sub/page2.html');
  expect(firstDiscovered?.detailLinks).toEqual([
    expect.objectContaining({
      url: 'https://campus.example/cs/detail/item1',
      title: '重定向后的通知',
    }),
  ]);

  const notModifiedFetch = await fetcher.fetchPage({
    url: 'https://campus.example/cs/sub/list.html',
    scope,
    purpose: 'list',
    ifNoneMatch: '"list-v1"',
  });
  expect(notModifiedFetch.status).toBe('not_modified');

  const cachedDiscovered = await handler(
    {
      kind: 'channel',
      url: 'https://campus.example/cs/sub/list.html',
      host: 'campus.example',
      priority: 0,
      channelUrl: 'https://campus.example/cs/sub/list.html',
      paginationDepth: 0,
    },
    notModifiedFetch,
  );
  expect(cachedDiscovered?.nextPageUrl).toBe('https://campus.example/cs/sub/page2.html');
  expect(cachedDiscovered?.detailLinks).toEqual([
    expect.objectContaining({
      url: 'https://campus.example/cs/detail/item1',
      title: '重定向后的通知',
    }),
  ]);

  // Direct parseListPage also supports RSS and Atom feeds (using pubDate/published, never Atom updated).
  const rssParsed = parseListPage({
    finalUrl: 'https://campus.example/cs/feed.xml',
    contentType: 'application/rss+xml',
    body: `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>学院通知</title>
        <item>
          <title>RSS 奖学金通知</title>
          <link>/cs/detail/rss-1</link>
          <pubDate>Sun, 22 Nov 2026 08:00:00 +0800</pubDate>
        </item>
      </channel></rss>`,
  });
  expect(rssParsed.items).toEqual([
    {
      title: 'RSS 奖学金通知',
      url: 'https://campus.example/cs/detail/rss-1',
      publishedAt: '2026-11-22',
      publishedEvidence: 'feed:pubDate',
      isPinned: false,
    },
  ]);

  const atomParsed = parseListPage({
    finalUrl: 'https://campus.example/cs/atom.xml',
    contentType: 'application/atom+xml',
    body: `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>Atom 仅 updated 条目</title>
          <link rel="alternate" href="/cs/detail/atom-1"/>
          <updated>2026-11-22T08:00:00Z</updated>
        </entry>
      </feed>`,
  });
  expect(atomParsed.items).toEqual([
    {
      title: 'Atom 仅 updated 条目',
      url: 'https://campus.example/cs/detail/atom-1',
      publishedAt: null,
      isPinned: false,
    },
  ]);
});

test('extracts definition-list rows and removes entire nested complementary sections', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<main>
      <div class="col_menu"><div>最新消息</div><div><ul>
        <li><a href="/info/1/9.htm">侧栏推荐</a><span class="date">2026-11-23</span></li>
      </ul></div></div>
      <dl><dd><a href="/info/1/1.htm">公开公告</a><span>2026-11-22</span></dd></dl>
      <aside><ul><li><a href="/info/1/8.htm">相关文章</a></li></ul></aside>
      <ul><li><a href="/info/1/2.htm">后续公告</a><span>2026-11-23</span></li></ul>
    </main>`,
  });

  expect(parsed.items.map(({ title, publishedAt }) => [title, publishedAt])).toEqual([
    ['公开公告', '2026-11-22'],
    ['后续公告', '2026-11-23'],
  ]);
});

test('keeps a same-origin card date when a duplicate image card appeared first', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<main><ul>
      <li><a href="/info/1/1.htm"><img alt="" src="/photo.jpg">获奖名单</a></li>
      <li><a href="/info/1/1.htm"><span>2026-11-21</span>获奖名单</a></li>
      <li><a href="/info/1/2.htm"><h3>教学通知</h3><div class="sj"><p>2026/11/22</p></div></a></li>
      <li><a href="/info/1/3.htm"><h3>报名说明</h3><p>截止时间：<span>2026-11-23</span></p></a></li>
    </ul></main>`,
  });

  expect(parsed.items.map(({ title, publishedAt }) => [title, publishedAt])).toEqual([
    ['获奖名单', '2026-11-21'],
    ['教学通知', '2026-11-22'],
    ['报名说明', null],
  ]);
});

test('pairs sibling date and title li elements inside flat multi-column ul notice rows', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/index',
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html><body><main>
      <ul class="newsList">
        <li class="span2">2026-11-21</li>
        <li class="span1"><a href="/news/view/101">研习营活动报名通知</a></li>
      </ul>
      <ul class="newsList">
        <li class="span2">2024-11-11</li>
        <li class="span1"><b class="zd">【置顶】</b><a href="/news/view/99">旧置顶说明</a></li>
      </ul>
    </main></body></html>`,
  });
  expect(parsed.items).toEqual([
    {
      title: '研习营活动报名通知',
      url: 'https://campus.example/news/view/101',
      publishedAt: '2026-11-21',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
    {
      title: '旧置顶说明',
      url: 'https://campus.example/news/view/99',
      publishedAt: '2024-11-11',
      publishedEvidence: 'list:item_text',
      isPinned: true,
    },
  ]);
});

test('extracts dates inside whole-card anchor items and repeating div.item card lists', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html><body><main>
      <ul>
        <li><a href="info/1.htm"><div class="time">2026-11-23</div><div class="con"><h5>创新中心成果发布</h5></div></a></li>
        <li><a href="info/2.htm"><h3>获奖结果公示</h3><em>2026-11-22</em></a></li>
        <li><a href="https://feature.campus.example/info/3.htm"><h3>专题报道</h3><div class="time">2026-11-23</div></a></li>
        <li><a href="https://feature.campus.example/info/4.htm">联合活动通知</a><span class="date">2026-11-22</span></li>
      </ul>
      <div class="list">
        <div class="item"><div class="t"><a href="/2026/1123/c1a2/page.htm">主题活动通知</a></div><div class="d">2026.11.23</div></div>
        <div class="item"><div class="t"><a href="/2026/1117/c1a1/page.htm">往期活动通知</a></div><div class="d">2026.11.17</div></div>
      </div>
    </main></body></html>`,
  });
  expect(parsed.items).toEqual([
    {
      title: '创新中心成果发布',
      url: 'https://campus.example/news/info/1.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:date_element',
      isPinned: false,
    },
    {
      title: '获奖结果公示',
      url: 'https://campus.example/news/info/2.htm',
      publishedAt: '2026-11-22',
      publishedEvidence: 'list:date_element',
      isPinned: false,
    },
    {
      title: '专题报道',
      url: 'https://feature.campus.example/info/3.htm',
      publishedAt: null,
      isPinned: false,
    },
    {
      title: '联合活动通知',
      url: 'https://feature.campus.example/info/4.htm',
      publishedAt: '2026-11-22',
      publishedEvidence: 'list:date_element',
      isPinned: false,
    },
    {
      title: '主题活动通知',
      url: 'https://campus.example/2026/1123/c1a2/page.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
    {
      title: '往期活动通知',
      url: 'https://campus.example/2026/1117/c1a1/page.htm',
      publishedAt: '2026-11-17',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
  ]);
});


test('recognizes split dates in same-origin whole-card links without trusting event or external dates', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<ul>
      <li><a href="/info/1/1.htm"><div class="time"><div class="day">23</div><div class="month">2026-11</div></div><div class="title">校园活动公告</div></a></li>
      <li><a href="/info/1/2.htm"><div class="time"><div>24</div><div>2026-11</div></div><p>活动时间：2026-11-24</p><h3>活动预告</h3></a></li>
      <li><a href="https://external.example/info/1/3.htm"><div class="time"><div>25</div><div>2026-11</div></div><h3>外站报道</h3></a></li>
    </ul>`,
  });
  expect(parsed.items.map(({ publishedAt }) => publishedAt)).toEqual(['2026-11-23', null, null]);
});

test('reads the date in legacy time badges while respecting semantic dates and malformed values', () => {
  const page = parseListPage({
    finalUrl: 'https://campus.example/notices/',
    contentType: 'text/html',
    body: `<ul>
      <li><a href="/info/1/1.htm"><time><span>23</span>2026.11</time><h4>采购公告</h4></a></li>
      <li><a href="/info/1/2.htm"><time datetime="2026-11-22"><span>23</span>2026.11</time><h4>采购结果</h4></a></li>
      <li><a href="/info/1/3.htm"><time class="event-time"><span>23</span>2026.11</time><h4>活动预告</h4></a></li>
      <li><a href="/info/1/4.htm"><time><span>31</span>2026.11</time><h4>修订公告</h4></a></li>
    </ul>`,
  });
  expect(page.items.map(({ title, publishedAt }) => [title, publishedAt])).toEqual([
    ['采购公告', '2026-11-23'], ['采购结果', '2026-11-22'], ['活动预告', null], ['修订公告', null],
  ]);
});

test('discovers notice rows in plain tables and repeated wrappers without treating layout links as notices', () => {
  const page = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<main>
      <table><tr><td><a href="/about">学校介绍</a></td><td>学校概况</td></tr></table>
      <table>
        <tr><td colspan="2">· <a href="/info/1/1.htm">教务通知</a></td><td><strong>2026-11-23</strong></td></tr>
        <tr><td>· <a href="/info/1/2.htm">待核实公告</a></td><td>2026-11-22</td><td>2026-11-23</td></tr>
        <tr><td>· <a href="/info/1/3.htm">活动预告</a> 报名截止：</td><td>2026-11-23</td></tr>
      </table>
      <div><div class="items"><a href="/info/2/1.htm">科研简讯</a></div>
           <div class="items"><a href="/info/2/2.htm">讲座公告</a></div></div>
    </main>`,
  });
  expect(page.items.map(({ title, publishedAt }) => [title, publishedAt])).toEqual([
    ['教务通知', '2026-11-23'], ['待核实公告', null], ['活动预告', null],
    ['科研简讯', null], ['讲座公告', null],
  ]);
});

test('finds dated whole-link rows and pairs isolated sibling dates within a definition list', () => {
  const page = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<main><div>
       <a class="entry-row" href="/entries/1"><span class="entry-title">学院获奖名单</span><span class="entry-date">2026-11-23</span></a>
       <a class="entry-row" href="/entries/2"><div class="record-date"><b>2026.11</b><i>22</i></div><span class="entry-title">项目申报</span><span>本科生</span></a>
       <a class="entry-row" href="/entries/3"><span class="entry-title">活动预告</span><div class="event-date">2026-11-23</div></a>
    </div><ul>
       <li><a href="/info/3/1.htm"><div class="article-date"><span>21</span><b>2026-11</b></div><h3>试卷安排</h3></a></li>
    </ul>
    <dl><dd><a href="/features/1">校园故事</a></dd><dd>报道摘要，活动于 2026/11/20 举办。</dd>
       <dd><span><font>2026/11/23</font></span><span>编辑部</span></dd></dl>
    <dl><dd><a href="/features/2">发布待核实</a></dd><dd><span>报名截止：<font>2026/11/23</font></span></dd></dl>
    </main>`,
  });
  expect(page.items.map(({ title, publishedAt }) => [title, publishedAt])).toEqual([
    ['学院获奖名单', '2026-11-23'], ['项目申报', '2026-11-22'],
    ['试卷安排', '2026-11-21'], ['校园故事', '2026-11-23'], ['发布待核实', null],
  ]);
});

test('honours publication roles and evidence strength in grouped definition-list rows', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/', contentType: 'text/html',
    body: `<main>
      <dl><dd><a href="/notices/1">往期公告</a></dd>
          <dd><time itemprop="dateModified" datetime="2026-11-23">2026-11-23</time></dd></dl>
      <dl><dd><a href="/notices/2">活动预告</a></dd>
          <dd><span>活动日期</span><span>2026-11-23</span></dd></dl>
      <dl><dd><a href="/notices/3"><time itemprop="datePublished" datetime="2026-11-19"></time>历史通知</a></dd>
          <dd><span>2026-11-23</span></dd></dl>
      <dl><dd><a href="/notices/4">会议日历</a></dd>
          <dd><span><time itemprop="startDate">2026-11-23</time></span></dd></dl>
      <dl><dd><a href="/notices/5">院系新闻</a></dd>
          <dd><span class="updated_date">2026-11-23</span></dd></dl>
      <dl><dd><a href="/notices/6">更正公告</a></dd>
          <dd><span>修改日期</span><span>2026-11-23</span></dd></dl>
    </main>`,
  });
  expect(parsed.items.map(({ title, publishedAt, publishedEvidence }) => [title, publishedAt, publishedEvidence])).toEqual([
    ['往期公告', null, undefined], ['活动预告', null, undefined],
    ['历史通知', '2026-11-19', 'list:time'], ['会议日历', null, undefined],
    ['院系新闻', null, undefined], ['更正公告', null, undefined],
  ]);
});

test('requires publication evidence when list rows contain event or external teaser dates', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/', contentType: 'text/html',
    body: `<ul>
      <li><a href="/notices/1">校内讲座</a><span>活动时间：</span>
           <div class="news_date"><span>23</span><span>2026.11</span></div></li>
      <li><a href="/notices/2"><h3>体育活动</h3><div class="event"><span class="notice-date">2026-11-23</span></div></a></li>
      <li><a href="https://external.example/notices/3">外校预告<time datetime="2026-11-23">2026-11-23</time></a></li>
      <li><a href="https://external.example/notices/4">校际联办</a><time datetime="2026-11-22">2026-11-22</time></li>
      <li><a href="/notices/5">近期新闻</a>地点：报告厅
           <time property="article:published_time" datetime="2026-11-21">2026-11-21</time></li>
    </ul>`,
  });
  expect(parsed.items.map(({ publishedAt }) => publishedAt)).toEqual([null, null, null, '2026-11-22', '2026-11-21']);
});

test('keeps a large group of dated direct links in order and excludes a different row class', () => {
  const datedLink = (id: number, rowClass: string) =>
    `<a class="${rowClass}" href="/notices/${id}"><span class="notice-title">通知 ${id}</span><span class="notice-date">2026-11-23</span></a>`;
  const links = Array.from({ length: 1200 }, (_, index) => datedLink(index + 1, 'notice-row')).join('');
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/', contentType: 'text/html',
    body: `<main><div>${links}${datedLink(0, 'feature-row')}</div></main>`,
  });
  expect(parsed.items).toHaveLength(1200);
  expect(parsed.items[0]).toMatchObject({ url: 'https://campus.example/notices/1', publishedAt: '2026-11-23' });
  expect(parsed.items.at(-1)).toMatchObject({ url: 'https://campus.example/notices/1200', publishedAt: '2026-11-23' });
});

test('excludes unconditionally hidden CSS subtrees while keeping navigation, pagination, visible copies, and responsive content', () => {
  const entryUrl = 'https://campus.example/channel/list.htm';
  const html = `<!doctype html><html><body>
    <nav>
      <div class="d-none d-xl-block">
        <ul><li><a href="/news/list.htm">学院新闻</a></li></ul>
      </div>
    </nav>
    <main>
      <div class="col-lg-4 d-none">
        <div class="d-lg-block">
          <ul>
            <li><a href="/info/2/hidden-bs.htm">隐藏热门推荐</a></li>
            <li><a href="/info/1/shared.htm">侧栏副本</a></li>
          </ul>
        </div>
      </div>
      <div class="d-none d-print-block"><ul><li><a href="/info/2/print-only.htm">仅打印可见</a><span>2026-11-23</span></li></ul></div>
      <div class="hidden"><ul><li><a href="/info/2/hidden-cls.htm">无断点隐藏</a><span>2026-11-23</span></li></ul></div>
      <div class="is-hidden"><ul><li><a href="/info/2/bulma-hidden.htm">Bulma隐藏</a><span>2026-11-23</span></li></ul></div>
      <div style="padding: 8px; display: none;"><ul><li><a href="/info/2/hidden-inline.htm">内联隐藏</a><span>2026-11-23</span></li></ul></div>
      <div style="display: none !important; display: block;"><ul><li><a href="/info/2/hidden-important.htm">重要声明隐藏</a><span>2026-11-23</span></li></ul></div>
      <template><ul><li><a href="/info/2/in-template.htm">模板占位</a><span>2026-11-23</span></li></ul></template>

      <ul>
        <li><a href="/info/1/visible.htm">主列表可见通知</a><span>2026-11-23</span></li>
        <li><a href="/info/1/shared.htm">主列表完整标题通知</a><span>2026-11-23</span></li>
      </ul>
      <div class="d-none d-lg-block">
        <ul><li><a href="/info/1/bs-wide.htm">宽屏可见公告</a><span>2026-11-23</span></li></ul>
      </div>
      <div class="hidden md:flex">
        <ul><li><a href="/info/1/tw-wide.htm">宽屏列表公告</a><span>2026-11-23</span></li></ul>
      </div>
      <div class="d-lg-none">
        <ul><li><a href="/info/1/mobile-only.htm">移动版公告</a><span>2026-11-23</span></li></ul>
      </div>
      <div style="display: none; display: block;">
        <ul><li><a href="/info/1/inline-shown.htm">内联覆盖显示</a><span>2026-11-23</span></li></ul>
      </div>
      <a rel="next" href="list/2.htm">下一页</a>
    </main>
  </body></html>`;

  const parsed = parseListPage({
    finalUrl: entryUrl,
    contentType: 'text/html; charset=utf-8',
    body: html,
  });

  expect(parsed.navigationLinks).toContain('https://campus.example/news/list.htm');
  expect(parsed.channelLinks).toContainEqual(expect.objectContaining({ url: 'https://campus.example/news/list.htm' }));
  expect(parsed.nextPageUrl).toBe('https://campus.example/channel/list/2.htm');
  expect(parsed.items).toEqual([
    {
      title: '主列表可见通知',
      url: 'https://campus.example/info/1/visible.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
    {
      title: '主列表完整标题通知',
      url: 'https://campus.example/info/1/shared.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
    {
      title: '宽屏可见公告',
      url: 'https://campus.example/info/1/bs-wide.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
    {
      title: '宽屏列表公告',
      url: 'https://campus.example/info/1/tw-wide.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
    {
      title: '移动版公告',
      url: 'https://campus.example/info/1/mobile-only.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
    {
      title: '内联覆盖显示',
      url: 'https://campus.example/info/1/inline-shown.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:item_text',
      isPinned: false,
    },
  ]);

  const discovered = toDiscoveredLinks({
    kind: 'entry',
    url: entryUrl,
    host: 'campus.example',
    priority: 0,
    channelUrl: entryUrl,
    paginationDepth: 0,
  }, parsed, { windowStart: '2026-11-22' });

  expect(discovered.detailLinks?.map(({ url }) => url)).toEqual([
    'https://campus.example/info/1/visible.htm',
    'https://campus.example/info/1/shared.htm',
    'https://campus.example/info/1/bs-wide.htm',
    'https://campus.example/info/1/tw-wide.htm',
    'https://campus.example/info/1/mobile-only.htm',
    'https://campus.example/info/1/inline-shown.htm',
  ]);
  expect(discovered.nextPageUrl).toBe('https://campus.example/channel/list/2.htm');
});

test('extracts repeated homogeneous div cards, duplicate same-URL anchors, unclassed block-links, and split dates while guarding contexts', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/jobs/list.html',
    contentType: 'text/html; charset=utf-8',
    body: `<main>
      <div class="infoList">
        <div class="infoItem">
          <div class="left">
            <a class="tit" href="/f/recruitmentinfo/show?recruitmentId=u1">甲公司2027校园招聘</a>
            <span class="time">2026-11-24</span>
          </div>
          <a class="detail-btn" href="/f/recruitmentinfo/show?recruitmentId=u1">查看详情</a>
        </div>
        <div class="infoItem">
          <div class="left">
            <a class="tit" href="/f/recruitmentinfo/show?recruitmentId=u2">乙研究所招聘</a>
            <span class="time">2026-11-23</span>
          </div>
          <a class="detail-btn" href="/f/recruitmentinfo/show?recruitmentId=u2">详情</a>
        </div>
      </div>

      <div class="zp_list">
        <div class="zp_list_li">
          <a class="eName" href="/f/recruitmentinfo/show?recruitmentId=d1" title="丙单位招聘简章">
            <div class="date"><div class="month">11-24</div><div class="year">2026</div></div>
            <div class="zp_list_li_title">丙单位招聘简章</div>
          </a>
        </div>
        <div class="zp_list_li">
          <a class="eName" href="/f/recruitmentinfo/show?recruitmentId=d2" title="丁单位招聘">
            <div class="date"><div class="month">11-23</div><div class="year">2026</div></div>
            <div class="zp_list_li_title">丁单位招聘</div>
          </a>
        </div>
      </div>

      <div class="multi-wrap">
        <div class="multi-item">
          <a href="/info/1/diff1.htm">多链接一</a>
          <a href="/info/1/diff2.htm">多链接二</a>
          <span>2026-11-24</span>
        </div>
        <div class="multi-item">
          <a href="/info/1/diff3.htm">多链接三</a>
          <a href="/info/1/diff4.htm">多链接四</a>
          <span>2026-11-24</span>
        </div>
      </div>

      <div class="col-sm-9">
        <a href="https://campus.example/21248580.html">
          <div class="pp-box">
            <div class="pp-box-time"><span>2026.11</span><p>24</p></div>
            <h5>直连卡片标题一</h5>
          </div>
        </a>
        <a href="https://campus.example/21248581.html">
          <div class="pp-box">
            <div class="pp-box-time"><span>2026.11</span><p>23</p></div>
            <h5>直连卡片标题二</h5>
          </div>
        </a>
      </div>

      <ul>
        <li>
          <div class="news-date-li">24<br><span>2026-11</span></div>
          <a href="/info/1015/90038.htm">竖排拆行日期新闻</a>
        </li>
        <li>
          <a href="/2026/1124/c6a205359/page.htm">下划线时间类新闻</a>
          <div class="news_time"><span>2026-11-24</span></div>
        </li>
        <li>
          <a href="/info/1/event-only.htm">仅活动时间通知</a>
          <div class="news_time">活动时间：2026-11-24</div>
        </li>
        <li>
          <a href="/info/1/deadline-only.htm">仅截止时间通知</a>
          <div class="news_time">deadline: 2026-11-24</div>
        </li>
      </ul>
    </main>`,
  });

  expect(parsed.items.map(({ url, publishedAt }) => [new URL(url).pathname + new URL(url).search, publishedAt])).toEqual([
    ['/f/recruitmentinfo/show?recruitmentId=u1', '2026-11-24'],
    ['/f/recruitmentinfo/show?recruitmentId=u2', '2026-11-23'],
    ['/f/recruitmentinfo/show?recruitmentId=d1', '2026-11-24'],
    ['/f/recruitmentinfo/show?recruitmentId=d2', '2026-11-23'],
    ['https://campus.example/21248580.html'.replace('https://campus.example', ''), '2026-11-24'],
    ['https://campus.example/21248581.html'.replace('https://campus.example', ''), '2026-11-23'],
    ['/info/1015/90038.htm', '2026-11-24'],
    ['/2026/1124/c6a205359/page.htm', '2026-11-24'],
    ['/info/1/event-only.htm', null],
    ['/info/1/deadline-only.htm', null],
  ]);
  expect(parsed.items.some(({ url }) => url.includes('diff1'))).toBe(false);
});

test('scopes primary paginated columns while keeping menu-only .list-left excluded and avoiding self-exclusion', () => {
  // 1. Paginated .pull-left.list-left + cross-channel .pull-right.list-right
  const hrbeuLike = parseListPage({
    finalUrl: 'https://campus.example/xw.htm',
    contentType: 'text/html',
    body: `<title>新闻-学院新闻</title>
      <div class="container">
        <div class="pull-left list-left">
          <ul class="news-ul-list">
            <li><div class="news-date-li">24<br><span>2026-11</span></div><a href="/info/1015/90038.htm">主栏新闻一</a></li>
            <li><div class="news-date-li">23<br><span>2026-11</span></div><a href="/info/1015/90034.htm">主栏新闻二</a></li>
          </ul>
          <div class="pb_sys_common"><a class="next" href="/xw/2.htm">下一页</a></div>
        </div>
        <div class="pull-right list-right">
          <div class="list-news-tt"><a href="/xw/yw.htm">新闻最新 更多&gt;</a></div>
          <ul class="list-news-list">
            <li><a href="/info/1141/90035.htm">跨栏目侧栏推荐</a></li>
          </ul>
        </div>
      </div>`,
  });
  expect(hrbeuLike.items.map(({ url, publishedAt }) => [url, publishedAt])).toEqual([
    ['https://campus.example/info/1015/90038.htm', '2026-11-24'],
    ['https://campus.example/info/1015/90034.htm', '2026-11-23'],
  ]);

  // 2. Menu-only .list-left (.list-left-ul) stays excluded
  const menuLeft = parseListPage({
    finalUrl: 'https://campus.example/tzgg.htm',
    contentType: 'text/html',
    body: `<div class="list-left">
        <ul class="list-left-ul">
          <li><a href="/col/a.htm">子栏目甲</a></li>
          <li><a href="/col/b.htm">子栏目乙</a></li>
        </ul>
      </div>
      <main><ul>
        <li><a href="/info/1/1001.htm">正文通知</a><span>2026-11-23</span></li>
      </ul></main>`,
  });
  expect(menuLeft.items.map(({ url }) => url)).toEqual(['https://campus.example/info/1/1001.htm']);

  // 3. Paginated .n_left + .n_right ("最新更新")
  const hnuLike = parseListPage({
    finalUrl: 'https://campus.example/xw/zhxw.htm',
    contentType: 'text/html',
    body: `<title>综合新闻-大学新闻网</title>
      <div class="wrap">
        <div class="n_left">
          <ul class="list11">
            <li><a href="/info/1003/40406.htm">主列一</a><span>2026-11-23</span></li>
            <li><a href="/info/1003/40405.htm">主列二</a><span>2026-11-23</span></li>
          </ul>
          <div class="pb_sys_common"><a href="/xw/zhxw/2.htm">下一页</a></div>
        </div>
        <div class="n_right">
          <h3 class="h3-1">最新更新</h3>
          <ul class="list12">
            <li><a href="/info/1007/40414.htm">跨栏侧栏最新</a><span>2026-11-24</span></li>
          </ul>
        </div>
      </div>`,
  });
  expect(hnuLike.items.map(({ url }) => url)).toEqual([
    'https://campus.example/info/1003/40406.htm',
    'https://campus.example/info/1003/40405.htm',
  ]);

  // 4. Empty primary list container + sibling "最新动态" / "媒体聚焦"
  const emptyPrimary = parseListPage({
    finalUrl: 'https://campus.example/tzgg/list.htm',
    contentType: 'text/html',
    body: `<title>通知公告</title>
      <div class="col_path"><a href="/main.htm">首页</a><a href="/tzgg/list.htm">通知公告</a></div>
      <div class="mod">
        <div class="col_news_list listcon">
          <div frag="窗口6" portletmode="simpleList"><!-- No Data --></div>
        </div>
        <div class="mr">
          <div class="mrpost">
            <div class="tt"><h3 class="tit"><span class="title">最新动态</span></h3></div>
            <div class="con"><ul><li><a href="/2026/1123/c1300a1/page.htm">要闻一</a><span>2026-11-23</span></li></ul></div>
          </div>
          <div class="mrpost">
            <div class="tt"><h3 class="tit"><span class="title">媒体高校</span></h3></div>
            <div class="con"><ul><li><a href="/2026/1123/c1300a2/page.htm">媒体二</a><span>2026-11-23</span></li></ul></div>
          </div>
        </div>
      </div>`,
  });
  expect(emptyPrimary.items).toEqual([]);

  // 5. Self-exclusion guard: page whose own channel title IS "最新动态" keeps its items
  const ownTitleLatest = parseListPage({
    finalUrl: 'https://campus.example/zxdt/list.htm',
    contentType: 'text/html',
    body: `<title>最新动态</title>
      <div class="container">
        <div class="section">
          <h3>最新动态</h3>
          <ul>
            <li><a href="/news/1.htm">本栏正例一</a><span>2026-11-24</span></li>
            <li><a href="/news/2.htm">本栏正例二</a><span>2026-11-23</span></li>
          </ul>
        </div>
      </div>`,
  });
  expect(ownTitleLatest.items.map(({ url }) => url)).toEqual([
    'https://campus.example/news/1.htm',
    'https://campus.example/news/2.htm',
  ]);
});

test('extracts dated table rows with non-DETAIL_URL_RE paths such as UUID HTML URLs', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/suda_news/sdyw/index.html',
    contentType: 'text/html',
    body: `<table><tbody>
      <tr>
        <td>2026-11-24</td>
        <td><a href="/suda_news/sdyw/202611/68d01829-c844-4d35-b309-89188cac8945.html">捐赠签约仪式</a></td>
        <td>宣传部</td>
      </tr>
      <tr>
        <td>2026-11-23</td>
        <td><a href="/suda_news/sdyw/202611/9a2417bc-6001-46e1-8542-2a3b9236da75.html">校马联赛开跑</a></td>
        <td>体育学院</td>
      </tr>
    </tbody></table>`,
  });

  expect(parsed.items).toEqual([
    {
      title: '捐赠签约仪式',
      url: 'https://campus.example/suda_news/sdyw/202611/68d01829-c844-4d35-b309-89188cac8945.html',
      publishedAt: '2026-11-24',
      publishedEvidence: 'list:date_element',
      isPinned: false,
    },
    {
      title: '校马联赛开跑',
      url: 'https://campus.example/suda_news/sdyw/202611/9a2417bc-6001-46e1-8542-2a3b9236da75.html',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:date_element',
      isPinned: false,
    },
  ]);
});

test('keeps valid paths containing search/print/close substrings while still excluding action links', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<ul>
      <li><a href="/research-/1/20261123/3500.html">外国文学学术研讨会召开</a><span>2026-11-23</span></li>
      <li><a href="/research/2026/1001.html">科研成果发布</a><span>2026-11-23</span></li>
      <li><a href="/preprint/2026/1002.html">预印本平台开放公告</a><span>2026-11-23</span></li>
      <li><a href="/disclose/2026/1003.html">信息公开年度报告</a><span>2026-11-23</span></li>
      <li><a href="/search.jsp?q=1">站内检索</a><span>2026-11-23</span></li>
      <li><a href="/sitesearch/index.html">全文检索</a><span>2026-11-23</span></li>
      <li><a href="/websearch.htm">网页搜索</a><span>2026-11-23</span></li>
      <li><a href="/ssoLogin.jsp">统一认证登录</a><span>2026-11-23</span></li>
      <li><a href="/print.html">打印本页</a><span>2026-11-23</span></li>
      <li><a href="/close.jsp">关闭窗口</a><span>2026-11-23</span></li>
    </ul>`,
  });

  expect(parsed.items.map(({ url, publishedAt }) => [new URL(url).pathname, publishedAt])).toEqual([
    ['/research-/1/20261123/3500.html', '2026-11-23'],
    ['/research/2026/1001.html', '2026-11-23'],
    ['/preprint/2026/1002.html', '2026-11-23'],
    ['/disclose/2026/1003.html', '2026-11-23'],
  ]);

  const parsedMultiAnchorRow = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<ul>
      <li class="clear in-xy">
        <div class="in-list-l">
          <h3><a href="/research-/1/20261123/3500.html">外国文学学术研讨会召开</a></h3>
          <p><span>2026.11.23</span></p>
        </div>
        <h5 class="in-list-r"><a href="/research-/1/20261123/3500.html">详情浏览</a></h5>
      </li>
    </ul>`,
  });

  expect(parsedMultiAnchorRow.items.map(({ url }) => new URL(url).pathname)).toEqual([
    '/research-/1/20261123/3500.html',
  ]);
});

test('upgrades same-host http item links on https list pages', () => {
  const parsed = parseListPage({
    finalUrl: 'https://news.example.edu.cn/yw.htm',
    contentType: 'text/html',
    body: `<ul>
      <li><a href="http://news.example.edu.cn/info/1002/888.htm">校园学术报告会通知</a><span>2026-11-24</span></li>
    </ul>`,
  });

  expect(parsed.items).toMatchObject([
    {
      url: 'https://news.example.edu.cn/info/1002/888.htm',
      title: '校园学术报告会通知',
      publishedAt: '2026-11-24',
    },
  ]);
});

test('excludes generic top nav bars (.nav, .navbar, .nav-box) without starving undated detail budgets', () => {
  const navLinks = Array.from({ length: 16 }, (_, idx) =>
    `<li><a href="/col/c${idx + 1}/list.html">栏目${idx + 1}</a></li>`).join('');
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/col/notice/list.html',
    contentType: 'text/html',
    body: `
      <div class="nav-box">
        <div class="nav pc">
          <ul>${navLinks}</ul>
        </div>
      </div>
      <div class="navbar"><a href="/extra/guide.html">办事指南</a></div>
      <main>
        <ul>
          <li><a href="/info/2026/901.html">关于开展秋季教学检查的通知</a></li>
          <li><a href="/info/2026/902.html">关于举办创新创业大赛的通知</a></li>
        </ul>
      </main>`,
  });

  expect(parsed.navigationLinks).toContain('https://campus.example/col/c1/list.html');
  expect(parsed.navigationLinks).toContain('https://campus.example/extra/guide.html');
  expect(parsed.channelLinks.map((c) => c.url)).toContain('https://campus.example/col/c1/list.html');
  expect(parsed.items.map((item) => new URL(item.url).pathname)).toEqual([
    '/info/2026/901.html',
    '/info/2026/902.html',
  ]);

  const discovered = toDiscoveredLinks(
    { id: 't1', kind: 'channel', url: parsed.finalUrl, channelUrl: parsed.finalUrl, depth: 0 },
    parsed,
    { windowStart: '2026-11-22', maxUndatedDetailsPerChannel: 15 },
  );
  expect(discovered.detailLinks.map((d) => new URL(d.url).pathname)).toEqual([
    '/info/2026/901.html',
    '/info/2026/902.html',
  ]);

  const misnamedNavWrapper = parseListPage({
    finalUrl: 'https://campus.example/news/',
    contentType: 'text/html',
    body: `<div class="nav">
      <main>
        <ul>
          <li><a href="/info/1001/2001.htm">第一条校内通知</a><span>2026-11-24</span></li>
          <li><a href="/info/1001/2002.htm">第二条校内通知</a><span>2026-11-24</span></li>
          <li><a href="/info/1001/2003.htm">第三条校内通知</a><span>2026-11-24</span></li>
        </ul>
        <div class="pagination"><a class="next" href="/news/2.htm">下一页</a></div>
      </main>
    </div>`,
  });
  expect(misnamedNavWrapper.items).toHaveLength(3);
  expect(misnamedNavWrapper.nextPageUrl).toBe('https://campus.example/news/2.htm');
});

test('extracts unique leaf publication date when row has extra sibling metadata and rejects non-publication cues', () => {
  const parsed = parseListPage({
    finalUrl: 'https://career.example/correcruit/index.html',
    contentType: 'text/html',
    body: `<ul>
      <li>
        <div class="row_title">
          <a class="lizw" href="/correcruit/content/id/47256.html">2026年校园招聘简章</a>
          <a class="ligs" href="/company/100.html">示范研究院</a>
        </div>
        <p>2026-11-24</p>
        <div class="row_detail"><span>天津市 / 科研院所 / 面议元</span></div>
      </li>
      <li>
        <div class="row_title">
          <a class="lizw" href="/correcruit/content/id/47257.html">截至本月报名的招聘项目</a>
          <a class="ligs" href="/company/101.html">第二单位</a>
        </div>
        <span>截止时间：</span><p>2026-11-24</p>
        <div class="row_detail"><span>地点：滨海新区</span></div>
      </li>
      <li>
        <div class="row_title">
          <a class="lizw" href="/correcruit/content/id/47258.html">双日期冲突招聘会</a>
          <a class="ligs" href="/company/102.html">第三单位</a>
        </div>
        <p>2026-11-22</p>
        <p>2026-11-28</p>
      </li>
    </ul>`,
  });

  expect(parsed.items.map(({ url, publishedAt, publishedEvidence }) => ({
    path: new URL(url).pathname,
    publishedAt,
    publishedEvidence,
  }))).toEqual([
    { path: '/correcruit/content/id/47256.html', publishedAt: '2026-11-24', publishedEvidence: 'list:date_element' },
    { path: '/correcruit/content/id/47257.html', publishedAt: null, publishedEvidence: undefined },
    { path: '/correcruit/content/id/47258.html', publishedAt: null, publishedEvidence: undefined },
  ]);
});

test('extracts leaf div standalone date inside whole-card anchor links and strips it from title', () => {
  const parsed = parseListPage({
    finalUrl: 'https://news.example.edu.cn/list.html',
    contentType: 'text/html',
    body: `<ul class="list">
      <li class="list-li">
        <a href="/news/detail?id=1">
          <div class="col-l">关于开展校园公开招聘的通知</div>
          <div class="col-r">
            <div class="col-r-l"></div>
            <div class="col-r-r">2026-11-24</div>
          </div>
        </a>
      </li>
      <li class="list-li">
        <a href="/news/detail?id=2">
          <div class="col-l">截止时间：公开招聘报名</div>
          <div class="col-r"><div>2026-11-24</div></div>
        </a>
      </li>
      <li class="list-li">
        <a href="/news/detail?id=3">
          <div class="col-l">双日期冲突卡片</div>
          <div class="col-r"><div>2026-11-22</div><div>2026-11-24</div></div>
        </a>
      </li>
    </ul>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt, publishedEvidence }) => ({
    query: new URL(url).search,
    title,
    publishedAt,
    publishedEvidence,
  }))).toEqual([
    { query: '?id=1', title: '关于开展校园公开招聘的通知', publishedAt: '2026-11-24', publishedEvidence: 'list:date_element' },
    { query: '?id=2', title: '截止时间：公开招聘报名', publishedAt: null, publishedEvidence: undefined },
    { query: '?id=3', title: '双日期冲突卡片', publishedAt: null, publishedEvidence: undefined },
  ]);
});

test('extracts WordPress cards with empty overlay links and javascript:void(0) date pills while guarding negative cases', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/zh/news',
    contentType: 'text/html',
    body: `<main>
      <div class="card-group-3">
        <div class="card up-down-card">
          <div class="card_img"><img src="/a.jpg" alt="最高市政荣誉"></div>
          <div class="card-body">
            <h3 class="card-title">利物浦市授予大学最高市政荣誉</h3>
            <p>这是摘要段落。</p>
            <a href="javascript:void(0);" class="link btn-secondary">2026年11月24日</a>
          </div>
          <a href="https://campus.example/zh/news/2026/11/honor" class="a-links-block"></a>
        </div>
        <div class="card up-down-card">
          <div class="card_img"><img src="/b.jpg" alt="校庆活动"></div>
          <div class="card-body">
            <h3 class="card-title">20周年校庆系列活动走进伦敦</h3>
            <p>这是第二条摘要。</p>
            <a href="javascript:void(0);" class="link btn-secondary">2026年11月23日</a>
          </div>
          <a href="https://campus.example/zh/news/2026/11/london" class="a-links-block"></a>
        </div>
        <div class="card up-down-card">
          <div class="card-body">
            <h3 class="card-title">多链接卡片不应收录</h3>
            <a href="/zh/news/2026/11/other-1">详情一</a>
            <a href="/zh/news/2026/11/other-2">详情二</a>
            <a href="javascript:void(0);" class="link btn-secondary">2026年11月24日</a>
          </div>
        </div>
      </div>
      <div class="post-grid">
        <article class="post">
          <h2 class="entry-title">活动时间卡片应退回详情核实</h2>
          <p>活动时间：2026年11月24日</p>
          <a href="/zh/news/2026/11/event-only" class="a-links-block"></a>
        </article>
        <article class="post">
          <h2 class="entry-title">普通文章卡片正例</h2>
          <a href="javascript:void(0);" class="link">2026年11月22日</a>
          <a href="/zh/news/2026/11/post-ok" class="a-links-block"></a>
        </article>
      </div>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
  }))).toEqual([
    { path: '/zh/news/2026/11/honor', title: '利物浦市授予大学最高市政荣誉', publishedAt: '2026-11-24' },
    { path: '/zh/news/2026/11/london', title: '20周年校庆系列活动走进伦敦', publishedAt: '2026-11-23' },
    { path: '/zh/news/2026/11/event-only', title: '活动时间卡片应退回详情核实', publishedAt: null },
    { path: '/zh/news/2026/11/post-ok', title: '普通文章卡片正例', publishedAt: '2026-11-22' },
  ]);
});

test('records MM-DD listMonthDay without guessing year, filters window/cross-year in toDiscoveredLinks, and excludes external undated items from same-origin budget', () => {
  const filler = Array.from({ length: 16 }, (_, idx) =>
    `<li><a href="/info/1007/${100 + idx}.htm">普通无日期条目 ${idx}</a></li>`).join('');
  const external = Array.from({ length: 8 }, (_, idx) =>
    `<li><a href="https://video.example.org/watch/${idx}">外域视频 ${idx}</a></li>`).join('');

  const parsed = parseListPage({
    finalUrl: 'https://news.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <ul>
        ${external}
        ${filler}
        <li>
          <a class="a flex" href="/info/1009/201.htm">
            <div class="time">11-23</div>
            <h4 class="l1 h4s1">山海间</h4>
          </a>
        </li>
        <li>
          <a class="a flex" href="/info/1009/202.htm">
            <div class="time">11-16</div>
            <h4 class="l1 h4s1">窗口外短日期</h4>
          </a>
        </li>
      </ul>
      <div class="bare-cards">
        <a class="a flex" href="/info/1009/203.htm">
          <div class="time">11-24</div>
          <h4>裸卡片标题</h4>
        </a>
        <a class="a flex" href="/info/1009/204.htm">
          <div class="time">11-20</div>
          <h4>裸卡片旧闻</h4>
        </a>
      </div>
      <ul class="job-list">
        <li><span class="fr">11-24</span><a href="/front/zpxx.jspa?tid=1">校园招聘短日期正例</a></li>
      </ul>
    </main>`,
  });

  const byPath = new Map(parsed.items.map((item) => [new URL(item.url).pathname + new URL(item.url).search, item]));
  expect(byPath.get('/info/1009/201.htm')).toMatchObject({
    title: '山海间',
    publishedAt: null,
    listMonthDay: '11-23',
  });
  expect(byPath.get('/info/1009/203.htm')).toMatchObject({
    title: '裸卡片标题',
    publishedAt: null,
    listMonthDay: '11-24',
  });
  expect(byPath.get('/front/zpxx.jspa?tid=1')).toMatchObject({
    title: '校园招聘短日期正例',
    publishedAt: null,
    listMonthDay: '11-24',
  });

  const discovered = toDiscoveredLinks({
    kind: 'entry',
    url: 'https://news.campus.example/',
    host: 'news.campus.example',
    priority: 0,
    channelUrl: 'https://news.campus.example/',
    paginationDepth: 0,
  }, parsed, {
    windowStart: '2026-11-22',
    windowEnd: '2026-11-24',
    allowExternalDetails: false,
    maxUndatedDetailsPerChannel: 15,
  });

  const discoveredUrls = discovered.detailLinks?.map((d) => new URL(d.url).pathname + new URL(d.url).search) ?? [];
  expect(discoveredUrls).not.toContain('/watch/0');
  expect(discoveredUrls).toContain('/info/1007/114.htm');
  expect(discoveredUrls).not.toContain('/info/1007/115.htm');
  expect(discoveredUrls).toContain('/info/1009/201.htm');
  expect(discoveredUrls).not.toContain('/info/1009/202.htm');
  expect(discoveredUrls).toContain('/info/1009/203.htm');
  expect(discoveredUrls).not.toContain('/info/1009/204.htm');
  expect(discoveredUrls).toContain('/front/zpxx.jspa?tid=1');

  // Cross-year window [2026-12-30, 2027-01-01] keeps 12-31 & 01-01 and drops 12-28.
  const crossYearDiscovered = toDiscoveredLinks({
    kind: 'channel',
    url: 'https://news.campus.example/list.htm',
    host: 'news.campus.example',
    priority: 0,
    channelUrl: 'https://news.campus.example/list.htm',
    paginationDepth: 0,
  }, {
    finalUrl: 'https://news.campus.example/list.htm',
    navigationLinks: [],
    channelLinks: [],
    items: [
      { title: '跨年前', url: 'https://news.campus.example/a', publishedAt: null, listMonthDay: '12-31', isPinned: false },
      { title: '元旦当日', url: 'https://news.campus.example/b', publishedAt: null, listMonthDay: '01-01', isPinned: false },
      { title: '窗口外', url: 'https://news.campus.example/c', publishedAt: null, listMonthDay: '12-28', isPinned: false },
    ],
  }, {
    windowStart: '2026-12-30',
    windowEnd: '2027-01-01',
  });
  expect(crossYearDiscovered.detailLinks?.map((d) => d.url)).toEqual([
    'https://news.campus.example/a',
    'https://news.campus.example/b',
  ]);
});

test('selects article detail link over department prefix link on dual-anchor rows and reads time2 date', () => {
  const parsed = parseListPage({
    finalUrl: 'https://news.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <ul>
        <li>
          <div class="a">
            <h4 class="l1 h4s2">
              <a href="dwdt/zzb.htm" title="组织部"><span>组织部</span></a>
              <a href="info/1111/114385.htm" title="学校在省级比赛中获三等奖">学校在省级比赛中获三等奖</a>
            </h4>
            <span class="time2">2026-11-23</span>
          </div>
        </li>
        <li>
          <div class="a">
            <h4 class="l1 h4s2">
              <a href="dwdt/sjc.htm" title="审计处"><span>审计处</span></a>
              <a href="info/1130/114425.htm" title="内部审计技能竞赛获优秀组织奖">内部审计技能竞赛获优秀组织奖</a>
            </h4>
            <span class="time2">2026-11-24</span>
          </div>
        </li>
      </ul>
    </main>`,
  });

  expect(parsed.items).toEqual([
    {
      title: '学校在省级比赛中获三等奖',
      url: 'https://news.campus.example/info/1111/114385.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'list:date_element',
      isPinned: false,
    },
    {
      title: '内部审计技能竞赛获优秀组织奖',
      url: 'https://news.campus.example/info/1130/114425.htm',
      publishedAt: '2026-11-24',
      publishedEvidence: 'list:date_element',
      isPinned: false,
    },
  ]);
});

test('prefers primary visible copies over hidden carousel/mobile duplicates and extracts featured headline divs', () => {
  const parsed = parseListPage({
    finalUrl: 'https://news.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <div class="slider">
        <ul>
          <div class="fcon hidden">
            <a href="info/1011/51318.htm"><img src="/a.jpg"></a>
            <span class="shadow"><a href="info/1011/51318.htm" title="轮播短标题">轮播短标题</a></span>
          </div>
        </ul>
      </div>
      <div class="headline-box">
        <ul>
          <div class="newword">
            <a href="info/1011/51318.htm" title="校领导带队赴顺义区研学并访企拓岗">校领导带队赴顺义区研学并访企拓岗</a>
            <span>新闻网11月24日电 深化校地协同...</span>
          </div>
          <li><span>2026-11-23</span><a href="info/1011/51178.htm" title="理论学习中心组学习">理论学习中心组学习</a></li>
        </ul>
      </div>
      <div class="stzx">
        <div class="stzx_img fl">
          <a href="info/1022/51328.htm"><img src="/b.jpg"></a>
          <em><a href="info/1022/51328.htm" title="机关党委开展调研交流">机关党委开展调研交流<br>2026-11-24</a></em>
        </div>
        <div class="stzx_list fr">
          <ul>
            <li><a href="info/1022/51308.htm">科研体验活动<p>2026-11-24</p></a></li>
            <li><a href="info/1022/51298.htm">参观主题展览<p>2026-11-24</p></a></li>
          </ul>
        </div>
      </div>
      <div class="d-lg-none">
        <ul>
          <li><a href="info/1011/51318.htm">移动端重复短标</a></li>
          <li><a href="info/1099/59999.htm">仅移动端独有通知</a><span>2026-11-24</span></li>
        </ul>
      </div>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
  }))).toEqual([
    { path: '/info/1011/51318.htm', title: '校领导带队赴顺义区研学并访企拓岗', publishedAt: null },
    { path: '/info/1011/51178.htm', title: '理论学习中心组学习', publishedAt: '2026-11-23' },
    { path: '/info/1022/51328.htm', title: '机关党委开展调研交流', publishedAt: '2026-11-24' },
    { path: '/info/1022/51308.htm', title: '科研体验活动', publishedAt: '2026-11-24' },
    { path: '/info/1022/51298.htm', title: '参观主题展览', publishedAt: '2026-11-24' },
    { path: '/info/1099/59999.htm', title: '仅移动端独有通知', publishedAt: '2026-11-24' },
  ]);
});

test('extracts repeating classless sibling div cards and undated repeating detail card groups without guessing event dates', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/',
    contentType: 'text/html',
    body: `<main>
      <div class="carousel">
        <div style="position: relative;">
          <a href="/12188/list.htm" class="label">图片新闻</a>
          <a href="/2026/1124/c12188a334137/page.htm" title="国际海事领导力研修班开班仪式" target="_blank">
            <div class="one-left-img"><img></div>
            <div class="one-left-text">
              <div class="title">国际海事领导力研修班开班仪式</div>
              <div class="one-left-date">2026-11-25</div>
            </div>
          </a>
        </div>
        <div style="position: relative;">
          <a href="/12188/list.htm" class="label">图片新闻</a>
          <a href="/2026/1123/c12188a334128/page.htm" title="长三角实验室安全知识竞赛总决赛" target="_blank">
            <div class="one-left-img"><img></div>
            <div class="one-left-text">
              <div class="title">长三角实验室安全知识竞赛总决赛</div>
              <div class="one-left-date">2026-11-24</div>
            </div>
          </a>
        </div>
      </div>

      <div class="lone-wrapper">
        <div>
          <a href="/info/9999/10001.htm">孤立无日期卡片</a>
        </div>
      </div>

      <div class="events">
        <div class="item2">
          <div class="xsbox"><span class="xx">2026年12月1日（周二）9:00-11:00</span></div>
          <a href="/info/1096/46139.htm"><div class="iinf2" title="历史建筑无损检测学术报告">历史建筑无损检测学术报告</div></a>
        </div>
        <div class="item2">
          <div class="xsbox"><span class="xx">2026年11月25日（周三）19:00</span></div>
          <a href="/info/1096/46097.htm"><div class="iinf2" title="红色旋律读书会第102期">红色旋律读书会第102期</div></a>
        </div>
      </div>

      <div class="nav-tiles">
        <div class="tile"><a href="/col/a/list.htm">栏目A</a></div>
        <div class="tile"><a href="/col/b/list.htm">栏目B</a></div>
      </div>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
  }))).toEqual([
    { path: '/2026/1124/c12188a334137/page.htm', title: '国际海事领导力研修班开班仪式', publishedAt: '2026-11-25' },
    { path: '/2026/1123/c12188a334128/page.htm', title: '长三角实验室安全知识竞赛总决赛', publishedAt: '2026-11-24' },
    { path: '/info/1096/46139.htm', title: '历史建筑无损检测学术报告', publishedAt: null },
    { path: '/info/1096/46097.htm', title: '红色旋律读书会第102期', publishedAt: null },
  ]);
  expect(parsed.items.some((item) => /\/(?:12188|col)\/|10001/.test(item.url))).toBe(false);
});

test('retains server-rendered inactive tab panels with lower duplicate priority while excluding standalone display:none blocks', () => {
  const parsed = parseListPage({
    finalUrl: 'https://news.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <div id="menu_con">
        <div class="tag" style="display:block">
          <ul class="zlist">
            <li><a href="/mtsd/shared111111111111111111111111.htm" title="可见标签页完整标题">可见标签页完整标题</a></li>
            <li><a href="/mtsd/tab1only22222222222222222222222.htm">可见面板通知</a></li>
          </ul>
        </div>
        <div class="tag" style="display:none">
          <ul class="zlist">
            <li><a href="/mtsd/shared111111111111111111111111.htm">隐藏副本短...</a></li>
            <li><a href="/ssfc/tab2only33333333333333333333333.htm">未激活标签通知</a></li>
          </ul>
        </div>
      </div>
      <div role="tabpanel" style="display: none;">
        <ul>
          <li><a href="/xslws/aria444444444444444444444444444.htm">ARIA标签学术讲座</a><span>2026-11-25</span></li>
        </ul>
      </div>
      <div style="display: none;">
        <ul><li><a href="/info/9/orphan.htm">无兄弟孤立隐藏块</a><span>2026-11-25</span></li></ul>
      </div>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
  }))).toEqual([
    { path: '/mtsd/shared111111111111111111111111.htm', title: '可见标签页完整标题', publishedAt: null },
    { path: '/mtsd/tab1only22222222222222222222222.htm', title: '可见面板通知', publishedAt: null },
    { path: '/ssfc/tab2only33333333333333333333333.htm', title: '未激活标签通知', publishedAt: null },
    { path: '/xslws/aria444444444444444444444444444.htm', title: 'ARIA标签学术讲座', publishedAt: '2026-11-25' },
  ]);
});

test('schedules undated details round-robin across multi-section entry blocks while honoring explicit single-list limits', () => {
  const sections = ['secA', 'secB', 'secC', 'secD', 'secE', 'secF'].map((sec) => `
    <ul class="${sec}">
      ${[1, 2, 3, 4, 5].map((n) => `<li><a href="/${sec}/item-${n}.htm">${sec}-${n}</a></li>`).join('')}
    </ul>
  `).join('');

  const parsedMulti = parseListPage({
    finalUrl: 'https://news.campus.example/',
    contentType: 'text/html',
    body: `<main>${sections}</main>`,
  });

  const discovered = toDiscoveredLinks(
    {
      kind: 'entry',
      url: 'https://news.campus.example/',
      host: 'news.campus.example',
      priority: 100,
      channelUrl: 'https://news.campus.example/',
      paginationDepth: 0,
    },
    parsedMulti,
    { windowStart: '2026-11-23', windowEnd: '2026-11-25', maxUndatedDetailsPerChannel: 12 },
  );

  expect(discovered.detailLinks?.map((d) => new URL(d.url).pathname)).toEqual([
    '/secA/item-1.htm', '/secB/item-1.htm', '/secC/item-1.htm', '/secD/item-1.htm', '/secE/item-1.htm', '/secF/item-1.htm',
    '/secA/item-2.htm', '/secB/item-2.htm', '/secC/item-2.htm', '/secD/item-2.htm', '/secE/item-2.htm', '/secF/item-2.htm',
  ]);
});

test('extracts unclassed split-date blocks in direct anchor cards, disambiguates multi-anchor cards with category badges, and strips bare MM-DD spans', () => {
  const parsed = parseListPage({
    finalUrl: 'https://campus.example/',
    contentType: 'text/html',
    body: `<main>
      <ol class="ollist">
        <a href="/jobs/xiaozhao.html?id=101" title="某研究院2027校园招聘">
          <div class="ol_left"><p class="fcolor">11-24</p><span>2026</span></div>
          <div class="ol_right"><p class="ol_title">某研究院2027校园招聘</p></div>
        </a>
        <a href="/jobs/xiaozhao.html?id=102" title="某科技企业2027秋招">
          <div class="ol_left"><p class="fcolor">11-23</p><span>2026</span></div>
          <div class="ol_right"><p class="ol_title">某科技企业2027秋招</p></div>
        </a>
      </ol>
      <div class="news_grid">
        <div class="hot_news-item">
          <a href="/info/1004/45826.htm" class="img-wrapper"></a>
          <div class="wrap">
            <div><a href="/jyjx.htm" class="category">教育教学</a><span class="date">2026-11-24</span></div>
            <a href="/info/1004/45826.htm" class="title l2">学科竞赛全国总决赛斩获佳绩</a>
          </div>
        </div>
        <div class="hot_news-item">
          <a href="/info/1003/45732.htm" class="img-wrapper"></a>
          <div class="wrap">
            <div><a href="/xysx.htm" class="category">校园时讯</a><span class="date">2026-11-23</span></div>
            <a href="/info/1003/45732.htm" class="title l2">新增中外合作办学硕士项目</a>
          </div>
        </div>
      </div>
      <ul>
        <li><a href="/gyxw/gyyw/3cdc0101d83a45eb8d3a5bf59393a2eb.htm"><p><span>11-25</span>图书馆举行藏书捐赠仪式</p></a></li>
      </ul>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt, listMonthDay }) => ({
    path: new URL(url).pathname + new URL(url).search,
    title,
    publishedAt,
    ...(listMonthDay ? { listMonthDay } : {}),
  }))).toEqual([
    { path: '/jobs/xiaozhao.html?id=101', title: '某研究院2027校园招聘', publishedAt: '2026-11-24' },
    { path: '/jobs/xiaozhao.html?id=102', title: '某科技企业2027秋招', publishedAt: '2026-11-23' },
    { path: '/info/1004/45826.htm', title: '学科竞赛全国总决赛斩获佳绩', publishedAt: '2026-11-24' },
    { path: '/info/1003/45732.htm', title: '新增中外合作办学硕士项目', publishedAt: '2026-11-23' },
    { path: '/gyxw/gyyw/3cdc0101d83a45eb8d3a5bf59393a2eb.htm', title: '图书馆举行藏书捐赠仪式', publishedAt: null, listMonthDay: '11-25' },
  ]);
  expect(parsed.channelLinks.map((c) => new URL(c.url).pathname)).toEqual(
    expect.arrayContaining(['/jyjx.htm', '/xysx.htm']),
  );
});

test('supports suffix publication labels while suppressing event-schedule dates and lifecycle badges', () => {
  const parsed = parseListPage({
    finalUrl: 'https://career.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <ul>
        <li>
          <a href="/job/view/id/2978452" class="title">博士工程师（热管理）</a>
          <a href="/company/view/id/1350192">某科技集团</a>
          <span class="browse"><img src="/i/timeicon.png">2026-11-24 发布</span>
        </li>
        <li>
          <time>2026-11-23</time>
          <a href="/teachin/view/id/69272"><span class="status-text">已举办</span>某所校园宣讲招聘</a>
        </li>
        <li>
          <div class="new-time"><p>12月</p><p>03日</p></div>
          <a href="/lecture/view/id/5572"><span class="status-text">进行中</span>经济学硕士项目宣讲</a>
          <span class="time">2026-12-03 18:30-20:00 （周四）</span>
        </li>
        <li>
          <a href="/news/view/aid/1008">秋招火热进行中！某企业校园招聘启动</a>
          <span>2026-11-24</span>
        </li>
      </ul>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt, listMonthDay }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
    ...(listMonthDay ? { listMonthDay } : {}),
  }))).toEqual([
    { path: '/job/view/id/2978452', title: '博士工程师（热管理）', publishedAt: '2026-11-24' },
    { path: '/teachin/view/id/69272', title: '已举办 某所校园宣讲招聘', publishedAt: null },
    { path: '/lecture/view/id/5572', title: '进行中 经济学硕士项目宣讲', publishedAt: null },
    { path: '/news/view/aid/1008', title: '秋招火热进行中！某企业校园招聘启动', publishedAt: '2026-11-24' },
  ]);
});

test('preserves hidden SSR hydration template containers paired with empty visible siblings while pruning populated hidden copies', () => {
  const parsed = parseListPage({
    finalUrl: 'https://news.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <div class="hot_news-content-wrapper">
        <div class="page-wrapper hidden page-wrapper-template">
          <div class="hot_news-items page">
            <div class="hot_news-item">
              <a href="info/1004/45826.htm" class="img-wrapper"></a>
              <div class="wrap">
                <div><a href="jyjx.htm" class="category">教育教学</a><span class="date">2026-11-24</span></div>
                <a href="info/1004/45826.htm" class="title l2">学科竞赛全国总决赛荣获佳绩</a>
              </div>
            </div>
            <div class="hot_news-item">
              <a href="info/1003/45732.htm" class="img-wrapper"></a>
              <div class="wrap">
                <div><a href="xysx.htm" class="category">校园时讯</a><span class="date">2026-11-23</span></div>
                <a href="info/1003/45732.htm" class="title l2">新增中外合作办学硕士项目</a>
              </div>
            </div>
          </div>
        </div>
        <div class="page-wrapper page-wrapper-sm"></div>
        <div class="page-wrapper page-wrapper-lg"></div>
      </div>
      <div class="section">
        <div class="lecture hidden wrapper">
          <ul>
            <li><a href="info/1009/99001.htm">应被过滤的隐藏副本</a><span>2026-11-24</span></li>
            <li><a href="info/1009/99002.htm">应被过滤的隐藏副本二</a><span>2026-11-24</span></li>
          </ul>
        </div>
        <div class="personage wrapper">
          <ul>
            <li><a href="info/1009/99003.htm">可见栏目人物报道</a><span>2026-11-24</span></li>
          </ul>
        </div>
      </div>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
  }))).toEqual([
    { path: '/info/1004/45826.htm', title: '学科竞赛全国总决赛荣获佳绩', publishedAt: '2026-11-24' },
    { path: '/info/1003/45732.htm', title: '新增中外合作办学硕士项目', publishedAt: '2026-11-23' },
    { path: '/info/1009/99003.htm', title: '可见栏目人物报道', publishedAt: '2026-11-24' },
  ]);
});

test('excludes quick-service navigation link grids from items and budgets 5 undated slots per section on multi-section entry pages', () => {
  const parsed = parseListPage({
    finalUrl: 'https://career.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <div class="links-nav">
        <ul>
          <li><a href="/news/view/aid/1/tag/svc">就业服务</a></li>
          <li><a href="/news/view/aid/2/tag/qa">咨询预约</a></li>
        </ul>
      </div>
      <ul class="sec-jobfair">${[1, 2, 3, 4, 5].map((n) => `<li><a href="/jobfair/view/id/${100 + n}">招聘会${n}</a></li>`).join('')}</ul>
      <ul class="sec-teachin">${[1, 2, 3, 4, 5].map((n) => `<li><a href="/teachin/view/id/${200 + n}">宣讲会${n}</a></li>`).join('')}</ul>
      <ul class="sec-lecture">${[1, 2, 3, 4, 5].map((n) => `<li><a href="/lecture/view/id/${300 + n}">生涯讲座${n}</a></li>`).join('')}</ul>
      <ul class="sec-campus">${[1, 2, 3, 4, 5].map((n) => `<li><a href="/campus/view/id/${400 + n}">校招简章${n}</a></li>`).join('')}</ul>
    </main>`,
  });

  expect(parsed.navigationLinks).toEqual([
    'https://career.campus.example/news/view/aid/1/tag/svc',
    'https://career.campus.example/news/view/aid/2/tag/qa',
  ]);
  expect(parsed.items.some((item) => item.url.includes('/news/view/aid/'))).toBe(false);

  const discovered = toDiscoveredLinks(
    {
      kind: 'entry',
      url: 'https://career.campus.example/',
      host: 'career.campus.example',
      priority: 100,
      channelUrl: 'https://career.campus.example/',
      paginationDepth: 0,
    },
    parsed,
    { windowStart: '2026-11-11', windowEnd: '2026-11-25' },
  );

  expect(discovered.detailLinks?.map((d) => new URL(d.url).pathname)).toContain('/lecture/view/id/305');
  expect(discovered.detailLinks?.length).toBe(20);
});

test('does not hijack first article link when an empty .next carousel control precedes a div.list', () => {
  const parsed = parseListPage({
    finalUrl: 'https://www.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <div class="block">
        <div class="focus">
          <span class="prev"></span>
          <span class="next"></span>
        </div>
        <div class="list">
          <div class="item"><span>2026-11-24</span><a href="./xwzx/hzjl/202611/t20261124_118204.html">学科建设研讨会举行</a></div>
          <div class="item"><span>2026-11-20</span><a href="./xwzx/xypx/202611/t20261120_118201.html">校园文化交流活动</a></div>
        </div>
      </div>
    </main>`,
  });

  expect(parsed.nextPageUrl).toBeUndefined();
  expect(parsed.items.map(({ url, title, publishedAt }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
  }))).toEqual([
    { path: '/xwzx/hzjl/202611/t20261124_118204.html', title: '学科建设研讨会举行', publishedAt: '2026-11-24' },
    { path: '/xwzx/xypx/202611/t20261120_118201.html', title: '校园文化交流活动', publishedAt: '2026-11-20' },
  ]);
});

test('collects repeated undated lecture cards with date-path article URLs without misclassifying future event dates', () => {
  const parsed = parseListPage({
    finalUrl: 'https://www.campus.example/',
    contentType: 'text/html',
    body: `<main>
      <div class="xsdt-r">
        <div class="xsdt-r-item">
          <a href="https://www.campus.example/a/2026/11/25/67589E23D5E94ECBB66F637219DB69B1.html">
            <h3>高精度产品体系架构专题报告</h3>
            <div><p>12月01日14:30</p><p>理科群B509教室</p></div>
          </a>
        </div>
        <div class="xsdt-r-item">
          <a href="https://www.campus.example/a/2026/11/25/F566A647BE9243798B3852D7F9147666.html">
            <h3>银河系观测与研究学术讲座</h3>
            <div><p>12月01日16:00</p><p>理科群B509教室</p></div>
          </a>
        </div>
      </div>
    </main>`,
  });

  expect(parsed.items.map(({ url, title, publishedAt, listMonthDay }) => ({
    path: new URL(url).pathname,
    title,
    publishedAt,
    ...(listMonthDay ? { listMonthDay } : {}),
  }))).toEqual([
    { path: '/a/2026/11/25/67589E23D5E94ECBB66F637219DB69B1.html', title: '高精度产品体系架构专题报告', publishedAt: null },
    { path: '/a/2026/11/25/F566A647BE9243798B3852D7F9147666.html', title: '银河系观测与研究学术讲座', publishedAt: null },
  ]);
});

test('recognizes .g-nav and .ny-left navigation menus and extracts rootHomeUrl on subpages', () => {
  const parsed = parseListPage({
    finalUrl: 'https://www.cs.sjtu.edu.cn/exploration.html',
    contentType: 'text/html',
    body: `<!doctype html><html><body>
      <div class="header">
        <div class="logo"><a href="/">学院首页</a></div>
        <div class="g-nav">
          <ul>
            <li><a href="/zbfc.html">党建风采</a></li>
            <li><a href="/rczp.html">人才招聘</a></li>
          </ul>
        </div>
      </div>
      <div class="ny-left">
        <ul><li><a href="/notice.html">通知公告</a></li></ul>
      </div>
      <main>
        <ul>
          <li><a href="/exploration/2026.html">科研突破</a><span>2026.11.24</span></li>
        </ul>
      </main>
    </body></html>`,
  });

  expect(parsed.rootHomeUrl).toBe('https://www.cs.sjtu.edu.cn/');
  expect(parsed.navigationLinks).toEqual([
    'https://www.cs.sjtu.edu.cn/zbfc.html',
    'https://www.cs.sjtu.edu.cn/rczp.html',
    'https://www.cs.sjtu.edu.cn/notice.html',
  ]);
  expect(parsed.channelLinks.map((c) => c.url)).toEqual([
    'https://www.cs.sjtu.edu.cn/zbfc.html',
    'https://www.cs.sjtu.edu.cn/rczp.html',
    'https://www.cs.sjtu.edu.cn/notice.html',
  ]);
  expect(parsed.items.map((i) => new URL(i.url).pathname)).toEqual(['/exploration/2026.html']);
});

test('keeps static profile/alumni/faculty links in navigationLinks while filtering them out of channelLinks', () => {
  const parsed = parseListPage({
    finalUrl: 'https://www.cs.sjtu.edu.cn/',
    contentType: 'text/html',
    body: `<!doctype html><html><body>
      <div class="g-nav">
        <ul>
          <li><a href="/xygk.html">学院概况</a></li>
          <li><a href="/xyjj.html">学院简介</a></li>
          <li><a href="/szdw.html">师资队伍</a></li>
          <li><a href="/xyfc.html">校友风采</a></li>
          <li><a href="/pyfa.html">培养方案</a></li>
          <li><a href="/xzzq.html">下载专区</a></li>
          <li><a href="/kygk.html">科研概况</a></li>
          <li><a href="/news.html">学院新闻</a></li>
          <li><a href="/tzgg.html">通知公告</a></li>
          <li><a href="/zbfc.html">党建风采</a></li>
          <li><a href="/rczp.html">人才招聘</a></li>
          <li><a href="/xshd.html">学术讲座</a></li>
          <li><a href="/exploration.html">科研动态</a></li>
        </ul>
      </div>
    </body></html>`,
  });

  expect(parsed.navigationLinks).toContain('https://www.cs.sjtu.edu.cn/xygk.html');
  expect(parsed.navigationLinks).toContain('https://www.cs.sjtu.edu.cn/xyfc.html');
  expect(parsed.navigationLinks).toContain('https://www.cs.sjtu.edu.cn/szdw.html');
  expect(parsed.channelLinks.map((c) => c.url)).toEqual([
    'https://www.cs.sjtu.edu.cn/news.html',
    'https://www.cs.sjtu.edu.cn/tzgg.html',
    'https://www.cs.sjtu.edu.cn/zbfc.html',
    'https://www.cs.sjtu.edu.cn/rczp.html',
    'https://www.cs.sjtu.edu.cn/xshd.html',
    'https://www.cs.sjtu.edu.cn/exploration.html',
  ]);
});

test('extracts nested featured image+text card beside direct ul and retains homepage 媒体栏目 portal columns', () => {
  const bsuLike = parseListPage({
    finalUrl: 'https://www.bsu.edu.cn/',
    contentType: 'text/html',
    body: `<!doctype html><html><body>
      <div class="col lf">
        <div class="listTitle"><span class="more"><a href="kxyjsy/index.htm">更多</a></span><h2><a href="kxyjsy/index.htm">科学研究</a></h2></div>
        <div class="BSU-con02 clear">
          <div class="item-info02">
            <div class="item-img02">
              <a class="imgResponsive" href="kxyjsy/ca38983e443a4348b92324d22f007553.htm"><img src="images/pic.png" alt=""></a>
            </div>
            <div class="item-txt02 clear">
              <h3><a href="kxyjsy/ca38983e443a4348b92324d22f007553.htm">《老年人居家健身科学指导》入选优秀科普图书</a></h3>
              <p>近日评选结果揭晓。</p>
              <span class="item-date02"> 2026-11-24</span>
            </div>
          </div>
          <ul class="BSU-list02">
            <li><a href="kxyjsy/f40451b344ae404dbaf680b3b9a3313e.htm">科普中国行获奖</a><span class="time">2026-11-20</span></li>
            <li><a href="kxyjsy/d9e3875657fa4ef297c0979fa5753d79.htm">创新创业成果展</a><span class="time">2026-11-18</span></li>
          </ul>
        </div>
      </div>
    </body></html>`,
  });
  expect(bsuLike.items.find((item) => item.url.endsWith('ca38983e443a4348b92324d22f007553.htm'))).toMatchObject({
    title: '《老年人居家健身科学指导》入选优秀科普图书',
    publishedAt: '2026-11-24',
  });

  const lnuLike = parseListPage({
    finalUrl: 'https://www.lnu.edu.cn/',
    contentType: 'text/html',
    body: `<!doctype html><html><body>
      <div class="w1400">
        <div class="ty1 fl">
          <div class="ty_tit"><h1>通知公告</h1><a href="tzgg.htm">查看更多</a></div>
          <ul><li><span>2026-11-23</span><a href="info/15026/85035.htm">学校通知一</a></li></ul>
        </div>
        <div class="ty1 fr">
          <div class="ty_tit"><h1>媒体辽大</h1><a href="mtld.htm">查看更多</a></div>
          <ul><li><span>2026-11-23</span><a href="info/15110/85034.htm">辽宁日报 | 加快建设现代化产业体系</a></li></ul>
        </div>
      </div>
    </body></html>`,
  });
  expect(lnuLike.items.find((item) => item.url.endsWith('/info/15110/85034.htm'))).toMatchObject({
    title: '辽宁日报 | 加快建设现代化产业体系',
    publishedAt: '2026-11-23',
  });
});
