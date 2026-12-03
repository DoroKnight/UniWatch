import { load } from 'cheerio';
import { parseDateStringToYmd, parseStandaloneDate } from '../date-verifier.ts';
import type { extractEmbeddedJsonList } from '../embedded-json.ts';
import { cleanHtmlText, getAttr, isAttachmentUrl, isLikelyChannelOnlyUrl } from '../html-text.ts';
import { inlineDisplayNoneState } from './dom-pruner.ts';
import {
  extractItemDate,
  extractItemMonthDay,
  isPinnedItem,
  listAnchorTitle,
  NON_PUBLICATION_CONTEXT,
  withoutNonPublicationDates,
} from './list-date.ts';
import {
  DETAIL_URL_RE,
  GENERIC_LINK_LABEL_RE,
  tryResolveUrl,
  type CheerioDoc,
  type CheerioSelection,
  type DomElement,
  type LinkParent,
  type ParsedListItem,
} from './types.ts';

export interface MineListRecordsContext {
  readonly finalUrl: string;
  readonly pageOrigin: string;
  readonly siteTimezone: string;
  readonly nextPageUrl?: string;
  readonly hasJsonScript: boolean;
  readonly hasExplicitEmptyPrimaryList: boolean;
  readonly embedded: ReturnType<typeof extractEmbeddedJsonList>;
  readonly addChannelCandidate: (rawHref: string | undefined, label: string | undefined, priority: number) => void;
}

export function mineListRecords(
  $: CheerioDoc,
  context: MineListRecordsContext,
): {
  readonly items: readonly ParsedListItem[];
  readonly sectionKeyByUrl: Map<string, string>;
  readonly nextPageUrl?: string;
} {
  const {
    finalUrl,
    pageOrigin,
    siteTimezone,
    hasJsonScript,
    hasExplicitEmptyPrimaryList,
    embedded,
    addChannelCandidate,
  } = context;
  let nextPageUrl = context.nextPageUrl;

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

  const extractSingleCardLink = (row: CheerioSelection): { url: string; title: string; anchorHtmls: string[] } | undefined => {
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

  // Featured image+text headline cards sitting alongside a detail list (including nested img/txt divs).
  const featuredDivs = new Set<DomElement>();
  for (const element of $('div').toArray()) {
    const node = $(element);
    if (node.parents('li, dd, tr').length || node.find('ul, ol, dl, table').length ||
      node.parents('div').toArray().some((parentDiv) => featuredDivs.has(parentDiv))) continue;
    const parent = node.parent();
    const inListParent = parent.is('ul, ol') && parent.children('li').length >= 1;
    const hasDetailListSibling = !inListParent && node.siblings().toArray().some((sib) => {
      const detailUrls = new Set<string>();
      const sibNode = $(sib);
      const listAnchors = sibNode.is('ul, ol') ? sibNode.find('a[href]') : sibNode.find('ul a[href], ol a[href]');
      for (const a of listAnchors.toArray()) {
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

  return {
    items: [...items.values()],
    sectionKeyByUrl,
    ...(nextPageUrl ? { nextPageUrl } : {}),
  };
}
