import type { FetchResult } from '../../acquire/fetcher.ts';
import type { DiscoveredDetailLink, DiscoveredLinks, ScheduledTask } from '../../acquire/scheduler.ts';
import type { ListPageHandlerOptions, ParsedListPage, ParseListPageInput } from './types.ts';

const pageSectionKeys = new WeakMap<ParsedListPage, ReadonlyMap<string, string>>();

export function registerPageSections(parsed: ParsedListPage, sectionKeyByUrl: ReadonlyMap<string, string>): void {
  pageSectionKeys.set(parsed, sectionKeyByUrl);
}

function buildWindowMonthDays(startYmd: string, endYmd: string): Set<string> | undefined {
  const startMs = Date.parse(startYmd + 'T00:00:00Z');
  const endMs = Date.parse(endYmd + 'T00:00:00Z');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) return undefined;
  const days = new Set<string>();
  for (let cur = startMs, steps = 0; cur <= endMs && steps < 31; cur += 86_400_000, steps += 1) {
    days.add(new Date(cur).toISOString().slice(5, 10));
  }
  return days;
}

export function toDiscoveredLinks(
  task: ScheduledTask,
  parsed: ParsedListPage,
  options: {
    windowStart?: string;
    windowEnd?: string;
    allowExternalDetails?: boolean;
    channelWindowStarts?: ReadonlyMap<string, string>;
    earlyStopThreshold?: number;
    maxUndatedDetailsPerChannel?: number;
    channelStateMap?: Map<string, { consecutiveOldNonPinned: number; undatedChecked: number }>;
  } = {},
): DiscoveredLinks {
  const effectiveWindowStart = options.channelWindowStarts?.get(task.channelUrl) ?? options.windowStart;
  const allowedMonthDays = effectiveWindowStart && options.windowEnd
    ? buildWindowMonthDays(effectiveWindowStart, options.windowEnd)
    : undefined;
  const pageOrigin = new URL(parsed.finalUrl).origin;
  const earlyStopThreshold = options.earlyStopThreshold ?? 5;
  const stateMap = options.channelStateMap;
  let channelState = stateMap?.get(task.channelUrl);
  if (!channelState) {
    channelState = { consecutiveOldNonPinned: 0, undatedChecked: 0 };
    stateMap?.set(task.channelUrl, channelState);
  }

  const sectionMap = pageSectionKeys.get(parsed);
  const undatedBuckets = new Map<string, { slotIndex: number; link: DiscoveredDetailLink }[]>();
  const orderedSlots: ({ kind: 'dated'; link: DiscoveredDetailLink } | { kind: 'undated_slot' })[] = [];

  for (const item of parsed.items) {
    if (options.allowExternalDetails === false && new URL(item.url).origin !== pageOrigin) {
      continue;
    }
    if (effectiveWindowStart) {
      if (item.publishedAt !== null) {
        if (item.publishedAt < effectiveWindowStart) {
          // Out-of-window pinned item never triggers early stop; non-pinned increments counter.
          if (!item.isPinned) {
            channelState.consecutiveOldNonPinned += 1;
          }
          continue;
        }
        channelState.consecutiveOldNonPinned = 0;
        orderedSlots.push({
          kind: 'dated',
          link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
        });
        continue;
      }
      if (item.listMonthDay && allowedMonthDays) {
        if (!allowedMonthDays.has(item.listMonthDay)) {
          continue;
        }
        if (!item.isPinned) channelState.consecutiveOldNonPinned = 0;
        orderedSlots.push({
          kind: 'dated',
          link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
        });
        continue;
      }
      if (!item.isPinned) channelState.consecutiveOldNonPinned = 0;
      const fallbackSeg = new URL(item.url).pathname.split('/').filter(Boolean)[0] ?? '/';
      const secKey = sectionMap?.get(item.url) ?? fallbackSeg;
      const bucket = undatedBuckets.get(secKey) ?? [];
      bucket.push({
        slotIndex: orderedSlots.length,
        link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
      });
      undatedBuckets.set(secKey, bucket);
      orderedSlots.push({ kind: 'undated_slot' });
      continue;
    }

    orderedSlots.push({
      kind: 'dated',
      link: { url: item.url, title: item.title, sourceChannelUrl: task.channelUrl },
    });
  }

  const defaultUndatedLimit = task.kind === 'entry' && undatedBuckets.size >= 3
    ? Math.min(30, Math.max(15, undatedBuckets.size * 5))
    : 15;
  const maxUndatedDetails = options.maxUndatedDetailsPerChannel ?? defaultUndatedLimit;

  const selectedUndated: DiscoveredDetailLink[] = [];
  if (undatedBuckets.size > 0) {
    const queues = [...undatedBuckets.values()];
    for (let depth = 0; channelState.undatedChecked < maxUndatedDetails; depth += 1) {
      let advanced = false;
      for (const queue of queues) {
        const entry = queue[depth];
        if (!entry) continue;
        advanced = true;
        if (channelState.undatedChecked >= maxUndatedDetails) break;
        channelState.undatedChecked += 1;
        selectedUndated.push(entry.link);
      }
      if (!advanced) break;
    }
  }

  let undatedCursor = 0;
  const detailLinks: DiscoveredDetailLink[] = [];
  for (const slot of orderedSlots) {
    if (slot.kind === 'dated') {
      detailLinks.push(slot.link);
    } else if (undatedCursor < selectedUndated.length) {
      detailLinks.push(selectedUndated[undatedCursor++]!);
    }
  }

  return {
    ...(task.kind === 'entry' ? { navigationLinks: parsed.navigationLinks } : {}),
    ...(task.kind === 'entry' && parsed.rootHomeUrl ? { rootHomeUrl: parsed.rootHomeUrl } : {}),
    channelLinks: parsed.channelLinks,
    ...(channelState.consecutiveOldNonPinned < earlyStopThreshold && parsed.nextPageUrl
      ? { nextPageUrl: parsed.nextPageUrl } : {}),
    detailLinks,
  };
}

export function createListPageHandlerWithParser(
  defaultParse: (input: ParseListPageInput) => ParsedListPage,
  options: ListPageHandlerOptions = {},
) {
  const cache = options.cache ?? new Map<string, ParsedListPage>();
  const channelStateMap = new Map<string, { consecutiveOldNonPinned: number; undatedChecked: number }>();

  return async (task: ScheduledTask, result: FetchResult, signal?: AbortSignal): Promise<DiscoveredLinks> => {
    if (task.kind === 'detail' || task.kind === 'external_detail') {
      await options.onDetailFetched?.(task, result, signal);
      return {};
    }

    if (!result.allowDiscovery) {
      return {};
    }

    if (result.status === 'not_modified') {
      const cached = cache.get(result.finalUrl) ?? cache.get(task.url);
      if (!cached) return {};
      options.onListParsed?.(result.finalUrl, cached, task);
      return toDiscoveredLinks(task, cached, {
        windowStart: options.windowStart,
        windowEnd: options.windowEnd,
        allowExternalDetails: options.allowExternalDetails,
        channelWindowStarts: options.channelWindowStarts,
        earlyStopThreshold: options.earlyStopThreshold,
        maxUndatedDetailsPerChannel: options.maxUndatedDetailsPerChannel,
        channelStateMap,
      });
    }

    const input = {
      finalUrl: result.finalUrl,
      contentType: result.contentType,
      body: result.body,
      siteTimezone: options.siteTimezone,
    };
    const stage = task.kind === 'entry' ? 'discover' : 'list';
    const parsed = options.parse ? await options.parse(input, signal, stage) : defaultParse(input);
    cache.set(result.finalUrl, parsed);
    options.onListParsed?.(result.finalUrl, parsed, task);

    return toDiscoveredLinks(task, parsed, {
      windowStart: options.windowStart,
      windowEnd: options.windowEnd,
      allowExternalDetails: options.allowExternalDetails,
      channelWindowStarts: options.channelWindowStarts,
      earlyStopThreshold: options.earlyStopThreshold,
      maxUndatedDetailsPerChannel: options.maxUndatedDetailsPerChannel,
      channelStateMap,
    });
  };
}
