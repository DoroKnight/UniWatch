import { load } from 'cheerio';
import { expect, test } from 'vitest';
import { discoverChannelsAndPagination } from '../src/parse/list/channel-discovery.ts';
import { isInactiveTabPanel, removeAuxiliaryWidgets } from '../src/parse/list/dom-pruner.ts';
import { isXmlOrFeed, parseXmlFeedOrSitemap } from '../src/parse/list/feed-parser.ts';
import { extractItemDate, extractItemMonthDay, hasEventScheduleContext } from '../src/parse/list/list-date.ts';
import { mineListRecords } from '../src/parse/list/record-miner.ts';
import { registerPageSections, toDiscoveredLinks } from '../src/parse/list/section-balancer.ts';
import type { ParsedListPage } from '../src/parse/list/types.ts';

test('feed-parser detects XML/RSS/Atom feeds and parses RSS items cleanly', () => {
  const rss = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>学院通知</title>
      <item><title>奖学金评审</title><link>/info/1001/101.htm</link><pubDate>Mon, 23 Nov 2026 08:00:00 +0800</pubDate></item>
    </channel></rss>`;
  expect(isXmlOrFeed('text/plain', rss)).toBe(true);
  expect(isXmlOrFeed('text/html', '<!doctype html><html></html>')).toBe(false);

  const parsed = parseXmlFeedOrSitemap({
    finalUrl: 'https://campus.example/rss.xml',
    contentType: 'application/rss+xml',
    body: rss,
    siteTimezone: 'Asia/Shanghai',
  });
  expect(parsed.channelLabel).toBe('学院通知');
  expect(parsed.items).toEqual([
    {
      title: '奖学金评审',
      url: 'https://campus.example/info/1001/101.htm',
      publishedAt: '2026-11-23',
      publishedEvidence: 'feed:pubDate',
      isPinned: false,
    },
  ]);
});

test('list-date isolates event schedule dates while extracting publication dates and MM-DD fallbacks', () => {
  expect(hasEventScheduleContext('<span>14:30-16:00</span>')).toBe(true);
  expect(hasEventScheduleContext('<span class="badge">报名中</span>')).toBe(true);
  expect(hasEventScheduleContext('<span>2026-11-24</span>')).toBe(false);

  expect(extractItemDate('<span class="date">2026-11-24</span>', '<li><a href="/1">标题</a><span class="date">2026-11-24</span></li>', 'Asia/Shanghai', true))
    .toEqual({ publishedAt: '2026-11-24', publishedEvidence: 'list:date_element' });

  expect(extractItemMonthDay('<span class="date">[11/24]</span>', '<li><a href="/1">标题</a><span class="date">[11/24]</span></li>', true))
    .toBe('11-24');
  expect(extractItemMonthDay('<span>14:30-16:00</span>', '<li><a href="/1">讲座</a><span>14:30-16:00</span></li>', true))
    .toBeUndefined();
});

test('dom-pruner retains inactive WAI-ARIA tab panels and distinguishes homepage media portals from sub-channel sidebars', () => {
  const tabDoc = load(`
    <div>
      <div class="tab-box"><a href="/a">A</a></div>
      <div class="tab-box" style="display:none;"><a href="/b">B</a></div>
      <div class="isolated" style="display:none;"><a href="/c">C</a></div>
    </div>
  `);
  expect(isInactiveTabPanel(tabDoc, tabDoc('.tab-box').eq(1))).toBe(true);
  expect(isInactiveTabPanel(tabDoc, tabDoc('.isolated'))).toBe(false);

  const portalHtml = `
    <div class="col"><h3>通知公告</h3><ul><li><a href="/info/1/1.htm">公告一</a></li></ul></div>
    <div class="col"><h3>媒体辽大</h3><ul><li><a href="/info/2/2.htm">媒体一</a></li></ul></div>
  `;
  const homeDoc = load(portalHtml);
  removeAuxiliaryWidgets(homeDoc, '首页', false, 'https://www.univ.example/', 'https://www.univ.example');
  expect(homeDoc('a[href="/info/2/2.htm"]')).toHaveLength(1);

  const subDoc = load(portalHtml);
  removeAuxiliaryWidgets(subDoc, '通知公告', false, 'https://www.univ.example/tzgg/list.htm', 'https://www.univ.example');
  expect(subDoc('a[href="/info/2/2.htm"]')).toHaveLength(0);
});

test('channel-discovery and record-miner extract feeds, MORE channels, pagination, and nested featured cards', () => {
  const html = `
    <link rel="alternate" type="application/rss+xml" title="RSS" href="/feed.xml">
    <nav><a href="/tzgg.htm">通知公告</a></nav>
    <div class="sec"><h2>科学研究</h2><a href="/kxyj/index.htm">更多</a></div>
    <div class="wrap">
      <div class="item-info02">
        <div class="item-img02"><a href="/kxyjsy/ca38983e443a4348b92324d22f007553.htm"><img src="/a.png"></a></div>
        <div class="item-txt02">
          <h3><a href="/kxyjsy/ca38983e443a4348b92324d22f007553.htm">科研科普入选通知</a></h3>
          <span class="item-date02">2026-11-24</span>
        </div>
      </div>
      <ul class="list02">
        <li><a href="/kxyjsy/f40451b344ae404dbaf680b3b9a3313e.htm">科普中国行获奖</a><span>2026-11-20</span></li>
        <li><a href="/kxyjsy/a40451b344ae404dbaf680b3b9a3313f.htm">学术论坛预告</a><span>2026-11-19</span></li>
      </ul>
    </div>
    <span class="p_next"><a href="/page2.htm">下页</a></span>
  `;
  const $ = load(html);
  const discovered = discoverChannelsAndPagination($, html, 'https://www.univ.example/', 'https://www.univ.example');
  expect(discovered.channelMap.has('https://www.univ.example/feed.xml')).toBe(true);
  expect(discovered.channelMap.has('https://www.univ.example/kxyj/index.htm')).toBe(true);
  expect(discovered.nextPageUrl).toBe('https://www.univ.example/page2.htm');

  const mined = mineListRecords($, {
    finalUrl: 'https://www.univ.example/',
    pageOrigin: 'https://www.univ.example',
    siteTimezone: 'Asia/Shanghai',
    nextPageUrl: discovered.nextPageUrl,
    hasJsonScript: false,
    hasExplicitEmptyPrimaryList: false,
    embedded: { isRawJson: false, items: [] },
    addChannelCandidate: discovered.addChannelCandidate,
  });
  expect(mined.items.find((i) => i.url.endsWith('ca38983e443a4348b92324d22f007553.htm'))).toMatchObject({
    title: '科研科普入选通知',
    publishedAt: '2026-11-24',
  });
});

test('section-balancer interleaves undated detail links fairly across sections', () => {
  const parsed: ParsedListPage = {
    finalUrl: 'https://campus.example/',
    navigationLinks: [],
    channelLinks: [],
    items: [
      { title: 'A1', url: 'https://campus.example/a/1.htm', publishedAt: null, isPinned: false },
      { title: 'A2', url: 'https://campus.example/a/2.htm', publishedAt: null, isPinned: false },
      { title: 'B1', url: 'https://campus.example/b/1.htm', publishedAt: null, isPinned: false },
      { title: 'B2', url: 'https://campus.example/b/2.htm', publishedAt: null, isPinned: false },
    ],
  };
  registerPageSections(parsed, new Map([
    ['https://campus.example/a/1.htm', 'sec:a'],
    ['https://campus.example/a/2.htm', 'sec:a'],
    ['https://campus.example/b/1.htm', 'sec:b'],
    ['https://campus.example/b/2.htm', 'sec:b'],
  ]));

  const links = toDiscoveredLinks(
    {
      kind: 'entry',
      url: 'https://campus.example/',
      host: 'campus.example',
      priority: 100,
      channelUrl: 'https://campus.example/',
      paginationDepth: 0,
    },
    parsed,
    { windowStart: '2026-11-22', windowEnd: '2026-11-24', maxUndatedDetailsPerChannel: 2 },
  );
  expect(links.detailLinks?.map((d) => d.url)).toEqual([
    'https://campus.example/a/1.htm',
    'https://campus.example/b/1.htm',
  ]);
});
