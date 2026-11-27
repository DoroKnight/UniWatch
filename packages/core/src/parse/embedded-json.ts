import { load } from 'cheerio';
import { normalizeScopedHttpUrl } from '../scope/site-scope.ts';
import { parseDateStringToYmd, parseStandaloneDate } from './date-verifier.ts';
import type { ParsedDetailPage } from './detail-parser.ts';
import { cleanHtmlText, cleanLine, getAttr, isAttachmentUrl, isLikelyChannelOnlyUrl, tryResolveScopedUrl } from './html-text.ts';
import type { ParsedListItem } from './list-parser.ts';

const MAX_JSON_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_RAW_JSON_BYTES = 4 * 1024 * 1024;
const MAX_TRAVERSAL_DEPTH = 12;
const MAX_VISITED_NODES = 5000;
const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1);

const CHROME_KEY_RE =
  /(?:^|[-_])(?:nav|navi|navigation|menu|menus|navbar|header|footer|foot|banner|slide|slider|carousel|swiper|breadcrumb|crumb|sidebar|aside|hot|popular|recommend|related|friend|flink|quicklink|shortcut|sitemap|auth|login|user|config|settings|seo|i18n|locales?)(?:$|[-_\d])|hotNews|hotList|navMenu/i;
const TAXONOMY_ARRAY_KEY_RE = /^(?:categories|channels|columns|tabs|filters|facets|tags|breadcrumbs)$/i;
const POSITIVE_LIST_KEY_RE =
  /(?:list|rows|records|items|notices|news|articles|posts|announcements|bulletins|vacancies|itemListElement|result|results|entries|dataList|pageList|noticeList)/i;
const REJECTED_DATE_KEY_RE =
  /(?:update|modify|modified|edit|expire|deadline|end|start|begin|event|meeting|exam|apply|enroll|register|close|closing|last|sync|crawl|fetch|cache|build|render|server|current|now)/i;
const DETAIL_URL_SHAPE_RE =
  /(?:\/info\/\d+\/\d+|\/notice\/|\/news\/|\/article\/|\/detail|\b(?:id|noticeId|articleId|newsId)=|\/\d{4}[-/]\d{1,2})/i;

const TITLE_KEYS = [
  'title', 'headline', 'noticeTitle', 'notice_title', 'articleTitle', 'article_title',
  'newsTitle', 'news_title', 'postTitle', 'post_title', 'subject', 'name',
] as const;
const URL_KEYS = [
  'url', 'href', 'link', 'path', 'detailUrl', 'detail_url', 'articleUrl', 'article_url',
  'noticeUrl', 'notice_url', 'newsUrl', 'news_url', 'contentUrl', 'content_url',
  'sourceUrl', 'source_url', 'permalink', 'webUrl', 'web_url', 'pcUrl', 'pc_url',
  'infoUrl', 'info_url', 'pageUrl', 'page_url', 'postUrl', 'post_url', 'uri', '@id',
] as const;
const ID_KEYS = [
  'id', 'postId', 'post_id', 'articleId', 'article_id', 'noticeId', 'notice_id',
  'newsId', 'news_id', 'contentId', 'content_id', 'slug',
] as const;
const EXPLICIT_PUB_DATE_KEYS = [
  'publishedAt', 'published_at', 'publishTime', 'publish_time', 'publishDate', 'publish_date',
  'pubDate', 'pub_date', 'pubTime', 'pub_time', 'published', 'datePublished', 'date_published',
  'releaseTime', 'release_time', 'releaseDate', 'release_date', 'issueDate', 'issue_date',
  'postDate', 'post_date', 'postTime', 'post_time', 'fbsj', 'fbrq', 'pubdate', 'publishdate',
  'publishtime', 'displayPublishTime',
] as const;
const SECONDARY_DATE_KEYS = ['createTime', 'createdAt', 'create_time', 'created_at', 'createDate', 'date', 'time'] as const;
const BODY_KEYS = [
  'content', 'body', 'bodyHtml', 'body_html', 'htmlContent', 'html_content',
  'articleContent', 'article_content', 'noticeContent', 'notice_content',
  'detailContent', 'detail_content', 'postContent', 'post_content',
  'contentHtml', 'content_html', 'articleBody', 'article_body', 'text', 'markdown', 'detail',
] as const;
const NEXT_PAGE_KEYS = ['nextPageUrl', 'nextUrl', 'next_page_url', 'next'] as const;
const ATTACHMENT_FIELD_KEYS = ['attachments', 'attachmentList', 'files', 'fileList', 'enclosures'] as const;
const DEVALUE_TAGS = new Set(['Reactive', 'ShallowReactive', 'Ref', 'ShallowRef', 'Date', 'URL', 'Set', 'EmptyRef', 'EmptyShallowRef', 'Undefined']);

interface JsonRoot {
  readonly isJsonLd: boolean;
  readonly root: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isDevalueTuple(value: unknown): value is [string, ...unknown[]] {
  return Array.isArray(value) && typeof value[0] === 'string' && DEVALUE_TAGS.has(value[0]);
}

function isLikelyDevalueArray(arr: unknown[]): boolean {
  if (arr.length < 2) return false;
  if (isDevalueTuple(arr[0])) return true;
  if (!isPlainRecord(arr[0])) return false;
  const entries = Object.values(arr[0]);
  if (entries.length === 0) return false;
  const allIndices = entries.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < arr.length);
  return allIndices && arr.some((item) => isDevalueTuple(item));
}

function hydrateDevalueIfNeeded(raw: unknown): unknown {
  if (!Array.isArray(raw) || !isLikelyDevalueArray(raw)) return raw;
  const arr = raw;
  const memo = new Map<number, unknown>();
  let visits = 0;

  const resolveIndex = (index: number, depth: number, stack: Set<number>): unknown => {
    if (index < 0 || index >= arr.length || depth > MAX_TRAVERSAL_DEPTH || visits >= MAX_VISITED_NODES) {
      return undefined;
    }
    if (memo.has(index)) return memo.get(index);
    if (stack.has(index)) return undefined;
    visits += 1;
    const entry = arr[index];
    if (entry === null || typeof entry !== 'object') return entry;

    stack.add(index);
    try {
      if (isDevalueTuple(entry)) {
        const tag = entry[0];
        if (tag === 'EmptyRef' || tag === 'EmptyShallowRef' || tag === 'Undefined') return undefined;
        if (tag === 'Date' || tag === 'URL') return typeof entry[1] === 'string' ? entry[1] : undefined;
        if (tag === 'Set') {
          const out: unknown[] = [];
          memo.set(index, out);
          for (const item of entry.slice(1)) {
            if (typeof item === 'number') out.push(resolveIndex(item, depth + 1, stack));
          }
          return out;
        }
        return typeof entry[1] === 'number' ? resolveIndex(entry[1], depth + 1, stack) : undefined;
      }

      if (Array.isArray(entry)) {
        const out: unknown[] = [];
        memo.set(index, out);
        for (const item of entry) {
          out.push(typeof item === 'number' ? resolveIndex(item, depth + 1, stack) : item);
        }
        return out;
      }

      const out: Record<string, unknown> = {};
      memo.set(index, out);
      for (const [k, v] of Object.entries(entry)) {
        out[k] = typeof v === 'number' ? resolveIndex(v, depth + 1, stack) : v;
      }
      return out;
    } finally {
      stack.delete(index);
    }
  };

  return resolveIndex(0, 0, new Set());
}

export function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  return mime === 'application/json' || mime.endsWith('+json');
}

function collectJsonRoots(contentType: string, body: string): { isRawJson: boolean; roots: JsonRoot[] } {
  const jsonMime = isJsonContentType(contentType);
  const trimmed = body.trimStart();
  if (jsonMime || (!trimmed.startsWith('<') && (trimmed.startsWith('{') || trimmed.startsWith('[')))) {
    if (Buffer.byteLength(body, 'utf8') > MAX_RAW_JSON_BYTES) return { isRawJson: jsonMime, roots: [] };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        return { isRawJson: true, roots: [{ isJsonLd: false, root: hydrateDevalueIfNeeded(parsed) }] };
      }
      return { isRawJson: jsonMime, roots: [] };
    } catch {
      return { isRawJson: jsonMime, roots: [] };
    }
  }

  if (!/<script\b[^>]*\btype\s*=\s*["']application\/(?:ld\+)?json["']/i.test(body)) {
    return { isRawJson: false, roots: [] };
  }

  const roots: JsonRoot[] = [];
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, '');
  for (const [, tag, source] of withoutComments.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/gi)) {
    if (getAttr(tag, 'src')) continue;
    const type = (getAttr(tag, 'type') ?? '').toLowerCase();
    const isJson = type === 'application/json';
    const isJsonLd = type === 'application/ld+json';
    if (!isJson && !isJsonLd) continue;
    if (Buffer.byteLength(source, 'utf8') > MAX_JSON_SCRIPT_BYTES) continue;
    const rawText = source.trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').trim();
    if (!rawText) continue;
    try {
      const parsed = JSON.parse(rawText);
      roots.push({ isJsonLd, root: hydrateDevalueIfNeeded(parsed) });
    } catch {
      // Malformed embedded JSON scripts are ignored safely.
    }
  }
  return { isRawJson: false, roots };
}

function parseJsonDateValue(value: unknown, siteTimezone: string): { ymd: string; rawValue: string } | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 64) return undefined;
    const ymd = parseDateStringToYmd(trimmed, siteTimezone);
    return ymd ? { ymd, rawValue: trimmed } : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    let epochMs: number | undefined;
    if (value >= MIN_VALID_EPOCH_MS && value <= MAX_VALID_EPOCH_MS) {
      epochMs = value;
    } else if (value >= MIN_VALID_EPOCH_MS / 1000 && value <= MAX_VALID_EPOCH_MS / 1000) {
      epochMs = value * 1000;
    }
    if (epochMs === undefined) return undefined;
    const iso = new Date(epochMs).toISOString();
    const ymd = parseDateStringToYmd(iso, siteTimezone);
    return ymd ? { ymd, rawValue: iso } : undefined;
  }
  return undefined;
}

function extractJsonPublicationDate(
  record: Record<string, unknown>,
  siteTimezone: string,
): { ymd: string; rawValue: string } | undefined {
  const lowerMap = new Map<string, [string, unknown]>();
  for (const [key, val] of Object.entries(record)) {
    if (val === null || val === undefined || REJECTED_DATE_KEY_RE.test(key)) continue;
    lowerMap.set(key.toLowerCase(), [key, val]);
  }

  for (const key of EXPLICIT_PUB_DATE_KEYS) {
    const entry = lowerMap.get(key.toLowerCase());
    if (!entry) continue;
    const parsed = parseJsonDateValue(entry[1], siteTimezone);
    if (parsed) return parsed;
  }

  for (const [key, val] of Object.entries(record)) {
    if (REJECTED_DATE_KEY_RE.test(key)) continue;
    if (!/^(?:pub|publish|published|release|issue)[_-]?(?:at|date|time)$/i.test(key)) continue;
    const parsed = parseJsonDateValue(val, siteTimezone);
    if (parsed) return parsed;
  }

  const secondaryDates = new Map<string, { ymd: string; rawValue: string }>();
  for (const key of SECONDARY_DATE_KEYS) {
    const entry = lowerMap.get(key.toLowerCase());
    if (!entry) continue;
    const parsed = parseJsonDateValue(entry[1], siteTimezone);
    if (parsed) secondaryDates.set(parsed.ymd, parsed);
  }
  return secondaryDates.size === 1 ? secondaryDates.values().next().value : undefined;
}

function firstStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  const lower = new Map(Object.entries(record).map(([k, v]) => [k.toLowerCase(), v]));
  for (const key of keys) {
    const value = lower.get(key.toLowerCase());
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function extractRecordId(record: Record<string, unknown>): string | undefined {
  const lower = new Map(Object.entries(record).map(([k, v]) => [k.toLowerCase(), v]));
  for (const key of ID_KEYS) {
    const raw = record[key] ?? lower.get(key.toLowerCase());
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
      const str = String(raw);
      if (/^\d{3,}$/.test(str)) return str;
    } else if (typeof raw === 'string') {
      const str = raw.trim();
      if (/^\d{3,}$/.test(str) || /^(?=.*[a-z])[a-z0-9_-]{4,}$/i.test(str)) return str;
    }
  }
  return undefined;
}

function isStrongRecordId(id: string | undefined): id is string {
  return Boolean(id && (/^\d{4,}$/.test(id) || /^(?=.*[a-z])[a-z0-9_-]{5,}$/i.test(id)));
}

function urlMatchesRecordId(urlString: string, id: string): boolean {
  try {
    const parsed = new URL(urlString);
    for (const rawSeg of parsed.pathname.split('/')) {
      if (!rawSeg) continue;
      const seg = decodeURIComponent(rawSeg);
      if (seg === id || seg.replace(/\.(?:html?|jspa?|php|aspx)$/i, '') === id) return true;
    }
    for (const [k, v] of parsed.searchParams.entries()) {
      if (/^(?:id|tid|post_?id|article_?id|notice_?id|news_?id|content_?id|wbnewsid|slug)$/i.test(k) && v === id) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function extractDirectRecordUrl(
  record: Record<string, unknown>,
  finalUrl: string,
): string | undefined {
  const lower = new Map(Object.entries(record).map(([k, v]) => [k.toLowerCase(), v]));
  for (const urlKey of URL_KEYS) {
    const rawUrl = record[urlKey] ?? lower.get(urlKey.toLowerCase());
    if (typeof rawUrl !== 'string') continue;
    if (urlKey === '@id' && !/^(?:https?:\/\/|\/)/i.test(rawUrl.trim())) continue;
    const resolved = tryResolveScopedUrl(rawUrl, finalUrl);
    if (resolved && resolved !== finalUrl && !isAttachmentUrl(resolved) && !isLikelyChannelOnlyUrl(resolved)) {
      return resolved;
    }
  }
  return undefined;
}

interface SsrAnchorEntry {
  readonly url: string;
  readonly titles: readonly string[];
}

interface SsrAnchorIndex {
  readonly anchors: readonly SsrAnchorEntry[];
  readonly byTitle: ReadonlyMap<string, ReadonlySet<string>>;
}

function buildSsrAnchorIndex(body: string, finalUrl: string, siteTimezone: string): SsrAnchorIndex {
  const $ = load(body);
  $('script, style, noscript, nav, [role="navigation"], header, footer, aside, template, [hidden], [aria-hidden="true" i]').remove();
  const anchorsByUrl = new Map<string, Set<string>>();
  const byTitle = new Map<string, Set<string>>();

  for (const element of $('a[href]').toArray()) {
    const link = $(element);
    const url = tryResolveScopedUrl(link.attr('href'), finalUrl);
    if (!url || url === finalUrl || isAttachmentUrl(url) || isLikelyChannelOnlyUrl(url)) continue;

    const candidateTitles = new Set<string>();
    const titleAttr = cleanHtmlText(link.attr('title') ?? '');
    if (titleAttr.length >= 2) candidateTitles.add(titleAttr);

    const headingTitle = cleanHtmlText(link.find('h1, h2, h3, h4, h5, h6').first().html() ?? '');
    if (headingTitle.length >= 2) candidateTitles.add(headingTitle);

    const clone = link.clone();
    clone.find('time').remove();
    clone.find('span, p, em, i, div').filter((_, child) => {
      const node = $(child);
      return !node.children().length && parseStandaloneDate(cleanHtmlText(node.html() ?? ''), siteTimezone) !== null;
    }).remove();
    const cleanedBodyTitle = cleanHtmlText(clone.html() ?? '');
    if (cleanedBodyTitle.length >= 2) candidateTitles.add(cleanedBodyTitle);

    if (!anchorsByUrl.has(url)) anchorsByUrl.set(url, new Set<string>());
    const urlTitles = anchorsByUrl.get(url)!;
    for (const t of candidateTitles) {
      urlTitles.add(t);
      const set = byTitle.get(t) ?? new Set<string>();
      set.add(url);
      byTitle.set(t, set);
    }
  }

  return {
    anchors: [...anchorsByUrl.entries()].map(([url, titles]) => ({ url, titles: [...titles] })),
    byTitle,
  };
}

function resolveUrlFromSsrIndex(
  ssr: SsrAnchorIndex,
  title: string,
  recordId: string | undefined,
): string | undefined {
  const disambiguate = (candidates: Iterable<string>): string | undefined => {
    const list = [...candidates];
    if (list.length === 1) return list[0];
    if (list.length > 1 && recordId) {
      const byId = list.filter((u) => urlMatchesRecordId(u, recordId));
      if (byId.length === 1) return byId[0];
    }
    return undefined;
  };

  const exact = ssr.byTitle.get(title);
  if (exact) {
    const matched = disambiguate(exact);
    if (matched) return matched;
  }

  const prefixMatches = new Set<string>();
  for (const anchor of ssr.anchors) {
    for (const anchorTitle of anchor.titles) {
      if (!/(?:\.{3,}|…)\s*$/.test(anchorTitle)) continue;
      const prefix = anchorTitle.replace(/(?:\.{3,}|…)\s*$/, '').trim();
      if (prefix.length >= 8 && title.startsWith(prefix)) {
        prefixMatches.add(anchor.url);
      }
    }
  }
  const fromPrefix = disambiguate(prefixMatches);
  if (fromPrefix) return fromPrefix;

  if (isStrongRecordId(recordId)) {
    const idMatches = new Set<string>();
    for (const anchor of ssr.anchors) {
      if (urlMatchesRecordId(anchor.url, recordId)) idMatches.add(anchor.url);
    }
    if (idMatches.size === 1) return idMatches.values().next().value;
  }
  return undefined;
}

function extractNextPageUrl(parent: Record<string, unknown> | undefined, finalUrl: string): string | undefined {
  if (!parent) return undefined;
  const searchIn = [
    parent,
    isPlainRecord(parent.pagination) ? parent.pagination : undefined,
    isPlainRecord(parent.pageInfo) ? parent.pageInfo : undefined,
    isPlainRecord(parent.meta) ? parent.meta : undefined,
  ];
  for (const obj of searchIn) {
    if (!obj) continue;
    for (const key of NEXT_PAGE_KEYS) {
      const raw = obj[key];
      if (typeof raw !== 'string') continue;
      const resolved = tryResolveScopedUrl(raw, finalUrl);
      if (resolved && resolved !== finalUrl) return resolved;
    }
  }
  return undefined;
}

export function extractEmbeddedJsonList(input: {
  finalUrl: string;
  contentType: string;
  body: string;
  siteTimezone: string;
}): { isRawJson: boolean; items: ParsedListItem[]; nextPageUrl?: string } {
  const { isRawJson, roots } = collectJsonRoots(input.contentType, input.body);
  if (roots.length === 0) return { isRawJson, items: [] };

  const finalOrigin = new URL(input.finalUrl).origin;
  let cachedSsrIndex: SsrAnchorIndex | undefined;
  const getSsrIndex = (): SsrAnchorIndex => {
    cachedSsrIndex ??= buildSsrAnchorIndex(input.body, input.finalUrl, input.siteTimezone);
    return cachedSsrIndex;
  };
  let bestScore = -1;
  let bestItems: ParsedListItem[] = [];
  let bestNextPageUrl: string | undefined;

  const inspectArray = (
    arr: unknown[],
    keyName: string | undefined,
    parent: Record<string, unknown> | undefined,
    isJsonLd: boolean,
  ): void => {
    if (arr.length === 0 || (keyName && (CHROME_KEY_RE.test(keyName) || TAXONOMY_ARRAY_KEY_RE.test(keyName)))) return;
    const items = new Map<string, ParsedListItem>();
    let datedCount = 0;
    let sameOriginCount = 0;

    for (const rawEntry of arr) {
      if (!isPlainRecord(rawEntry)) continue;
      const entry: Record<string, unknown> = isPlainRecord(rawEntry.item) && (rawEntry['@type'] === 'ListItem' || rawEntry.position !== undefined)
        ? { ...rawEntry, ...rawEntry.item }
        : rawEntry;

      const rawTitle = firstStringField(entry, TITLE_KEYS);
      const title = rawTitle ? cleanHtmlText(rawTitle) : '';
      if (!title || title.length < 2) continue;

      let resolvedUrl = extractDirectRecordUrl(entry, input.finalUrl);
      if (!resolvedUrl && !isRawJson) {
        resolvedUrl = resolveUrlFromSsrIndex(getSsrIndex(), title, extractRecordId(entry));
      }
      if (!resolvedUrl) continue;

      const date = extractJsonPublicationDate(entry, input.siteTimezone);
      const isPinned = entry.isPinned === true || entry.pinned === true || entry.top === true || entry.isTop === true;
      const previous = items.get(resolvedUrl);
      if (previous && (previous.publishedAt || !date)) continue;

      if (!previous) {
        if (date) datedCount += 1;
        if (new URL(resolvedUrl).origin === finalOrigin) sameOriginCount += 1;
      }
      items.set(resolvedUrl, {
        title,
        url: resolvedUrl,
        publishedAt: date?.ymd ?? null,
        ...(date ? { publishedEvidence: 'embedded:json' } : {}),
        isPinned: isPinned || previous?.isPinned === true,
      });
    }

    const valid = [...items.values()];
    if (valid.length === 0) return;

    const positiveKey = Boolean(keyName && POSITIVE_LIST_KEY_RE.test(keyName));
    const jsonLdList = isJsonLd && keyName === 'itemListElement';
    const hasDetailShape = valid.some((item) => DETAIL_URL_SHAPE_RE.test(item.url));
    if (datedCount === 0 && !(positiveKey && sameOriginCount >= 1 && hasDetailShape) && !jsonLdList) return;

    const score = (positiveKey ? 100 : 0) + (jsonLdList ? 80 : 0) + datedCount * 20 + sameOriginCount * 2 + valid.length;
    if (score > bestScore) {
      bestScore = score;
      bestItems = valid;
      bestNextPageUrl = extractNextPageUrl(parent, input.finalUrl);
    }
  };

  for (const { isJsonLd, root } of roots) {
    const visited = new WeakSet<object>();
    let visits = 0;

    const walk = (node: unknown, depth: number, keyName?: string, parent?: Record<string, unknown>): void => {
      if (depth > MAX_TRAVERSAL_DEPTH || visits >= MAX_VISITED_NODES || !node || typeof node !== 'object') return;
      if (visited.has(node)) return;
      visited.add(node);
      visits += 1;

      if (keyName && CHROME_KEY_RE.test(keyName)) return;

      if (Array.isArray(node)) {
        inspectArray(node, keyName, parent, isJsonLd);
        for (const item of node) {
          if (item && typeof item === 'object') walk(item, depth + 1);
        }
        return;
      }

      const record = node as Record<string, unknown>;
      for (const [k, v] of Object.entries(record)) {
        if (v && typeof v === 'object') walk(v, depth + 1, k, record);
      }
    };

    walk(root, 0);
  }

  return {
    isRawJson,
    items: bestItems,
    ...(bestNextPageUrl ? { nextPageUrl: bestNextPageUrl } : {}),
  };
}

function formatEmbeddedBody(rawBody: string, finalUrl: string): { bodyText: string; attachmentUrls: string[] } {
  const $ = load(rawBody, {}, false);
  $('script, style, noscript, nav, aside, footer, form, [hidden], [aria-hidden="true"]').remove();
  const attachmentUrls = new Set<string>();
  for (const element of $('a[href]').toArray()) {
    const link = $(element);
    const href = link.attr('href');
    if (!href || href.trim().startsWith('#')) continue;
    try {
      const url = normalizeScopedHttpUrl(href, finalUrl);
      if (link.is('[download]') || url.searchParams.get('urltype') === 'news.DownloadAttachUrl' || isAttachmentUrl(url.href)) {
        attachmentUrls.add(url.href);
      }
    } catch {
      // Ignore malformed attachment URL.
    }
  }
  $('br').replaceWith('\n');
  $('p, div, li, h1, h2, h3, h4, tr, blockquote').after('\n');
  const bodyText = $.text().split('\n').map(cleanLine).filter(Boolean).join('\n');
  return { bodyText, attachmentUrls: [...attachmentUrls] };
}

export function extractEmbeddedJsonDetail(input: {
  finalUrl: string;
  contentType?: string;
  body: string;
  siteTimezone?: string;
}): (ParsedDetailPage & { isRawJson: boolean }) | undefined {
  const siteTimezone = input.siteTimezone ?? 'Asia/Shanghai';
  const { isRawJson, roots } = collectJsonRoots(input.contentType ?? '', input.body);
  if (roots.length === 0) return undefined;

  const targetUrl = new URL(input.finalUrl);
  const targetPathSearch = targetUrl.pathname + targetUrl.search;

  let bestScore = -1;
  let bestResult: ParsedDetailPage | undefined;

  const inspectRecord = (record: Record<string, unknown>): void => {
    const rawBody = firstStringField(record, BODY_KEYS);
    const formatted = rawBody ? formatEmbeddedBody(rawBody, input.finalUrl) : { bodyText: '', attachmentUrls: [] };
    const title = cleanLine(firstStringField(record, TITLE_KEYS) ?? '');
    const date = extractJsonPublicationDate(record, siteTimezone);

    let urlMatches = false;
    const lowerRecord = new Map(Object.entries(record).map(([k, v]) => [k.toLowerCase(), v]));
    for (const key of URL_KEYS) {
      const rawUrl = record[key] ?? lowerRecord.get(key.toLowerCase());
      if (typeof rawUrl !== 'string') continue;
      if (key === '@id' && !/^(?:https?:\/\/|\/)/i.test(rawUrl.trim())) continue;
      try {
        const resolved = normalizeScopedHttpUrl(rawUrl.trim(), input.finalUrl);
        if (resolved.hostname === targetUrl.hostname && (resolved.pathname + resolved.search) === targetPathSearch) {
          urlMatches = true;
          break;
        }
      } catch {
        // Ignore unparseable URL field.
      }
    }
    if (!urlMatches) {
      const recordId = extractRecordId(record);
      if (recordId && urlMatchesRecordId(input.finalUrl, recordId)) {
        urlMatches = true;
      }
    }

    const hasUsefulBody = formatted.bodyText.length >= 20 || (urlMatches && formatted.bodyText.length > 0);
    if (!hasUsefulBody && !(urlMatches && title && date)) return;

    const attachmentSet = new Set(formatted.attachmentUrls);
    for (const attKey of ATTACHMENT_FIELD_KEYS) {
      const list = record[attKey];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const rawHref = typeof entry === 'string'
          ? entry
          : isPlainRecord(entry)
            ? firstStringField(entry, ['url', 'href', 'fileUrl', 'downloadUrl', 'path'])
            : undefined;
        if (!rawHref) continue;
        try {
          attachmentSet.add(normalizeScopedHttpUrl(rawHref, input.finalUrl).href);
        } catch {
          // Ignore malformed attachment URL.
        }
      }
    }

    const score =
      (urlMatches ? 200 : 0) +
      (formatted.bodyText.length >= 20 ? 100 : 0) +
      (date ? 50 : 0) +
      (title ? 20 : 0) +
      Math.min(formatted.bodyText.length, 5000) / 50;
    if (score > bestScore) {
      bestScore = score;
      bestResult = {
        title,
        bodyText: formatted.bodyText,
        attachmentUrls: [...attachmentSet],
        dateEvidence: date ? [{ source: 'detail:embedded_json', value: date.rawValue }] : [],
      };
    }
  };

  for (const { root } of roots) {
    const visited = new WeakSet<object>();
    let visits = 0;

    const walk = (node: unknown, depth: number, keyName?: string): void => {
      if (depth > MAX_TRAVERSAL_DEPTH || visits >= MAX_VISITED_NODES || !node || typeof node !== 'object') return;
      if (visited.has(node)) return;
      visited.add(node);
      visits += 1;

      if (keyName && CHROME_KEY_RE.test(keyName)) return;

      if (Array.isArray(node)) {
        for (const item of node) {
          if (item && typeof item === 'object') walk(item, depth + 1);
        }
        return;
      }

      const record = node as Record<string, unknown>;
      inspectRecord(record);
      for (const [k, v] of Object.entries(record)) {
        if (v && typeof v === 'object') walk(v, depth + 1, k);
      }
    };

    walk(root, 0);
  }

  return bestResult ? { ...bestResult, isRawJson } : { isRawJson, title: '', bodyText: '', attachmentUrls: [], dateEvidence: [] };
}
