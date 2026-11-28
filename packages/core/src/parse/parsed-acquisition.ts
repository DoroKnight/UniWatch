import {
  canonicalizeUrl, runAcquisitionSchedule, type AcquisitionScheduleOptions, type AcquisitionScheduleResult,
} from '../acquire/scheduler.ts';
import { FetchError } from '../acquire/fetcher.ts';
import { deriveSiteScope } from '../scope/site-scope.ts';
import {
  createPublicationWindow, parseDateStringToYmd, verifyPublicationDate,
  type PublicationDateEvidence, type PublicationWindow,
} from './date-verifier.ts';
import { parseDetailPage, type ParsedDetailPage } from './detail-parser.ts';
import {
  createListPageHandler, parseListPage, type ParsedListItem, type ParsedListPage, type ParseListPageInput,
} from './list-parser.ts';
import {
  createPageRenderBudget, detectPageRendering, hasUsableListing, readRenderedListing,
  requiresPageRendering, type PageRenderingOptions,
} from './page-renderer.ts';
import { createParseWorkerPool, ParseQueueFullError, type ParseWorkerPool } from './parse-worker-pool.ts';
import type { SiteParserRegistry } from './site-parser.ts';

export type ParseWorkerMode = 'worker' | 'inline';

export interface ParsedAcquisitionOptions extends Omit<AcquisitionScheduleOptions, 'onPage'>, PageRenderingOptions {
  readonly scanAnchorUtc: string;
  readonly siteTimezone: string;
  readonly channelWindowStarts?: ReadonlyMap<string, string>;
  readonly knownNotices?: ReadonlyMap<string, { publishedAt: string; publishedEvidence: string; title: string }>;
  readonly parsePool?: ParseWorkerPool;
  readonly parseWorkerMode?: ParseWorkerMode;
  readonly siteParsers?: SiteParserRegistry;
}

let defaultParsePool: ParseWorkerPool | undefined;
function getDefaultParsePool(): ParseWorkerPool | undefined {
  if (!import.meta.url.endsWith('.js')) return undefined;
  defaultParsePool ??= createParseWorkerPool();
  return defaultParsePool;
}

export interface VerifiedNotice {
  readonly originalUrl: string;
  readonly title: string;
  readonly publishedAt: string;
  readonly publishedEvidence: string;
  readonly sourceChannels: readonly string[];
  readonly bodyText: string;
  readonly attachmentUrls: readonly string[];
  readonly contentScope: 'full_body' | 'title_only';
  readonly accessLevel?: 'public' | 'authenticated';
}

export interface IncompleteRecheckRecord {
  readonly url: string;
  readonly reason: string;
  readonly httpStatus?: number;
}

export interface ParsedAcquisitionResult extends AcquisitionScheduleResult {
  readonly window: PublicationWindow;
  readonly notices: readonly VerifiedNotice[];
  readonly attemptedRecheckUrls: readonly string[];
  readonly incompleteRechecks: readonly IncompleteRecheckRecord[];
  readonly authRequired?: boolean;
  readonly authErrorUrls?: readonly string[];
}

interface NoticeCandidate {
  readonly listed: ParsedListItem[];
  readonly details: ParsedDetailPage[];
  readonly channels: Set<string>;
}

/** Acquires and verifies the notices in one frozen, site-local first-round window. */
export async function runParsedAcquisition(options: ParsedAcquisitionOptions): Promise<ParsedAcquisitionResult> {
  const { scanAnchorUtc, siteTimezone, channelWindowStarts, knownNotices,
    parsePool: customPool, parseWorkerMode, siteParsers, pageRenderer, maxRenderedPages, renderTimeoutMs, ...scheduleOptions } = options;
  const activePool = parseWorkerMode === 'inline'
    ? undefined
    : (customPool ?? getDefaultParsePool());
  const renderPage = createPageRenderBudget({ pageRenderer, maxRenderedPages, renderTimeoutMs });
  const parseWithBackpressure = async <T>(
    run: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    while (true) {
      try {
        return await run();
      } catch (error) {
        if (error instanceof ParseQueueFullError && activePool) {
          await activePool.waitForCapacity(signal);
          continue;
        }
        throw error;
      }
    }
  };
  const window = createPublicationWindow(scanAnchorUtc, siteTimezone);
  const listedByRequest = new Map<string, ParsedListItem[]>();
  const detailsByRequest = new Map<string, { finalUrl: string; detail: ParsedDetailPage }>();
  const authenticatedPageUrls = new Set<string>();
  const authenticatedCandidateUrls = new Set<string>();
  const attemptedRecheckUrls = new Set<string>();
  const incompleteRechecks: IncompleteRecheckRecord[] = [];
  const parseWithBuiltin = (input: ParseListPageInput, signal?: AbortSignal) => activePool
    ? parseWithBackpressure(() => activePool.parseList(input, signal), signal)
    : parseListPage(input);
  const parseListing = async (input: ParseListPageInput, signal: AbortSignal | undefined, stage: 'discover' | 'list') => {
    const parsed = siteParsers?.parse({ ...input, siteTimezone, stage });
    if (!parsed) return { page: await parseWithBuiltin(input, signal), fromPlugin: false };
    if (stage === 'discover' && !scheduleOptions.initialScope) {
      const builtin = await parseWithBuiltin(input, signal);
      const scope = deriveSiteScope(
        input.finalUrl,
        builtin.navigationLinks,
        builtin.items.map((item) => item.url),
      );
      // Preserve a narrower boundary inferred from the existing built-in navigation evidence.
      if (scope.kind === 'path_prefix') return {
        page: { ...parsed, navigationLinks: builtin.navigationLinks }, fromPlugin: true,
      };
    }
    return { page: parsed, fromPlugin: true };
  };
  const handlePage = createListPageHandler({
    siteTimezone,
    windowStart: window.start,
    windowEnd: window.end,
    allowExternalDetails: scheduleOptions.allowExternalDetails,
    channelWindowStarts,
    parse: async (input, signal, stage) => {
      const { page: parsed, fromPlugin } = await parseListing(input, signal, stage);
      const rendering = detectPageRendering(input.contentType, input.body);
      const keepStaticListing = !rendering
        || (fromPlugin && hasUsableListing(parsed, stage))
        || (rendering.kind === 'framework' && hasUsableListing(parsed, stage))
        || (rendering.kind === 'client_template' && parsed.items.length > 0);
      if (keepStaticListing) return parsed;

      const body = await renderPage({ url: input.finalUrl, stage, html: input.body }, signal);
      if (rendering.kind === 'async_listing') {
        let bestListing: ParsedListPage | undefined;
        let bestScore = -1;
        let emptyFallback: ParsedListPage | undefined;
        for (const targetId of rendering.ids?.length ? rendering.ids : [rendering.id]) {
          const region = readRenderedListing(body, targetId);
          if (!region) continue;
          const listing = await parseWithBuiltin({ ...input, body: region.body }, signal);
          if (listing.items.length > 0) {
            const datedCount = listing.items.filter((item) => item.publishedAt !== null).length;
            const score = datedCount * 100 + listing.items.length;
            if (score > bestScore) {
              bestScore = score;
              bestListing = { ...listing, channelLinks: parsed.channelLinks, navigationLinks: parsed.navigationLinks };
            }
          } else if (region.empty && !emptyFallback) {
            emptyFallback = { ...listing, channelLinks: parsed.channelLinks, navigationLinks: parsed.navigationLinks };
          }
        }
        if (bestListing) return bestListing;
        if (emptyFallback) return emptyFallback;
        throw new FetchError('requires_js_rendering', 'The rendered content target did not expose a usable listing.', { url: input.finalUrl });
      }
      const { page: rendered } = await parseListing({ ...input, body }, signal, stage);
      if (!hasUsableListing(rendered, stage)) {
        throw new FetchError('requires_js_rendering', 'The rendered page did not expose a usable listing.', { url: input.finalUrl });
      }
      if (stage === 'discover' && !scheduleOptions.initialScope &&
        deriveSiteScope(input.finalUrl, parsed.navigationLinks, rendered.items.map((item) => item.url)).kind === 'path_prefix') {
        return { ...rendered, navigationLinks: parsed.navigationLinks };
      }
      return rendered;
    },
    onListParsed: (url, parsed, task) => {
      const listAuthenticated = authenticatedPageUrls.has(url) || authenticatedPageUrls.has(task.url);
      for (const item of parsed.items) {
        const key = canonicalizeUrl(item.url, url)?.href;
        if (!key) continue;
        if (listAuthenticated) authenticatedCandidateUrls.add(key);
        const listed = listedByRequest.get(key) ?? [];
        listed.push(item);
        listedByRequest.set(key, listed);
      }
    },
    onDetailFetched: async (task, page, signal) => {
      const isKnownRecheck = knownNotices?.has(task.url) ?? false;
      if (isKnownRecheck) attemptedRecheckUrls.add(task.url);
      if (page.status !== 'ok') return;
      if (page.accessLevel === 'authenticated') {
        authenticatedCandidateUrls.add(task.url);
        const canonicalFinal = canonicalizeUrl(page.finalUrl, task.url)?.href;
        if (canonicalFinal) authenticatedCandidateUrls.add(canonicalFinal);
      }
      const input = { finalUrl: page.finalUrl, body: page.body, contentType: page.contentType, siteTimezone };
      const custom = siteParsers?.parse({ ...input, stage: 'detail', siteTimezone, contentType: page.contentType });
      const detail = custom ?? (activePool
        ? await parseWithBackpressure(() => activePool.parseDetail(input, signal), signal)
        : parseDetailPage(input));
      if (isKnownRecheck && !detail.bodyText) {
        incompleteRechecks.push({ url: task.url, reason: 'missing_body' });
      }
      // A framework or unhydrated client-template shell's title belongs to the site/template, not the notice.
      const unhydratedClientTemplate = !custom && detail.dateEvidence.length === 0 && (
        detectPageRendering(page.contentType, page.body)?.kind === 'client_template' ||
        /\{\{[^}]{1,80}\}\}/.test(detail.title)
      );
      const emptyShell = (!custom && !detail.bodyText && detail.dateEvidence.length === 0 &&
        requiresPageRendering(page.contentType, page.body)) || unhydratedClientTemplate;
      detailsByRequest.set(task.url, {
        finalUrl: page.finalUrl,
        detail: emptyShell
          ? { ...detail, title: '', ...(unhydratedClientTemplate ? { bodyText: '' } : {}) }
          : detail,
      });
    },
  });
  const schedule = await runAcquisitionSchedule({
    ...scheduleOptions,
    parseBackpressure: scheduleOptions.parseBackpressure ?? activePool,
    onPage: (task, result, signal) => {
      if (result.scopeKind !== 'in_scope' && task.kind !== 'detail' && task.kind !== 'external_detail') return;
      if (result.accessLevel === 'authenticated') {
        authenticatedPageUrls.add(task.url);
        authenticatedPageUrls.add(result.finalUrl);
      }
      return handlePage(task, result, signal);
    },
  });
  const authErrorUrls = [...new Set(
    schedule.coverage.failedTasks
      .filter((task) => task.reason === 'auth_required')
      .map((task) => task.url),
  )];
  const authRequired = authErrorUrls.length > 0;
  if (knownNotices?.size) {
    for (const failed of schedule.coverage.failedTasks) {
      if (!knownNotices.has(failed.url)) continue;
      attemptedRecheckUrls.add(failed.url);
      incompleteRechecks.push({
        url: failed.url,
        reason: failed.reason,
        ...(failed.httpStatus !== undefined ? { httpStatus: failed.httpStatus } : {}),
      });
    }
  }
  if (schedule.status !== 'acquired' && schedule.status !== 'partial_acquired') {
    return {
      ...schedule,
      window,
      notices: [],
      attemptedRecheckUrls: [...attemptedRecheckUrls].sort(),
      incompleteRechecks,
      ...(authRequired ? { authRequired, authErrorUrls } : {}),
    };
  }

  const missingOriginals = new Set(schedule.coverage.failedTasks
    .filter(({ kind, httpStatus }) => kind === 'detail' && (httpStatus === 404 || httpStatus === 410))
    .map(({ url }) => url));
  const candidates = new Map<string, NoticeCandidate>();
  for (const [requestUrl, sourceChannels] of schedule.detailSourceChannels) {
    const fetched = detailsByRequest.get(requestUrl);
    if (!fetched && missingOriginals.has(requestUrl)) continue;
    const originalUrl = fetched ? canonicalizeUrl(fetched.finalUrl, requestUrl)?.href ?? requestUrl : requestUrl;
    const candidate = candidates.get(originalUrl) ?? { listed: [], details: [], channels: new Set<string>() };
    candidate.listed.push(...listedByRequest.get(requestUrl) ?? []);
    if (fetched) candidate.details.push(fetched.detail);
    for (const channel of sourceChannels) candidate.channels.add(channel);
    candidates.set(originalUrl, candidate);
  }

  const notices: VerifiedNotice[] = [];
  for (const [originalUrl, { listed, details, channels }] of candidates) {
    const detailEvidence = details.flatMap((detail) => detail.dateEvidence);
    const detailEventDates = new Set(details.flatMap((detail) => detail.eventDates ?? []));
    const suppressEventOnlyListDates = details.length > 0 && detailEvidence.length === 0 && detailEventDates.size > 0;
    const evidence: PublicationDateEvidence[] = [...detailEvidence];
    for (const item of listed) {
      if (!item.publishedAt || !item.publishedEvidence) continue;
      if (suppressEventOnlyListDates) {
        const listDate = parseDateStringToYmd(item.publishedAt, siteTimezone);
        if (listDate && detailEventDates.has(listDate)) continue;
      }
      evidence.push({ source: item.publishedEvidence, value: item.publishedAt });
    }
    const known = knownNotices?.get(originalUrl);
    if (known && !details.some((detail) => detail.bodyText) && !listed.length) continue;
    const { publishedAt, publishedEvidence } = known ?? verifyPublicationDate(evidence, siteTimezone);
    let effectiveWindowStart = window.start;
    if (channelWindowStarts && channels.size > 0) {
      const starts = [...channels].map((ch) => channelWindowStarts.get(ch) ?? window.start);
      effectiveWindowStart = starts.reduce((min, cur) => (cur < min ? cur : min));
    }
    if (!publishedAt || !publishedEvidence || (!known && publishedAt < effectiveWindowStart) || publishedAt > window.end) continue;
    const listedTitle = listed.map((item) => item.title).filter(Boolean).sort()[0];
    const title = details.find((detail) => detail.title && (detail.bodyText || detail.dateEvidence.length))?.title ||
      listedTitle || details.find((detail) => detail.title)?.title || known?.title;
    if (!title) continue;
    const bodyText = details.find((detail) => detail.bodyText)?.bodyText ?? '';
    const isAuthenticated = authenticatedCandidateUrls.has(originalUrl) ||
      [...channels].some((channelUrl) => authenticatedPageUrls.has(channelUrl));
    notices.push({
      originalUrl, title, publishedAt, publishedEvidence, bodyText,
      attachmentUrls: [...new Set(details.flatMap((detail) => detail.attachmentUrls))],
      sourceChannels: [...channels].sort(),
      contentScope: bodyText ? 'full_body' : 'title_only',
      accessLevel: isAuthenticated ? 'authenticated' : 'public',
    });
  }

  notices.sort((left, right) => right.publishedAt.localeCompare(left.publishedAt) ||
    left.originalUrl.localeCompare(right.originalUrl));
  return {
    ...schedule,
    window,
    notices,
    attemptedRecheckUrls: [...attemptedRecheckUrls].sort(),
    incompleteRechecks,
    ...(authRequired ? { authRequired, authErrorUrls } : {}),
  };
}
