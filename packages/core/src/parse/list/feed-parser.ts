import type { DiscoveredChannelLink } from '../../acquire/scheduler.ts';
import { parseDateStringToYmd } from '../date-verifier.ts';
import { cleanHtmlText, getAttr } from '../html-text.ts';
import { DETAIL_URL_RE, tryResolveUrl, type ParsedListItem, type ParsedListPage, type ParseListPageInput } from './types.ts';

export function isXmlOrFeed(contentType: string, body: string): boolean {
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

export function parseXmlFeedOrSitemap(input: ParseListPageInput): ParsedListPage {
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
