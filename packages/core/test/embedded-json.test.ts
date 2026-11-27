import { expect, test } from 'vitest';
import type { FetchedPage, PageFetcher } from '../src/acquire/fetcher.ts';
import { verifyPublicationDate } from '../src/parse/date-verifier.ts';
import { parseDetailPage } from '../src/parse/detail-parser.ts';
import { parseListPage } from '../src/parse/list-parser.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';

const origin = 'https://campus.example';

type RouteFixture = string | (Pick<FetchedPage, 'body'> & Partial<Pick<FetchedPage, 'contentType'>>);

function mockFetcher(routes: Record<string, RouteFixture>): PageFetcher {
  return {
    async fetchPage({ url }) {
      const parsed = new URL(url);
      const key = parsed.pathname + parsed.search;
      const hit = routes[key] ?? routes[parsed.pathname];
      if (!hit) throw new Error(`Unexpected route: ${key}`);
      return {
        status: 'ok',
        httpStatus: 200,
        requestUrl: url,
        finalUrl: url,
        contentType: 'text/html; charset=utf-8',
        fetchedAt: '2026-11-24T08:00:00.000Z',
        scopeKind: 'in_scope',
        allowDiscovery: true,
        redirects: 0,
        ...(typeof hit === 'string' ? { body: hit } : hit),
      };
    },
  };
}

test('extracts Next.js __NEXT_DATA__ notices and details without invoking pageRenderer', async () => {
  const listHtml = `<!doctype html><html><head><title>学院通知</title></head><body>
    <div id="__next"></div>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          navMenus: [
            { title: '学校概况', url: '/about/intro' },
            { title: '联系我们', url: '/about/contact' },
          ],
          hotNews: [
            { title: '热门校园活动', url: '/news/hot-1', publishedAt: '2026-11-24' },
          ],
          noticeList: [
            { title: '关于开展2026年度科研项目申报的通知', url: '/notices/2026/101', publishTime: '2026-11-24T09:30:00+08:00' },
            { title: '过期历史通知', url: '/notices/2026/050', publishTime: '2026-11-10T09:00:00+08:00' },
          ],
        },
      },
      page: '/notices',
    })}</script>
    <script type="module" src="/_next/static/chunks/main-abc123.js"></script>
  </body></html>`;

  const detailHtml = `<!doctype html><html><head><title>学院通知</title></head><body>
    <div id="__next"></div>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          hotList: [{ title: '侧栏推荐', url: '/notices/other', publishTime: '2026-11-24' }],
          article: {
            url: '/notices/2026/101',
            title: '关于开展2026年度科研项目申报的通知',
            publishDate: '2026-11-24',
            content: '<p>各学院请按要求在规定时间内提交科研项目申报材料。</p><p><a href="/files/apply.pdf" download>申报表下载</a></p>',
          },
        },
      },
    })}</script>
  </body></html>`;

  let renderCalls = 0;
  const result = await runParsedAcquisition({
    entryUrl: origin + '/notices/',
    scanAnchorUtc: '2026-11-24T08:00:00.000Z',
    siteTimezone: 'Asia/Shanghai',
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    fetcher: mockFetcher({
      '/notices/': listHtml,
      '/notices/2026/101': detailHtml,
    }),
    pageRenderer: {
      async render() {
        renderCalls += 1;
        return '<main></main>';
      },
    },
  });

  expect(renderCalls).toBe(0);
  expect(result.status).toBe('acquired');
  expect(result.notices).toEqual([
    expect.objectContaining({
      originalUrl: origin + '/notices/2026/101',
      title: '关于开展2026年度科研项目申报的通知',
      publishedAt: '2026-11-24',
      contentScope: 'full_body',
      attachmentUrls: [origin + '/files/apply.pdf'],
    }),
  ]);
  expect(result.notices[0]?.bodyText).toContain('各学院请按要求在规定时间内提交科研项目申报材料。');
});

test('hydrates Nuxt 3 __NUXT_DATA__ devalue arrays safely with circular references and Date tuples', async () => {
  const nuxtPayload = [
    ['ShallowReactive', 1],
    { data: 2 },
    ['ShallowReactive', 3],
    { noticeList: 4 },
    [5, 8],
    { title: 6, url: 7, publishedAt: 11, self: 5 },
    '关于举办2026年青年学者论坛的通知',
    '/forum/notice/2026-88',
    { title: 9, url: 10, publishedAt: 12 },
    '仅含更新日期的参考条目',
    '/forum/notice/2026-89',
    ['Date', '2026-11-24T02:00:00.000Z'],
    ['Date', '2026-11-12T02:00:00.000Z'],
  ];
  const nuxtListHtml = `<!doctype html><html><body>
    <div id="__nuxt"></div>
    <script id="__NUXT_DATA__" type="application/json">${JSON.stringify(nuxtPayload)}</script>
    <script type="module" src="/_nuxt/entry.js"></script>
  </body></html>`;

  const detailJsonHtml = `<!doctype html><html><body>
    <div id="__nuxt"></div>
    <script id="__NUXT_DATA__" type="application/json">${JSON.stringify([
      ['ShallowReactive', 1],
      { data: 2 },
      {
        title: 3,
        url: 4,
        datePublished: 5,
        bodyHtml: 6,
      },
      '关于举办2026年青年学者论坛的通知',
      '/forum/notice/2026-88',
      '2026-11-24',
      '<p>本次论坛聚焦前沿交叉学科，欢迎校内外师生积极参会交流。</p>',
    ])}</script>
  </body></html>`;

  let renderCalls = 0;
  const result = await runParsedAcquisition({
    entryUrl: origin + '/forum/',
    scanAnchorUtc: '2026-11-24T08:00:00.000Z',
    siteTimezone: 'Asia/Shanghai',
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    fetcher: mockFetcher({
      '/forum/': nuxtListHtml,
      '/forum/notice/2026-88': detailJsonHtml,
    }),
    pageRenderer: {
      async render() {
        renderCalls += 1;
        return '<main></main>';
      },
    },
  });

  expect(renderCalls).toBe(0);
  expect(result.notices).toMatchObject([
    {
      originalUrl: origin + '/forum/notice/2026-88',
      title: '关于举办2026年青年学者论坛的通知',
      publishedAt: '2026-11-24',
      contentScope: 'full_body',
    },
  ]);
});

test('acquires direct application/json list and detail endpoints with zero browser rendering', async () => {
  let renderCalls = 0;
  const result = await runParsedAcquisition({
    entryUrl: origin + '/api/notices?page=1',
    scanAnchorUtc: '2026-11-24T08:00:00.000Z',
    siteTimezone: 'Asia/Shanghai',
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    fetcher: mockFetcher({
      '/api/notices?page=1': {
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          data: {
            records: [
              { title: '第一页教务公告', detailUrl: '/api/notice/1', publishTime: 1795488000000 },
            ],
            nextPageUrl: '/api/notices?page=2',
          },
        }),
      },
      '/api/notices?page=2': {
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            records: [
              { title: '第二页实验室开放通知', detailUrl: '/api/notice/2', publishDate: '2026-11-23' },
            ],
          },
        }),
      },
      '/api/notice/1': {
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            title: '第一页教务公告',
            publishTime: '2026-11-24T08:00:00+08:00',
            content: '<p>教务处发布本学期期末考试安排通知。</p>',
          },
        }),
      },
      '/api/notice/2': {
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            title: '第二页实验室开放通知',
            publishDate: '2026-11-23',
            content: '<p>各重点实验室将于本周末面向本科生预约开放。</p>',
          },
        }),
      },
    }),
    pageRenderer: {
      async render() {
        renderCalls += 1;
        return '<main></main>';
      },
    },
  });

  expect(renderCalls).toBe(0);
  expect(result.notices).toHaveLength(2);
  expect(result.notices.map((n) => new URL(n.originalUrl).pathname)).toEqual([
    '/api/notice/1',
    '/api/notice/2',
  ]);
});

test('extracts JSON-LD ItemList, enriches undated HTML rows, and guards against bad dates, chrome, empty shells, and malformed JSON', async () => {
  const jsonLdPage = parseListPage({
    finalUrl: origin + '/news/',
    contentType: 'text/html',
    body: `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          item: {
            '@type': 'NewsArticle',
            name: '校园开放日活动公告',
            url: '/news/open-day.html',
            datePublished: '2026-11-24',
          },
        },
      ],
    })}</script>`,
  });
  expect(jsonLdPage.items).toMatchObject([
    { title: '校园开放日活动公告', url: origin + '/news/open-day.html', publishedAt: '2026-11-24' },
  ]);

  const enriched = parseListPage({
    finalUrl: origin + '/news/',
    contentType: 'text/html',
    body: `<main><ul><li><a href="/news/item-1">本科教学评估工作通知</a></li></ul></main>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            hotList: [{ title: '热门新闻不应加入', url: '/news/hot-1', publishedAt: '2026-11-24' }],
            list: [
              { title: '本科教学评估工作通知', url: '/news/item-1', publishedAt: '2026-11-24' },
              { title: '未在主列表展示的条目', url: '/news/extra-2', publishedAt: '2026-11-24' },
            ],
          },
        },
      })}</script>`,
  });
  expect(enriched.items).toEqual([
    expect.objectContaining({ url: origin + '/news/item-1', publishedAt: '2026-11-24', publishedEvidence: 'embedded:json' }),
  ]);

  const nonPubDetail = parseDetailPage({
    finalUrl: origin + '/notices/bad-dates',
    body: `<div id="__NEXT_DATA__" data-note="x"></div>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            article: {
              url: '/notices/bad-dates',
              title: '仅含更新与截止时间的新闻',
              updatedAt: '2026-11-24T10:00:00Z',
              modifiedAt: '2026-11-24T10:00:00Z',
              deadline: '2026-11-25',
              eventDate: '2026-11-26',
              content: '<p>正文明确说明该条目没有发布时间字段。</p>',
            },
          },
        },
      })}</script>`,
  });
  expect(verifyPublicationDate(nonPubDetail.dateEvidence, 'Asia/Shanghai').publishedAt).toBeNull();

  const emptySsrWithHotJson = parseListPage({
    finalUrl: origin + '/empty/',
    contentType: 'text/html',
    body: `<div class="col_news_list">暂无通知</div>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { hotNews: [{ title: '热点新闻', url: '/news/hot', publishedAt: '2026-11-24' }] } },
      })}</script>`,
  });
  expect(emptySsrWithHotJson.items).toEqual([]);

  const malformed = parseListPage({
    finalUrl: origin + '/broken/',
    contentType: 'text/html',
    body: `<script id="__NEXT_DATA__" type="application/json">{ broken json !!!</script>`,
  });
  expect(malformed.items).toEqual([]);

  let fallbackRenderCalls = 0;
  const fallbackResult = await runParsedAcquisition({
    entryUrl: origin + '/empty-csr/',
    scanAnchorUtc: '2026-11-24T08:00:00.000Z',
    siteTimezone: 'Asia/Shanghai',
    rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 0 },
    fetcher: mockFetcher({
      '/empty-csr/': `<div id="__next"></div>
        <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: { pageProps: { navMenus: [{ title: '首页', url: '/home' }], noticeList: [] } },
        })}</script>
        <script type="module" src="/_next/static/app.js"></script>`,
      '/empty-csr/notice/1': '<article><h1>渲染恢复通知</h1><time datetime="2026-11-24">2026-11-24</time><p>正文内容完整。</p></article>',
    }),
    pageRenderer: {
      async render() {
        fallbackRenderCalls += 1;
        return '<main><ul><li><a href="/empty-csr/notice/1">渲染恢复通知</a><time>2026-11-24</time></li></ul></main>';
      },
    },
  });
  expect(fallbackRenderCalls).toBe(1);
  expect(fallbackResult.notices).toHaveLength(1);
});

test('associates URL-less Nuxt 3 post_title/id records with same-page SSR anchors and prefers local detail date over UTC-Z list date', async () => {
  const nuxtListPayload = [
    ['ShallowReactive', 1],
    { data: 2 },
    ['ShallowReactive', 3],
    { newsDataT1: 4 },
    { data: 5 },
    { posts: 6 },
    [7, 11, 15],
    { id: 8, post_date: 9, post_title: 10 },
    73725,
    '2026-11-23T16:54:51Z',
    '教育部留学服务中心副主任夏建辉一行到校调研',
    { id: 12, post_date: 13, post_title: 14 },
    73724,
    '2026-11-23T16:30:15Z',
    '2026年11月22日广州广播电视台：青年创作成果集中亮相，第4届粤港澳大湾区大学生电影周电影之夜举行',
    { id: 16, post_date: 17, post_title: 18 },
    73712,
    '2026-11-20T15:33:48Z',
    '过期新闻标题',
  ];
  const nuxtListWithChannelIdOne = [
    ['ShallowReactive', 1],
    { data: 2 },
    ['ShallowReactive', 3],
    {
      hotNews: 4,
      newsDataT1: 8,
    },
    [5],
    { id: 6, post_date: 7, post_title: 19 },
    1,
    '2026-11-24T08:00:00Z',
    { posts: 9 },
    [10, 14, 18],
    { id: 11, post_date: 12, post_title: 13 },
    73725,
    '2026-11-23T16:54:51Z',
    '教育部留学服务中心副主任夏建辉一行到校调研',
    { id: 15, post_date: 16, post_title: 17 },
    73724,
    '2026-11-23T16:30:15Z',
    '2026年11月22日广州广播电视台：青年创作成果集中亮相，第4届粤港澳大湾区大学生电影周电影之夜举行',
    { id: 21, post_date: 22, post_title: 23 },
    '时讯栏目不应被 id:1 匹配',
    '热门侧栏不应收录',
    73712,
    '2026-11-20T15:33:48Z',
    '过期新闻标题',
  ];

  const listHtml = `<!doctype html><html><body>
    <nav><a href="/t/1">新闻</a></nav>
    <div id="__nuxt">
      <div>
        <a href="/73725/1" class="block">
          <div>教育部留学服务中心副主任夏建辉一行到校调研</div>
        </a>
        <a href="/73724/1" class="block">
          <div>2026年11月22日广州广播电视台：青年创作成果集中亮相...</div>
        </a>
        <a href="/73712/1" class="block">
          <div>过期新闻标题</div>
        </a>
      </div>
    </div>
    <script id="__NUXT_DATA__" type="application/json">${JSON.stringify(nuxtListWithChannelIdOne)}</script>
    <script type="module" src="/_nuxt/entry.js"></script>
  </body></html>`;

  const makeDetailHtml = (id: number, localDate: string, title: string, body: string) => `<!doctype html><html><body>
    <div id="__nuxt"></div>
    <script id="__NUXT_DATA__" type="application/json">${JSON.stringify([
      ['ShallowReactive', 1],
      { data: 2 },
      ['ShallowReactive', 3],
      { [`newsIndexData_${id}`]: 4 },
      { data: 5 },
      {
        id: 6,
        post_title: 7,
        post_date: 8,
        post_content: 9,
        post_hot0: 10,
      },
      id,
      title,
      localDate,
      body,
      [11],
      { id: 12, post_title: 13, post_date: 14, post_content: 15 },
      99999,
      '热门榜单文章',
      '2026-11-24 18:00:00',
      '<p>这是热门榜单的正文内容，绝不应压过主文章。</p>',
    ])}</script>
  </body></html>`;

  // Direct list test also verifies small id:1 and chrome keys are excluded, and truncated SSR title matches via ID/prefix.
  const parsedList = parseListPage({
    finalUrl: origin + '/t/1',
    contentType: 'text/html',
    body: listHtml,
    siteTimezone: 'Asia/Shanghai',
  });
  expect(parsedList.items.map(({ url, publishedAt }) => [url, publishedAt])).toEqual([
    [origin + '/73725/1', '2026-11-24'],
    [origin + '/73724/1', '2026-11-24'],
    [origin + '/73712/1', '2026-11-20'],
  ]);

  // When HTML already extracted undated items, embedded JSON only enriches matching items without adding extra unrendered items.
  const enrichedOnly = parseListPage({
    finalUrl: origin + '/t/1',
    contentType: 'text/html',
    body: `<main><ul><li><a href="/73725/1">教育部留学服务中心副主任夏建辉一行到校调研</a></li></ul></main>
      <script id="__NUXT_DATA__" type="application/json">${JSON.stringify(nuxtListPayload)}</script>`,
    siteTimezone: 'Asia/Shanghai',
  });
  expect(enrichedOnly.items).toEqual([
    expect.objectContaining({
      url: origin + '/73725/1',
      publishedAt: '2026-11-24',
      publishedEvidence: 'embedded:json',
    }),
  ]);

  let renderCalls = 0;
  const result = await runParsedAcquisition({
    entryUrl: origin + '/t/1',
    scanAnchorUtc: '2026-11-24T08:00:00.000Z',
    siteTimezone: 'Asia/Shanghai',
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    fetcher: mockFetcher({
      '/t/1': listHtml,
      '/73725/1': makeDetailHtml(73725, '2026-11-23 16:54:51', '教育部留学服务中心副主任夏建辉一行到校调研', '<p>夏建辉一行调研学校国际合作工作。</p>'),
      '/73724/1': makeDetailHtml(73724, '2026-11-23 16:30:15', '2026年11月22日广州广播电视台：青年创作成果集中亮相，第4届粤港澳大湾区大学生电影周电影之夜举行', '<p>电影之夜活动顺利举办。</p>'),
    }),
    pageRenderer: {
      async render() {
        renderCalls += 1;
        return '<main></main>';
      },
    },
  });

  expect(renderCalls).toBe(0);
  expect(result.notices).toEqual([
    expect.objectContaining({
      originalUrl: origin + '/73724/1',
      publishedAt: '2026-11-23',
      publishedEvidence: 'detail:embedded_json',
      contentScope: 'full_body',
    }),
    expect.objectContaining({
      originalUrl: origin + '/73725/1',
      publishedAt: '2026-11-23',
      publishedEvidence: 'detail:embedded_json',
      contentScope: 'full_body',
    }),
  ]);
  expect(result.notices[1]?.bodyText).toContain('夏建辉一行调研学校国际合作工作');
});
