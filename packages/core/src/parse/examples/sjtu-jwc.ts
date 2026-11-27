import { load } from 'cheerio';
import { normalizeHttpUrl } from '../../scope/site-scope.ts';
import { labelledPublicationValue, parseDateStringToYmd, parseStandaloneDate } from '../date-verifier.ts';
import { parseDetailPage, type ParsedDetailPage } from '../detail-parser.ts';
import type { ParsedListItem, ParsedListPage } from '../list-parser.ts';
import type { SiteParserPage, SiteParserPlugin } from '../site-parser.ts';

function resolveLink(href: string | undefined, finalUrl: string): string | undefined {
  const value = href?.trim();
  if (!value || value.startsWith('#')) return;
  try {
    return normalizeHttpUrl(value, finalUrl).href;
  } catch {
    return;
  }
}

function parseNoticeList(input: SiteParserPage): Omit<ParsedListPage, 'finalUrl'> | null {
  const $ = load(input.body);
  const listing = $('.ny_right_con .Newslist').first();
  const items: ParsedListItem[] = [];
  // Frozen SJTU listing cards use a day heading beside a year-month paragraph.
  for (const element of listing.find('ul > li').toArray()) {
    const row = $(element);
    const link = row.find('.wz > a').first();
    const title = link.find('h2').text().trim();
    const url = resolveLink(link.attr('href'), input.finalUrl);
    if (!title || !url) continue;
    const yearMonth = row.find('.sj > p').text().trim();
    const day = row.find('.sj > h2').text().trim();
    const publishedAt = parseStandaloneDate(`${yearMonth}.${day}`, input.siteTimezone);
    items.push({ title, url, publishedAt, ...(publishedAt ? { publishedEvidence: 'list:date_block' } : {}), isPinned: false });
  }
  if (!items.length) return null;
  const channelLabel = $('.ny_right_top .nytit1').first().text().trim();
  const nextPageUrl = resolveLink(listing.find('.p_next > a').first().attr('href'), input.finalUrl);
  return {
    ...(channelLabel ? { channelLabel } : {}),
    ...(nextPageUrl ? { nextPageUrl } : {}),
    navigationLinks: [],
    channelLinks: [],
    items,
  };
}

function parseNoticeDetail(input: SiteParserPage): ParsedDetailPage | null {
  const $ = load(input.body);
  const content = $('.ny_right_con .content').first();
  const header = content.children('.content-title');
  const title = header.children('h3').first().text().trim();
  if (!title || !content.find('.content-con > #vsb_content > .v_news_content').length) return null;

  const detail = parseDetailPage(input);
  if (!detail.bodyText) return null;
  const releaseLabel = header.children('i').first().clone();
  releaseLabel.find('script').remove();
  const releaseValue = labelledPublicationValue(releaseLabel.text());
  const date = releaseValue && parseDateStringToYmd(releaseValue, input.siteTimezone);
  const attachmentUrls = new Set(detail.attachmentUrls);
  for (const anchor of content.closest('.ny_right_con').find('.Newslist2 a[href]').toArray()) {
    const url = resolveLink($(anchor).attr('href'), input.finalUrl);
    if (url) attachmentUrls.add(url);
  }
  return {
    title,
    bodyText: detail.bodyText,
    dateEvidence: date ? [...detail.dateEvidence, { source: 'detail:label', value: date }] : detail.dateEvidence,
    attachmentUrls: [...attachmentUrls],
  };
}

export const sjtuJwcParser: SiteParserPlugin = {
  id: 'edu.cn.sjtu.jwc',
  scopes: [{ origin: 'https://jwc.sjtu.edu.cn' }],
  handles: ['discover', 'list', 'detail'],
  parse(input) {
    if (!/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(input.contentType)) return null;
    if (input.stage === 'detail') {
      const page = parseNoticeDetail(input);
      return page ? { stage: 'detail', page } : null;
    }
    const page = parseNoticeList(input);
    return page ? { stage: input.stage, page } : null;
  },
};
