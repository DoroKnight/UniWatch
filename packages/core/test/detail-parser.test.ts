import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { developmentSitesUrl as sites, hasRecordedBodies } from '../../../scripts/replay/src/paths.ts';
import { createPublicationWindow, verifyPublicationDate } from '../src/parse/date-verifier.ts';
import { parseDetailPage } from '../src/parse/detail-parser.ts';

const siteTimezone = 'Asia/Shanghai';

test('freezes a three-day window at the site-local day across a UTC month boundary', () => {
  expect(createPublicationWindow('2026-11-30T16:05:00Z', siteTimezone)).toEqual({
    start: '2026-11-29',
    end: '2026-12-01',
  });
  expect(() => createPublicationWindow('2026-12-01', siteTimezone)).toThrow();
  expect(() => createPublicationWindow('2026-02-30T00:00:00Z', siteTimezone)).toThrow();
});

test('uses publication evidence in priority order and leaves conflicting evidence unconfirmed', () => {
  const primary = { source: 'detail:meta', value: '2026-11-19T16:30:00Z' } as const;
  const list = { source: 'list:date_element', value: '2026-11-19' } as const;
  const feed = { source: 'feed:published', value: '2026-11-22' } as const;

  expect(verifyPublicationDate([list, primary], siteTimezone)).toEqual({
    publishedAt: '2026-11-20', publishedEvidence: 'detail:meta',
  });
  expect(verifyPublicationDate([primary, list, feed], siteTimezone).publishedAt).toBe('2026-11-22');
  expect(verifyPublicationDate([
    primary, { source: 'detail:jsonld', value: '2026-11-21' },
  ], siteTimezone)).toEqual({ publishedAt: null });
  expect(verifyPublicationDate([
    { source: 'detail:meta', value: '2026-02-30T08:00:00+08:00' },
  ], siteTimezone)).toEqual({ publishedAt: null });
  expect(verifyPublicationDate([
    { source: 'feed:pubDate', value: 'Fri, 30 Feb 2026 08:00:00 +0800' },
  ], siteTimezone)).toEqual({ publishedAt: null });
  expect(verifyPublicationDate([
    { source: 'feed:pubDate', value: 'Thu, 19 Nov 2026 16:30:00 GMT' },
  ], siteTimezone).publishedAt).toBe('2026-11-20');
});

test.skipIf(!hasRecordedBodies(new URL('sjtu-portal/', sites)))('extracts the official date and attachment links from the recorded SJTU notice', async () => {
  const body = await readFile(new URL('sjtu-portal/bodies/03.html', sites), 'utf8');
  const parsed = parseDetailPage({ finalUrl: 'https://www.sjtu.edu.cn/tg/20261120/227769.html', body });

  expect(parsed.title).toBe('关于发布2026年上海交通大学概念验证项目征集通知');
  expect(parsed.bodyText).toContain('概念验证');
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone).publishedAt).toBe('2026-11-20');
  expect(parsed.attachmentUrls).toHaveLength(6);
  expect(parsed.attachmentUrls[0]).toBe('https://www.sjtu.edu.cn/resource/upload/202611/20261120_085638_729.docx');
});

test.skipIf(!hasRecordedBodies(new URL('swpu-cs/', sites)))('keeps the original attachment link on a recorded VSB page with an update date only', async () => {
  const body = await readFile(new URL('swpu-cs/bodies/04.html', sites), 'utf8');
  const parsed = parseDetailPage({ finalUrl: 'https://www.swpu.edu.cn/scs/info/1055/12682.htm', body });

  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({ publishedAt: null });
  expect(parsed.attachmentUrls).toEqual([
    'https://www.swpu.edu.cn/system/_content/download.jsp?urltype=news.DownloadAttachUrl&owner=1459835785&wbfileid=226CD65ACD400788D55D4AC1478E39C5',
  ]);
});

test('extracts a publication label and does not treat deadline or modification metadata as a publication date', () => {
  const finalUrl = 'https://campus.example/cs/detail/example';
  const body = `
    <meta name="article:modified_time" content="2026-11-22">
    <nav>网站导航 <a href="/calendar.pdf">校历</a></nav>
    <article><h1>报名通知</h1>
      <p>报名截止：<time datetime="2026-11-24">11 月 24 日</time></p>
      <p>活动日期：2026 年 11 月 26 日。</p>
      <p>提交表格<span>并签字</span>。</p>
      <a href="../files/apply.pdf">报名表</a>
      <script>window.run()</script>
    </article>`;

  const result = parseDetailPage({ finalUrl, body });
  expect(verifyPublicationDate(result.dateEvidence, siteTimezone).publishedAt).toBeNull();
  expect(result.bodyText).toContain('提交表格并签字。');
  expect(result.bodyText).not.toMatch(/网站导航|window\.run/);
  expect(result.attachmentUrls).toEqual(['https://campus.example/cs/files/apply.pdf']);

  const explicit = parseDetailPage({
    finalUrl,
    body: body.replace('<h1>报名通知</h1>', '<h1>报名通知</h1><p>发布日期：2026 年 11 月 20 日</p>'),
  });
  expect(verifyPublicationDate(explicit.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-20', publishedEvidence: 'detail:label',
  });
});

test('extracts datePublished from a JSON-LD article graph', () => {
  const parsed = parseDetailPage({
    finalUrl: 'https://campus.example/cs/detail/example',
    body: '<script type="application/ld+json">' +
      '{"@graph":[{"@type":"WebPage","datePublished":"2001-01-01"},' +
      '{"@type":["Article","NewsArticle"],"datePublished":"2026-11-19T18:00:00Z","dateModified":"2026-11-22"}]}' +
      '</script><article><h1>示例公告</h1><p>发布时间：2026-11-21</p></article>',
  });
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-20',
    publishedEvidence: 'detail:jsonld',
  });
});

test('does not return login-page chrome as notice body or title', () => {
  const result = parseDetailPage({
    finalUrl: 'https://campus.example/cs/detail/example',
    body: '<title>统一身份认证</title><main><h1>统一身份认证</h1>' +
      '<form><input name="password" type="password"></form><p>请登录后访问</p></main>',
  });
  expect(result).toEqual({ title: '', bodyText: '', attachmentUrls: [], dateEvidence: [] });
});

test('extracts publication date from explicit #pub_date metadata element', () => {
  const parsed = parseDetailPage({
    finalUrl: 'https://campus.example/news/view/101',
    body: '<div class="view"><div class="aTitle">研习营活动通知</div>' +
      '<div class="aInfo"><span id="pub_date">2026年11月21日</span><span>浏览：120次</span></div>' +
      '<div class="aContent"><p>报名详情如下。</p></div></div>',
  });
  expect(parsed.title).toBe('研习营活动通知');
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-21',
    publishedEvidence: 'detail:metadata',
  });
});

test('extracts publication date from .time and .date metadata blocks inside article vicinity', () => {
  const parsed = parseDetailPage({
    finalUrl: 'https://campus.example/info/1002/1.htm',
    body: '<article><h1>科技成果发布</h1><div class="time"><span>发布时间：<i>2026.11.23</i></span></div><div class="v_news_content"><p>正文。</p></div></article>',
  });
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:label',
  });
  const parsedSpanDate = parseDetailPage({
    finalUrl: 'https://campus.example/info/1003/2.htm',
    body: '<main><div class="con-tit"><span class="date">2026年11月22日</span></div><div class="v_news_content"><p>正文。</p></div></main>',
  });
  expect(verifyPublicationDate(parsedSpanDate.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-22',
    publishedEvidence: 'detail:metadata',
  });
});

test('finds explicit publication labels in article header siblings and ignores sidebar stamps', () => {
  const body = `<main>
    <aside><p>发布日期：2026-11-18</p></aside>
    <form><div><h2>公开公告</h2><div class="meta"><span>作者：编辑部</span><span>发布日期：2026-11-22</span></div></div>
    <div><div class="v_news_content"><p>正文。</p></div></div></form>
  </main>`;
  const parsed = parseDetailPage({ finalUrl: 'https://campus.example/info/1/1.htm', body });
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-22',
    publishedEvidence: 'detail:label',
  });
});

test('reads an explicit publication field in a mixed article byline', () => {
  const parsed = parseDetailPage({
    finalUrl: 'https://campus.example/news/a',
    body: `<main><article><div class="byline"><h2>学术快讯</h2>
      <div>来源：教务部　作者：编辑　发布时间：2026年11月23日 09:30　阅读数：30</div>
      </div><div class="article-content">
        <p>本文引用另一份资料：发布时间：2026-11-20。</p>
      </div></article></main>`,
  });
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:label',
  });
});

test.each([
  ['an aside', '<aside><p>发布日期：2026-11-22</p></aside>'],
  ['a hidden field', '<span hidden class="publish-date">发布日期：2026-11-22</span>'],
])('ignores a publication label inside %s nested in the byline', (_label, excluded) => {
  const parsed = parseDetailPage({
    finalUrl: 'https://campus.example/news/a',
    body: `<article><div class="byline">来源：教务部 ${excluded}</div>
      <div class="article-content"><p>正文。</p></div></article>`,
  });
  expect(parsed.dateEvidence).toEqual([]);
});

test.each(['　', '<br>', '｜'])('preserves the timezone in a byline with separator %j', (separator) => {
  const parsed = parseDetailPage({
    finalUrl: 'https://campus.example/news/a',
    body: `<article><div class="byline">来源：教务部${separator}发布时间：2026-11-20T20:00:00Z　阅读数：30</div>
      <div class="article-content"><p>正文。</p></div></article>`,
  });
  expect(parsed.dateEvidence).toContainEqual({ source: 'detail:label', value: '2026-11-20T20:00:00Z' });
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-21',
    publishedEvidence: 'detail:label',
  });
});

test('extracts body prose via .content and generic prose fallbacks without chrome', () => {
  const withContentDiv = parseDetailPage({
    finalUrl: 'https://campus.example/news/1.html',
    body: `<div class="nav"><a href="/">首页</a></div>
      <div class="ot_main_r">
        <h1 class="body_tit">通用正文容器测试</h1>
        <div class="content"><p>这是来自通用 content 容器的完整新闻正文，包含时间地点与具体议程。</p></div>
      </div>`,
  });
  expect(withContentDiv.title).toBe('通用正文容器测试');
  expect(withContentDiv.bodyText).toContain('来自通用 content 容器的完整新闻正文');
  expect(withContentDiv.bodyText).not.toContain('首页');

  const withoutKnownSelector = parseDetailPage({
    finalUrl: 'https://campus.example/news/2.html',
    body: `<header><a href="/">导航一</a><a href="/a">导航二</a></header>
      <div class="page-wrapper">
        <h1>未知类名正文</h1>
        <div class="custom-prose-panel">
          <p>第一段正文详细说明本次学术报告会的受邀专家信息、参会报名流程以及线下会场具体位置安排。</p>
          <p>第二段正文补充后续日程及联系方式，供全校师生查阅参考。</p>
        </div>
      </div>`,
  });
  expect(withoutKnownSelector.bodyText).toContain('学术报告会的受邀专家信息');
  expect(withoutKnownSelector.bodyText).not.toContain('导航一');
});

test('extracts post-body explicit publication labels and header byline date formats while rejecting non-publication dates', () => {
  // Post-body explicit label inside article vicinity (.arti_metas2)
  const postBody = parseDetailPage({
    finalUrl: 'https://campus.example/2026/1124/c6a1/page.htm',
    body: `<div class="article">
        <h1 class="arti_title">会后发布通知</h1>
        <p class="arti_metas">稿件来源：校办 | 作者：编辑 | 浏览量：10</p>
        <div class="entry"><div class="wp_articlecontent"><p>正文细节。</p></div></div>
        <div class="arti_metas2"><span class="arti_photo">发布时间：2026-11-24</span></div>
      </div>`,
  });
  expect(verifyPublicationDate(postBody.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });

  // Post-body non-publication timestamps remain rejected
  for (const label of ['更新时间：2026-11-24', '截止时间：2026-11-24']) {
    const ignored = parseDetailPage({
      finalUrl: 'https://campus.example/2026/1124/c6a2/page.htm',
      body: `<div class="article">
          <h1>会议</h1>
          <div class="entry"><div class="wp_articlecontent"><p>正文。</p></div></div>
          <div class="arti_metas2"><span>${label}</span></div>
        </div>`,
    });
    expect(verifyPublicationDate(ignored.dateEvidence, siteTimezone).publishedAt).toBeNull();
  }

  // "时间 | 2026年11月24日" alongside "来源 | ..."
  const pipeByline = parseDetailPage({
    finalUrl: 'https://campus.example/21248580.html',
    body: `<main><div class="page-left">
        <h1>研讨会举行</h1>
        <div>
          <span class="page-item">时间 | 2026年11月24日</span>
          <span class="page-item">来源 | 法学院</span>
        </div>
        <p>第一段讨论学术议题与法治实践的深度融合，吸引多校专家现场交流。</p>
      </div></main>`,
  });
  expect(verifyPublicationDate(pipeByline.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });

  // Math/byline container with standalone date sibling ("【学科建设】 <span>2026-11-24</span> 作者 / SISU")
  const mathByline = parseDetailPage({
    finalUrl: 'https://campus.example/academics/3503.html',
    body: `<div class="ot_main_r">
        <h1 class="body_tit">案例一等奖</h1>
        <div class="math_time">
          <p class="math_time_l"><span>【学科建设】</span><span>2026-11-24 </span> 作者 / <span>编辑部</span></p>
        </div>
        <div class="content"><p>详细获奖情况说明。</p></div>
      </div>`,
  });
  expect(verifyPublicationDate(mathByline.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:metadata',
  });

  // 发表时间：2026/11/23
  const publishedSlash = parseDetailPage({
    finalUrl: 'https://campus.example/lsyw/1.html',
    body: `<article><h1>论坛</h1><div class="meta">发表时间：2026/11/23</div><p>正文内容。</p></article>`,
  });
  expect(verifyPublicationDate(publishedSlash.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:label',
  });

  // 【学术活动】 badge in math_time_l byline & 栏目：学术讲座 | 发布时间：...
  const activityBadgeByline = parseDetailPage({
    finalUrl: 'https://campus.example/research-/1/20261123/3500.html',
    body: `<main><h1>学术研讨会</h1><div class="math_time clear"><p class="math_time_l"><span>【学术活动】</span> <span>2026-11-23 </span> 作者 / <span> 编辑部</span></p></div><div class="content"><p>会议纪要正文内容。</p></div></main>`,
  });
  expect(verifyPublicationDate(activityBadgeByline.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:metadata',
  });

  const lectureCategoryPublished = parseDetailPage({
    finalUrl: 'https://campus.example/notices/lecture-1.html',
    body: `<main><h1>讲座通知</h1><div class="meta">栏目：学术讲座 | 发布时间：2026-11-24</div><div class="content"><p>讲座安排正文内容。</p></div></main>`,
  });
  expect(verifyPublicationDate(lectureCategoryPublished.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });

  // Negative guards: 更新时间 / 修改时间 / 活动时间 | ... / 报名截止 / 讲座时间 / 最后更新
  for (const badByline of [
    '<div><span class="page-item">更新时间：2026-11-24</span><span class="page-item">来源 | 宣传部</span></div>',
    '<div><span class="page-item">修改时间 | 2026年11月24日</span><span class="page-item">来源 | 宣传部</span></div>',
    '<div><span class="page-item">活动时间 | 2026年11月24日</span><span class="page-item">来源 | 团委</span></div>',
    '<div class="math_time"><p class="math_time_l"><span>报名截止：2026-11-24</span> 作者 / <span>招办</span></p></div>',
    '<div><span class="page-item">讲座时间：2026-11-24</span><span class="page-item">来源 | 宣传部</span></div>',
    '<div><span class="page-item">最后更新：2026-11-24</span><span class="page-item">来源 | 宣传部</span></div>',
  ]) {
    const guarded = parseDetailPage({
      finalUrl: 'https://campus.example/guarded.html',
      body: `<main><h1>标题</h1>${badByline}<div class="content"><p>正文内容说明。</p></div></main>`,
    });
    expect(verifyPublicationDate(guarded.dateEvidence, siteTimezone).publishedAt).toBeNull();
  }
});

test('excludes copyright and contact footers from fallback and dominant prose blocks', () => {
  const copyrightFooterArticle = parseDetailPage({
    finalUrl: 'https://campus.example/kdyw/e2b40aa2b27e4ab6be4743c5b6284eaf.htm',
    body: `
      <div class="new-cont">
        <div class="cont-art-bt">
          <h1>校园书画作品展开幕</h1>
          <div class="cont-tit">
            <span>日期：2026-11-23</span>
            <span>浏览：12</span>
          </div>
        </div>
        <div class="article cont">
          <p>11月21日，校园书画作品展在艺术馆开幕，来自多所高校的百余件优秀作品集中展出，吸引了大批师生驻足观看与交流。</p>
          <p>展览将持续至本月底，欢迎广大师生前往参观。</p>
        </div>
      </div>
      <div class="copyright">
        <div class="wp">
          <div class="content">Copyright © 2025 Example University. All Rights Reserved 版权所有：党委宣传部</div>
        </div>
      </div>`,
  });
  expect(copyrightFooterArticle.bodyText).toContain('校园书画作品展在艺术馆开幕');
  expect(copyrightFooterArticle.bodyText).not.toContain('Copyright');
  expect(copyrightFooterArticle.dateEvidence).toContainEqual({
    source: 'detail:label',
    value: '2026-11-23',
  });

  const csrShell = parseDetailPage({
    finalUrl: 'https://campus.example/frontpage/html/recruitmentinfoForm.html?positionDetailId=1',
    body: `<html><head><title>某高校</title></head><body>
      <div id="positionPlace"></div>
      <div class="nb-footer">
        <h4>联系我们</h4>
        <p>地址：北京市海淀区某路3号<br>某高校就业指导中心<br>邮编：100044</p>
        <p>电话：010-12345678<br>邮箱：job@example.edu.cn</p>
      </div>
    </body></html>`,
  });
  expect(csrShell.bodyText).toBe('');
  expect(csrShell.dateEvidence).toEqual([]);

  const strayShortFallback = parseDetailPage({
    finalUrl: 'https://campus.example/news/prose.html',
    body: `
      <div class="content">欢迎访问新闻网</div>
      <div class="story-wrap">
        <p>近日，学校举办研究生学术年会与科研成果交流展示活动，多名教师和博士研究生围绕前沿交叉学科方向作了专题学术报告，参会师生就研究方法与实验进展进行了深入讨论。</p>
        <p>会议还发布了新一年度开放课题申报指南与青年学者合作交流计划，进一步推动跨院系联合攻关工作。</p>
      </div>`,
  });
  expect(strayShortFallback.bodyText).toContain('学校举办研究生学术年会');
  expect(strayShortFallback.bodyText).not.toContain('欢迎访问新闻网');

  const shortNoticeWithPhone = parseDetailPage({
    finalUrl: 'https://campus.example/notices/short-contact.html',
    body: `<div class="content"><p>请于11月25日前提交材料。</p><p>联系电话：010-12345678</p></div>`,
  });
  expect(shortNoticeWithPhone.bodyText).toContain('请于11月25日前提交材料。');
  expect(shortNoticeWithPhone.bodyText).toContain('联系电话：010-12345678');
});

test('climbs up to 3 ancestors for pageHead/pageInfo and jobFairTit/articleDesc headers while keeping sidebar and update dates excluded', () => {
  const portletWrapped = parseDetailPage({
    finalUrl: 'https://news.example.edu.cn/info/1001.htm',
    body: `<title>新闻网</title>
      <div class="wrapper">
        <div class="portlet">
          <div class="pageHead" id="shareTitle">关于开展2026年教育教学改革成果评选的通知</div>
          <div class="pageInfo">
            <i class="p_date">2026-11-23</i>
            <span>供稿单位：教务处</span>
          </div>
          <div class="noticeArticle">
            <div class="wp_articlecontent">
              <p>各学院请按通知要求于本周内提交申报材料及汇总表，逾期不再受理。</p>
            </div>
          </div>
        </div>
      </div>`,
  });
  expect(portletWrapped.title).toBe('关于开展2026年教育教学改革成果评选的通知');
  expect(portletWrapped.bodyText).toContain('各学院请按通知要求于本周内提交申报材料及汇总表');
  expect(portletWrapped.dateEvidence).toContainEqual({
    source: 'detail:metadata',
    value: '2026-11-23',
  });

  const threeLevelWrapped = parseDetailPage({
    finalUrl: 'https://career.example.edu.cn/detail.html?id=10',
    body: `<title>就业信息网</title>
      <div class="newslist_box">
        <div class="jobFairTit">
          <div class="articleTit">2026年秋季校园双选会参会指南</div>
          <div class="articleDesc">发布日期：2026-11-23 &nbsp; 浏览次数:145</div>
        </div>
        <div id="dataPlace" class="frontJobFairMain">
          <div class="frontJobFairLeft">
            <div id="scrollContainer" class="detail">
              <p>本次校园双选会将于11月26日在体育馆举办，请用人单位和毕业生提前做好准备。</p>
            </div>
          </div>
        </div>
      </div>`,
  });
  expect(threeLevelWrapped.title).toBe('2026年秋季校园双选会参会指南');
  expect(threeLevelWrapped.bodyText).toContain('本次校园双选会将于11月26日在体育馆举办');
  expect(verifyPublicationDate(threeLevelWrapped.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:label',
  });

  const sidebarAndUpdateOnly = parseDetailPage({
    finalUrl: 'https://news.example.edu.cn/info/1002.htm',
    body: `<title>新闻网</title>
      <div class="main-wrap">
        <div class="left-sidebar">
          <div class="pageInfo"><i class="p_date">2026-11-24</i></div>
          <ul>
            <li><span class="date">2026-11-24</span><a href="/a.htm">相关推荐一</a></li>
            <li><span class="date">2026-11-24</span><a href="/b.htm">相关推荐二</a></li>
          </ul>
        </div>
        <div class="right-body">
          <div class="pageInfo">更新日期：2026-11-23</div>
          <div class="noticeArticle">
            <div class="wp_articlecontent">
              <p>这是一篇仅包含更新日期和侧栏相关推荐日期的正文内容，用于验证误收防护。</p>
            </div>
          </div>
        </div>
      </div>`,
  });
  expect(sidebarAndUpdateOnly.dateEvidence).toEqual([]);
});

test('extracts bare span/i/entry-meta publication dates, climbs out of inner article.read wrappers, and appends corp-detail-text sibling positions', () => {
  // 1. Bare <span>发布时间：...</span> inside .content / .content_time
  const bareSpanInContent = parseDetailPage({
    finalUrl: 'https://jy.campus.edu.cn/front/zpxx.jspa?tid=1',
    body: `<div class="content common-box">
      <div class="content_title_box">
        <h3 class="content_title">学大教育2027届校园招聘</h3>
        <div class="content_time">
          <span>发布时间：2026-11-24</span>
          浏览次数：<span id="clickCount">5</span>
        </div>
      </div>
      <div class="corp-detail-box"><p>单位简介：专注个性化教育的综合集团。</p></div>
    </div>`,
  });
  expect(verifyPublicationDate(bareSpanInContent.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });

  // 2. Bare <span>发布时间：...</span> directly inside .content before body paragraphs, plus negative guards
  const bareSpanLeading = parseDetailPage({
    finalUrl: 'https://campus.example/detail/2',
    body: `<div class="content">
      <span>发布时间：2026-11-24</span>
      <p>这是第一段较长的正文内容，详细说明校园招聘流程、参会地点、时间安排以及材料提交方式等相关事项。</p>
      <p>文中引用另一份文件的发布时间：2026-11-20。</p>
    </div>`,
  });
  expect(verifyPublicationDate(bareSpanLeading.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });

  const bareSpanGuarded = parseDetailPage({
    finalUrl: 'https://campus.example/detail/3',
    body: `<div class="content">
      <span>更新时间：2026-11-24</span>
      <span>截止时间：2026-11-24</span>
      <p>这是第一段较长的正文内容，说明正文内提及发布时间：2026-11-20 也不应被当作文章自身的发布日期。</p>
    </div>`,
  });
  expect(verifyPublicationDate(bareSpanGuarded.dateEvidence, siteTimezone).publishedAt).toBeNull();

  // 3. Inline <i>发布时间：2026-11-24　　新闻来源：...</i> in header sibling
  const italicByline = parseDetailPage({
    finalUrl: 'https://news.campus.edu.cn/info/1011/51318.htm',
    body: `<form name="_newscontent_fromname">
      <div class="content-title">
        <h3>校领导带队赴顺义区研学并访企拓岗</h3>
        <i>发布时间：2026-11-24　　新闻来源：党委组织部　</i>
      </div>
      <div id="vsb_content"><div class="v_news_content"><p>详细报道正文内容。</p></div></div>
    </form>`,
  });
  expect(italicByline.title).toBe('校领导带队赴顺义区研学并访企拓岗');
  expect(verifyPublicationDate(italicByline.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });

  // 4. WebPlus inner <article class="read"><div class="wp_articlecontent"> climbing to outer <div class="article">
  const nestedArticleRead = parseDetailPage({
    finalUrl: 'https://www.campus.edu.cn/f8/65/c12106a456805/page.htm',
    body: `<div class="info-box">
      <div class="article">
        <h1 class="arti-title">光电学院开展师生面对面交流座谈</h1>
        <p class="arti-metas"><span class="arti-update">时间：2026-11-24</span><span class="arti-views">浏览：11</span></p>
        <div class="entry">
          <article class="read"><div class="wp_articlecontent"><p>11月20日，学院在一站式社区开展主题座谈会。</p></div></article>
        </div>
      </div>
    </div>`,
  });
  expect(nestedArticleRead.title).toBe('光电学院开展师生面对面交流座谈');
  expect(verifyPublicationDate(nestedArticleRead.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });

  // 5. Recruitment page with <ul class="entry-meta"> + .entry-content + sibling .corp-detail-text
  const makeRecruitHtml = (position: string) => `<div class="single-post">
    <div class="entry-title"><h2>某教育科技有限公司</h2></div>
    <ul class="entry-meta clearfix">
      <li>发布时间：2026-11-24</li>
      <li>浏览量：<span id="clickCount">18</span></li>
      <li>有效期：<span>2027-02-24</span></li>
    </ul>
    <div class="entry-content"><p>该公司成立于1993年，主营教育培训与国际课程服务。</p></div>
    <div class="corp-detail-text clearfix">
      <h5>在招职位</h5>
      <ul><li><h4><a href="/zw/1">${position}</a></h4><span>城市：北京市</span></li></ul>
    </div>
  </div>`;

  const recA = parseDetailPage({ finalUrl: 'https://career.example/zpxx?tid=1', body: makeRecruitHtml('语言培训教师') });
  const recB = parseDetailPage({ finalUrl: 'https://career.example/zpxx?tid=2', body: makeRecruitHtml('走读校区班主任') });
  expect(verifyPublicationDate(recA.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:label',
  });
  expect(recA.bodyText).toContain('语言培训教师');
  expect(recB.bodyText).toContain('走读校区班主任');
  expect(recA.bodyText).not.toBe(recB.bodyText);
});

test('extracts standard Chinese Gov/Edu ArticleTitle and Dublin Core / PubDate meta fallbacks and skips byline headings', () => {
  const siteTimezone = 'Asia/Shanghai';
  const parsed = parseDetailPage({
    finalUrl: 'https://news.campus.edu.cn/mtsd/abc123.htm',
    body: `<!doctype html><html><head>
      <title>校园新闻网</title>
      <meta name="ArticleTitle" content="光明日报 | 校园文化专栏研讨会在我校举行" />
      <meta name="PubDate" content="2026-11-25 09:23:00" />
    </head><body>
      <div class="header"><h1>校园新闻网</h1></div>
      <div class="article">
        <div class="content">
          <p>近日，来自全国各地的学者齐聚我校交流研讨中华文化国际传播经验与案例建设成果。</p>
        </div>
      </div>
    </body></html>`,
  });
  expect(parsed.title).toBe('光明日报 | 校园文化专栏研讨会在我校举行');
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-25',
    publishedEvidence: 'detail:meta',
  });

  const dcAndByline = parseDetailPage({
    finalUrl: 'https://news.campus.edu.cn/info/1001/9999.htm',
    body: `<!doctype html><html><head>
      <title>科研团队在催化领域取得突破-校园新闻网</title>
      <meta name="DC.Date.Issued" content="2026-11-23" />
    </head><body>
      <div class="article">
        <h2>【 作者：张三 来源：化学学院 审核：李四】</h2>
        <div class="v_news_content"><p>该研究成果近日在国际期刊发表。</p></div>
      </div>
    </body></html>`,
  });
  expect(dcAndByline.title).toBe('科研团队在催化领域取得突破-校园新闻网');
  expect(verifyPublicationDate(dcAndByline.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:meta',
  });
});

test('extracts post-body h4 article bylines with 添加时间 while ignoring footer copyright dates', () => {
  const siteTimezone = 'Asia/Shanghai';
  const parsed = parseDetailPage({
    finalUrl: 'https://www.campus.example/detail/2/abcd1234.html',
    body: `<!doctype html><html><head><title>公示公告</title></head><body>
      <div id="detail">
        <h1>2026年高层次人才拟聘人员公示</h1>
        <div id="content"><p>经考核体检合格，现予公示，公示时间为5个工作日。</p></div>
        <h4>来源: 人事处（党委教师工作部） 添加时间: 2026-11-23 </h4>
      </div>
      <footer>版权所有 © 2026-11-25 某某大学 | 2026-11-24</footer>
    </body></html>`,
  });

  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:label',
  });
});

test('records 宣讲日期 into eventDates without treating it as publication date', () => {
  const siteTimezone = 'Asia/Shanghai';
  const parsed = parseDetailPage({
    finalUrl: 'https://job.campus.example/teachin/view/id/87567',
    body: `<!doctype html><html><head><title>某校就业中心</title></head><body>
      <div class="detail-box">
        <h1>专场宣讲会详情</h1>
        <table><tr><td class="word">宣讲日期：2026-11-25（周三）</td></tr></table>
        <div class="job-list"><p>欢迎同学们按时参加现场宣讲会并携带简历。</p></div>
      </div>
    </body></html>`,
  });

  expect(parsed.dateEvidence).toEqual([]);
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({ publishedAt: null });
  expect(parsed.eventDates).toEqual(['2026-11-25']);
});

test('extracts leading date + source byline inside h3 metadata heading while rejecting event schedule headings', () => {
  const siteTimezone = 'Asia/Shanghai';
  const parsed = parseDetailPage({
    finalUrl: 'https://www.lnu.edu.cn/info/15110/85034.htm',
    body: `<!doctype html><html><head><title>媒体辽大</title></head><body>
      <div class="content">
        <h2>辽宁日报 | 加快建设现代化产业体系</h2>
        <h3>2026-11-23 16:51 &nbsp; 来源：辽宁日报</h3>
        <div id="vsb_content"><p>推动科技创新与产业创新深度融合，加快培育新质生产力。</p></div>
      </div>
    </body></html>`,
  });

  expect(parsed.title).toBe('辽宁日报 | 加快建设现代化产业体系');
  expect(verifyPublicationDate(parsed.dateEvidence, siteTimezone)).toEqual({
    publishedAt: '2026-11-23',
    publishedEvidence: 'detail:metadata',
  });

  const eventHeading = parseDetailPage({
    finalUrl: 'https://www.campus.example/info/999.htm',
    body: `<!doctype html><html><body>
      <div class="content">
        <h2>名家讲坛通知</h2>
        <h3>2026-11-25 14:30 讲座时间：2026-11-25</h3>
        <div id="vsb_content"><p>欢迎同学们按时参加现场学术交流。</p></div>
      </div>
    </body></html>`,
  });
  expect(verifyPublicationDate(eventHeading.dateEvidence, siteTimezone)).toEqual({ publishedAt: null });
});
