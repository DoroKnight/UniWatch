import { load } from 'cheerio';
import {
  labelledPublicationValue,
  normalizeYmdDate,
  parseDateStringToYmd,
  parseStandaloneDate,
} from '../date-verifier.ts';
import { cleanHtmlText, getAttr } from '../html-text.ts';

export const NON_PUBLICATION_CONTEXT =
  /(?:地点|主讲人|报告人|(?:讲座|活动|截止|更新|修改)(?:时间|日期)|报名截止(?:时间|日期)?)(?=\s*[：:]|\s+\d|\s*$)/;
const EVENT_TIME_RANGE_RE = /\b(?:[01]?\d|2[0-3]):[0-5]\d\s*[-–~～]\s*(?:[01]?\d|2[0-3]):[0-5]\d\b/;
const EVENT_LIFECYCLE_BADGE_RE = /^(?:已举办|未举办|即将开始|已结束|报名中|进行中|已取消)$/;

export function hasEventScheduleContext(html: string): boolean {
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

function hasDateOrTimeToken(classes: string | undefined): boolean {
  if (!classes || NON_PUBLICATION_DATE_CLASS.test(classes)) return false;
  return classes.trim().split(/\s+/).some((token) => DATE_OR_TIME_TOKEN_RE.test(token));
}

export function isNonPublicationDateField(name: string, classes: string, metadata: string): boolean {
  return NON_PUBLICATION_DATE_CLASS.test(classes) || OTHER_DATE_FIELD.test(metadata) ||
    (name === 'time' && !!metadata.trim() && !PUBLICATION_TIME.test(metadata));
}

export function withoutNonPublicationDates(html: string): string {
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

export function extractItemDate(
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

export function extractItemMonthDay(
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

export function listAnchorTitle(html: string, siteTimezone: string): string {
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

export function isPinnedItem(html: string): boolean {
  return /<[^>]*class="[^"]*\b(?:pinned|sticky|top)\b[^"]*"[^>]*>/i.test(html)
    || /(?:^\s*[\[【]?\s*置顶\s*[\]】]?|<(?:span|b|strong|em|i)\b[^>]*>\s*[\[【]?\s*置顶\s*[\]】]?\s*<\/(?:span|b|strong|em|i)>)/i.test(html);
}
