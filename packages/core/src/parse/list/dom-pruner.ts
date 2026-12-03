import { load } from 'cheerio';
import { cleanHtmlText, isAttachmentUrl, isLikelyChannelOnlyUrl } from '../html-text.ts';
import {
  PAGINATION_BLOCK_SELECTOR,
  tryResolveUrl,
  type CheerioDoc,
  type CheerioNode,
  type CheerioSelection,
} from './types.ts';

const AUXILIARY_WIDGET_HEADING_RE =
  /^(?:最新(?:动态|更新|新闻|消息|资讯|推荐|文章)|新闻最新|热[门点](?:新闻|推荐|关注|文章|排行|资讯|点击|阅读)|(?:相关|精彩|编辑|栏目)(?:新闻|推荐|阅读|文章)|推荐阅读|猜你喜欢|一周热[门点]|点击排行|视觉|视频(?:新闻)?|(?:(?:相关|友情|常用)链接|联系我们|UsefulLinks|ContactUs)+)$/i;
const SUBCHANNEL_MEDIA_WIDGET_RE = /^媒体[\u4e00-\u9fa5]{1,6}$/i;

const BOOTSTRAP_RESPONSIVE_SHOW_RE =
  /^d-(?:sm|md|lg|xl|xxl)-(?:inline|inline-block|block|grid|inline-grid|table|table-row|table-cell|flex|inline-flex)$/;
const TAILWIND_RESPONSIVE_SHOW_RE =
  /^(?:sm|md|lg|xl|2xl|min-\[[^\]]+\]|max-(?:sm|md|lg|xl|2xl|\[[^\]]+\])):!?(?:block|inline-block|inline|flex|inline-flex|table|inline-table|table-caption|table-cell|table-column|table-column-group|table-footer-group|table-header-group|table-row-group|table-row|flow-root|grid|inline-grid|contents|list-item)$/;
const BS3_RESPONSIVE_SHOW_RE = /^visible-(?:xs|sm|md|lg)(?:-(?:block|inline|inline-block))?$/;
const BULMA_RESPONSIVE_SHOW_RE =
  /^is-(?:block|flex|inline|inline-block|inline-flex)-(?:mobile|tablet|touch|desktop|widescreen|fullhd)(?:-only)?$/;

const TAB_PRIMARY_UTILITY_RE = /^(?:d-none|hidden|is-hidden|col-(?:xs|sm|md|lg|xl|xxl)-.*)$/i;
const TAB_STATE_RE =
  /^(?:active|current|selected|collected|recmmonded|recommended|clearfix|clear|wow|animated|first|last|odd|even|on|cur|display)$/i;

export function inlineDisplayNoneState(style: string | undefined): 'important' | 'normal' | null {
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

export function isUnconditionallyHiddenElement(classAttr: string | undefined, styleAttr: string | undefined): boolean {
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

export function isInactiveTabPanel($: CheerioDoc, node: CheerioSelection): boolean {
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

export function isHydrationTemplateContainer($: CheerioDoc, node: CheerioSelection): boolean {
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

export function detectEmptyPrimaryList(body: string): boolean {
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
  $: CheerioDoc,
  element: CheerioNode,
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

function hasCompactPagination($: CheerioDoc, root: CheerioSelection): boolean {
  if (root.find(PAGINATION_BLOCK_SELECTOR).length > 0) return true;
  return root.find('a[href]').toArray().some((a) => {
    const link = $(a);
    const cls = (link.attr('class') ?? '').toLowerCase();
    const rel = (link.attr('rel') ?? '').toLowerCase();
    const text = cleanHtmlText(link.text()).replace(/[>»\s]+/g, '');
    return rel === 'next' || /\bnext\b/.test(cls) || text === '下一页' || text === '下页' || /^next$/i.test(text);
  });
}

function isAuxWidgetHeading(heading: string, isHomePortalPage: boolean, hasExplicitEmptyPrimaryList: boolean): boolean {
  return AUXILIARY_WIDGET_HEADING_RE.test(heading)
    || ((!isHomePortalPage || hasExplicitEmptyPrimaryList) && SUBCHANNEL_MEDIA_WIDGET_RE.test(heading));
}

function scopeToPrimaryPaginatedColumn(
  $: CheerioDoc,
  finalUrl: string,
  pageOrigin: string,
  isHomePortalPage: boolean,
  hasExplicitEmptyPrimaryList: boolean,
): void {
  const paginationNodes = $(PAGINATION_BLOCK_SELECTOR).filter((_, el) => cleanHtmlText($(el).text()).length < 800).toArray();
  if (paginationNodes.length === 0) return;

  const columnCandidates: CheerioSelection[] = [];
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
          isAuxWidgetHeading(normalizeWidgetHeading($(h).text()), isHomePortalPage, hasExplicitEmptyPrimaryList));
      if (sibLooksAux || primaryLooksMainOrLeft) {
        sib.remove();
      }
    }
  }
}

export function removeAuxiliaryWidgets(
  $: CheerioDoc,
  pageChannelContext: string,
  hasExplicitEmptyPrimaryList: boolean,
  finalUrl: string,
  pageOrigin: string,
): void {
  const normalizedChannel = normalizeWidgetHeading(pageChannelContext);
  const isHomePortalPage = /^\/(?:index|main|default)?(?:\.(?:htm|html|jsp|php|aspx?))?$/i.test(new URL(finalUrl).pathname);
  const matchedContainers: CheerioSelection[] = [];
  const matchedPairs: CheerioSelection[] = [];

  for (const element of $('div, section').toArray()) {
    const box = $(element);
    if (box.is('body, html, main')) continue;
    const header = box.find('> h2, > h3, > h4, > .tt, > .tit, > .title, > div > h2, > div > h3, > div > h4, > div > .tit, > div > .title')
      .filter((_, el) => $(el).find('ul, ol, dl, table').length === 0)
      .first();
    if (!header.length) continue;
    const heading = normalizeWidgetHeading(header.text());
    if (!heading || heading.length > 24 || !isAuxWidgetHeading(heading, isHomePortalPage, hasExplicitEmptyPrimaryList)) continue;
    if (normalizedChannel && normalizedChannel.includes(heading)) continue;
    matchedContainers.push(box);
  }

  for (const element of $('.list-news-tt, div').toArray()) {
    const bar = $(element);
    if (bar.is('body, html, main') || bar.find('ul, ol, dl, table').length > 0) continue;
    const heading = normalizeWidgetHeading(bar.text());
    if (!heading || heading.length > 24 || !isAuxWidgetHeading(heading, isHomePortalPage, hasExplicitEmptyPrimaryList)) continue;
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

export function pruneListDom(
  $: CheerioDoc,
  navigation: CheerioSelection,
  options: {
    readonly finalUrl: string;
    readonly pageOrigin: string;
    readonly pageChannelContext: string;
    readonly hasExplicitEmptyPrimaryList: boolean;
  },
): void {
  const { finalUrl, pageOrigin, pageChannelContext, hasExplicitEmptyPrimaryList } = options;
  const isHomePortalPage = /^\/(?:index|main|default)?(?:\.(?:htm|html|jsp|php|aspx?))?$/i.test(new URL(finalUrl).pathname);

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
  scopeToPrimaryPaginatedColumn($, finalUrl, pageOrigin, isHomePortalPage, hasExplicitEmptyPrimaryList);
  $(PAGINATION_BLOCK_SELECTOR).remove();
  removeAuxiliaryWidgets($, pageChannelContext, hasExplicitEmptyPrimaryList, finalUrl, pageOrigin);
}
