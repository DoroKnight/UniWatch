import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { developmentSitesUrl, hasRecordedBodies, syntheticManifestUrl } from '../../../scripts/replay/src/paths.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';
import { createPageFetcher } from '../src/acquire/fetcher.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';

const truthUrl = new URL('truth.json', syntheticManifestUrl);
const rateLimit = { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 };

test('keeps a dated listing fallback for a transient failure and excludes confirmed missing same-origin originals', async () => {
  const entryUrl = 'https://campus.example/announcements.htm';
  const codes = new Map([['/detail/unavailable', 503], ['/detail/missing', 404], ['/detail/removed', 410]]);
  const listing = `<ul>${[...codes.keys()].map((path) =>
    `<li><a href="${path}">公告 ${path}</a><time>2026-11-22</time></li>`).join('')}</ul>`;
  const fetcher = createPageFetcher({ network: {
    async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
    async transport({ url }) {
      const status = codes.get(url.pathname);
      if (status) return { status, headers: {} };
      expect(url.href).toBe(entryUrl);
      return { status: 200, headers: { 'content-type': 'text/html' },
        body: (async function* () { yield Buffer.from(listing); })(),
      };
    },
  } });
  const result = await runParsedAcquisition({
    entryUrl, fetcher, rateLimit, scanAnchorUtc: '2026-11-22T08:00:00Z', siteTimezone: 'Asia/Shanghai',
  });
  expect(result.notices).toMatchObject([{
    originalUrl: 'https://campus.example/detail/unavailable', contentScope: 'title_only',
  }]);
  expect(result.coverage.failedTasks.map(({ httpStatus }) => httpStatus).sort()).toEqual([404, 410, 503]);
});

test('reports blocked external verification and preserves the school article link', async () => {
  const origin = 'https://campus.example';
  const entryUrl = origin + '/news.html';
  const blockedUrl = origin + '/news/2075.html';
  const sameSiteUrl = origin + '/news/2076.html';
  const articleUrl = 'https://mp.weixin.qq.com/s/public-article';
  const verificationUrl = 'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=temporary';
  const articleBody = '实验室开放日将在学校图书馆举办，参与者可在线提交报名表。';
  const pages = new Map([
    [entryUrl, '<ul><li><a href="/news/2075.html">合作成果获奖</a><time>2026-11-24</time></li>' +
      '<li><a href="/news/2076.html">实验室开放日</a><time>2026-11-24</time></li></ul>'],
    [sameSiteUrl, '<article><h1>实验室开放日</h1><div class="article-content"><p>' + articleBody + '</p></div></article>'],
    [verificationUrl, '<html><title>访问验证</title><body>请完成验证码</body></html>'],
  ]);
  const redirects = new Map([[blockedUrl, articleUrl], [articleUrl, verificationUrl]]);
  const requested: string[] = [];
  const fetcher = createPageFetcher({ network: {
    async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
    async transport({ url }) {
      requested.push(url.href);
      const location = redirects.get(url.href);
      if (location) return { status: 302, headers: { location } };
      const html = pages.get(url.href);
      if (!html) return { status: 404, headers: {} };
      return { status: 200, headers: { 'content-type': 'text/html' },
        body: (async function* () { yield Buffer.from(html); })(),
      };
    },
  } });

  const result = await runParsedAcquisition({
    entryUrl, fetcher, rateLimit, allowExternalDetails: true,
    scanAnchorUtc: '2026-11-26T04:03:48Z', siteTimezone: 'Asia/Shanghai',
  });

  expect(result.status).toBe('partial_acquired');
  expect(result.coverage.failedTasks).toEqual([
    expect.objectContaining({ url: blockedUrl, reason: 'verification_required' }),
  ]);
  expect(result.notices).toEqual(expect.arrayContaining([
    expect.objectContaining({ originalUrl: blockedUrl, bodyText: '', contentScope: 'title_only' }),
    expect.objectContaining({ originalUrl: sameSiteUrl, bodyText: articleBody, contentScope: 'full_body' }),
  ]));
  expect(result.notices).toHaveLength(2);
  expect(requested).toContain(articleUrl);
  expect(requested).not.toContain(verificationUrl);
});

test('collects exactly the in-window notices from the synthetic site and preserves coverage', async () => {
  const fixture = await createSyntheticReplayFixture();
  const truth = JSON.parse(await readFile(truthUrl, 'utf8')) as {
    anchorUtc: string;
    siteTimezone: string;
    window: { start: string; end: string };
    items: { url: string; publishedAt: string; inScope: boolean; attachmentUrls?: string[] }[];
  };
  const result = await runParsedAcquisition({
    entryUrl: fixture.entryUrl,
    fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 250 }),
    scanAnchorUtc: truth.anchorUtc,
    siteTimezone: truth.siteTimezone,
    rateLimit,
  });

  expect(result.status).toBe('partial_acquired');
  expect(result.window).toEqual(truth.window);
  expect(result.notices.map(({ originalUrl, publishedAt, attachmentUrls }) =>
    ({ url: originalUrl, publishedAt, attachmentUrls }),
  )).toEqual(truth.items.filter((item) => item.inScope).map((item) => ({
    url: item.url,
    publishedAt: item.publishedAt,
    attachmentUrls: item.attachmentUrls ?? [],
  })));
  const scholarship = result.notices[0];
  expect(scholarship.bodyText).toContain('提交材料');
  expect(scholarship.sourceChannels).toEqual(['https://campus.example/cs/', 'https://campus.example/cs/slow']);
  expect(result.coverage.failedChannels.map(({ url }) => url)).toEqual(expect.arrayContaining([
    'https://campus.example/cs/gateway-timeout', 'https://campus.example/cs/hang',
  ]));
  expect(fixture.requestedPaths.filter((path) => path === '/cs/detail/scholarship')).toHaveLength(1);
  expect(fixture.requestedPaths).not.toContain('/engineering/');
});

const recordedNotices = [
  { site: 'swpu-academic', hostname: 'www.swpu.edu.cn', path: '/dean/info/1050/16711.htm' },
  { site: 'sjtu-portal', hostname: 'www.sjtu.edu.cn', path: '/tg/20261120/227769.html' },
];
const hasRecordedNotices = recordedNotices.some(({ site }) => hasRecordedBodies(new URL(site + '/', developmentSitesUrl)));
test.skipIf(!hasRecordedNotices).each(recordedNotices)('verifies the in-window notice in the $site snapshot', async ({ site, hostname, path }) => {
  const manifestUrl = new URL(site + '/manifest.json', developmentSitesUrl);
  const fixture = await createSyntheticReplayFixture({ manifestUrl, hostname });
  const truth = JSON.parse(await readFile(new URL('truth.json', manifestUrl), 'utf8')) as {
    anchorUtc: string;
    siteTimezone: string;
  };
  const result = await runParsedAcquisition({
    entryUrl: fixture.entryUrl,
    fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 1000 }),
    scanAnchorUtc: truth.anchorUtc,
    siteTimezone: truth.siteTimezone,
    rateLimit,
  });

  expect(result.notices).toMatchObject([{
    originalUrl: 'https://' + hostname + path,
    publishedAt: '2026-11-20',
    contentScope: 'full_body',
  }]);
});

test('never schedules or includes links exclusive to hidden sidebars while keeping visible duplicates and responsive positives', async () => {
  const detailPage = (title: string, date: string, body: string) =>
    `<!doctype html><html><body><article><h1>${title}</h1>` +
    `<div class="article-meta">发布时间：${date}</div>` +
    `<div class="article-content"><p>${body}</p></div></article></body></html>`;

  const makeRunner = (pages: Record<string, string>) => {
    const requestedPaths: string[] = [];
    const fetcher = createPageFetcher({
      network: {
        async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
        async transport({ url }) {
          const path = url.pathname + url.search;
          requestedPaths.push(path);
          const html = pages[path];
          if (!html) return { status: 404, headers: {} };
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: (async function* () { yield Buffer.from(html, 'utf8'); })(),
          };
        },
      },
    });
    return { requestedPaths, fetcher };
  };

  // Subcase 1: zero-positive main list + hidden sidebar with HTTP 200 in-window detail
  {
    const entryPath = '/channel/list.htm';
    const { requestedPaths, fetcher } = makeRunner({
      [entryPath]: `<!doctype html><html><body><main>
        <ul>
          <li><a href="/info/1/old-1.htm">旧通知一</a><span>2026-11-01</span></li>
          <li><a href="/info/1/old-2.htm">旧通知二</a><span>2026-10-15</span></li>
        </ul>
        <div class="col-lg-4 d-none">
          <ul><li><a href="/info/1002/rec-1.htm">隐藏热门公告</a></li></ul>
        </div>
      </main></body></html>`,
      '/info/1002/rec-1.htm': detailPage('隐藏热门公告', '2026-11-23', '隐藏侧栏推荐正文。'),
    });

    const result = await runParsedAcquisition({
      entryUrl: 'https://campus.example' + entryPath,
      fetcher,
      rateLimit,
      scanAnchorUtc: '2026-11-24T06:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    });

    expect(requestedPaths).not.toContain('/info/1002/rec-1.htm');
    expect(result.notices).toEqual([]);
  }

  // Subcase 2: visible positive + visible duplicate of hidden URL + responsive positive + hidden-only item
  {
    const entryPath = '/channel/list.htm';
    const { requestedPaths, fetcher } = makeRunner({
      [entryPath]: `<!doctype html><html><body><main>
        <div class="col-lg-4 d-none">
          <ul>
            <li><a href="/info/1/shared.htm">侧栏重复条目</a></li>
            <li><a href="/info/2/hidden-only.htm">隐藏独有推荐</a></li>
          </ul>
        </div>
        <ul>
          <li><a href="/info/1/visible.htm">主列表可见通知</a><span>2026-11-23</span></li>
          <li><a href="/info/1/shared.htm">可见主列表通知</a><span>2026-11-23</span></li>
        </ul>
        <div class="d-none d-lg-block">
          <ul><li><a href="/info/1/wide.htm">宽屏可见通知</a></li></ul>
        </div>
      </main></body></html>`,
      '/info/1/visible.htm': detailPage('主列表可见通知', '2026-11-23', '可见正文一。'),
      '/info/1/shared.htm': detailPage('可见主列表通知', '2026-11-23', '共享链接正文。'),
      '/info/1/wide.htm': detailPage('宽屏可见通知', '2026-11-23', '宽屏可见正文。'),
      '/info/2/hidden-only.htm': detailPage('隐藏独有推荐', '2026-11-23', '不应抓取的隐藏侧栏。'),
    });

    const result = await runParsedAcquisition({
      entryUrl: 'https://campus.example' + entryPath,
      fetcher,
      rateLimit,
      scanAnchorUtc: '2026-11-24T06:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    });

    expect(requestedPaths).not.toContain('/info/2/hidden-only.htm');
    expect(result.notices.map(({ originalUrl, publishedAt }) => ({ originalUrl, publishedAt }))).toEqual([
      { originalUrl: 'https://campus.example/info/1/shared.htm', publishedAt: '2026-11-23' },
      { originalUrl: 'https://campus.example/info/1/visible.htm', publishedAt: '2026-11-23' },
      { originalUrl: 'https://campus.example/info/1/wide.htm', publishedAt: '2026-11-23' },
    ]);
  }
});

test('acquires full_body notice from dated UUID table listing when detail omits visible date and supports multi-anchor rendered cards', async () => {
  // 1. Dated UUID table row + .content detail omitting publication date string
  {
    const entryPath = '/suda_news/sdyw/index.html';
    const detailPath = '/suda_news/sdyw/202611/68d01829-c844-4d35-b309-89188cac8945.html';
    const pages: Record<string, string> = {
      [entryPath]: `<!doctype html><html><body><table><tbody>
        <tr>
          <td>2026-11-24</td>
          <td><a href="${detailPath}">校企捐赠签约新闻</a></td>
          <td>党委宣传部</td>
        </tr>
        <tr>
          <td>2026-11-20</td>
          <td><a href="/suda_news/sdyw/202611/old-item.html">过期旧闻</a></td>
          <td>党委宣传部</td>
        </tr>
      </tbody></table></body></html>`,
      [detailPath]: `<!doctype html><html><body><table><tr><td><div class="content"><p>捐赠签约仪式顺利举行，双方围绕人才培养展开交流。</p></div></td></tr></table></body></html>`,
    };
    const fetcher = createPageFetcher({
      network: {
        async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
        async transport({ url }) {
          const html = pages[url.pathname + url.search];
          if (!html) return { status: 404, headers: {} };
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: (async function* () { yield Buffer.from(html, 'utf8'); })(),
          };
        },
      },
    });
    const result = await runParsedAcquisition({
      entryUrl: 'https://campus.example' + entryPath,
      fetcher,
      rateLimit,
      scanAnchorUtc: '2026-11-24T08:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    });
    expect(result.notices).toMatchObject([{
      originalUrl: 'https://campus.example' + detailPath,
      publishedAt: '2026-11-24',
      publishedEvidence: 'list:date_element',
      contentScope: 'full_body',
    }]);
    expect(result.notices[0]?.bodyText).toContain('捐赠签约仪式顺利举行');
  }

  // 2. Async JS listing (#listPlace) rendering div.infoItem cards with duplicate same-URL anchors
  {
    const entryPath = '/frontpage/html/recruitmentinfoList.html?type=1';
    const itemPath = '/f/recruitmentinfo/show?recruitmentId=u1';
    const finalPath = '/frontpage/html/recruitmentinfoForm.html?positionDetailId=u1';
    const pages: Record<string, { status: number; headers: Record<string, string>; body?: string }> = {
      [entryPath]: {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!doctype html><html><body>
          <div id="listPlace"></div>
          <script id="list" type="text/html"></script>
          <script>fetch('/api/list'); tplt.draw('list', {});</script>
        </body></html>`,
      },
      [itemPath]: {
        status: 302,
        headers: { location: finalPath },
      },
      [finalPath]: {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!doctype html><html><body><article><h1>创新研究院招聘</h1><div class="article-meta">日期：2026-11-24</div><div class="article-content"><p>欢迎报名。</p></div></article></body></html>`,
      },
    };
    const fetcher = createPageFetcher({
      network: {
        async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
        async transport({ url }) {
          const hit = pages[url.pathname + url.search];
          if (!hit) return { status: 404, headers: {} };
          return {
            status: hit.status,
            headers: hit.headers,
            ...(hit.body ? { body: (async function* () { yield Buffer.from(hit.body!, 'utf8'); })() } : {}),
          };
        },
      },
    });
    const renderedListHtml = `<!doctype html><html><body><div id="listPlace">
      <div class="infoItem">
        <div class="left"><a class="tit" href="${itemPath}">创新研究院</a><span>2026-11-24</span></div>
        <a class="more" href="${itemPath}">详情</a>
      </div>
      <div class="infoItem">
        <div class="left"><a class="tit" href="/f/recruitmentinfo/show?recruitmentId=old">过期单位</a><span>2026-11-20</span></div>
        <a class="more" href="/f/recruitmentinfo/show?recruitmentId=old">详情</a>
      </div>
    </div></body></html>`;
    const result = await runParsedAcquisition({
      entryUrl: 'https://campus.example' + entryPath,
      fetcher,
      rateLimit,
      scanAnchorUtc: '2026-11-24T08:00:00Z',
      siteTimezone: 'Asia/Shanghai',
      pageRenderer: {
        async render() { return renderedListHtml; },
      },
    });
    expect(result.status).toBe('acquired');
    expect(result.notices).toMatchObject([{
      originalUrl: 'https://campus.example' + finalPath,
      publishedAt: '2026-11-24',
      contentScope: 'full_body',
    }]);
  }
});

test('preserves distinct listed titles when CSR detail shells contain only generic title and footer boilerplate', async () => {
  const entryPath = '/frontpage/html/recruitmentinfoList.html?type=2';
  const showA = '/f/recruitmentinfo/show?recruitmentId=a1';
  const showB = '/f/recruitmentinfo/show?recruitmentId=b2';
  const detailA = '/frontpage/html/recruitmentinfoForm.html?positionDetailId=a1';
  const detailB = '/frontpage/html/recruitmentinfoForm.html?positionDetailId=b2';
  const csrDetailShell = `<!doctype html><html><head><title>某高校</title></head><body>
    <div id="positionPlace"></div>
    <div class="nb-footer">
      <h4>联系我们</h4>
      <p>地址：北京市海淀区上园村3号<br>某高校就业与创业指导中心<br>邮编：100044</p>
      <p>招聘服务（面向用人单位）<br>电话：010-51688431<br>企业咨询邮箱：job@example.edu.cn<br>微信推文邮箱：jobwx@example.edu.cn</p>
      <p>签约服务（面向学生咨询）<br>电话：010-51685913<br>学生咨询邮箱：stu@example.edu.cn</p>
    </div>
  </body></html>`;
  const pages: Record<string, { status: number; headers: Record<string, string>; body?: string }> = {
    [entryPath]: {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: `<!doctype html><html><body>
        <div id="listPlace"></div>
        <script id="list" type="text/html"></script>
        <script>fetch('/api/list'); tplt.draw('list', {});</script>
      </body></html>`,
    },
    [showA]: { status: 302, headers: { location: detailA } },
    [detailA]: { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: csrDetailShell },
    [showB]: { status: 302, headers: { location: detailB } },
    [detailB]: { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: csrDetailShell },
  };
  const fetcher = createPageFetcher({
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        const hit = pages[url.pathname + url.search];
        if (!hit) return { status: 404, headers: {} };
        return {
          status: hit.status,
          headers: hit.headers,
          ...(hit.body ? { body: (async function* () { yield Buffer.from(hit.body!, 'utf8'); })() } : {}),
        };
      },
    },
  });
  const renderedListHtml = `<!doctype html><html><body><div id="listPlace">
    <div class="infoItem">
      <div class="left"><a class="tit" href="${showA}">甲方科技有限公司</a><p class="desc"><span>2026-11-24</span></p></div>
    </div>
    <div class="infoItem">
      <div class="left"><a class="tit" href="${showB}">乙方研究院</a><p class="desc"><span>2026-11-24</span></p></div>
    </div>
  </div></body></html>`;
  const result = await runParsedAcquisition({
    entryUrl: 'https://campus.example' + entryPath,
    fetcher,
    rateLimit,
    scanAnchorUtc: '2026-11-24T08:00:00Z',
    siteTimezone: 'Asia/Shanghai',
    pageRenderer: {
      async render() { return renderedListHtml; },
    },
  });
  expect(result.status).toBe('acquired');
  expect(result.notices.map(({ originalUrl, title, publishedAt, bodyText }) => ({
    originalUrl, title, publishedAt, bodyText,
  }))).toEqual([
    {
      originalUrl: 'https://campus.example' + detailA,
      title: '甲方科技有限公司',
      publishedAt: '2026-11-24',
      bodyText: '',
    },
    {
      originalUrl: 'https://campus.example' + detailB,
      title: '乙方研究院',
      publishedAt: '2026-11-24',
      bodyText: '',
    },
  ]);
});

test('suppresses list-page event dates when detail page proves date is event-only while keeping explicitly published notices', async () => {
  const pages: Record<string, string> = {
    '/': `<!doctype html><html><body>
      <ul>
        <li><a href="/teachin/view/id/87567">某公司现场宣讲</a><span>2026-11-25</span></li>
        <li><a href="/teachin/view/id/87568">某研究所现场宣讲</a><span>2026-11-24</span></li>
      </ul>
    </body></html>`,
    '/teachin/view/id/87567': `<!doctype html><html><head><title>宣讲会详情</title></head><body>
      <article><h1>某公司现场宣讲</h1><p>宣讲日期：2026-11-25（周三）</p><p>现场宣讲欢迎参加。</p></article>
    </body></html>`,
    '/teachin/view/id/87568': `<!doctype html><html><head><title>宣讲会详情</title></head><body>
      <article><h1>某研究所现场宣讲</h1><p>发布时间：2026-11-24</p><p>宣讲日期：2026-11-26（周四）</p><p>欢迎投递简历。</p></article>
    </body></html>`,
  };
  const fetcher = createPageFetcher({
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        const body = pages[url.pathname];
        if (!body) return { status: 404, headers: {} };
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: (async function* () { yield Buffer.from(body, 'utf8'); })(),
        };
      },
    },
  });
  const result = await runParsedAcquisition({
    entryUrl: 'https://campus.example/',
    fetcher,
    rateLimit,
    scanAnchorUtc: '2026-11-25T08:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  expect(result.notices.map(({ originalUrl, publishedAt }) => ({ originalUrl, publishedAt }))).toEqual([
    { originalUrl: 'https://campus.example/teachin/view/id/87568', publishedAt: '2026-11-24' },
  ]);
});

test('discovers root homepage and sibling .g-nav channels from a subpage entry and ignores missing optional root', async () => {
  const pages: Record<string, string> = {
    '/exploration.html': `<!doctype html><html><body>
      <div class="header"><a href="/">首页</a>
        <div class="g-nav"><ul><li><a href="/zbfc.html">党建风采</a></li></ul></div>
      </div>
      <main><ul><li><a href="/exploration/10.html">旧科研动态</a><span>2026-11-01</span></li></ul></main>
    </body></html>`,
    '/': `<!doctype html><html><body>
      <main>
        <div class="sec"><h2>学院动态</h2><a class="more" href="/news.html">更多</a></div>
      </main>
    </body></html>`,
    '/news.html': `<!doctype html><html><body><main><ul>
      <li><a href="/news/2073.html">获奖新闻</a><span>2026-11-24</span></li>
    </ul></main></body></html>`,
    '/news/2073.html': '<article><h1>获奖新闻</h1><p>发布日期：2026-11-24</p><p>学院获最佳论文奖。</p></article>',
    '/zbfc.html': `<!doctype html><html><body><main><ul>
      <li><a href="/zbfc/2076.html">支部共建科普活动</a><span>2026-11-24</span></li>
    </ul></main></body></html>`,
    '/zbfc/2076.html': '<article><h1>支部共建科普活动</h1><p>发布日期：2026-11-24</p><p>完整活动报道正文。</p></article>',
  };
  const fetcher = createPageFetcher({
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        const body = pages[url.pathname];
        if (!body) return { status: 404, headers: {} };
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: (async function* () { yield Buffer.from(body, 'utf8'); })(),
        };
      },
    },
  });

  const result = await runParsedAcquisition({
    entryUrl: 'https://campus.example/exploration.html',
    fetcher,
    rateLimit,
    scanAnchorUtc: '2026-11-26T08:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  expect(result.status).toBe('acquired');
  expect(result.notices.map(({ originalUrl, contentScope }) => ({ originalUrl, contentScope }))).toEqual([
    { originalUrl: 'https://campus.example/news/2073.html', contentScope: 'full_body' },
    { originalUrl: 'https://campus.example/zbfc/2076.html', contentScope: 'full_body' },
  ]);

  // Also ensure a 404 root homepage on a subpage entry does not fail or degrade status to partial_acquired.
  delete pages['/'];
  const withoutRoot = await runParsedAcquisition({
    entryUrl: 'https://campus.example/exploration.html',
    fetcher,
    rateLimit,
    scanAnchorUtc: '2026-11-26T08:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });
  expect(withoutRoot.status).toBe('acquired');
  expect(withoutRoot.coverage.failedChannels).toEqual([]);
  expect(withoutRoot.notices.map(({ originalUrl }) => originalUrl)).toEqual([
    'https://campus.example/zbfc/2076.html',
  ]);
});
