import { expect, test } from 'vitest';
import type { FetchedPage, PageFetcher } from '../src/acquire/fetcher.ts';
import { createSiteParserRegistry, type PageRenderer } from '../src/index.ts';
import { detectPageRendering } from '../src/parse/page-renderer.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';

const origin = 'https://campus.example';
const entryUrl = origin + '/cs/';
const noticePath = '/cs/detail/scholarship';
const appShell = '<title>学院通知</title><div id="app"></div><script type="module" src="/assets/app.js"></script>';
const noticeList = '<main><ul><li><a href="' + noticePath + '">奖学金申请</a><time>2026-11-22</time></li></ul></main>';
const notice = '<meta property="article:published_time" content="2026-11-22"><article><h1>奖学金申请</h1><p>请提交材料</p></article>';

type PageFixture = string | Pick<FetchedPage, 'body'> & Partial<Pick<FetchedPage, 'contentType' | 'scopeKind' | 'allowDiscovery'>>;

function mockFetcher(pages: Record<string, PageFixture>, requested: string[] = []): PageFetcher {
  return {
    async fetchPage({ url }) {
      const { pathname } = new URL(url);
      requested.push(pathname);
      const page = pages[pathname];
      if (page === undefined) throw new Error('Unexpected route: ' + pathname);
      return { status: 'ok', httpStatus: 200, requestUrl: url, finalUrl: url, contentType: 'text/html',
        fetchedAt: '2026-11-22T08:00:00.000Z', scopeKind: 'in_scope', allowDiscovery: true, redirects: 0,
        ...(typeof page === 'string' ? { body: page } : page) };
    },
  };
}

const scan = { entryUrl, scanAnchorUtc: '2026-11-22T08:00:00.000Z', siteTimezone: 'Asia/Shanghai',
  rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 } };

test('uses the injected renderer for an empty entry shell and parses the output under the fetched URL', async () => {
  const received: string[] = [];
  const result = await runParsedAcquisition({
    ...scan,
    fetcher: mockFetcher({ '/cs/': appShell, [noticePath]: notice }),
    pageRenderer: {
      async render(input) {
        expect(input).toEqual({ url: entryUrl, stage: 'discover', html: appShell, signal: expect.any(AbortSignal) });
        received.push(input.url);
        return noticeList;
      },
    },
  });
  expect(received).toEqual([entryUrl]);
  expect(result.status).toBe('acquired');
  expect(result.notices).toMatchObject([{ originalUrl: origin + noticePath, publishedAt: '2026-11-22' }]);
});

test('uses a dated rendered row title when the linked detail returns only an app shell', async () => {
  const second = '/cs/detail/grant';
  const listing = `<main><div>
    <a class="notice-row" href="${noticePath}"><span class="notice-title">奖学金申请</span><span class="notice-date">2026-11-22</span></a>
    <a class="notice-row" href="${second}"><span class="notice-title">创新基金申请</span><span class="notice-date">2026-11-21</span></a>
  </div></main>`;
  const result = await runParsedAcquisition({
    ...scan,
    fetcher: mockFetcher({ '/cs/': appShell, [noticePath]: appShell, [second]: appShell }),
    pageRenderer: { async render() { return listing; } },
  });
  expect(result.notices).toMatchObject([
    { originalUrl: origin + noticePath, title: '奖学金申请', publishedAt: '2026-11-22', contentScope: 'title_only' },
    { originalUrl: origin + second, title: '创新基金申请', publishedAt: '2026-11-21', contentScope: 'title_only' },
  ]);
});

test('recovers dated list cards from an asynchronously populated HTML template', async () => {
  const shell = `<div id="vacanciesPlace"></div>
    <script id="vacancies" type="text/html">{{each rows}}<a href="{{url}}">{{title}}</a>{{/each}}</script>
    <script>$.ajax({success(rows) { tplt.draw('vacancies', { rows }); }});</script>`;
  const paths = ['/cs/offer?id=first', '/cs/offer?id=second'];
  const listing = `<div id="vacanciesPlace">${paths.map((path, i) => `<div class="vacancyItem selected">
      <div><a href="${path}"><h3>招聘公告 ${i}</h3><time datetime="2026-11-22">2026-11-22</time></a>
      <p>单位 <span class="time">2026-11-22</span></p></div>
      <div>岗位信息</div>
    </div>`).join('')}</div>`;
  const received: string[] = [];
  const result = await runParsedAcquisition({
    ...scan, fetcher: mockFetcher({ '/cs/': shell, '/cs/offer': '<title>就业信息网</title>' }),
    pageRenderer: { async render({ url }) { received.push(url); return listing; } },
  });
  expect(received).toEqual([entryUrl]);
  expect(result.notices).toMatchObject(paths.map((path, i) => ({
    originalUrl: origin + path, title: `招聘公告 ${i}`, publishedAt: '2026-11-22', contentScope: 'title_only',
  })));
});

test('does not let a dated ticker hide an asynchronous table with dated public detail links', async () => {
  const path = '/cs/notice?id=public';
  const shell = `<ul><li><a href="/cs/contact">滚动推荐</a><time>2026-11-22</time></li></ul><div id="results"></div>
    <script>jQuery.ajax({success(html) { document.getElementById('results').innerHTML = html; }});</script>`;
  const listing = `<ul><li><a href="/cs/contact">滚动推荐</a><time>2026-11-22</time></li></ul>
    <div id="results"><table><tr><th>公告</th><th>发布时间</th></tr>
    <tr><td><a onclick="window.open('${path}')">采购公告</a><span>种类：公开</span></td><td>2026-11-22 11:13</td></tr>
    <tr><td><a onclick="window.open('https://other.example/cs/wrong')">站外链接</a></td><td>2026-11-22</td></tr>
    <tr><td><a onclick="window.open('/cs/other'); alert(1)">非单一链接操作</a></td><td>2026-11-22</td></tr>
    <tr><td><a onclick="window.open('/cs/old')">旧公告</a></td><td>2026-11-19</td></tr></table>
    <table><tr><th colspan="2">公告和截止日期</th><th>发布时间</th></tr>
    <tr><td><a onclick="window.open('/cs/wrong-date')">合并列</a></td><td>2026-11-22</td><td>2026-11-19</td></tr></table></div>`;
  const requested: string[] = [];
  const received: string[] = [];
  const result = await runParsedAcquisition({
    ...scan, fetcher: mockFetcher({ '/cs/': shell, '/cs/notice': notice }, requested),
    pageRenderer: { async render({ url }) { received.push(url); return listing; } },
  });
  expect(received).toEqual([entryUrl]);
  expect(result.notices).toMatchObject([{ originalUrl: origin + path, publishedAt: '2026-11-22' }]);
  expect(requested).toEqual(['/cs/', '/cs/notice']);
});

test('does not accept rendered navigation as the output of a detected asynchronous listing', async () => {
  const shell = `<div id="results"></div>
    <script>$.ajax({success(html) { document.getElementById('results').innerHTML = html; }});</script>`;
  const result = await runParsedAcquisition({ ...scan, fetcher: mockFetcher({ '/cs/': shell }),
    pageRenderer: { async render() { return '<div id="results"><nav><a href="/cs/contact">联系方式</a></nav></div>'; } },
  });
  expect(result.notices).toEqual([]);
  expect(result.coverage.failedChannels).toMatchObject([{ url: entryUrl, reason: 'requires_js_rendering' }]);
});

test('accepts explicit empty results and verifies undated rows inside an asynchronous listing', async () => {
  const shell = `<div id="results"></div>
    <script>$.ajax({success(html) { document.getElementById('results').innerHTML = html; }});</script>`;
  const fetcher = mockFetcher({ '/cs/': shell, [noticePath]: notice });
  const empty = await runParsedAcquisition({ ...scan, fetcher,
    pageRenderer: { async render() { return '<div id="results">暂无公告</div>'; } },
  });
  expect(empty.coverage.failedChannels).toEqual([]);
  expect(empty.notices).toEqual([]);
  const undated = await runParsedAcquisition({ ...scan, fetcher,
    pageRenderer: { async render() {
      return `<div id="results"><ul><li><a href="${noticePath}">奖学金申请</a></li></ul></div>`;
    } },
  });
  expect(undated.notices).toMatchObject([{ originalUrl: origin + noticePath, publishedAt: '2026-11-22' }]);
});

test('preserves usable static or plugin output and excludes empty non-shell, protected, or non-HTML content', async () => {
  let renderCalls = 0;
  const pageRenderer: PageRenderer = { async render() { renderCalls += 1; return noticeList; } };
  const cases: PageFixture[] = [
    appShell + noticeList,
    appShell + '<p>暂无通知</p>',
    '<div id="app"></div><script src="/analytics.js"></script>',
    '<div id="footer"></div><script>$.ajax({success(html) { document.getElementById("footer").innerHTML = html; }});</script>',
    appShell + '<form><input type="password"></form>',
    { body: appShell, contentType: 'application/json' },
    { body: appShell, allowDiscovery: false },
    { body: appShell, scopeKind: 'external_detail' },
  ];
  for (const page of cases) {
    const result = await runParsedAcquisition({
      ...scan, pageRenderer, fetcher: mockFetcher({ '/cs/': page, [noticePath]: notice }),
    });
    expect(result.coverage.failedChannels).toHaveLength(0);
  }
  const siteParsers = createSiteParserRegistry();
  siteParsers.registerSiteParser({
    id: 'static-data', scopes: [{ origin }], handles: ['discover'],
    parse() { return { stage: 'discover', page: {
      navigationLinks: [], channelLinks: [],
      items: [{ title: '奖学金申请', url: noticePath, publishedAt: null, isPinned: false }],
    } }; },
  });
  const fromPlugin = await runParsedAcquisition({
    ...scan, siteParsers, pageRenderer, fetcher: mockFetcher({ '/cs/': appShell, [noticePath]: notice }),
  });
  expect(fromPlugin.notices).toHaveLength(1);
  expect(renderCalls).toBe(0);
});

test('records an unresolved shell and acquires the other channels without a renderer', async () => {
  const listing = '<nav><a href="/cs/dynamic">学院通知</a><a href="/cs/good">学术活动</a></nav>';
  const result = await runParsedAcquisition({
    ...scan,
    fetcher: mockFetcher({ '/cs/': listing, '/cs/dynamic': appShell, '/cs/good': noticeList, [noticePath]: notice }),
  });
  expect(result.status).toBe('partial_acquired');
  expect(result.notices).toHaveLength(1);
  expect(result.coverage.failedChannels).toMatchObject([{ url: origin + '/cs/dynamic', reason: 'requires_js_rendering' }]);
  expect(result.completedChannels).toContain(origin + '/cs/good');
  expect(result.completedChannels).not.toContain(origin + '/cs/dynamic');
});

test('charges the per-scan renderer budget and leaves scope and follow-up budget with the scheduler', async () => {
  const listing = '<nav><a href="/cs/dynamic">学院通知</a><a href="/cs/another">学术活动</a></nav>';
  const extraLinks = '<nav><a href="/engineering/">外院通知</a></nav><a rel="next" href="/cs/news?page=2">下一页</a>';
  const requested: string[] = [];
  const counted: string[] = [];
  const result = await runParsedAcquisition({
    ...scan,
    maxRenderedPages: 1,
    budget: { maxListPages: 3 },
    fetcher: mockFetcher({ '/cs/': listing, '/cs/dynamic': appShell, '/cs/another': appShell, [noticePath]: notice }, requested),
    pageRenderer: { async render({ url, stage }) { expect(stage).toBe('list'); counted.push(url); return noticeList + extraLinks; } },
  });
  expect(counted).toHaveLength(1);
  expect(result.notices).toHaveLength(1);
  expect(result.coverage.failedChannels).toMatchObject([{ reason: 'requires_js_rendering' }]);
  expect(result.coverage.budgetReasons).toContain('max_list_pages');
  expect(requested).not.toContain('/engineering/');
  expect(requested).not.toContain('/cs/news');
});

test('bounds an uncooperative renderer and rejects results larger than the HTML byte limit', async () => {
  const fetcher = mockFetcher({ '/cs/': appShell });
  let observedTimeout = false;
  const timedOut = await runParsedAcquisition({
    ...scan, fetcher, renderTimeoutMs: 15,
    pageRenderer: { render({ signal }) {
      signal.addEventListener('abort', () => { observedTimeout = true; });
      return new Promise(() => {});
    } },
  });
  expect(observedTimeout).toBe(true);
  expect(timedOut.coverage.failedChannels).toMatchObject([{ reason: 'render_timeout' }]);
  const oversized = await runParsedAcquisition({ ...scan, fetcher,
    pageRenderer: { async render() { return '字'.repeat(700_000); } },
  });
  expect(oversized.coverage.failedChannels).toMatchObject([{ reason: 'render_error' }]);
});

test('forwards scan cancellation and ignores HTML returned after cancellation', async () => {
  const abort = new AbortController();
  let observedAbort = false;
  const requested: string[] = [];
  const result = await runParsedAcquisition({
    ...scan, signal: abort.signal,
    fetcher: mockFetcher({ '/cs/': appShell, [noticePath]: notice }, requested),
    pageRenderer: { async render({ signal }) {
      signal.addEventListener('abort', () => { observedAbort = true; });
      abort.abort();
      return noticeList;
    } },
  });
  expect(observedAbort).toBe(true);
  expect(result.status).toBe('cancelled');
  expect(result.notices).toHaveLength(0);
  expect(requested).toEqual(['/cs/']);
});

test('detects and extracts non-listPlace tplt.draw async listings while ignoring pagination and chrome templates', async () => {
  const shell = `<div id="xdhPlace"></div>
    <div id="commPlace"></div>
    <div id="hotListPlace"></div>
    <script id="xdh" type="text/html">{{each list as item}}<li><a href="/cs/detail?id={{item.id}}">{{item.title}}</a><span>{{item.pubDate}}</span></li>{{/each}}</script>
    <script id="comm" type="text/html"><div class="pagination">共 {{total}} 条</div></script>
    <script id="hotList" type="text/html"><li><a href="/cs/hot?id={{id}}">热门</a></li></script>
    <script>
      $.ajax({
        url: '/api/news',
        success(res) {
          tplt.draw('comm', { total: res.total });
          tplt.draw('xdh', { list: $.out(res, 'object.newsPage.list') || [] });
          tplt.draw('hotList', { list: res.hot });
        }
      });
    </script>`;
  const detected = detectPageRendering('text/html', shell);
  expect(detected).toEqual({ kind: 'async_listing', id: 'xdhPlace', ids: ['xdhPlace'] });

  expect(detectPageRendering('text/html', `<input type="password">${shell}`)).toBeUndefined();
  expect(detectPageRendering('text/html', `<div id="statsPlace"></div>
    <script id="stats" type="text/html"><span>{{count}}</span></script>
    <script>$.ajax({ success(res) { tplt.draw('stats', { list: res.stats }); } });</script>`)).toBeUndefined();

  const rendered = `<div id="xdhPlace"><ul>
      <li><a href="/cs/detail?id=501">学校召开2026年科研工作会议</a><span>2026-11-22</span></li>
    </ul></div>
    <div id="commPlace"><div class="pagination">共 1 条</div></div>`;
  const result = await runParsedAcquisition({
    ...scan,
    fetcher: mockFetcher({
      '/cs/': shell,
      '/cs/detail': '<meta property="article:published_time" content="2026-11-22"><article><h1>学校召开2026年科研工作会议</h1><p>会议围绕年度重点科研项目与学科建设部署开展专题研讨。</p></article>',
    }),
    pageRenderer: { async render() { return rendered; } },
  });
  expect(result.notices).toMatchObject([
    { originalUrl: origin + '/cs/detail?id=501', title: '学校召开2026年科研工作会议', publishedAt: '2026-11-22' },
  ]);
});

test('skips secPlace/headPlace chrome and picks highest-scored async_listing candidate across multiple targets', async () => {
  const shellWithSecHead = `<div id="secPlace"></div>
    <div id="headPlace"></div>
    <div id="xdhPlace"></div>
    <script id="sec" type="text/html"><ul>{{each seclist}}<li><a href="/cs/list?id={{id}}">{{name}}</a></li>{{/each}}</ul></script>
    <script id="head" type="text/html"><a href="/cs/index.html">首页</a></script>
    <script id="xdh" type="text/html"><ul>{{each list}}<li><a href="/cs/detail?id={{id}}">{{title}}</a><span>{{pub}}</span></li>{{/each}}</ul></script>
    <script>
      $.ajax({
        success(res) {
          tplt.draw('sec', { list: res.sec });
          tplt.draw('head', { list: res.head });
          tplt.draw('xdh', { list: res.newsPage.list });
        }
      });
    </script>`;

  const detected = detectPageRendering('text/html', shellWithSecHead);
  expect(detected).toEqual({ kind: 'async_listing', id: 'xdhPlace', ids: ['xdhPlace'] });

  const multiTargetShell = `<div id="feedPlace"></div>
    <div id="cardsPlace"></div>
    <script id="feed" type="text/html"><ul>{{each list}}<li><a href="/cs/tab?id={{id}}">{{name}}</a></li>{{/each}}</ul></script>
    <script id="cards" type="text/html"><ul>{{each list}}<li><a href="/cs/detail?id={{id}}">{{title}}</a><span>{{pub}}</span></li>{{/each}}</ul></script>
    <script>
      $.ajax({
        success(res) {
          tplt.draw('feed', { list: res.tabList });
          tplt.draw('cards', { list: res.noticeList });
        }
      });
    </script>`;

  const multiDetected = detectPageRendering('text/html', multiTargetShell);
  expect(multiDetected).toEqual({ kind: 'async_listing', id: 'feedPlace', ids: ['feedPlace', 'cardsPlace'] });

  const renderedMulti = `<div id="feedPlace"><ul>
      <li><a href="/cs/tab?id=1">栏目一</a></li>
      <li><a href="/cs/tab?id=2">栏目二</a></li>
    </ul></div>
    <div id="cardsPlace"><ul>
      <li><a href="/cs/detail?id=601">多候选异步列表第一条通知</a><span>2026-11-22</span></li>
      <li><a href="/cs/detail?id=602">多候选异步列表第二条通知</a><span>2026-11-21</span></li>
      <li><a href="/cs/detail?id=603">多候选异步列表第三条通知</a><span>2026-11-20</span></li>
    </ul></div>`;

  const result = await runParsedAcquisition({
    ...scan,
    fetcher: mockFetcher({
      '/cs/': multiTargetShell,
      '/cs/detail': '<meta property="article:published_time" content="2026-11-22"><article><h1>通知标题</h1><p>通知正文内容详实完整。</p></article>',
    }),
    pageRenderer: { async render() { return renderedMulti; } },
  });

  expect(result.notices).toHaveLength(3);
  expect(result.notices.map((n) => new URL(n.originalUrl).search)).toEqual([
    '?id=601',
    '?id=602',
    '?id=603',
  ]);
});

test('detects in-DOM declarative loop templates with static nav chrome, ignores bound :href attributes, and clears unhydrated detail placeholders', async () => {
  const staticNavPlusVueList = `<header><nav><a href="/cs/col">学院动态</a></nav></header>
    <main>
      <ul class="onlines-list">
        <li v-for="item in list" class="onlines-card">
          <a :href="getItemUrl(item)">{{ item.title }}</a>
          <span>{{ item.pub_time }}</span>
        </li>
      </ul>
    </main>`;
  expect(detectPageRendering('text/html', staticNavPlusVueList)).toEqual({ kind: 'client_template' });

  const detailPlaceholder = `<article><h1>{{ online.title }}</h1><p>温馨提示：请核实招聘信息。</p></article>`;
  const renderedHtml = `<header><nav><a href="/cs/col">学院动态</a></nav></header>
    <main>
      <ul class="onlines-list">
        <li class="onlines-card">
          <a href="/cs/detail/online?id=801">春季专场在线招聘公告</a>
          <span>发布时间：2026年11月22日</span>
        </li>
      </ul>
    </main>`;

  const renderCalls: string[] = [];
  const res = await runParsedAcquisition({
    ...scan,
    fetcher: mockFetcher({
      '/cs/': staticNavPlusVueList,
      '/cs/col': appShell + '<p>暂无公告</p>',
      '/cs/detail/online': detailPlaceholder,
    }),
    pageRenderer: {
      async render({ url }) {
        renderCalls.push(url);
        return renderedHtml;
      },
    },
  });
  expect(renderCalls).toEqual([entryUrl]);
  expect(res.notices).toEqual([
    expect.objectContaining({
      originalUrl: origin + '/cs/detail/online?id=801',
      title: '春季专场在线招聘公告',
      publishedAt: '2026-11-22',
      contentScope: 'title_only',
    }),
  ]);

  // Does not trigger rendering when the page already contains extracted items alongside an unused v-for.
  let extraRenderCalls = 0;
  const alreadyPopulated = staticNavPlusVueList + noticeList;
  const skipRenderRes = await runParsedAcquisition({
    ...scan,
    fetcher: mockFetcher({ '/cs/': alreadyPopulated, [noticePath]: notice }),
    pageRenderer: {
      async render() {
        extraRenderCalls += 1;
        return renderedHtml;
      },
    },
  });
  expect(extraRenderCalls).toBe(0);
  expect(skipRenderRes.notices).toHaveLength(1);
});
