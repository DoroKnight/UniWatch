import type { DiscoveredChannelLink } from '../../acquire/scheduler.ts';
import { cleanHtmlText, getAttr, isAttachmentUrl } from '../html-text.ts';
import {
  DETAIL_URL_RE,
  NOTICE_CHANNEL_KEYWORD_RE,
  PAGINATION_BLOCK_SELECTOR,
  STATIC_NON_NOTICE_LABEL_RE,
  STATIC_NON_NOTICE_PATH_RE,
  STRONG_NOTICE_CHANNEL_RE,
  tryResolveUrl,
  type CheerioDoc,
  type CheerioSelection,
} from './types.ts';

export interface DiscoveredListNavigation {
  readonly navigation: CheerioSelection;
  readonly navigationLinks: string[];
  readonly channelMap: Map<string, DiscoveredChannelLink>;
  readonly addChannelCandidate: (rawHref: string | undefined, label: string | undefined, priority: number) => void;
  readonly rootHomeUrl?: string;
  readonly nextPageUrl?: string;
  readonly pageChannelContext: string;
}

export function discoverChannelsAndPagination(
  $: CheerioDoc,
  cleaned: string,
  finalUrl: string,
  pageOrigin: string,
): DiscoveredListNavigation {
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

  return {
    navigation,
    navigationLinks,
    channelMap,
    addChannelCandidate,
    ...(rootHomeUrl ? { rootHomeUrl } : {}),
    ...(nextPageUrl ? { nextPageUrl } : {}),
    pageChannelContext,
  };
}
