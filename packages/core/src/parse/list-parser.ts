import { load } from 'cheerio';
import {
  labelledPublicationValue, normalizeYmdDate, parseDateStringToYmd, parseStandaloneDate,
} from './date-verifier.ts';
import { extractEmbeddedJsonList } from './embedded-json.ts';
import {
  cleanHtmlText, decodeHtmlEntities, getAttr, isAttachmentUrl, isLikelyChannelOnlyUrl,
  stripScriptsAndComments, tryResolveScopedUrl,
} from './html-text.ts';
export { cleanHtmlText, decodeHtmlEntities, getAttr, stripScriptsAndComments } from './html-text.ts';
import type { FetchResult } from '../acquire/fetcher.ts';
import type {
  DiscoveredChannelLink,
  DiscoveredDetailLink,
  DiscoveredLinks,
  ScheduledTask,
} from '../acquire/scheduler.ts';

export interface ParsedListItem {
  readonly title: string;
  readonly url: string;
  readonly publishedAt: string | null;
  readonly publishedEvidence?: string;
  readonly listMonthDay?: string;
  readonly isPinned: boolean;
}

export interface ParsedListPage {
  readonly finalUrl: string;
  readonly channelLabel?: string;
  readonly rootHomeUrl?: string;
  readonly navigationLinks: readonly string[];
  readonly channelLinks: readonly DiscoveredChannelLink[];
  readonly nextPageUrl?: string;
  readonly items: readonly ParsedListItem[];
}

export interface ParseListPageInput {
  readonly finalUrl: string;
  readonly contentType: string;
  readonly body: string;
  readonly siteTimezone?: string;
}

export interface ListPageHandlerOptions {
  readonly cache?: Map<string, ParsedListPage>;
  readonly siteTimezone?: string;
  /** Optional 3-day window start (YYYY-MM-DD) for pinned-safe early stop and skipping confirmed old details. */
  readonly windowStart?: string;
  /** Optional 3-day window end (YYYY-MM-DD) for MM-DD short-date filtering without year guessing. */
  readonly windowEnd?: string;
  /** Whether external-origin details are authorized (default true). */
  readonly allowExternalDetails?: boolean;
  /** Optional per-channel discovery lower bounds (YYYY-MM-DD), clamped inside [D-2, D]. */
  readonly channelWindowStarts?: ReadonlyMap<string, string>;
  /** Consecutive non-pinned out-of-window items required to stop pagination early (default 5). */
  readonly earlyStopThreshold?: number;
  /** Max undated detail lookups per channel (default 15). */
  readonly maxUndatedDetailsPerChannel?: number;
  readonly onListParsed?: (finalUrl: string, parsed: ParsedListPage, task: ScheduledTask) => void;
  readonly onDetailFetched?: (task: ScheduledTask, result: FetchResult, signal?: AbortSignal) => Promise<void> | void;
  readonly parse?: (input: ParseListPageInput, signal: AbortSignal | undefined, stage: 'discover' | 'list') => Promise<ParsedListPage>;
}

const DETAIL_URL_RE =
  /(?:\/info\/\d+\/\d+\.htm|\/c\d+a\d+\/page\.htm|\/detail\/|content(?:_\d+)?\.jsp\?[^"']*wbnewsid=|\/\d{8}\/\d+\.html?|\/\d{4}\/\d{1,2}\/\d{1,2}\/(?!index\.html?$)[a-z0-9_-]+\.html?|\/\d{6}\/t\d{8}_\d+\.html?|\/[a-f0-9]{24,}\.html?)/i;
const NOTICE_CHANNEL_KEYWORD_RE = /通知|公告|通告|动态|新闻|快讯|要闻|学术|讲座|活动|交流|教务|招生|科研|学生|工作|党建|招聘|公示|简章|tzgg|tztg|xwtg|xw|news|notice|tg/i;
const STRONG_NOTICE_CHANNEL_RE = /通知|公告|通告|新闻|动态|快讯|要闻|讲座|报告|活动|招生|公示|招聘|简章|党建风采|tzgg|tztg|xwtg|xw|news|notice|bulletin|announcement/i;
const STATIC_NON_NOTICE_LABEL_RE = /(?:概况|简介|介绍|沿革|历程|领导|组织架构|行政机构|机构设置|工会组织|理论学习|师资队伍|教师名录|院士|学者|双聘教师|退休教师|国家级人才|人才(?:队伍|培养方案)|校友|基金|捐赠|培养方案|课程(?:信息|体系|设置)|专业(?:介绍|设置)|学籍管理|规章制度|管理制度|办事指南|服务指南|下载(?:专区|中心)|常用下载|投票(?:系统)?|学院视频|专题视频|画廊|图库|联系我们|关于我们|管理服务|产业界|教学成果|平台基地|研究机构|校园风光|网站地图|友情链接|^English$|^EN$)/i;
const STATIC_NON_NOTICE_PATH_RE = /\/(?:xygk|xyjj|lsyg|xyld|zzjg|xzjg|ybgs|dwgk|ghzz|llxx|szdw|jsml|jiaoshiml|lyys|ysz|zmxy|xyfc|xytd|xyjji|kygk|yjjg|ptjd|pyfa|kcxx|zyjs|gzzd|bszn|xzzq|tpxy|xysp|ztsp|lxwm|gywm|about|faculty|people|alumni|contact|download|video)(?:[-_/]|$|\.)/i;

function tryResolveUrl(rawHref: string | undefined, baseUrl: string): string | undefined {
  return tryResolveScopedUrl(rawHref, baseUrl);
}

export { normalizeYmdDate, parseDateStringToYmd } from './date-verifier.ts';

function isXmlOrFeed(contentType: string, body: string): boolean {
  const lowerType = contentType.toLowerCase();
  if (
    lowerType.includes('xml')
    || lowerType.includes('rss')
    || lowerType.includes('atom')
  ) {
    return true;
  }
  const leading = body.trimStart().slice(0, 250);
  return /^(?:<\?xml\b[\s\S]*?)?<(?:rss|feed|rdf:RDF|urlset)\b/i.test(leading);
}

function parseXmlFeedOrSitemap(input: ParseListPageInput): ParsedListPage {
  const { finalUrl, body, siteTimezone = 'Asia/Shanghai' } = input;
  const items: ParsedListItem[] = [];
  const channelLinks: DiscoveredChannelLink[] = [];

  // RSS 2.0 / RDF <item>
  const rssItems = [...body.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  if (rssItems.length > 0) {
    const channelTitleMatch = /<channel\b[^>]*>[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body);
    const channelLabel = channelTitleMatch ? cleanHtmlText(channelTitleMatch[1]) : undefined;

    for (const match of rssItems) {
      const itemXml = match[1];
      const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(itemXml);
      const linkMatch = /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(itemXml)
        ?? /<guid\b[^>]*>([\s\S]*?)<\/guid>/i.exec(itemXml);
      const pubDateMatch = /<(?:pubDate|dc:date)\b[^>]*>([\s\S]*?)<\/(?:pubDate|dc:date)>/i.exec(itemXml);

      const title = titleMatch ? cleanHtmlText(titleMatch[1]) : '';
      const rawLink = linkMatch ? cleanHtmlText(linkMatch[1]) : '';
      const url = tryResolveUrl(rawLink, finalUrl);
      if (!title || !url) continue;

      const publishedAt = pubDateMatch
        ? parseDateStringToYmd(cleanHtmlText(pubDateMatch[1]), siteTimezone)
        : null;

      items.push({
        title,
        url,
        publishedAt,
        ...(publishedAt ? { publishedEvidence: 'feed:pubDate' } : {}),
        isPinned: false,
      });
    }

    return {
      finalUrl,
      ...(channelLabel ? { channelLabel } : {}),
      navigationLinks: [],
      channelLinks,
      items,
    };
  }

  // Atom <entry> (Strictly use <published>, never <updated> per §2.2 Scenario 2)
  const atomEntries = [...body.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)];
  if (atomEntries.length > 0) {
    const feedTitleMatch = /<feed\b[^>]*>[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body);
    const channelLabel = feedTitleMatch ? cleanHtmlText(feedTitleMatch[1]) : undefined;

    for (const match of atomEntries) {
      const entryXml = match[1];
      const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(entryXml);
      let rawHref: string | undefined;
      for (const linkTag of entryXml.matchAll(/<link\b[^>]*\/?>/gi)) {
        const rel = getAttr(linkTag[0], 'rel')?.toLowerCase();
        const href = getAttr(linkTag[0], 'href');
        if (href && (!rel || rel === 'alternate')) {
          rawHref = href;
          break;
        }
      }
      const publishedMatch = /<published\b[^>]*>([\s\S]*?)<\/published>/i.exec(entryXml);
      const title = titleMatch ? cleanHtmlText(titleMatch[1]) : '';
      const url = tryResolveUrl(rawHref, finalUrl);
      if (!title || !url) continue;

      const publishedAt = publishedMatch
        ? parseDateStringToYmd(cleanHtmlText(publishedMatch[1]), siteTimezone)
        : null;

      items.push({
        title,
        url,
        publishedAt,
        ...(publishedAt ? { publishedEvidence: 'feed:published' } : {}),
        isPinned: false,
      });
    }

    return {
      finalUrl,
      ...(channelLabel ? { channelLabel } : {}),
      navigationLinks: [],
      channelLinks,
      items,
    };
  }

  // Sitemap <url><loc>
  for (const urlMatch of body.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const locMatch = /<loc\b[^>]*>([\s\S]*?)<\/loc>/i.exec(urlMatch[1]);
    const url = tryResolveUrl(locMatch ? cleanHtmlText(locMatch[1]) : undefined, finalUrl);
    if (!url) continue;
    if (DETAIL_URL_RE.test(url)) {
      items.push({
        title: url,
        url,
        publishedAt: null,
        isPinned: false,
      });
    } else {
      channelLinks.push({ url, priority: 10 });
    }
  }

  return {
    finalUrl,
    navigationLinks: [],
    channelLinks,
    items,
  };
}

const NON_PUBLICATION_CONTEXT =
  /(?:地点|主讲人|报告人|(?:讲座|活动|截止|更新|修改)(?:时间|日期)|报名截止(?:时间|日期)?)(?=\s*[：:]|\s+\d|\s*$)/;
const EVENT_TIME_RANGE_RE = /\b(?:[01]?\d|2[0-3]):[0-5]\d\s*[-–~～]\s*(?:[01]?\d|2[0-3]):[0-5]\d\b/;
const EVENT_LIFECYCLE_BADGE_RE = /^(?:已举办|未举办|即将开始|已结束|报名中|进行中|已取消)$/;

function hasEventScheduleContext(html: string): boolean {
  if (EVENT_TIME_RANGE_RE.test(cleanHtmlText(html))) return true;
  if (!/(?:已举办|未举办|即将开始|已结束|报名中|进行中|已取消)/.test(html)) return false;
  const fragment = load(html, {}, false);
  return fragment('span, em, i, b, label').toArray().some((el) =>
    EVENT_LIFECYCLE_BADGE_RE.test(cleanHtmlText(fragment(el).text())));
}
const NON_PUBLICATION_DATE_CLASS =
  /(?:^|[\s_'"-])(?:event|activity|deadline|updated|modified)(?=$|[\s_'"-])/i;
const PUBLICATION_TIME = /(?:^|[\s/#])(?:datePublished|article:published_time)(?=\s|$)/i;
const OTHER_DATE_FIELD =
  /(?:^|[\s/#])(?:dateModified|dateCreated|startDate|endDate|article:modified_time)(?=\s|$)/i;
const DATE_OR_TIME_TOKEN_RE = /^(?:sj|time|date)\d*$|(?:^|[-_])(?:time|date)\d*(?:$|[-_])/i;
const GENERIC_LINK_LABEL_RE = /^(?:详细信息|详情|查看详情|更多\s*>*|MORE\s*[+>]?|打印本页|关闭窗口)$/i;
const AUXILIARY_WIDGET_HEADING_RE =
  /^(?:最新(?:动态|更新|新闻|消息|资讯|推荐|文章)|新闻最新|热[门点](?:新闻|推荐|关注|文章|排行|资讯|点击|阅读)|(?:相关|精彩|编辑|栏目)(?:新闻|推荐|阅读|文章)|推荐阅读|猜你喜欢|一周热[门点]|点击排行|媒体[\u4e00-\u9fa5]{1,6}|视觉|视频(?:新闻)?|(?:(?:相关|友情|常用)链接|联系我们|UsefulLinks|ContactUs)+)$/i;
const PAGINATION_BLOCK_SELECTOR = '.pb_sys_common, .wp_paging, .pagination, .p_pages, .pages, .gp-page';

function hasDateOrTimeToken(classes: string | undefined): boolean {
  if (!classes || NON_PUBLICATION_DATE_CLASS.test(classes)) return false;
  return classes.trim().split(/\s+/).some((token) => DATE_OR_TIME_TOKEN_RE.test(token));
}

function isNonPublicationDateField(name: string, classes: string, metadata: string): boolean {
  return NON_PUBLICATION_DATE_CLASS.test(classes) || OTHER_DATE_FIELD.test(metadata) ||
    (name === 'time' && !!metadata.trim() && !PUBLICATION_TIME.test(metadata));
}

function withoutNonPublicationDates(html: string): string {
  if (!NON_PUBLICATION_DATE_CLASS.test(html) && !/\b(?:itemprop|property)\s*=/i.test(html)) return html;
  const $ = load(html, {}, false);
  $('[class], [itemprop], [property]').filter((_, element) => {
    const node = $(element);
    return isNonPublicationDateField(element.name, node.attr('class') ?? '',
      [node.attr('itemprop'), node.attr('property')].filter(Boolean).join(' '));
  }).remove();
  return $.root().html() ?? '';
}

function readTimeDate(html: string, siteTimezone: string, explicitlyPublished: boolean): string | null {
  for (const match of html.matchAll(/<time\b([^>]*)>([\s\S]*?)<\/time>/gi)) {
    const tag = '<time ' + match[1] + '>';
    const metadata = [getAttr(tag, 'itemprop'), getAttr(tag, 'property')].filter(Boolean).join(' ');
    if (explicitlyPublished !== PUBLICATION_TIME.test(metadata)) continue;
    const datetime = getAttr(tag, 'datetime');
    const text = cleanHtmlText(match[2]);
    const date = (datetime && parseDateStringToYmd(datetime, siteTimezone)) ||
      parseDateStringToYmd(text, siteTimezone) || splitDateBlock(text);
    if (date) return date;
  }
  return null;
}

function splitDateBlock(text: string): string | null {
  const dayFirst = /^(\d{1,2})\s+(20\d{2})[-./](\d{1,2})$/.exec(text);
  if (dayFirst) return normalizeYmdDate(dayFirst[2], dayFirst[3], dayFirst[1]);
  const yearFirst = /^(20\d{2})[-./](\d{1,2})\s+(\d{1,2})$/.exec(text);
  if (yearFirst) return normalizeYmdDate(yearFirst[1], yearFirst[2], yearFirst[3]);
  const monthDayYear = /^(\d{1,2})[-./](\d{1,2})\s+(20\d{2})$/.exec(text);
  if (monthDayYear) return normalizeYmdDate(monthDayYear[3], monthDayYear[1], monthDayYear[2]);
  const yearMonthDay = /^(20\d{2})\s+(\d{1,2})[-./](\d{1,2})$/.exec(text);
  return yearMonthDay ? normalizeYmdDate(yearMonthDay[1], yearMonthDay[2], yearMonthDay[3]) : null;
}

function extractClassedDateFromHtml(
  html: string,
  siteTimezone: string,
  hasOtherDate: boolean,
): { publishedAt: string; publishedEvidence: 'list:date_element' | 'list:date_block' } | undefined {
  if (!/(?:time|date|sj)/i.test(html)) return undefined;
  const fragment = load(html, {}, false);
  for (const element of fragment('span, div, p, em, i, td').filter('[class]').toArray()) {
    const node = fragment(element);
    const cls = node.attr('class') ?? '';
    if (!hasDateOrTimeToken(cls)) continue;
    const rawHtml = node.html() ?? '';
    const text = cleanHtmlText(rawHtml);
    const labelled = labelledPublicationValue(text);
    if (labelled) {
      const date = parseDateStringToYmd(labelled, siteTimezone);
      if (date) return { publishedAt: date, publishedEvidence: 'list:date_element' };
    }
    if (!hasOtherDate) {
      const fullDate = parseStandaloneDate(text, siteTimezone);
      if (fullDate) return { publishedAt: fullDate, publishedEvidence: 'list:date_element' };
      const split = splitDateBlock(text);
      if (split) return { publishedAt: split, publishedEvidence: 'list:date_block' };
    }
  }
  return undefined;
}

function extractItemDate(
  itemHtmlWithoutPrimaryAnchor: string,
  fullItemHtml: string,
  siteTimezone: string,
  sameOrigin: boolean,
): { publishedAt: string | null; publishedEvidence?: string } {
  const declared = readTimeDate(fullItemHtml, siteTimezone, true);
  if (declared) return { publishedAt: declared, publishedEvidence: 'list:time' };

  const dateRemainder = withoutNonPublicationDates(itemHtmlWithoutPrimaryAnchor);
  const plainRemainder = cleanHtmlText(dateRemainder);
  const eventSchedule = hasEventScheduleContext(fullItemHtml);
  const hasOtherDate = NON_PUBLICATION_CONTEXT.test(cleanHtmlText(itemHtmlWithoutPrimaryAnchor)) || eventSchedule;
  if (!hasOtherDate) {
    const time = readTimeDate(dateRemainder, siteTimezone, false);
    if (time) return { publishedAt: time, publishedEvidence: 'list:time' };
  }

  const remainderClassed = extractClassedDateFromHtml(dateRemainder, siteTimezone, hasOtherDate);
  if (remainderClassed) return remainderClassed;

  const labelled = labelledPublicationValue(plainRemainder);
  const cleanedRemainder = plainRemainder.replace(/(?:[\[【]\s*置顶\s*[\]】]|^置顶(?:\s+|$)|\s+置顶$)/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const day = labelled ? parseDateStringToYmd(labelled, siteTimezone)
    : hasOtherDate ? null : parseStandaloneDate(cleanedRemainder, siteTimezone);
  if (day) return { publishedAt: day, publishedEvidence: 'list:item_text' };

  // Table cells are separate fields even when the linked title cell contains a bullet.
  if (sameOrigin && !hasOtherDate && /^<tr\b/i.test(itemHtmlWithoutPrimaryAnchor) &&
      !/<a\b/i.test(itemHtmlWithoutPrimaryAnchor)) {
    const row = load(`<table>${itemHtmlWithoutPrimaryAnchor}</table>`);
    const dates = new Set(row('tr').first().children('td').toArray().flatMap((element) => {
      const cell = row(element);
      const metadata = [cell.attr('itemprop'), cell.attr('property')].filter(Boolean).join(' ');
      if (isNonPublicationDateField('td', cell.attr('class') ?? '', metadata)) return [];
      const date = parseStandaloneDate(cleanHtmlText(withoutNonPublicationDates(cell.html() ?? '')), siteTimezone);
      return date ? [date] : [];
    }));
    const [cellDate] = dates;
    if (dates.size === 1 && cellDate) return { publishedAt: cellDate, publishedEvidence: 'list:date_element' };
  }

  // Unlabelled dates inside the selected link need both a local article and a publication context.
  if (!sameOrigin || NON_PUBLICATION_CONTEXT.test(cleanHtmlText(fullItemHtml))) return { publishedAt: null };
  const dateHtml = withoutNonPublicationDates(fullItemHtml);
  if (!eventSchedule) {
    const cardTime = readTimeDate(dateHtml, siteTimezone, false);
    if (cardTime) return { publishedAt: cardTime, publishedEvidence: 'list:time' };

    const cardClassed = extractClassedDateFromHtml(dateHtml, siteTimezone, false);
    if (cardClassed) return cardClassed;
  }
  if (cleanedRemainder) {
    const remainderDoc = load(dateRemainder, {}, false);
    remainderDoc('a').filter((_, el) => {
      const href = (remainderDoc(el).attr('href') ?? '').trim();
      return Boolean(href && href !== '#' && !/^(?:javascript|mailto|tel):/i.test(href));
    }).remove();
    const leafDates = new Set<string>();
    for (const element of remainderDoc('span, p, em, i, time, a, div').toArray()) {
      const node = remainderDoc(element);
      if (node.children().not('img, i, svg').length) continue;
      const meta = [node.attr('itemprop'), node.attr('property')].filter(Boolean).join(' ');
      if (isNonPublicationDateField(element.name, node.attr('class') ?? '', meta)) continue;
      const prevText = cleanHtmlText(node.prev().text());
      if (NON_PUBLICATION_CONTEXT.test(prevText)) continue;
      const nodeText = cleanHtmlText(node.text());
      const labelledNode = labelledPublicationValue(nodeText);
      if (labelledNode) {
        const labelledDate = parseDateStringToYmd(labelledNode, siteTimezone);
        if (labelledDate) leafDates.add(labelledDate);
        continue;
      }
      if (!hasOtherDate) {
        const date = parseStandaloneDate(nodeText, siteTimezone);
        if (date) leafDates.add(date);
      }
    }
    const [leafDate] = leafDates;
    return leafDates.size === 1 && leafDate
      ? { publishedAt: leafDate, publishedEvidence: 'list:date_element' }
      : { publishedAt: null };
  }

  if (eventSchedule) return { publishedAt: null };
  const card = load(dateHtml, {}, false);
  const dates = new Set<string>();
  for (const element of card('span, p, em, i, div').toArray()) {
    const node = card(element);
    if (node.children().length) continue;
    const date = parseStandaloneDate(node.text(), siteTimezone);
    if (date) dates.add(date);
  }
  if (dates.size === 0) {
    const splitDates = new Set<string>();
    for (const element of card('div, span, p, time').toArray()) {
      const node = card(element);
      if (node.find('ul, ol, table, a').length) continue;
      const children = node.children();
      if (children.length < 2 || children.length > 3) continue;
      if (!children.toArray().every((child) => card(child).children().length === 0)) continue;
      const split = splitDateBlock(cleanHtmlText(node.html() ?? ''));
      if (split) splitDates.add(split);
    }
    const [splitDate] = splitDates;
    if (splitDates.size === 1 && splitDate) {
      return { publishedAt: splitDate, publishedEvidence: 'list:date_block' };
    }
  }
  if (dates.size === 0 && /<br\b/i.test(dateHtml)) {
    for (const element of card('a, p, em, i, div, span').toArray()) {
      const node = card(element);
      if (node.find('p, div, li, ul, ol, table').length > 0 || node.children('br').length === 0) continue;
      const clone = node.clone();
      clone.find('br').replaceWith('\n');
      for (const line of clone.text().split('\n')) {
        const date = parseStandaloneDate(cleanHtmlText(line), siteTimezone);
        if (date) dates.add(date);
      }
    }
  }
  const [date] = dates;
  return dates.size === 1 && date
    ? { publishedAt: date, publishedEvidence: 'list:date_element' }
    : { publishedAt: null };
}

function parseStandaloneMonthDay(text: string): string | null {
  const value = cleanHtmlText(text).replace(/^[（(【\[]\s*|\s*[）)】\]]$/g, '').trim();
  const match = /^(?:0?([1-9]|1[0-2])\s*[-./月]\s*0?([1-9]|[12]\d|3[01])\s*日?)$/.exec(value);
  if (!match) return null;
  const ymd = normalizeYmdDate('2024', match[1], match[2]);
  return ymd ? ymd.slice(5) : null;
}

function extractItemMonthDay(
  itemHtmlWithoutPrimaryAnchor: string,
  fullItemHtml: string,
  sameOrigin: boolean,
): string | undefined {
  if (NON_PUBLICATION_CONTEXT.test(cleanHtmlText(itemHtmlWithoutPrimaryAnchor)) || hasEventScheduleContext(fullItemHtml)) {
    return undefined;
  }
  const dateRemainder = withoutNonPublicationDates(itemHtmlWithoutPrimaryAnchor);
  const remDoc = load(dateRemainder, {}, false);
  for (const element of remDoc('time, [class]').toArray()) {
    const node = remDoc(element);
    const isTimeTag = element.name === 'time';
    const cls = node.attr('class') ?? '';
    if (!isTimeTag && !hasDateOrTimeToken(cls)) continue;
    const monthDay = parseStandaloneMonthDay(node.text());
    if (monthDay) return monthDay;
  }

  const cleanedRemainder = cleanHtmlText(dateRemainder)
    .replace(/(?:[\[【]\s*置顶\s*[\]】]|^置顶(?:\s+|$)|\s+置顶$)/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const direct = parseStandaloneMonthDay(cleanedRemainder);
  if (direct) return direct;

  if (sameOrigin && /^<tr\b/i.test(itemHtmlWithoutPrimaryAnchor) && !/<a\b/i.test(itemHtmlWithoutPrimaryAnchor)) {
    const row = load(`<table>${itemHtmlWithoutPrimaryAnchor}</table>`);
    const cells = new Set(row('tr').first().children('td').toArray().flatMap((element) => {
      const cell = row(element);
      const metadata = [cell.attr('itemprop'), cell.attr('property')].filter(Boolean).join(' ');
      if (isNonPublicationDateField('td', cell.attr('class') ?? '', metadata)) return [];
      const md = parseStandaloneMonthDay(cleanHtmlText(withoutNonPublicationDates(cell.html() ?? '')));
      return md ? [md] : [];
    }));
    const [cellMd] = cells;
    if (cells.size === 1 && cellMd) return cellMd;
  }

  if (!sameOrigin || NON_PUBLICATION_CONTEXT.test(cleanHtmlText(fullItemHtml))) return undefined;
  const dateHtml = withoutNonPublicationDates(fullItemHtml);
  if (/(?:time|date|sj)/i.test(dateHtml)) {
    const card = load(dateHtml, {}, false);
    for (const element of card('span, div, p, em, i, td').filter('[class]').toArray()) {
      const node = card(element);
      if (!hasDateOrTimeToken(node.attr('class') ?? '')) continue;
      const md = parseStandaloneMonthDay(node.text());
      if (md) return md;
    }
  }
  if (cleanedRemainder) {
    remDoc('a').filter((_, el) => {
      const href = (remDoc(el).attr('href') ?? '').trim();
      return Boolean(href && href !== '#' && !/^(?:javascript|mailto|tel):/i.test(href));
    }).remove();
    const leafMds = new Set<string>();
    for (const element of remDoc('span, p, em, i, time, a, div').toArray()) {
      const node = remDoc(element);
      if (node.children().length) continue;
      const meta = [node.attr('itemprop'), node.attr('property')].filter(Boolean).join(' ');
      if (isNonPublicationDateField(element.name, node.attr('class') ?? '', meta)) continue;
      if (NON_PUBLICATION_CONTEXT.test(cleanHtmlText(node.prev().text()))) continue;
      const md = parseStandaloneMonthDay(node.text());
      if (md) leafMds.add(md);
    }
    const [leafMd] = leafMds;
    if (leafMds.size === 1 && leafMd) return leafMd;
  } else {
    const card = load(dateHtml, {}, false);
    const leafMds = new Set<string>();
    for (const element of card('span, p, em, i, time, div').toArray()) {
      const node = card(element);
      if (node.children().length) continue;
      const meta = [node.attr('itemprop'), node.attr('property')].filter(Boolean).join(' ');
      if (isNonPublicationDateField(element.name, node.attr('class') ?? '', meta)) continue;
      if (NON_PUBLICATION_CONTEXT.test(cleanHtmlText(node.prev().text()))) continue;
      const md = parseStandaloneMonthDay(node.text());
      if (md) leafMds.add(md);
    }
    const [leafMd] = leafMds;
    if (leafMds.size === 1 && leafMd) return leafMd;
  }
  return undefined;
}

function listAnchorTitle(html: string, siteTimezone: string): string {
  const brTail = /^(.*?)<br\s*\/?>\s*([^<]*)$/is.exec(html);
  if (brTail) {
    const tailText = cleanHtmlText(brTail[2]);
    if (parseStandaloneDate(tailText, siteTimezone) || parseStandaloneMonthDay(tailText)) {
      return listAnchorTitle(brTail[1], siteTimezone);
    }
  }
  const heading = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html);
  if (heading) return cleanHtmlText(heading[1]);
  if (/<(?:div|span|p|em|i|time)\b/i.test(html)) {
    const fragment = load(html, {}, false);
    fragment('time').remove();
    fragment('[class]').filter((_, element) => {
      const node = fragment(element);
      const cls = node.attr('class') ?? '';
      if (!hasDateOrTimeToken(cls)) return false;
      const text = cleanHtmlText(node.html() ?? '');
      return Boolean(parseStandaloneDate(text, siteTimezone) || splitDateBlock(text) || parseStandaloneMonthDay(text));
    }).remove();
    fragment('span, p, em, i, div').filter((_, element) => {
      const node = fragment(element);
      if (node.children().length) return false;
      const text = cleanHtmlText(node.html() ?? '');
      return parseStandaloneDate(text, siteTimezone) !== null || parseStandaloneMonthDay(text) !== null;
    }).remove();
    return cleanHtmlText(fragment.root().html() ?? '');
  }
  return cleanHtmlText(html);
}

function isPinnedItem(html: string): boolean {
  return /<[^>]*class="[^"]*\b(?:pinned|sticky|top)\b[^"]*"[^>]*>/i.test(html)
    || /(?:^\s*[\[【]?\s*置顶\s*[\]】]?|<(?:span|b|strong|em|i)\b[^>]*>\s*[\[【]?\s*置顶\s*[\]】]?\s*<\/(?:span|b|strong|em|i)>)/i.test(html);
}

const BOOTSTRAP_RESPONSIVE_SHOW_RE =
  /^d-(?:sm|md|lg|xl|xxl)-(?:inline|inline-block|block|grid|inline-grid|table|table-row|table-cell|flex|inline-flex)$/;
const TAILWIND_RESPONSIVE_SHOW_RE =
  /^(?:sm|md|lg|xl|2xl|min-\[[^\]]+\]|max-(?:sm|md|lg|xl|2xl|\[[^\]]+\])):!?(?:block|inline-block|inline|flex|inline-flex|table|inline-table|table-caption|table-cell|table-column|table-column-group|table-footer-group|table-header-group|table-row-group|table-row|flow-root|grid|inline-grid|contents|list-item)$/;
const BS3_RESPONSIVE_SHOW_RE = /^visible-(?:xs|sm|md|lg)(?:-(?:block|inline|inline-block))?$/;
const BULMA_RESPONSIVE_SHOW_RE =
  /^is-(?:block|flex|inline|inline-block|inline-flex)-(?:mobile|tablet|touch|desktop|widescreen|fullhd)(?:-only)?$/;

function inlineDisplayNoneState(style: string | undefined): 'important' | 'normal' | null {
  if (!style) return null;
  const cleaned = style.replace(/\/\*[\s\S]*?\*\//g, '');
  let effectiveValue: string | null = null;
  let effectiveImportant = false;
  for (const declaration of cleaned.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    if (property !== 'display') continue;
    const rawValue = declaration.slice(colon + 1).trim();
    const isImportant = /!important\s*$/i.test(rawValue);
    const value = rawValue.replace(/!important\s*$/i, '').trim().toLowerCase();
    if (!effectiveImportant || isImportant) {
      effectiveValue = value;
      effectiveImportant = isImportant;
    }
  }
  if (effectiveValue !== 'none') return null;
  return effectiveImportant ? 'important' : 'normal';
}

function isUnconditionallyHiddenElement(classAttr: string | undefined, styleAttr: string | undefined): boolean {
  const tokens = (classAttr ?? '').trim().split(/\s+/).filter(Boolean);
  const tokenSet = new Set(tokens);
  const inlineNone = inlineDisplayNoneState(styleAttr);
  if (inlineNone === 'important') return true;
  if (inlineNone === 'normal') {
    const hasImportantResponsiveShow = tokens.some((token) =>
      BOOTSTRAP_RESPONSIVE_SHOW_RE.test(token)
      || BS3_RESPONSIVE_SHOW_RE.test(token)
      || (/^[^:]+:!/.test(token) && TAILWIND_RESPONSIVE_SHOW_RE.test(token)));
    if (!hasImportantResponsiveShow) return true;
  }
  if (tokenSet.has('d-none') && !tokens.some((token) => BOOTSTRAP_RESPONSIVE_SHOW_RE.test(token))) {
    return true;
  }
  if (tokenSet.has('hidden') && !tokens.some((token) =>
    TAILWIND_RESPONSIVE_SHOW_RE.test(token)
    || BS3_RESPONSIVE_SHOW_RE.test(token)
    || BOOTSTRAP_RESPONSIVE_SHOW_RE.test(token))) {
    return true;
  }
  if (tokenSet.has('is-hidden') && !tokens.some((token) => BULMA_RESPONSIVE_SHOW_RE.test(token))) {
    return true;
  }
  return false;
}

const TAB_PRIMARY_UTILITY_RE = /^(?:d-none|hidden|is-hidden|col-(?:xs|sm|md|lg|xl|xxl)-.*)$/i;
const TAB_STATE_RE = /^(?:active|current|selected|collected|recmmonded|recommended|clearfix|clear|wow|animated|first|last|odd|even|on|cur|display)$/i;

function isInactiveTabPanel($: ReturnType<typeof load>, node: ReturnType<ReturnType<typeof load>>): boolean {
  if (inlineDisplayNoneState(node.attr('style')) !== 'normal') return false;
  const tokens = (node.attr('class') ?? '').trim().split(/\s+/).filter(Boolean);
  if (tokens.some((token) => /^(?:d-none|hidden|is-hidden)$/i.test(token))) return false;
  if (node.attr('role')?.toLowerCase() === 'tabpanel') return true;
  const primary = tokens.find((token) => !TAB_STATE_RE.test(token) && !TAB_PRIMARY_UTILITY_RE.test(token));
  if (!primary) return false;
  const raw = node[0];
  const tagName = raw && 'name' in raw ? raw.name : undefined;
  if (!tagName) return false;
  return node.siblings(tagName).toArray().some((sibling) => {
    const sib = $(sibling);
    if (sib.is('[hidden], [aria-hidden="true" i]')) return false;
    const sibClass = sib.attr('class') ?? '';
    const sibTokens = sibClass.trim().split(/\s+/);
    return sibTokens.includes(primary) && !isUnconditionallyHiddenElement(sibClass, sib.attr('style'));
  });
}

function isHydrationTemplateContainer($: ReturnType<typeof load>, node: ReturnType<ReturnType<typeof load>>): boolean {
  if (node.find('a[href]').length < 2) return false;
  const tokens = (node.attr('class') ?? '').trim().split(/\s+/).filter(Boolean);
  const primary = tokens.find((token) => !TAB_STATE_RE.test(token) && !TAB_PRIMARY_UTILITY_RE.test(token));
  if (!primary) return false;
  const raw = node[0];
  const tagName = raw && 'name' in raw ? raw.name : undefined;
  if (!tagName) return false;
  const visibleSibs = node.siblings(tagName).toArray().flatMap((sibling) => {
    const sib = $(sibling);
    if (sib.is('[hidden], [aria-hidden="true" i]')) return [];
    const sibClass = sib.attr('class') ?? '';
    const sibTokens = sibClass.trim().split(/\s+/);
    if (!sibTokens.includes(primary) || isUnconditionallyHiddenElement(sibClass, sib.attr('style'))) return [];
    return [sib];
  });
  return visibleSibs.length > 0
    && visibleSibs.every((sib) => sib.find('a[href]').length === 0 && cleanHtmlText(sib.text()).length === 0);
}

function detectEmptyPrimaryList(body: string): boolean {
  if (!/col_news_list|simpleList/i.test(body)) return false;
  const rawDoc = load(body);
  return rawDoc('.col_news_list, [portletmode="simpleList"]').toArray().some((element) => {
    const node = rawDoc(element);
    if (node.find('a[href]').length > 0) return false;
    const rawInner = (node.html() ?? '').trim();
    const text = cleanHtmlText(rawInner);
    return !text || /No\s+Data|暂无(?:相关)?(?:通知|公告|消息|记录|数据|信息)/i.test(rawInner + ' ' + text);
  });
}

function normalizeWidgetHeading(raw: string): string {
  return cleanHtmlText(raw)
    .replace(/(?:更多\s*>*|MORE\s*[+>]?)\s*$/i, '')
    .replace(/[【】\[\]()（）:：\s]+/g, '')
    .trim();
}

function isPrimaryContentAnchor(
  $: ReturnType<typeof load>,
  element: Parameters<ReturnType<typeof load>>[0],
  finalUrl: string,
  pageOrigin: string,
): boolean {
  const link = $(element);
  if (link.closest(PAGINATION_BLOCK_SELECTOR).length) return false;
  const text = cleanHtmlText(link.text()).replace(/[>»\s]+/g, '');
  if (/^(?:下一页|上页|下页|首页|末页|next|prev)$/i.test(text)) return false;
  const resolved = tryResolveUrl(link.attr('href'), finalUrl);
  return Boolean(
    resolved
    && resolved !== finalUrl
    && new URL(resolved).origin === pageOrigin
    && !isLikelyChannelOnlyUrl(resolved)
    && !isAttachmentUrl(resolved),
  );
}

function hasCompactPagination($: ReturnType<typeof load>, root: ReturnType<ReturnType<typeof load>>): boolean {
  if (root.find(PAGINATION_BLOCK_SELECTOR).length > 0) return true;
  return root.find('a[href]').toArray().some((a) => {
    const link = $(a);
    const cls = (link.attr('class') ?? '').toLowerCase();
    const rel = (link.attr('rel') ?? '').toLowerCase();
    const text = cleanHtmlText(link.text()).replace(/[>»\s]+/g, '');
    return rel === 'next' || /\bnext\b/.test(cls) || text === '下一页' || text === '下页' || /^next$/i.test(text);
  });
}

function scopeToPrimaryPaginatedColumn(
  $: ReturnType<typeof load>,
  finalUrl: string,
  pageOrigin: string,
): void {
  const paginationNodes = $(PAGINATION_BLOCK_SELECTOR).filter((_, el) => cleanHtmlText($(el).text()).length < 800).toArray();
  if (paginationNodes.length === 0) return;

  const columnCandidates: ReturnType<ReturnType<typeof load>>[] = [];
  for (const pag of paginationNodes) {
    let cur = $(pag).parent();
    while (cur.length && !cur.is('body, html, :root')) {
      const contentUrls = new Set<string>();
      for (const a of cur.find('a[href]').toArray()) {
        if (isPrimaryContentAnchor($, a, finalUrl, pageOrigin)) {
          const resolved = tryResolveUrl($(a).attr('href'), finalUrl);
          if (resolved) contentUrls.add(resolved);
        }
      }
      if (contentUrls.size >= 2) {
        if (!cur.is('main, body, html') && !columnCandidates.some((seen) => seen[0] === cur[0])) {
          columnCandidates.push(cur);
        }
        break;
      }
      cur = cur.parent();
    }
  }
  if (columnCandidates.length !== 1) return;
  const primaryCol = columnCandidates[0];
  if (!primaryCol?.length) return;
  const primaryClass = (primaryCol.attr('class') ?? '') + ' ' + (primaryCol.attr('id') ?? '');
  const primaryLooksMainOrLeft = /(?:^|[-_\s])(?:list-left|n_left|pull-left|main-lf|gp-subRight-con|left-col|main-col|list-con|listcon)(?:$|[-_\s])/i.test(primaryClass);

  const ancestors = [primaryCol[0], ...primaryCol.parents().toArray()];
  for (let i = 0; i < ancestors.length - 1; i++) {
    const branch = $(ancestors[i]);
    if (branch.is('main, body, html')) break;
    const parent = branch.parent();
    if (!parent.length || parent.is('html')) break;
    for (const sibling of parent.children().toArray()) {
      if (sibling === branch[0]) continue;
      const sib = $(sibling);
      if (sib.is('script, style, link')) continue;
      if (hasCompactPagination($, sib)) continue;
      const sibMeta = [sib.attr('class'), sib.attr('id'), ...sib.children().toArray().map((c) => $(c).attr('class') ?? '')].join(' ');
      const sibLooksAux = /(?:^|[-_\s])(?:list-right|pull-right|n_right|sidebar|side-?bar|hot|recommend|mr|right-col|main-rt)(?:$|[-_\s])/i.test(sibMeta)
        || sib.find('h1, h2, h3, h4, .tt, .tit, .title, .list-news-tt').toArray().some((h) =>
          AUXILIARY_WIDGET_HEADING_RE.test(normalizeWidgetHeading($(h).text())));
      if (sibLooksAux || primaryLooksMainOrLeft) {
        sib.remove();
      }
    }
  }
}

function removeAuxiliaryWidgets(
  $: ReturnType<typeof load>,
  pageChannelContext: string,
  hasExplicitEmptyPrimaryList: boolean,
  finalUrl: string,
  pageOrigin: string,
): void {
  const normalizedChannel = normalizeWidgetHeading(pageChannelContext);
  const matchedContainers: ReturnType<ReturnType<typeof load>>[] = [];
  const matchedPairs: ReturnType<ReturnType<typeof load>>[] = [];

  for (const element of $('div, section').toArray()) {
    const box = $(element);
    if (box.is('body, html, main')) continue;
    const header = box.find('> h2, > h3, > h4, > .tt, > .tit, > .title, > div > h2, > div > h3, > div > h4, > div > .tit, > div > .title')
      .filter((_, el) => $(el).find('ul, ol, dl, table').length === 0)
      .first();
    if (!header.length) continue;
    const heading = normalizeWidgetHeading(header.text());
    if (!heading || heading.length > 24 || !AUXILIARY_WIDGET_HEADING_RE.test(heading)) continue;
    if (normalizedChannel && normalizedChannel.includes(heading)) continue;
    matchedContainers.push(box);
  }

  for (const element of $('.list-news-tt, div').toArray()) {
    const bar = $(element);
    if (bar.is('body, html, main') || bar.find('ul, ol, dl, table').length > 0) continue;
    const heading = normalizeWidgetHeading(bar.text());
    if (!heading || heading.length > 24 || !AUXILIARY_WIDGET_HEADING_RE.test(heading)) continue;
    if (normalizedChannel && normalizedChannel.includes(heading)) continue;
    const next = bar.next();
    if (next.length && next.is('ul, ol')) {
      matchedPairs.push(bar, next);
    }
  }

  const allTargets = [...matchedContainers, ...matchedPairs];
  if (allTargets.length === 0) return;

  if (!hasExplicitEmptyPrimaryList) {
    const targetNodes = new Set(allTargets.map((n) => n[0]));
    const remainingLinks = $('a[href]').toArray().filter((a) =>
      isPrimaryContentAnchor($, a, finalUrl, pageOrigin)
      && !$(a).parents().toArray().some((p) => targetNodes.has(p))
      && !targetNodes.has(a),
    );
    if (remainingLinks.length === 0) return;
  }

  for (const target of allTargets) {
    target.remove();
  }
}

export function parseListPage(input: ParseListPageInput): ParsedListPage {
  const { finalUrl, contentType, body, siteTimezone = 'Asia/Shanghai' } = input;
  if (isXmlOrFeed(contentType, body)) {
    return parseXmlFeedOrSitemap(input);
  }
  const hasJsonScript = /<script\b[^>]*\btype\s*=\s*["']application\/(?:ld\+)?json["']/i.test(body);
  const embedded = extractEmbeddedJsonList({ finalUrl, contentType, body, siteTimezone });
  if (embedded.isRawJson) {
    return {
      finalUrl,
      navigationLinks: [],
      channelLinks: [],
      ...(embedded.nextPageUrl ? { nextPageUrl: embedded.nextPageUrl } : {}),
      items: embedded.items,
    };
  }

  const hasExplicitEmptyPrimaryList = detectEmptyPrimaryList(body);
  const cleaned = stripScriptsAndComments(body);
  const navigationLinks: string[] = [];
  const navSeen = new Set<string>();
  const channelMap = new Map<string, DiscoveredChannelLink>();

  const addChannelCandidate = (rawHref: string | undefined, label: string | undefined, priority: number) => {
    const resolved = tryResolveUrl(rawHref, finalUrl);
    if (!resolved || resolved === finalUrl) return;
    if (isAttachmentUrl(resolved) || DETAIL_URL_RE.test(resolved)) return;
    const cleanLabel = label?.trim() || undefined;
    const existing = channelMap.get(resolved);
    if (!existing || priority > (existing.priority ?? 0)) {
      channelMap.set(resolved, {
        url: resolved,
        ...(cleanLabel ? { label: cleanLabel } : existing?.label ? { label: existing.label } : {}),
        priority,
      });
    }
  };

  // 1. Native <link rel="alternate" type="application/rss+xml|application/atom+xml">
  for (const linkMatch of cleaned.matchAll(/<link\b[^>]*>/gi)) {
    const tag = linkMatch[0];
    const rel = getAttr(tag, 'rel')?.toLowerCase() ?? '';
    const type = getAttr(tag, 'type')?.toLowerCase() ?? '';
    if (rel.includes('alternate') && (type.includes('rss') || type.includes('atom'))) {
      addChannelCandidate(getAttr(tag, 'href'), getAttr(tag, 'title') ?? 'Feed', 30);
    }
  }

  // 2. Use the same DOM navigation regions for discovery and for excluding notice candidates.
  const $ = load(cleaned);
  const pageOrigin = new URL(finalUrl).origin;
  const pageChannelContext = cleanHtmlText(
    ($('title').html() ?? '') + ' ' +
    $('.col_path, .breadcrumb, .dqwz, .position, .cur, .location, .gp-bread, h1, .col_name, .channel-title').text(),
  );
  const genericNavigation = $('.nav, .navbar, .nav-box, .g-nav, .g-nav2, .m-nav, .main-nav, .header-nav, .hd-nav, .ny-left').filter((_, element) => {
    const node = $(element);
    if (node.is(PAGINATION_BLOCK_SELECTOR)) return false;
    if (node.find(`main, article, ${PAGINATION_BLOCK_SELECTOR}`).length > 0) return false;
    const detailCount = node.find('a[href]').toArray().filter((a) => {
      const resolved = tryResolveUrl($(a).attr('href'), finalUrl);
      return Boolean(resolved && new URL(resolved).origin === pageOrigin && DETAIL_URL_RE.test(resolved));
    }).length;
    return detailCount < 3;
  });
  const navigation = $('nav, [role="navigation"], #nav, .topnav, .big-nav, ' +
    '.navWrap, .navbar_nav, .nav_p, .nav-list, .wp-menu, .sidenav, .col_menu, .list-left-ul, .main_conLT, ' +
    '.links-nav, .quick-nav, .service-nav')
    .add(genericNavigation);
  const currentPath = new URL(finalUrl).pathname;
  let rootHomeUrl: string | undefined;
  if (currentPath !== '/' && !/^\/(?:index\.(?:html?|htm|jsp|php|aspx?)|main\.htm)$/i.test(currentPath)) {
    const rootTarget = pageOrigin + '/';
    for (const anchor of navigation.add($('header, .header, .bread, .breadcrumb, .logo')).find('a[href]').toArray()) {
      const resolved = tryResolveUrl($(anchor).attr('href'), finalUrl);
      if (resolved === rootTarget) {
        rootHomeUrl = rootTarget;
        break;
      }
    }
  }
  for (const anchor of navigation.find('a[href]').toArray()) {
    const link = $(anchor);
    const rawHref = link.attr('href');
    const resolved = tryResolveUrl(rawHref, finalUrl);
    if (!resolved) continue;
    if (!navSeen.has(resolved)) {
      navSeen.add(resolved);
      navigationLinks.push(resolved);
    }
    const label = cleanHtmlText(link.html() ?? '') || link.attr('title');
    if (label && /^(?:首\s*页|网站首页|本站首页|学校首页|Home)$/i.test(label)) continue;
    const pathname = new URL(resolved).pathname;
    const combinedLabel = label ?? '';
    if ((STATIC_NON_NOTICE_LABEL_RE.test(combinedLabel) || STATIC_NON_NOTICE_PATH_RE.test(pathname))
      && !STRONG_NOTICE_CHANNEL_RE.test(combinedLabel)) {
      continue;
    }
    const priority = NOTICE_CHANNEL_KEYWORD_RE.test(`${label ?? ''} ${resolved}`) ? 20 : 5;
    addChannelCandidate(rawHref, label, priority);
  }

  // 3. Section "更多 / MORE / MORE+" links paired with nearby section headings.
  for (const aMatch of cleaned.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = `<a ${aMatch[1]}>`;
    const rawHref = getAttr(attrs, 'href');
    const text = cleanHtmlText(aMatch[2]);
    const className = getAttr(attrs, 'class') ?? '';
    const isMoreLink =
      /^(?:更多\s*>*|MORE\s*[+>]?)$/i.test(text)
      || /\bmore(?:_btn|-link)?\b|_more\b/i.test(className)
      || /more\.(?:png|gif|jpg)/i.test(aMatch[2]);
    if (isMoreLink) {
      const matchIndex = aMatch.index ?? 0;
      const preceding = cleaned.slice(Math.max(0, matchIndex - 350), matchIndex);
      const headingMatches = [...preceding.matchAll(/<(?:h[1-4]|span|div)\b[^>]*>([\s\S]*?)<\/(?:h[1-4]|span|div)>/gi)];
      const lastHeading = headingMatches.at(-1);
      const label = lastHeading ? cleanHtmlText(lastHeading[1]) : undefined;
      addChannelCandidate(rawHref, label, 25);
    }
  }

  // 4. Pagination nextPageUrl (resolved against finalUrl, DOM-scoped inside container).
  let nextPageUrl: string | undefined;
  for (const nextContainer of $('span.p_next, span.next, li.p_next, li.next').not('.p_next_d').toArray()) {
    const candidate = tryResolveUrl($(nextContainer).find('a[href]').first().attr('href'), finalUrl);
    if (candidate) {
      nextPageUrl = candidate;
      break;
    }
  }
  if (!nextPageUrl) {
    for (const aMatch of cleaned.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const tag = `<a ${aMatch[1]}>`;
      const rel = getAttr(tag, 'rel')?.toLowerCase() ?? '';
      const cls = getAttr(tag, 'class')?.toLowerCase() ?? '';
      const text = cleanHtmlText(aMatch[2]).replace(/[>»\s]+/g, '');
      if (
        rel === 'next'
        || /\bnext\b/.test(cls)
        || text === '下一页'
        || text === '下页'
        || /^next$/i.test(text)
      ) {
        const candidate = tryResolveUrl(getAttr(tag, 'href'), finalUrl);
        if (candidate) {
          nextPageUrl = candidate;
          break;
        }
      }
    }
  }

  // Discover navigation above, then remove complete complementary and unconditionally hidden subtrees.
  navigation.remove();
  $('header, footer, aside, template, [role="banner"], [role="complementary"], [hidden], [aria-hidden="true" i], ' +
    '.wp-navi-aside, .list-mobile-ul, .foot, .footer, .botlinks, .Article-info').remove();
  $('.list-left').filter((_, element) => {
    const region = $(element);
    if (region.find('.list-left-ul').length > 0) return true;
    const hasPagination = hasCompactPagination($, region);
    const hasContentList = region.find('ul, ol, dl').toArray().some((list) =>
      $(list).find('a[href]').toArray().filter((a) => isPrimaryContentAnchor($, a, finalUrl, pageOrigin)).length >= 2);
    return !hasPagination && !hasContentList;
  }).remove();
  $('[class], [style]').filter((_, element) => {
    const node = $(element);
    if (!isUnconditionallyHiddenElement(node.attr('class'), node.attr('style'))) return false;
    return !isInactiveTabPanel($, node) && !isHydrationTemplateContainer($, node);
  }).remove();
  scopeToPrimaryPaginatedColumn($, finalUrl, pageOrigin);
  $(PAGINATION_BLOCK_SELECTOR).remove();
  removeAuxiliaryWidgets($, pageChannelContext, hasExplicitEmptyPrimaryList, finalUrl, pageOrigin);

  const items = new Map<string, ParsedListItem>();
  const cards = 'div.item, div.list-item, div.news-item, div.notice-item, div.article-item';
  const cardExcludeAncestors = `li, dd, tr, ${cards}`;
  const flatRows = new Set($('ul').filter((_, list) => {
    const cells = $(list).children('li');
    if (cells.length < 2 || cells.length > 4 || $(list).find('ul, ol').length) return false;
    const linked = cells.filter((_, cell) => $(cell).find('a[href]').length > 0);
    return linked.length === 1 && cells.not(linked).toArray().some((cell) =>
      parseStandaloneDate(cleanHtmlText($(cell).html() ?? ''), siteTimezone) !== null);
  }).toArray());
  const descriptionRows = new Map($('dl').toArray().flatMap((element) => {
    const row = $(element);
    const cells = row.children('dd');
    if (cells.length < 2 || row.find('dl, ol, ul').length ||
        row.find('a[href]').length !== 1 || cells.find('a[href]').length !== 1) return [];
    const dates = new Set<string>();
    for (const cell of cells.toArray()) {
      const metadata = $(cell);
      if (metadata.find('a[href]').length || NON_PUBLICATION_CONTEXT.test(cleanHtmlText(metadata.html() ?? ''))) continue;
      const eligible = load(withoutNonPublicationDates(metadata.toString()), {}, false);
      for (const field of eligible('dd').children('span, time, font, small').toArray()) {
        const date = parseStandaloneDate(eligible(field).text(), siteTimezone);
        if (date) dates.add(date);
      }
    }
    const [date] = dates;
    return dates.size === 1 && date ? [[element, date] as const] : [];
  }));

  const rowLinks = $('main a[href][class]').toArray().map((element) => ({
    element,
    classes: new Set(($(element).attr('class') ?? '').split(/\s+/).filter((token) => /(?:^|[-_])row$/i.test(token))),
  }));
  type DomElement = (typeof rowLinks)[number]['element'];
  type LinkParent = NonNullable<DomElement['parent']>;
  const NON_PRIMARY_VISIBLE_CLASS_RE =
    /^(?:d-(?:xs|sm|md|lg|xl|xxl)-none|hidden-(?:xs|sm|md|lg)|visible-(?:xs|sm)|mobile-only|xs-only|sm-only)$/;
  const isPrimaryVisibleContainer = (element: DomElement): boolean => {
    for (const nodeEl of [element, ...$(element).parents().toArray()]) {
      if (inlineDisplayNoneState($(nodeEl).attr('style')) !== null) return false;
      const cls = ($(nodeEl).attr('class') ?? '').trim();
      if (!cls) continue;
      const tokens = cls.split(/\s+/);
      if (tokens.some((token) => NON_PRIMARY_VISIBLE_CLASS_RE.test(token))) return false;
      if (tokens.includes('tab-pane') && !tokens.includes('active')) return false;
      if (tokens.includes('carousel-item') && !tokens.includes('active')) return false;
      if (tokens.includes('fcon') && !tokens.some((token) => /^(?:active|on|cur|current|display)$/i.test(token))) {
        return false;
      }
    }
    return true;
  };
  const itemMeta = new Map<string, { visible: boolean }>();
  const sectionNodeIds = new WeakMap<object, string>();
  let nextSectionId = 0;
  const sectionKeyByUrl = new Map<string, string>();
  const sectionKeyForContainer = (container: DomElement): string => {
    const host = $(container).closest('ul, ol, dl, tbody').toArray()[0] ?? container.parent ?? container;
    let id = sectionNodeIds.get(host);
    if (!id) {
      id = `sec:${nextSectionId++}`;
      sectionNodeIds.set(host, id);
    }
    return id;
  };
  const upsertListItem = (candidate: ParsedListItem, visiblePreferred: boolean, sectionKey?: string): void => {
    const previous = items.get(candidate.url);
    const prevMeta = itemMeta.get(candidate.url);
    if (!previous || !prevMeta) {
      items.set(candidate.url, candidate);
      itemMeta.set(candidate.url, { visible: visiblePreferred });
      if (sectionKey) sectionKeyByUrl.set(candidate.url, sectionKey);
      return;
    }
    const mergedPinned = previous.isPinned || candidate.isPinned;
    if (!prevMeta.visible && visiblePreferred) {
      const publishedAt = candidate.publishedAt ?? previous.publishedAt;
      const publishedEvidence = candidate.publishedAt
        ? candidate.publishedEvidence
        : previous.publishedAt ? previous.publishedEvidence : undefined;
      const listMonthDay = publishedAt ? undefined : (candidate.listMonthDay ?? previous.listMonthDay);
      items.set(candidate.url, {
        title: candidate.title,
        url: candidate.url,
        publishedAt,
        ...(publishedEvidence ? { publishedEvidence } : {}),
        ...(listMonthDay ? { listMonthDay } : {}),
        isPinned: mergedPinned,
      });
      itemMeta.set(candidate.url, { visible: true });
      if (sectionKey) sectionKeyByUrl.set(candidate.url, sectionKey);
      return;
    }
    if (prevMeta.visible && !visiblePreferred) {
      if (mergedPinned !== previous.isPinned) {
        items.set(candidate.url, { ...previous, isPinned: mergedPinned });
      }
      return;
    }
    const prevTruncated = previous.title.endsWith('...') || previous.title.endsWith('…');
    const candTruncated = candidate.title.endsWith('...') || candidate.title.endsWith('…');
    const shouldUpgradeDate = !previous.publishedAt && Boolean(candidate.publishedAt);
    const shouldUpgradeMonthDay = !previous.publishedAt && !candidate.publishedAt && !previous.listMonthDay && Boolean(candidate.listMonthDay);
    const shouldUpgradeTitle = Boolean(previous.publishedAt) === Boolean(candidate.publishedAt) &&
      prevTruncated && !candTruncated && candidate.title.length > previous.title.length;
    if (shouldUpgradeDate || shouldUpgradeMonthDay || shouldUpgradeTitle) {
      items.set(candidate.url, {
        ...candidate,
        isPinned: mergedPinned,
      });
    } else if (mergedPinned !== previous.isPinned) {
      items.set(candidate.url, { ...previous, isPinned: mergedPinned });
    }
  };

  const datedLinkRows = new Map<DomElement, { title: string; date: ReturnType<typeof extractItemDate>; listMonthDay?: string }>();
  const rowsPerParent = new Map<LinkParent, Map<string, number>>();
  for (const { element, classes } of rowLinks) {
    if (!element.parent || !classes.size) continue;
    const counts = rowsPerParent.get(element.parent) ?? new Map<string, number>();
    for (const rowClass of classes) counts.set(rowClass, (counts.get(rowClass) ?? 0) + 1);
    rowsPerParent.set(element.parent, counts);
  }
  for (const { element, classes } of rowLinks) {
    const rowClass = classes.values().next().value;
    if (!rowClass || !element.parent || (rowsPerParent.get(element.parent)?.get(rowClass) ?? 0) < 2) continue;
    const anchor = $(element);
    const url = tryResolveUrl(anchor.attr('href'), finalUrl);
    if (!url || new URL(url).origin !== pageOrigin || isLikelyChannelOnlyUrl(url) ||
        anchor.parents('li, dd, tr').length) continue;
    const heading = anchor.find('h1, h2, h3, h4, h5, h6, [class]').filter((_, child) =>
      /^h[1-6]$/.test(child.name) ||
      ($(child).attr('class') ?? '').split(/\s+/).some((token) => /(?:^|[-_])title$/i.test(token))).first();
    const title = cleanHtmlText(heading.html() ?? '');
    const anchorHtml = anchor.toString();
    const date = extractItemDate('', anchorHtml, siteTimezone, true);
    const listMonthDay = date.publishedAt ? undefined : extractItemMonthDay('', anchorHtml, true);
    if (title && (date.publishedAt || listMonthDay)) {
      datedLinkRows.set(element, { title, date, ...(listMonthDay ? { listMonthDay } : {}) });
    }
  }

  // Unclassed direct sibling <a> block-cards under a shared container.
  const directBlockLinksByParent = new Map<LinkParent, DomElement[]>();
  for (const element of $('a[href]').toArray()) {
    if (datedLinkRows.has(element) || !element.parent) continue;
    const anchor = $(element);
    if (anchor.parents('li, dd, tr').length || !anchor.children('div, article, section').length) continue;
    const url = tryResolveUrl(anchor.attr('href'), finalUrl);
    if (!url || url === finalUrl || new URL(url).origin !== pageOrigin ||
        isLikelyChannelOnlyUrl(url) || isAttachmentUrl(url)) continue;
    const group = directBlockLinksByParent.get(element.parent) ?? [];
    group.push(element);
    directBlockLinksByParent.set(element.parent, group);
  }
  for (const group of directBlockLinksByParent.values()) {
    if (group.length < 2) continue;
    for (const element of group) {
      const anchor = $(element);
      const heading = anchor.find('h1, h2, h3, h4, h5, h6, [class]').filter((_, child) =>
        /^h[1-6]$/.test(child.name) ||
        ($(child).attr('class') ?? '').split(/\s+/).some((token) => /(?:^|[-_])(?:title|tit)$/i.test(token))).first();
      const title = cleanHtmlText(heading.html() ?? '') || anchor.attr('title')?.trim() || '';
      const anchorHtml = anchor.toString();
      const date = extractItemDate('', anchorHtml, siteTimezone, true);
      const listMonthDay = date.publishedAt ? undefined : extractItemMonthDay('', anchorHtml, true);
      if (title && (date.publishedAt || listMonthDay)) {
        datedLinkRows.set(element, { title, date, ...(listMonthDay ? { listMonthDay } : {}) });
      }
    }
  }

  const extractSingleCardLink = (row: ReturnType<typeof $>): { url: string; title: string; anchorHtmls: string[] } | undefined => {
    const contentAnchors: { rawHref: string | undefined; url: string; title: string; html: string }[] = [];
    for (const a of row.find('a[href]').toArray()) {
      const link = $(a);
      const rawHref = link.attr('href');
      const url = tryResolveUrl(rawHref, finalUrl);
      if (!url || url === finalUrl || url === nextPageUrl || isAttachmentUrl(url) || isLikelyChannelOnlyUrl(url)) continue;
      if (new URL(url).origin !== pageOrigin) return undefined;
      const visibleText = listAnchorTitle(link.html() ?? '', siteTimezone);
      const titleAttr = link.attr('title')?.trim() ?? '';
      const title = titleAttr && (titleAttr.length > visibleText.length || visibleText.endsWith('...') || visibleText.endsWith('…'))
        ? titleAttr
        : GENERIC_LINK_LABEL_RE.test(visibleText) ? titleAttr : visibleText || titleAttr;
      contentAnchors.push({ rawHref, url, title, html: link.toString() });
    }
    let chosenAnchors = contentAnchors;
    let uniqueUrls = new Set(chosenAnchors.map((c) => c.url));
    if (uniqueUrls.size > 1) {
      const detailAnchors = contentAnchors.filter((c) => DETAIL_URL_RE.test(c.url));
      const detailUrls = new Set(detailAnchors.map((c) => c.url));
      const nonDetailAnchors = contentAnchors.filter((c) => !DETAIL_URL_RE.test(c.url));
      if (detailUrls.size === 1 && nonDetailAnchors.every((c) => c.title.length <= 8)) {
        for (const badge of nonDetailAnchors) {
          addChannelCandidate(badge.rawHref, badge.title || undefined, 15);
        }
        chosenAnchors = detailAnchors;
        uniqueUrls = detailUrls;
      }
    }
    if (uniqueUrls.size !== 1) return undefined;
    const [url] = uniqueUrls;
    let bestTitle = chosenAnchors
      .map((c) => c.title)
      .filter((t) => t.length >= 2 && !GENERIC_LINK_LABEL_RE.test(t))
      .sort((a, b) => b.length - a.length)[0];
    if (!bestTitle) {
      const heading = row.find('h1, h2, h3, h4, h5, h6, .card-title, .entry-title, .post-title').filter((_, el) =>
        !$(el).find('ul, ol').length).first();
      const headingTitle = listAnchorTitle(heading.html() ?? '', siteTimezone);
      if (headingTitle.length >= 2 && !GENERIC_LINK_LABEL_RE.test(headingTitle)) {
        bestTitle = headingTitle;
      }
    }
    if (!url || !bestTitle) return undefined;
    return { url, title: bestTitle, anchorHtmls: chosenAnchors.map((c) => c.html) };
  };

  const repeatedCards = 'div[class*="item" i], div[class*="card" i], div[class*="row" i]';
  const cardRows: { element: DomElement; parent: LinkParent; marker: string }[] = [];
  const seenCardNodes = new Set<DomElement>();
  for (const element of $(repeatedCards).toArray()) {
    const row = $(element);
    const marker = (row.attr('class') ?? '').split(/\s+/).find((token) =>
      /(?:^|[-_])(?:item|card|row)$|(?:Item|Card|Row)$/.test(token));
    if (element.parent && marker && !row.is(cards) && !row.parents('li, dd, tr').length) {
      seenCardNodes.add(element);
      cardRows.push({ element, parent: element.parent, marker });
    }
  }
  const STATE_TOKEN_RE = /^(?:active|current|selected|collected|recmmonded|recommended|clearfix|clear|wow|animated|first|last|odd|even)$/i;
  for (const parentEl of $('div, main, section').toArray()) {
    const directCards = $(parentEl).children('div, article').toArray();
    if (directCards.length < 2) continue;
    const byPrimaryToken = new Map<string, DomElement[]>();
    for (const cardEl of directCards) {
      if (seenCardNodes.has(cardEl)) continue;
      const node = $(cardEl);
      if (node.is(cards) || node.parents('li, dd, tr').length || node.find('ul, ol, dl, tr').length || node.find(cards).length) continue;
      if (node.find('a[href]').length === 0) continue;
      if (node.children('div').toArray().some((child) => seenCardNodes.has(child))) continue;
      const primary = (node.attr('class') ?? '').trim().split(/\s+/).find((t) =>
        t && !STATE_TOKEN_RE.test(t) && !/^col-(?:xs|sm|md|lg|xl|xxl)-/i.test(t));
      const key = cardEl.name === 'article'
        ? (primary ? `article:${primary}` : 'article')
        : (primary ? `div:${primary}` : 'div:__unclassed__');
      const list = byPrimaryToken.get(key) ?? [];
      list.push(cardEl);
      byPrimaryToken.set(key, list);
    }
    for (const [marker, nodes] of byPrimaryToken) {
      if (nodes.length < 2) continue;
      for (const cardEl of nodes) {
        seenCardNodes.add(cardEl);
        cardRows.push({ element: cardEl, parent: parentEl, marker });
      }
    }
  }
  const cardsPerParent = new Map<LinkParent, Map<string, number>>();
  for (const { parent, marker } of cardRows) {
    const counts = cardsPerParent.get(parent) ?? new Map<string, number>();
    counts.set(marker, (counts.get(marker) ?? 0) + 1);
    cardsPerParent.set(parent, counts);
  }
  const datedMarkersByParent = new Map<LinkParent, Set<string>>();
  const detailUrlSetsByParent = new Map<LinkParent, Map<string, Set<string>>>();
  const evaluatedCardRows: { element: DomElement; parent: LinkParent; marker: string; item: ParsedListItem }[] = [];
  for (const { element, parent, marker } of cardRows) {
    if ((cardsPerParent.get(parent)?.get(marker) ?? 0) < 2) continue;
    const row = $(element);
    const cardLink = extractSingleCardLink(row);
    if (!cardLink) continue;
    if (DETAIL_URL_RE.test(cardLink.url)) {
      let byMarker = detailUrlSetsByParent.get(parent);
      if (!byMarker) {
        byMarker = new Map<string, Set<string>>();
        detailUrlSetsByParent.set(parent, byMarker);
      }
      let urlSet = byMarker.get(marker);
      if (!urlSet) {
        urlSet = new Set<string>();
        byMarker.set(marker, urlSet);
      }
      urlSet.add(cardLink.url);
    }
    const html = row.toString();
    let remainder = html;
    for (const aHtml of cardLink.anchorHtmls) remainder = remainder.replace(aHtml, ' ');
    const date = extractItemDate(remainder, html, siteTimezone, true);
    const listMonthDay = date.publishedAt ? undefined : extractItemMonthDay(remainder, html, true);
    if (date.publishedAt || listMonthDay) {
      const set = datedMarkersByParent.get(parent) ?? new Set<string>();
      set.add(marker);
      datedMarkersByParent.set(parent, set);
    }
    evaluatedCardRows.push({
      element,
      parent,
      marker,
      item: {
        title: cardLink.title,
        url: cardLink.url,
        ...date,
        ...(listMonthDay ? { listMonthDay } : {}),
        isPinned: isPinnedItem(html),
      },
    });
  }
  const datedCards = evaluatedCardRows
    .filter(({ parent, marker, item }) =>
      datedMarkersByParent.get(parent)?.has(marker) === true
      || ((detailUrlSetsByParent.get(parent)?.get(marker)?.size ?? 0) >= 2 && DETAIL_URL_RE.test(item.url)))
    .map(({ element, item }) => [element, item] as const);
  const datedTableButtons = $('tr').has('a[onclick], button[onclick]').toArray().flatMap((element) => {
    const row = $(element);
    const links = row.find('a[href], a[onclick], button[onclick]');
    if (links.length !== 1 || row.find('tr').length) return [];
    const href = links.attr('href');
    if (href && href !== '#') return [];
    // Recognize one direct navigation literal in a dated table row. Never execute the handler.
    const literal = /^\s*(?:return\s+)?window\.open\s*\(\s*(["'])([^"'\\#\s]+)\1(?:\s*,\s*(['"])_blank\3)?\s*\)\s*;?\s*$/
      .exec(links.attr('onclick') ?? '')?.[2];
    const url = tryResolveUrl(literal, finalUrl);
    const title = cleanHtmlText(links.html() ?? '');
    if (!url || !title || new URL(url).origin !== pageOrigin || isLikelyChannelOnlyUrl(url) || isAttachmentUrl(url)) return [];
    const headers = row.closest('table').children('thead, tbody').children('tr').first().children('th');
    const cells = row.children('td');
    if (headers.length !== cells.length || headers.add(cells).is('[colspan], [rowspan]')) return [];
    const column = headers.toArray().findIndex((cell) =>
      /^(?:发布时间|发布日期|发表于|发布于|date posted|published(?: on| at)?)\s*[：:]?$/i.test($(cell).text().trim()));
    if (column < 0) return [];
    const text = cells.eq(column).text().trim();
    const timestamp = /^\d{4}-\d{2}-\d{2}\s+(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(text);
    const publishedAt = timestamp ? parseDateStringToYmd(text, siteTimezone) : parseStandaloneDate(text, siteTimezone);
    return publishedAt ? [[element, {
      title, url, publishedAt, publishedEvidence: 'list:date_element', isPinned: isPinnedItem(row.toString()),
    }] as const] : [];
  });
  const datedRows = new Map([...datedCards, ...datedTableButtons]);

  const leafDatedTrs: { element: DomElement; group: unknown; url: string }[] = [];
  const leafDatedTrGroupCounts = new Map<unknown, number>();
  for (const element of $('tr').toArray()) {
    const row = $(element);
    if (row.closest('table.wp_article_list_table').length || row.find('tr').length) continue;
    const links = row.find('a[href]');
    const url = tryResolveUrl(links.first().attr('href'), finalUrl);
    if (links.length !== 1 || !url || new URL(url).origin !== pageOrigin || isLikelyChannelOnlyUrl(url) || isAttachmentUrl(url)) continue;
    if (!row.children('td').toArray().some((cell) => !$(cell).find('a[href]').length &&
      parseStandaloneDate($(cell).text(), siteTimezone) !== null)) continue;
    const group = row.closest('tbody, table').toArray()[0];
    if (!group) continue;
    leafDatedTrs.push({ element, group, url });
    leafDatedTrGroupCounts.set(group, (leafDatedTrGroupCounts.get(group) ?? 0) + 1);
  }
  const eligibleDatedTrs = new Set(leafDatedTrs
    .filter(({ group, url }) => DETAIL_URL_RE.test(url) || (leafDatedTrGroupCounts.get(group) ?? 0) >= 2)
    .map(({ element }) => element));

  const featuredDivs = new Set<DomElement>();
  for (const element of $('div').toArray()) {
    const node = $(element);
    if (node.parents('li, dd, tr').length || node.find('ul, ol, dl, table').length ||
      node.find('div').toArray().some((d) => $(d).find('a[href]').length > 0)) continue;
    const parent = node.parent();
    const inListParent = parent.is('ul, ol') && parent.children('li').length >= 1;
    const hasDetailListSibling = !inListParent && node.siblings().toArray().some((sib) => {
      const detailUrls = new Set<string>();
      for (const a of $(sib).find('ul a[href], ol a[href]').toArray()) {
        const u = tryResolveUrl($(a).attr('href'), finalUrl);
        if (u && new URL(u).origin === pageOrigin && DETAIL_URL_RE.test(u)) detailUrls.add(u);
      }
      return detailUrls.size >= 2;
    });
    if (!inListParent && !hasDetailListSibling) continue;
    const urls = new Set<string>();
    let validAll = true;
    for (const a of node.find('a[href]').toArray()) {
      const u = tryResolveUrl($(a).attr('href'), finalUrl);
      if (!u || u === finalUrl || u === nextPageUrl || isAttachmentUrl(u) || isLikelyChannelOnlyUrl(u)) continue;
      if (new URL(u).origin !== pageOrigin) {
        validAll = false;
        break;
      }
      urls.add(u);
    }
    const [onlyUrl] = urls;
    if (validAll && urls.size === 1 && onlyUrl && DETAIL_URL_RE.test(onlyUrl)) {
      featuredDivs.add(element);
    }
  }

  const candidates = $('ul, li, dl, dl > dd, tr, div, article, a[href]').filter((_, element) => {
    if (datedRows.has(element)) return true;
    if (featuredDivs.has(element)) return true;
    if (element.name === 'ul') return flatRows.has(element);
    if (element.name === 'dl') return descriptionRows.has(element);
    if (element.name === 'a') return datedLinkRows.has(element);
    if (element.name === 'tr') return eligibleDatedTrs.has(element);
    const row = $(element);
    if (row.parents().toArray().some((parent) => flatRows.has(parent) || descriptionRows.has(parent)) ||
        row.find('ul, ol, dl').length) return false;
    if (element.name !== 'div') return true;
    if (!row.is('div.items, ' + cards)) return false;
    if (row.is('div.items')) {
      const links = row.children('a[href]');
      const url = tryResolveUrl(links.first().attr('href'), finalUrl);
      if (links.length !== 1 || !url || !DETAIL_URL_RE.test(url) || !row.siblings('div.items').length) return false;
    }
    return !row.parents(cardExcludeAncestors).length && !row.find(cards).length;
  });

  for (const container of candidates.toArray()) {
    const visiblePreferred = isPrimaryVisibleContainer(container);
    const sectionKey = sectionKeyForContainer(container);
    const datedRow = datedRows.get(container);
    if (datedRow) {
      if (datedRow.url !== finalUrl && datedRow.url !== nextPageUrl) {
        upsertListItem(datedRow, visiblePreferred, sectionKey);
      }
      continue;
    }
    const containerHtml = $(container).toString();
    const anchors = [...containerHtml.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
    if (anchors.length === 0) continue;

    const validAnchors: { match: RegExpMatchArray; url: string; title: string }[] = [];
    const linkRowData = datedLinkRows.get(container);

    for (const aMatch of anchors) {
      const tag = `<a ${aMatch[1]}>`;
      const rawHref = getAttr(tag, 'href');
      const resolved = tryResolveUrl(rawHref, finalUrl);
      if (!resolved || resolved === finalUrl || resolved === nextPageUrl) continue;
      if (isAttachmentUrl(resolved)) continue;

      const visibleText = linkRowData?.title ?? listAnchorTitle(aMatch[2], siteTimezone);
      const titleAttr = getAttr(tag, 'title')?.trim() ?? '';
      if (/^(?:详细信息|详情|更多\s*>*|MORE\s*[+>]?|打印本页|关闭窗口)$/i.test(visibleText)) {
        continue;
      }

      const candidateTitle =
        titleAttr && (titleAttr.length > visibleText.length || visibleText.endsWith('...') || visibleText.endsWith('…'))
          ? titleAttr
          : visibleText || titleAttr;
      if (!candidateTitle || candidateTitle.length < 2) continue;

      if (isLikelyChannelOnlyUrl(resolved) && !DETAIL_URL_RE.test(resolved)) {
        addChannelCandidate(rawHref, candidateTitle, 15);
        continue;
      }

      validAnchors.push({ match: aMatch, url: resolved, title: candidateTitle });
    }

    if (validAnchors.length === 0) continue;
    const pickBestTitleForUrl = (url: string, fallback: { match: RegExpMatchArray; url: string; title: string }) =>
      validAnchors
        .filter((cand) => cand.url === url)
        .sort((a, b) => b.title.length - a.title.length)[0] ?? fallback;

    let selected = validAnchors[0]!;
    const detailMatches = validAnchors.filter((cand) => DETAIL_URL_RE.test(cand.url));
    if (detailMatches.length > 0) {
      selected = pickBestTitleForUrl(detailMatches[0]!.url, detailMatches[0]!);
    } else if (validAnchors.length >= 2) {
      const firstParsed = new URL(selected.url);
      const firstHasDigits = /\d/.test(firstParsed.pathname + firstParsed.search);
      const prefixTarget = !firstHasDigits && selected.title.length <= 8
        ? validAnchors.slice(1).find((cand) => {
            const parsedCand = new URL(cand.url);
            return /\d/.test(parsedCand.pathname + parsedCand.search) && cand.title.length >= selected.title.length + 4;
          })
        : undefined;
      selected = prefixTarget
        ? pickBestTitleForUrl(prefixTarget.url, prefixTarget)
        : pickBestTitleForUrl(selected.url, selected);
    }

    const chosenAnchor = selected.match;
    const chosenTitle = selected.title;
    const chosenUrl = selected.url;
    const isPinned = isPinnedItem(containerHtml);

    const remainderHtml = containerHtml.replace(chosenAnchor[0], ' ');
    const sameOrigin = new URL(chosenUrl).origin === pageOrigin;
    const descriptionDate = sameOrigin ? descriptionRows.get(container) : undefined;
    const extracted = linkRowData?.date ??
      extractItemDate(remainderHtml, containerHtml, siteTimezone, sameOrigin);
    const publishedAt = extracted.publishedAt ?? descriptionDate ?? null;
    const publishedEvidence = extracted.publishedEvidence ?? (descriptionDate ? 'list:date_element' : undefined);
    const listMonthDay = publishedAt
      ? undefined
      : (linkRowData?.listMonthDay ?? extractItemMonthDay(remainderHtml, containerHtml, sameOrigin));

    upsertListItem({
      title: chosenTitle,
      url: chosenUrl,
      publishedAt,
      ...(publishedEvidence ? { publishedEvidence } : {}),
      ...(listMonthDay ? { listMonthDay } : {}),
      isPinned,
    }, visiblePreferred, sectionKey);
  }

  if (hasJsonScript && embedded.items.length > 0 && !hasExplicitEmptyPrimaryList) {
    if (items.size === 0) {
      for (const item of embedded.items) items.set(item.url, item);
      nextPageUrl ??= embedded.nextPageUrl;
    } else {
      const embeddedByUrl = new Map(embedded.items.map((item) => [item.url, item]));
      for (const [url, existing] of items) {
        if (existing.publishedAt) continue;
        const match = embeddedByUrl.get(url);
        if (match?.publishedAt) {
          items.set(url, {
            ...existing,
            publishedAt: match.publishedAt,
            publishedEvidence: match.publishedEvidence ?? 'embedded:json',
            isPinned: existing.isPinned || match.isPinned,
          });
        }
      }
    }
  }

  const title = $('h1, h2, h3').first().html() ?? $('title').first().html();
  const channelLabel = title ? cleanHtmlText(title) : undefined;

  const parsedResult: ParsedListPage = {
    finalUrl,
    ...(channelLabel ? { channelLabel } : {}),
    ...(rootHomeUrl ? { rootHomeUrl } : {}),
    navigationLinks,
    channelLinks: [...channelMap.values()],
    ...(nextPageUrl ? { nextPageUrl } : {}),
    items: [...items.values()],
  };
  pageSectionKeys.set(parsedResult, sectionKeyByUrl);
  return parsedResult;
}

const pageSectionKeys = new WeakMap<ParsedListPage, ReadonlyMap<string, string>>();

function buildWindowMonthDays(startYmd: string, endYmd: string): Set<string> | undefined {
  const startMs = Date.parse(startYmd + 'T00:00:00Z');
  const endMs = Date.parse(endYmd + 'T00:00:00Z');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) return undefined;
  const days = new Set<string>();
  for (let cur = startMs, steps = 0; cur <= endMs && steps < 31; cur += 86_400_000, steps += 1) {
    days.add(new Date(cur).toISOString().slice(5, 10));
  }
  return days;
}

export function toDiscoveredLinks(
  task: ScheduledTask,
  parsed: ParsedListPage,
  options: {
    windowStart?: string;
    windowEnd?: string;
    allowExternalDetails?: boolean;
    channelWindowStarts?: ReadonlyMap<string, string>;
    earlyStopThreshold?: number;
    maxUndatedDetailsPerChannel?: number;
    channelStateMap?: Map<string, { consecutiveOldNonPinned: number; undatedChecked: number }>;
  } = {},
): DiscoveredLinks {
  const effectiveWindowStart = options.channelWindowStarts?.get(task.channelUrl) ?? options.windowStart;
  const allowedMonthDays = effectiveWindowStart && options.windowEnd
    ? buildWindowMonthDays(effectiveWindowStart, options.windowEnd)
    : undefined;
  const pageOrigin = new URL(parsed.finalUrl).origin;
  const earlyStopThreshold = options.earlyStopThreshold ?? 5;
  const stateMap = options.channelStateMap;
  let channelState = stateMap?.get(task.channelUrl);
  if (!channelState) {
    channelState = { consecutiveOldNonPinned: 0, undatedChecked: 0 };
    stateMap?.set(task.channelUrl, channelState);
  }

  const sectionMap = pageSectionKeys.get(parsed);
  const undatedBuckets = new Map<string, { slotIndex: number; link: DiscoveredDetailLink }[]>();
  const orderedSlots: ({ kind: 'dated'; link: DiscoveredDetailLink } | { kind: 'undated_slot' })[] = [];

  for (const item of parsed.items) {
    if (options.allowExternalDetails === false && new URL(item.url).origin !== pageOrigin) {
      continue;
    }
    if (effectiveWindowStart) {
      if (item.publishedAt !== null) {
        if (item.publishedAt < effectiveWindowStart) {
          // Out-of-window pinned item never triggers early stop; non-pinned increments counter.
          if (!item.isPinned) {
            channelState.consecutiveOldNonPinned += 1;
          }
          continue;
        }
        channelState.consecutiveOldNonPinned = 0;
        orderedSlots.push({
          kind: 'dated',
          link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
        });
        continue;
      }
      if (item.listMonthDay && allowedMonthDays) {
        if (!allowedMonthDays.has(item.listMonthDay)) {
          continue;
        }
        if (!item.isPinned) channelState.consecutiveOldNonPinned = 0;
        orderedSlots.push({
          kind: 'dated',
          link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
        });
        continue;
      }
      if (!item.isPinned) channelState.consecutiveOldNonPinned = 0;
      const fallbackSeg = new URL(item.url).pathname.split('/').filter(Boolean)[0] ?? '/';
      const secKey = sectionMap?.get(item.url) ?? fallbackSeg;
      const bucket = undatedBuckets.get(secKey) ?? [];
      bucket.push({
        slotIndex: orderedSlots.length,
        link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
      });
      undatedBuckets.set(secKey, bucket);
      orderedSlots.push({ kind: 'undated_slot' });
      continue;
    }

    orderedSlots.push({
      kind: 'dated',
      link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
    });
  }

  const defaultUndatedLimit = task.kind === 'entry' && undatedBuckets.size >= 3
    ? Math.min(30, Math.max(15, undatedBuckets.size * 5))
    : 15;
  const maxUndatedDetails = options.maxUndatedDetailsPerChannel ?? defaultUndatedLimit;

  const selectedUndated: DiscoveredDetailLink[] = [];
  if (undatedBuckets.size > 0) {
    const queues = [...undatedBuckets.values()];
    for (let depth = 0; channelState.undatedChecked < maxUndatedDetails; depth += 1) {
      let advanced = false;
      for (const queue of queues) {
        const entry = queue[depth];
        if (!entry) continue;
        advanced = true;
        if (channelState.undatedChecked >= maxUndatedDetails) break;
        channelState.undatedChecked += 1;
        selectedUndated.push(entry.link);
      }
      if (!advanced) break;
    }
  }

  let undatedCursor = 0;
  const detailLinks: DiscoveredDetailLink[] = [];
  for (const slot of orderedSlots) {
    if (slot.kind === 'dated') {
      detailLinks.push(slot.link);
    } else if (undatedCursor < selectedUndated.length) {
      detailLinks.push(selectedUndated[undatedCursor++]!);
    }
  }

  return {
    ...(task.kind === 'entry' ? { navigationLinks: parsed.navigationLinks } : {}),
    ...(task.kind === 'entry' && parsed.rootHomeUrl ? { rootHomeUrl: parsed.rootHomeUrl } : {}),
    channelLinks: parsed.channelLinks,
    ...(channelState.consecutiveOldNonPinned < earlyStopThreshold && parsed.nextPageUrl
      ? { nextPageUrl: parsed.nextPageUrl } : {}),
    detailLinks,
  };
}

export function createListPageHandler(options: ListPageHandlerOptions = {}) {
  const cache = options.cache ?? new Map<string, ParsedListPage>();
  const channelStateMap = new Map<string, { consecutiveOldNonPinned: number; undatedChecked: number }>();

  return async (task: ScheduledTask, result: FetchResult, signal?: AbortSignal): Promise<DiscoveredLinks> => {
    if (task.kind === 'detail' || task.kind === 'external_detail') {
      await options.onDetailFetched?.(task, result, signal);
      return {};
    }

    if (!result.allowDiscovery) {
      return {};
    }

    if (result.status === 'not_modified') {
      const cached = cache.get(result.finalUrl) ?? cache.get(task.url);
      if (!cached) return {};
      options.onListParsed?.(result.finalUrl, cached, task);
      return toDiscoveredLinks(task, cached, {
        windowStart: options.windowStart,
        windowEnd: options.windowEnd,
        allowExternalDetails: options.allowExternalDetails,
        channelWindowStarts: options.channelWindowStarts,
        earlyStopThreshold: options.earlyStopThreshold,
        maxUndatedDetailsPerChannel: options.maxUndatedDetailsPerChannel,
        channelStateMap,
      });
    }

    const input = {
      finalUrl: result.finalUrl,
      contentType: result.contentType,
      body: result.body,
      siteTimezone: options.siteTimezone,
    };
    const stage = task.kind === 'entry' ? 'discover' : 'list';
    const parsed = options.parse ? await options.parse(input, signal, stage) : parseListPage(input);
    cache.set(result.finalUrl, parsed);
    options.onListParsed?.(result.finalUrl, parsed, task);

    return toDiscoveredLinks(task, parsed, {
      windowStart: options.windowStart,
      windowEnd: options.windowEnd,
      allowExternalDetails: options.allowExternalDetails,
      channelWindowStarts: options.channelWindowStarts,
      earlyStopThreshold: options.earlyStopThreshold,
      maxUndatedDetailsPerChannel: options.maxUndatedDetailsPerChannel,
      channelStateMap,
    });
  };
}
