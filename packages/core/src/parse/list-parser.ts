import { load } from 'cheerio';
import { extractEmbeddedJsonList } from './embedded-json.ts';
import { cleanHtmlText, stripScriptsAndComments } from './html-text.ts';
import { discoverChannelsAndPagination } from './list/channel-discovery.ts';
import { detectEmptyPrimaryList, pruneListDom } from './list/dom-pruner.ts';
import { isXmlOrFeed, parseXmlFeedOrSitemap } from './list/feed-parser.ts';
import { mineListRecords } from './list/record-miner.ts';
import {
  createListPageHandlerWithParser,
  registerPageSections,
  toDiscoveredLinks,
} from './list/section-balancer.ts';
import type {
  ListPageHandlerOptions,
  ParsedListItem,
  ParsedListPage,
  ParseListPageInput,
} from './list/types.ts';

export { normalizeYmdDate, parseDateStringToYmd } from './date-verifier.ts';
export { cleanHtmlText, decodeHtmlEntities, getAttr, stripScriptsAndComments } from './html-text.ts';
export { toDiscoveredLinks } from './list/section-balancer.ts';
export type {
  ListPageHandlerOptions,
  ParsedListItem,
  ParsedListPage,
  ParseListPageInput,
} from './list/types.ts';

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
  const $ = load(cleaned);
  const pageOrigin = new URL(finalUrl).origin;

  const discovered = discoverChannelsAndPagination($, cleaned, finalUrl, pageOrigin);
  pruneListDom($, discovered.navigation, {
    finalUrl,
    pageOrigin,
    pageChannelContext: discovered.pageChannelContext,
    hasExplicitEmptyPrimaryList,
  });

  const mined = mineListRecords($, {
    finalUrl,
    pageOrigin,
    siteTimezone,
    nextPageUrl: discovered.nextPageUrl,
    hasJsonScript,
    hasExplicitEmptyPrimaryList,
    embedded,
    addChannelCandidate: discovered.addChannelCandidate,
  });

  const title = $('h1, h2, h3').first().html() ?? $('title').first().html();
  const channelLabel = title ? cleanHtmlText(title) : undefined;

  const parsedResult: ParsedListPage = {
    finalUrl,
    ...(channelLabel ? { channelLabel } : {}),
    ...(discovered.rootHomeUrl ? { rootHomeUrl: discovered.rootHomeUrl } : {}),
    navigationLinks: discovered.navigationLinks,
    channelLinks: [...discovered.channelMap.values()],
    ...(mined.nextPageUrl ? { nextPageUrl: mined.nextPageUrl } : {}),
    items: mined.items,
  };
  registerPageSections(parsedResult, mined.sectionKeyByUrl);
  return parsedResult;
}

export function createListPageHandler(options: ListPageHandlerOptions = {}) {
  return createListPageHandlerWithParser(parseListPage, options);
}
