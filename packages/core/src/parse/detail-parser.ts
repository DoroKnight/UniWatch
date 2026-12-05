import { load } from 'cheerio';
import { isWeChatArticleUrl } from '../acquire/verification-page.ts';
import { normalizeScopedHttpUrl } from '../scope/site-scope.ts';
import {
  labelledPublicationValue, parseDateStringToYmd, parseStandaloneDate, type PublicationDateEvidence,
} from './date-verifier.ts';
import { extractEmbeddedJsonDetail, isJsonContentType } from './embedded-json.ts';

export interface ParsedDetailPage {
  readonly title: string;
  readonly bodyText: string;
  readonly attachmentUrls: readonly string[];
  readonly dateEvidence: readonly PublicationDateEvidence[];
  readonly eventDates?: readonly string[];
}

const bodySelectors = [
  '[itemprop="articleBody"]', '.wp_articlecontent', '#vsb_content', '.v_news_content',
  '.Article_content', '.article-content', '.newscontent', '.aContent',
  '.news-content', '.news_content', '.article_content', '.detail-content', '.detail_content',
  '.entry-content', '.post-content', 'article', 'main',
];
const fallbackBodySelectors = ['.content', '#content'];
const titleSelectors = [
  '#ivs_title', '#shareTitle', '.Article-title', '.arti_title', '.arti-title', '.article-title',
  '.aTitle', '.pageHead', '.articleTit', '.content_title', 'h1', 'h2',
  '.content-title h1', '.content-title h2', '.content-title h3', '.content-title',
];
const metadataSelector = '.Article-time, .arti_metas, .arti_metas2, [class*="arti_meta"], .arti-metas, [class*="arti-meta"], .arti_update, .arti-update, .article-meta, .publish-date, .pub-date, .pub_date, #pub_date, #pubdate, #publish_date, .p_date, .pageInfo, .articleDesc, .content_time, .content-time, .entry-meta, .time, .date';
const nonContent = 'script, style, noscript, template, nav, aside, footer, form, [hidden], [aria-hidden="true"]';
const attachmentPath = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|odt|ods)$/i;
const articleTypes = new Set(['Article', 'NewsArticle', 'BlogPosting', 'Report', 'ScholarlyArticle']);
const NON_PUBLICATION_DETAIL_RE = /(?:(?:更新|修改|截止|活动|报名|开始|结束|会议|考试|讲座|宣讲)\s*(?:时间|日期)|(?:最后|最近)?(?:更新|修改)\s*(?:于|[：:|｜])|报名截止|截止(?:至|于|[：:|｜]))/;
const EVENT_SCHEDULE_DATE_RE = /(?:宣讲|讲座|活动|会议|报告|考试|比赛|举办|开讲)\s*(?:时间|日期)\s*[：:]\s*([^\n\r]{4,40})/g;
const ARTICLE_BYLINE_CUE_RE = /(?:来源|作者|编辑|发布|供稿|阅读|浏览|点击|记者|审核|\{\{num\}\})/;
const META_CONTAINER_CLASS_RE = /(?:^|[-_\s])(?:time|date|meta|metas|page-item|pageInfo|articleDesc|article[-_]info|news[-_]info|meta[-_]info)(?:\d)*(?:$|[-_\s])/i;
const PROSE_EXCLUDE_ANCESTOR = 'header, nav, aside, footer, form, .nav, .header, .menu, .breadcrumb, .crumbs, .tit_nav, .math_time, .content_editor, .ny-left';
const EXCLUDED_CONTAINER_ROLES = 'script, style, noscript, template, nav, aside, footer, header, [hidden], [aria-hidden="true"], [role="contentinfo"], [role="navigation"], [role="banner"], [role="complementary"]';
const HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;
const STRONG_FOOTER_RE = /(?:copyright|©|all\s+rights\s+reserved|版权所有|ICP备|公网安备|技术支持[：:])/i;
const CONTACT_FOOTER_LINE_RE = /(?:联系我们|地址[：:]|邮编[：:]\s*\d{6}|(?:咨询|办公|联系)?电话[：:]|传真[：:]|(?:企业|学生|咨询|联系|微信推文)?邮箱[：:]|服务（面向)/i;

function cleanLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isChromeOrFooterToken(token: string): boolean {
  if (/^(?:has|with|no|show|hide)[-_]/i.test(token)) return false;
  return /(?:^|[-_])(?:footer|copyright|copy-?right|site-?info)(?:$|[-_\d])/i.test(token)
    || /^(?:[a-z]{1,6}[-_])?foot(?:[-_](?:wrap|wrapper|box|con|content|inner|bar|info|copy|\d+))?$/i.test(token)
    || /^(?:(?:site|page|top|sub|left|right|main|global|[a-z]{1,4})[-_])?(?:nav|navbar|nav-?bar|menu|breadcrumb|crumbs|sidebar|side-?bar|tit_nav)(?:[-_](?:wrap|wrapper|box|con|content|bar|list|inner|\d+))?$/i.test(token);
}

function hasExcludedElementMarker($: ReturnType<typeof load>, node: ReturnType<ReturnType<typeof load>>): boolean {
  if (node.is(EXCLUDED_CONTAINER_ROLES)) return true;
  if (node.is('form')) {
    const hasInteractiveInput = node.find('input:not([type="hidden" i]), textarea, select').length > 0;
    const wrapsArticleRegion = node.find('h1, h2, h3, #vsb_content, .v_news_content, .wp_articlecontent, .article-content, .Article_content').length > 0;
    if (hasInteractiveInput || !wrapsArticleRegion) return true;
  }
  if (HIDDEN_STYLE_RE.test(node.attr('style') ?? '')) return true;
  const tokens = `${node.attr('class') ?? ''} ${node.attr('id') ?? ''}`.trim().split(/\s+/);
  return tokens.some((token) => token.length > 0 && isChromeOrFooterToken(token));
}

function isExcludedBodyContainer($: ReturnType<typeof load>, element: Parameters<typeof $>[0]): boolean {
  let cur: ReturnType<typeof $> = $(element);
  while (cur.length && !cur.is('body, html')) {
    if (hasExcludedElementMarker($, cur)) return true;
    cur = cur.parent();
  }
  return false;
}

function stripExcludedDescendants($: ReturnType<typeof load>, clone: ReturnType<ReturnType<typeof load>>): void {
  clone.find(EXCLUDED_CONTAINER_ROLES).remove();
  for (const desc of clone.find('*').toArray()) {
    const node = $(desc);
    if (!node.length || !node.parent().length) continue;
    if (hasExcludedElementMarker($, node)) node.remove();
  }
}

function extractCandidateLines($: ReturnType<typeof load>, element: Parameters<typeof $>[0]): string {
  const clone = $(element).clone();
  stripExcludedDescendants($, clone);
  clone.find('br').replaceWith('\n');
  clone.find('p, div, li, h1, h2, h3, h4, tr, blockquote').after('\n');
  return clone.text().split('\n').map(cleanLine).filter(Boolean).join('\n');
}

function nonLinkTextLength($: ReturnType<typeof load>, element: Parameters<typeof $>[0]): number {
  const clone = $(element).clone();
  stripExcludedDescendants($, clone);
  const fullLen = cleanLine(clone.text()).length;
  const linkLen = clone.find('a').toArray().reduce((sum, a) => sum + cleanLine($(a).text()).length, 0);
  return Math.max(0, fullLen - linkLen);
}

function isFooterBoilerplateText(text: string): boolean {
  const lines = text.split('\n').map(cleanLine).filter(Boolean);
  const joined = lines.join(' ');
  if (!joined || joined.length > 500) return false;
  let hasStrongFooter = false;
  let contactLineCount = 0;
  const remainingLines: string[] = [];
  for (const line of lines) {
    const strongMatch = STRONG_FOOTER_RE.exec(line);
    const isContact = CONTACT_FOOTER_LINE_RE.test(line);
    if (strongMatch) hasStrongFooter = true;
    if (isContact) contactLineCount += 1;
    if (strongMatch) {
      const prefix = cleanLine(line.slice(0, strongMatch.index));
      if (prefix && !CONTACT_FOOTER_LINE_RE.test(prefix)) remainingLines.push(prefix);
    } else if (!isContact) {
      remainingLines.push(line);
    }
  }
  return (hasStrongFooter || contactLineCount >= 2) && cleanLine(remainingLines.join(' ')).length < 40;
}

function findDominantProseBlock($: ReturnType<typeof load>) {
  const scope = $('body').length ? $('body').find('div, section, td') : $('div, section, td');
  const proseStats = (element: Parameters<typeof $>[0]) => {
    const clone = $(element).clone();
    stripExcludedDescendants($, clone);
    const fullText = cleanLine(clone.text());
    const linkTextLen = clone.find('a').toArray().reduce((sum, a) => sum + cleanLine($(a).text()).length, 0);
    const pTextLen = clone.find('p').toArray().reduce((sum, p) => {
      const node = $(p);
      return node.closest(PROSE_EXCLUDE_ANCESTOR).length ? sum : sum + cleanLine(node.text()).length;
    }, 0);
    return {
      fullLen: fullText.length,
      nonLinkLen: Math.max(0, fullText.length - linkTextLen),
      linkDensity: fullText.length > 0 ? linkTextLen / fullText.length : 1,
      pTextLen,
    };
  };

  const candidates = scope.toArray().flatMap((element) => {
    const node = $(element);
    if (isExcludedBodyContainer($, element) || node.closest('.nav, .menu, .breadcrumb, .crumbs').length) return [];
    const stats = proseStats(element);
    if (stats.nonLinkLen < 60 || stats.linkDensity >= 0.4) return [];
    if (isFooterBoilerplateText(extractCandidateLines($, element))) return [];
    return [{ element, ...stats }];
  });
  if (candidates.length === 0) return undefined;

  const maxP = Math.max(...candidates.map((c) => c.pTextLen));
  const targetScore = maxP >= 40 ? maxP : Math.max(...candidates.map((c) => c.nonLinkLen));
  const eligible = candidates.filter((c) => (maxP >= 40 ? c.pTextLen : c.nonLinkLen) >= targetScore * 0.85);
  eligible.sort((left, right) => left.fullLen - right.fullLen);
  return eligible[0] ? $(eligible[0].element) : undefined;
}

function jsonLdDates(script: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(script);
  } catch {
    return [];
  }
  const records: unknown[] = Array.isArray(data) ? data : [data];
  return records.flatMap((record) => {
    if (!record || typeof record !== 'object') return [];
    const graph = (record as Record<string, unknown>)['@graph'];
    return Array.isArray(graph) ? [record, ...graph] : [record];
  }).flatMap((record) => {
    if (!record || typeof record !== 'object') return [];
    const fields = record as Record<string, unknown>;
    const types = Array.isArray(fields['@type']) ? fields['@type'] : [fields['@type']];
    const isArticle = types.some((type: unknown) =>
      typeof type === 'string' && articleTypes.has(type.replace(/^https?:\/\/schema\.org\//i, '')),
    );
    return (isArticle || fields['@type'] === undefined) && typeof fields.datePublished === 'string'
      ? [fields.datePublished]
      : [];
  });
}

function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripTagBlocksLinear(html: string, tagName: 'script' | 'style'): string {
  const lower = html.toLowerCase();
  const openPrefix = `<${tagName}`;
  const closePrefix = `</${tagName}`;
  const out: string[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const start = lower.indexOf(openPrefix, cursor);
    if (start === -1) {
      out.push(html.slice(cursor));
      break;
    }
    const nextChar = lower[start + openPrefix.length];
    if (nextChar !== undefined && !/[\s>/]/.test(nextChar)) {
      out.push(html.slice(cursor, start + openPrefix.length));
      cursor = start + openPrefix.length;
      continue;
    }
    out.push(html.slice(cursor, start));
    const openEnd = lower.indexOf('>', start + openPrefix.length);
    if (openEnd === -1) break;
    if (lower[openEnd - 1] === '/') {
      cursor = openEnd + 1;
      continue;
    }
    const closeStart = lower.indexOf(closePrefix, openEnd + 1);
    if (closeStart === -1) break;
    const closeEnd = lower.indexOf('>', closeStart + closePrefix.length);
    if (closeEnd === -1) break;
    cursor = closeEnd + 1;
  }

  return out.join('');
}

function parseWeChatDetailPage(input: {
  readonly finalUrl: string;
  readonly body: string;
  readonly siteTimezone?: string;
}): ParsedDetailPage {
  const dateEvidence: PublicationDateEvidence[] = [];
  const createTimeMatch = /(?:\bvar\s+create_time\b|\bct\b)\s*[:=]\s*["']?(\d{10})["']?/.exec(input.body);
  if (createTimeMatch) {
    const epoch = Number(createTimeMatch[1]);
    if (Number.isInteger(epoch) && epoch >= 1_262_304_000 && epoch <= 4_102_444_800) {
      dateEvidence.push({ source: 'detail:embedded_json', value: new Date(epoch * 1000).toISOString() });
    }
  }
  const msgTitleMatch = /\bvar\s+msg_title\s*=\s*["']([^"'\r\n]{1,300})["']/.exec(input.body);
  const scriptMsgTitle = msgTitleMatch ? cleanLine(decodeBasicHtmlEntities(msgTitleMatch[1])) : '';

  const strippedHtml = stripTagBlocksLinear(stripTagBlocksLinear(input.body, 'style'), 'script');
  const $ = load(strippedHtml);

  const pickHeading = (selector: string): string => {
    const el = $(selector).first();
    if (!el.length) return '';
    const cloned = el.clone();
    cloned.find('script, style, [hidden], [aria-hidden="true"]').remove();
    return cleanLine(cloned.text());
  };

  const title = pickHeading('#activity-name')
    || pickHeading('.rich_media_title')
    || cleanLine($('meta[property="og:title" i]').attr('content') ?? '')
    || scriptMsgTitle
    || cleanLine($('title').text());

  const publishTimeText = cleanLine($('#publish_time').first().text());
  if (publishTimeText && parseDateStringToYmd(publishTimeText, input.siteTimezone ?? 'Asia/Shanghai')) {
    dateEvidence.push({ source: 'detail:metadata', value: publishTimeText });
  }

  const root = $('#js_content').first().length ? $('#js_content').first() : $('.rich_media_content').first();
  const attachmentUrls = new Set<string>();
  let bodyText = '';

  if (root.length > 0) {
    const clone = root.clone();
    // WeChat sets `visibility: hidden; opacity: 0;` on `#js_content` until client JS runs.
    // Remove only the root wrapper's inline style while keeping hidden-child filtering below.
    clone.removeAttr('style');
    clone.find(`${nonContent}, #js_pc_qr_code, #js_like, #js_cmt_area, .qr_code_pc, .rich_media_tool, .reward_area, .like_area`).remove();
    stripExcludedDescendants($, clone);

    for (const element of clone.find('a[href]').toArray()) {
      const link = $(element);
      const href = link.attr('href');
      if (!href || href.trim().startsWith('#')) continue;
      try {
        const url = normalizeScopedHttpUrl(href, input.finalUrl);
        if (link.is('[download]') || attachmentPath.test(url.pathname) ||
          url.searchParams.get('urltype') === 'news.DownloadAttachUrl') {
          attachmentUrls.add(url.href);
        }
      } catch {
        // Ignore invalid or non-HTTP(S) links.
      }
    }

    clone.find('br').replaceWith('\n');
    clone.find('p, div, section, li, h1, h2, h3, h4, tr, blockquote').after('\n');
    bodyText = clone.text().split('\n').map(cleanLine).filter(Boolean).join('\n');
  }

  const eventDates = new Set<string>();
  for (const match of bodyText.matchAll(EVENT_SCHEDULE_DATE_RE)) {
    const parsedEventDate = parseDateStringToYmd(match[1], input.siteTimezone ?? 'Asia/Shanghai');
    if (parsedEventDate) eventDates.add(parsedEventDate);
  }

  return {
    title,
    bodyText,
    attachmentUrls: [...attachmentUrls],
    dateEvidence,
    ...(eventDates.size > 0 ? { eventDates: [...eventDates] } : {}),
  };
}

export function parseDetailPage(input: {
  readonly finalUrl: string;
  readonly body: string;
  readonly contentType?: string;
  readonly siteTimezone?: string;
}): ParsedDetailPage {
  // Parse the supplied bytes only. All network activity stays in the acquisition layer.
  const trimmedBody = input.body.trimStart();
  const explicitJsonMime = Boolean(input.contentType && isJsonContentType(input.contentType));
  if (explicitJsonMime || (!trimmedBody.startsWith('<') && (trimmedBody.startsWith('{') || trimmedBody.startsWith('[')))) {
    const rawDetail = extractEmbeddedJsonDetail(input);
    if (explicitJsonMime || (rawDetail?.isRawJson && (rawDetail.title || rawDetail.bodyText || rawDetail.dateEvidence.length > 0))) {
      return rawDetail
        ? {
            title: rawDetail.title,
            bodyText: rawDetail.bodyText,
            attachmentUrls: rawDetail.attachmentUrls,
            dateEvidence: rawDetail.dateEvidence,
          }
        : { title: '', bodyText: '', attachmentUrls: [], dateEvidence: [] };
    }
  }
  if (isWeChatArticleUrl(input.finalUrl)) {
    return parseWeChatDetailPage(input);
  }
  const hasEmbeddedJsonScript = /<script\b[^>]*\btype\s*=\s*["']application\/(?:ld\+)?json["']/i.test(input.body);
  const $ = load(input.body);
  const documentTitle = cleanLine($('title').text());
  const isLoginTitle = /^(?:统一身份认证|登录|sign\s*in|log\s*in)(?:$|\s*[-|：:])/i.test(documentTitle);
  if (isLoginTitle && $('form input[type="password" i]').length > 0) {
    return { title: '', bodyText: '', attachmentUrls: [], dateEvidence: [] };
  }
  const hasMeaningfulContent = (match: ReturnType<typeof $>) => {
    if (!match.length) return false;
    const text = cleanLine(extractCandidateLines($, match[0]));
    return text.length >= 20 || (match.find('p').length > 0 && text.length > 0);
  };
  const selectBestFallback = (root?: ReturnType<typeof $>) => {
    let bestMatch: ReturnType<typeof $> | undefined;
    let bestLen = -1;
    for (const selector of fallbackBodySelectors) {
      const matches = root ? root.find(selector) : $(selector);
      for (const el of matches.toArray()) {
        if (isExcludedBodyContainer($, el)) continue;
        const candidate = $(el);
        if (!hasMeaningfulContent(candidate)) continue;
        if (isFooterBoilerplateText(extractCandidateLines($, el))) continue;
        const score = nonLinkTextLength($, el);
        if (score > bestLen) {
          bestLen = score;
          bestMatch = candidate;
        }
      }
    }
    return bestMatch;
  };
  const directContent = bodySelectors.map((selector) => $(selector).first()).find((match) => match.length > 0);
  const innerContent = directContent && (directContent.is('article') || directContent.is('main'))
    ? selectBestFallback(directContent)
    : undefined;
  const fallbackContent = directContent ? undefined : selectBestFallback();
  const dominantProse = directContent ? undefined : findDominantProseBlock($);
  let resolvedFallback = fallbackContent;
  if (!directContent && dominantProse?.length) {
    if (!fallbackContent?.length) {
      resolvedFallback = dominantProse;
    } else {
      const fallbackLen = nonLinkTextLength($, fallbackContent[0]);
      const dominantLen = nonLinkTextLength($, dominantProse[0]);
      if (fallbackLen < 120 && dominantLen >= Math.max(240, fallbackLen * 2)) {
        resolvedFallback = dominantProse;
      }
    }
  }
  const content = innerContent ?? directContent ?? resolvedFallback;
  const frame = content?.closest('article, .Article, .article, .main_conR, .ot_main_r, form, main').first();
  const excludedDateRegion = 'nav, aside, footer, [role="complementary"], .col_menu, .ny-left, [hidden], [aria-hidden="true"]';
  const isSidebarOrChromeBranch = (node: ReturnType<typeof $>) => {
    if (hasExcludedElementMarker($, node)) return true;
    return node.find('ul, ol').toArray().some((list) => $(list).find('a[href]').length >= 2);
  };
  const hasVisibleTitle = (scope: ReturnType<typeof $>) => titleSelectors.some((selector) => {
    const match = scope.find(selector).toArray().find((el) => {
      const n = $(el);
      return !n.closest(excludedDateRegion).length && !isExcludedBodyContainer($, el) && cleanLine(n.text()).length > 0;
    });
    return Boolean(match);
  });
  const hasPrecedingMeta = (scope: ReturnType<typeof $>) => {
    for (let part = content; part?.length && part[0] !== scope[0]; part = part.parent()) {
      for (const prev of part.prevAll().toArray()) {
        const prevNode = $(prev);
        if (prevNode.closest(excludedDateRegion).length || isSidebarOrChromeBranch(prevNode)) continue;
        const nodes = [prev, ...prevNode.find(metadataSelector).toArray()];
        for (const candidate of nodes) {
          const candNode = $(candidate);
          if (candNode.closest(excludedDateRegion).length || isExcludedBodyContainer($, candidate)) continue;
          const text = cleanLine(candNode.text());
          if (!text || text.length > 240 || NON_PUBLICATION_DETAIL_RE.test(text)) continue;
          if (labelledPublicationValue(text) || parseStandaloneDate(text, 'UTC') ||
              (candNode.is(metadataSelector) && /\d{4}[-./年]\d{1,2}[-./月]\d{1,2}/.test(text))) {
            return true;
          }
        }
      }
    }
    return scope.find(metadataSelector).toArray().some((el) => {
      const candNode = $(el);
      return !candNode.closest(excludedDateRegion).length
        && !isExcludedBodyContainer($, el)
        && !candNode.closest('ul, ol').find('a[href]').length;
    });
  };
  let vicinity = frame?.length && (frame[0] !== content?.[0] || content.is('article, main') || content.find('h1, h2').length > 0)
    ? frame
    : content?.parent();
  if (content?.length && vicinity?.length && !vicinity.is('body, html')) {
    const initialHasTitle = hasVisibleTitle(vicinity);
    const initialHasMeta = hasPrecedingMeta(vicinity);
    if (!initialHasTitle || !initialHasMeta) {
      let bestScope = vicinity;
      let bestScore = (initialHasTitle ? 1 : 0) + (initialHasMeta ? 1 : 0);
      let cursor = vicinity;
      for (let depth = 1; depth <= 3; depth += 1) {
        const nextParent = cursor.parent();
        if (!nextParent.length || nextParent.is('body, html') || hasExcludedElementMarker($, nextParent)) break;
        if (nextParent.children('header').length > 0 && nextParent.children('footer').length > 0) break;
        const score = (hasVisibleTitle(nextParent) ? 1 : 0) + (hasPrecedingMeta(nextParent) ? 1 : 0);
        if (score > bestScore) {
          bestScore = score;
          bestScope = nextParent;
          if (bestScore === 2) break;
        }
        cursor = nextParent;
      }
      vicinity = bestScope;
    }
  }
  const dateEvidence: PublicationDateEvidence[] = [];

  for (const element of $('meta[property="article:published_time" i], meta[name="article:published_time" i], meta[itemprop="datePublished" i], meta[name="pubdate" i], meta[name="publishdate" i], meta[name="dc.date.issued" i], meta[name="dcterms.issued" i]').toArray()) {
    const value = $(element).attr('content')?.trim();
    if (value) dateEvidence.push({ source: 'detail:meta', value });
  }
  for (const script of $('script[type="application/ld+json" i]').toArray()) {
    for (const value of jsonLdDates($(script).text())) dateEvidence.push({ source: 'detail:jsonld', value });
  }

  const vicinityMeta = vicinity?.find(metadataSelector)
    .filter((_, node) => {
      const n = $(node);
      return !n.closest(excludedDateRegion).length
        && !isExcludedBodyContainer($, node)
        && n.closest('ul, ol').find('a[href]').length < 2;
    }).toArray() ?? [];
  const metadata = vicinityMeta.length > 0 ? vicinityMeta : $('#pub_date, #pubdate, #publish_date').toArray();
  const headerNodes = [];
  const footerNodes = [];
  for (let part = content; part?.length && vicinity?.length && part[0] !== vicinity[0]; part = part.parent()) {
    headerNodes.push(...part.prevAll().toArray().filter((el) => !isSidebarOrChromeBranch($(el))));
    footerNodes.push(...part.nextAll().toArray().filter((el) => !isSidebarOrChromeBranch($(el))));
  }
  if (content?.length && vicinity?.length && content[0] === vicinity[0]) {
    for (const element of content.find('p, div, span, time').toArray()) {
      const node = $(element);
      if (node.closest(excludedDateRegion).length) continue;
      const nodeText = cleanLine(node.text());
      if (node.is('p') && nodeText.length >= 80 && !ARTICLE_BYLINE_CUE_RE.test(nodeText) && !labelledPublicationValue(nodeText)) {
        break;
      }
      if (nodeText.length > 0 && nodeText.length <= 160) headerNodes.push(element);
    }
  }
  const headers = $(headerNodes);
  const labelElements = 'p, span, time, div, i, em, li, h3, h4, h5, h6';
  const headerFields = new Set(headers.filter(labelElements).add(headers.find(labelElements)).toArray());
  const footers = $(footerNodes);
  const footerFields = new Set(footers.filter(labelElements).add(footers.find(labelElements)).toArray());
  const collectContentIntro = () => {
    if (!content?.length) return [];
    const legacyIntro = content.find('p, i, time').slice(0, 8).toArray();
    const topLead: typeof legacyIntro = [];
    for (const el of content.find('p, span, i, em, time').toArray()) {
      const n = $(el);
      if (n.closest(excludedDateRegion).length) continue;
      const t = cleanLine(n.text());
      if (n.is('p') && t.length >= 80 && !ARTICLE_BYLINE_CUE_RE.test(t) && !labelledPublicationValue(t)) {
        break;
      }
      if (t.length > 0 && t.length <= 160) {
        topLead.push(el);
        if (topLead.length >= 16) break;
      }
    }
    return [...new Set([...legacyIntro, ...topLead])];
  };
  const contentIntro = collectContentIntro();
  for (const element of new Set([...metadata, ...headerFields, ...contentIntro, ...footerFields])) {
    const node = $(element);
    if (node.closest(excludedDateRegion).length) continue;
    if (node.is('li') && node.closest('ul, ol').find('a[href]').length >= 2) continue;
    // Read only visible metadata and retain an HTML line break as a field separator.
    const visible = node.find(excludedDateRegion + ', br').length ? node.clone() : node;
    if (visible !== node) {
      visible.find(excludedDateRegion).remove();
      visible.find('br').replaceWith(' ');
    }
    const text = cleanLine(visible.text());
    const isFooterOnly = footerFields.has(element) && !headerFields.has(element) && !contentIntro.includes(element);
    const articleByline = (headerFields.has(element) || footerFields.has(element))
      && /^(?:来源|作者|编辑|发布人|时间|日期|栏目|分类|类别|版块|板块|频道)\s*[：:|｜]/.test(text);
    const publicationField = articleByline
      ? /(?:^|[\s|｜])(?:发布时间|发布日期|发表时间|发表日期|添加时间|添加日期|录入时间|录入日期)\s*[：:|｜]?\s*(.+)/.exec(text)?.[1]
      : undefined;
    const bylineDate = publicationField &&
      /^\d{4}\s*[-./年]\s*\d{1,2}\s*[-./月]\s*\d{1,2}日?(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?(?![\dT])/i.exec(publicationField)?.[0];
    const bareTimeMatch = !isFooterOnly && headerFields.has(element) && text.length <= 60 && !NON_PUBLICATION_DETAIL_RE.test(text)
      ? /^(?:时间|日期)\s*[：:|｜]\s*(\d.+)$/i.exec(text)?.[1]
      : undefined;
    let bareTimeDate: string | undefined;
    if (bareTimeMatch) {
      const parentClone = node.parent().clone();
      parentClone.find(excludedDateRegion).remove();
      const parentText = cleanLine(parentClone.text());
      if (parentText.length <= 240 && ARTICLE_BYLINE_CUE_RE.test(parentText) && !NON_PUBLICATION_DETAIL_RE.test(parentText)) {
        bareTimeDate = bareTimeMatch;
      }
    }
    const explicitlyPublished = labelledPublicationValue(text) ?? bylineDate ?? bareTimeDate;
    if (explicitlyPublished && !NON_PUBLICATION_DETAIL_RE.test(text)) {
      dateEvidence.push({ source: 'detail:label', value: explicitlyPublished });
    } else if (!isFooterOnly && node.is(metadataSelector)) {
      const value = parseStandaloneDate(text, 'UTC');
      if (value) dateEvidence.push({ source: 'detail:metadata', value });
    } else if (!isFooterOnly && headerFields.has(element) && text.length > 0 && text.length <= 160 && !NON_PUBLICATION_DETAIL_RE.test(text)) {
      const nodeClasses = node.attr('class') ?? '';
      if (META_CONTAINER_CLASS_RE.test(nodeClasses) || ARTICLE_BYLINE_CUE_RE.test(text)) {
        const leafDates = new Set<string>();
        for (const leaf of visible.find('span, time, em, i').toArray()) {
          const leafNode = $(leaf);
          if (leafNode.children().length > 0) continue;
          const leafDate = parseStandaloneDate(cleanLine(leafNode.text()), 'UTC');
          if (leafDate) leafDates.add(leafDate);
        }
        if (leafDates.size === 1) {
          const [uniqueDate] = leafDates;
          if (uniqueDate) dateEvidence.push({ source: 'detail:metadata', value: uniqueDate });
        } else if (leafDates.size === 0 && ARTICLE_BYLINE_CUE_RE.test(text)) {
          const leadingBylineDate = /^(\d{4}\s*[-./年]\s*\d{1,2}\s*[-./月]\s*\d{1,2}\s*日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)\s+(?:来源|作者|编辑|发布人|点击|浏览|阅读)/.exec(text)?.[1];
          if (leadingBylineDate) {
            dateEvidence.push({ source: 'detail:metadata', value: leadingBylineDate });
          }
        }
      }
    }
  }

  const bylineHeadingPattern = /^(?:[\[【]?\s*(?:作者|来源|编辑|发布时间|发布日期|发表时间|发表日期|审核|责编)\s*[：:]|\d{4}\s*[-./年]\s*\d{1,2}\s*[-./月]\s*\d{1,2}\s*日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s+(?:来源|作者|编辑|发布人|点击|浏览|阅读))/;
  let title = '';
  for (const selector of titleSelectors) {
    const heading = vicinity?.find(selector).filter((_, el) => {
      if ($(el).closest(excludedDateRegion).length || isExcludedBodyContainer($, el)) return false;
      const candidate = $(el).clone();
      candidate.find(metadataSelector + ', time, small').remove();
      const text = cleanLine(candidate.text());
      return text.length > 0 && !bylineHeadingPattern.test(text);
    }).first().clone();
    heading?.find(metadataSelector + ', time, small').remove();
    title = cleanLine(heading?.text() ?? '');
    if (title) break;
  }
  const metaArticleTitle = cleanLine($('meta[name="ArticleTitle" i]').attr('content') ?? '');
  const ogTitle = cleanLine($('meta[property="og:title" i]').attr('content') ?? '');
  if (!title || (title === documentTitle && metaArticleTitle && metaArticleTitle !== documentTitle)) {
    title = metaArticleTitle || ogTitle || documentTitle;
  } else if (title === documentTitle && ogTitle && ogTitle !== documentTitle) {
    title = ogTitle;
  }

  const cleaned = content?.clone();
  cleaned?.find(nonContent).remove();
  const bodyLinks = cleaned?.find('a[href]').toArray() ?? [];
  const extraBodyNodes = content?.length
    ? content.nextAll('.corp-detail-text, .corp-detail-box, .job-detail, .position-list').toArray().filter((el) => {
        if (isExcludedBodyContainer($, el)) return false;
        const text = extractCandidateLines($, el);
        return text.length > 0 && !isFooterBoilerplateText(text);
      })
    : [];
  const extraLinks = extraBodyNodes.flatMap((el) =>
    $(el).find('a[href]').toArray().filter((a) => !isExcludedBodyContainer($, a)));
  const siblingAttachments = vicinity?.find('a[download], a[id^="attach"], a[href*="DownloadAttachUrl"], .attachments a[href]').toArray() ?? [];
  const attachmentUrls = new Set<string>();
  for (const element of [...bodyLinks, ...extraLinks, ...siblingAttachments]) {
    const link = $(element);
    const href = link.attr('href');
    if (!href || href.trim().startsWith('#')) continue;
    try {
      const url = normalizeScopedHttpUrl(href, input.finalUrl);
      if (link.is('[download]') || attachmentPath.test(url.pathname) ||
        url.searchParams.get('urltype') === 'news.DownloadAttachUrl') {
        attachmentUrls.add(url.href);
      }
    } catch {
      // Ignore invalid or non-HTTP(S) links.
    }
  }

  cleaned?.find('br').replaceWith('\n');
  cleaned?.find('p, div, li, h1, h2, h3, h4, tr, blockquote').after('\n');
  const extraBodyParts = extraBodyNodes.map((el) => extractCandidateLines($, el)).filter(Boolean);
  let bodyText = [
    (cleaned?.text() ?? '').split('\n').map(cleanLine).filter(Boolean).join('\n'),
    ...extraBodyParts,
  ].filter(Boolean).join('\n');
  if (hasEmbeddedJsonScript && (!bodyText || dateEvidence.length === 0 || !title || title === documentTitle)) {
    const embedded = extractEmbeddedJsonDetail(input);
    if (embedded) {
      if (!bodyText && embedded.bodyText) {
        bodyText = embedded.bodyText;
        if (embedded.title && (!title || title === documentTitle)) title = embedded.title;
      } else if (!title && embedded.title) {
        title = embedded.title;
      }
      for (const attUrl of embedded.attachmentUrls) attachmentUrls.add(attUrl);
      dateEvidence.push(...embedded.dateEvidence);
    }
  }
  const eventDates = new Set<string>();
  const rawEventRoot = $('body').length ? $('body') : $(':root');
  const eventScope = rawEventRoot.clone();
  eventScope.find('script, style, noscript, template, nav, header, footer, aside, [hidden], [aria-hidden="true"]').remove();
  eventScope.find('br').replaceWith('\n');
  eventScope.find('p, div, li, tr, h1, h2, h3, h4, h5, h6').after('\n');
  const eventScanText = eventScope.text();
  for (const match of eventScanText.matchAll(EVENT_SCHEDULE_DATE_RE)) {
    const parsedEventDate = parseDateStringToYmd(match[1], input.siteTimezone ?? 'Asia/Shanghai');
    if (parsedEventDate) eventDates.add(parsedEventDate);
  }
  return {
    title,
    bodyText,
    attachmentUrls: [...attachmentUrls],
    dateEvidence,
    ...(eventDates.size > 0 ? { eventDates: [...eventDates] } : {}),
  };
}
