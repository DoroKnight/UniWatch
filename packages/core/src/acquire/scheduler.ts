import {
  classifySiteLink,
  deriveSiteScope,
  normalizeHttpUrl,
  normalizeScopedHttpUrl,
  type SiteScope,
} from '../scope/site-scope.ts';
import {
  FetchError,
  type ExternalDetailAuthorization,
  type FetchPurpose,
  type FetchResult,
  type PageFetcher,
} from './fetcher.ts';

export type ScheduledTaskKind =
  | 'entry'
  | 'channel'
  | 'pagination'
  | 'detail'
  | 'external_detail';

export type BudgetReason =
  | 'max_list_pages'
  | 'max_detail_pages'
  | 'max_pagination_depth'
  | 'max_scan_duration';

export interface ScheduledTask {
  readonly kind: ScheduledTaskKind;
  readonly url: string;
  readonly host: string;
  readonly label?: string;
  readonly priority: number;
  readonly channelUrl: string;
  readonly paginationDepth: number;
  readonly optionalRootDiscovery?: boolean;
}

export interface DiscoveredChannelLink {
  readonly url: string;
  readonly label?: string;
  readonly priority?: number;
}

export interface DiscoveredDetailLink {
  readonly url: string;
  readonly title?: string;
  readonly sourceChannelUrl?: string;
}

export interface DiscoveredLinks {
  readonly navigationLinks?: readonly string[];
  readonly rootHomeUrl?: string;
  readonly channelLinks?: readonly DiscoveredChannelLink[];
  readonly nextPageUrl?: string;
  readonly detailLinks?: readonly DiscoveredDetailLink[];
}

export interface AcquisitionBudget {
  readonly maxListPages?: number;
  readonly maxDetailPages?: number;
  readonly maxPaginationDepthPerChannel?: number;
  readonly maxScanDurationMs?: number;
}

export interface HostRateLimit {
  readonly maxConcurrencyPerHost?: number;
  readonly minIntervalMsPerHost?: number;
}

export interface HostRateLimiter {
  tryAcquire(
    host: string,
    nowMs: number,
    limit: { readonly maxConcurrencyPerHost: number; readonly minIntervalMsPerHost: number },
  ): 'acquired' | 'busy' | number;
  release(host: string): void;
  onRelease(listener: () => void): () => void;
}

export interface ParseBackpressureSource {
  hasCapacity(): boolean;
  onCapacityAvailable(listener: () => void): () => void;
}

export function createHostRateLimiter(): HostRateLimiter {
  const states = new Map<string, { inFlight: number; nextAllowedAt: number }>();
  const listeners = new Set<() => void>();

  const getState = (host: string) => {
    let state = states.get(host);
    if (!state) {
      state = { inFlight: 0, nextAllowedAt: 0 };
      states.set(host, state);
    }
    return state;
  };

  return {
    tryAcquire(host, nowMs, limit) {
      const state = getState(host);
      if (state.inFlight >= limit.maxConcurrencyPerHost) return 'busy';
      if (nowMs < state.nextAllowedAt) return state.nextAllowedAt;
      state.inFlight += 1;
      state.nextAllowedAt = nowMs + limit.minIntervalMsPerHost;
      return 'acquired';
    },
    release(host) {
      const state = states.get(host);
      if (state && state.inFlight > 0) state.inFlight -= 1;
      for (const listener of [...listeners]) listener();
    },
    onRelease(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export interface FailedTaskRecord {
  readonly url: string;
  readonly kind: ScheduledTaskKind;
  readonly label?: string;
  readonly reason: string;
  readonly httpStatus?: number;
}

export interface SkippedTaskRecord {
  readonly url: string;
  readonly kind: ScheduledTaskKind;
  readonly label?: string;
  readonly reason: BudgetReason;
}

export interface AcquisitionCoverage {
  readonly checkedListPages: number;
  readonly checkedDetailPages: number;
  readonly failedChannels: readonly FailedTaskRecord[];
  readonly failedTasks: readonly FailedTaskRecord[];
  readonly skippedTasks: readonly SkippedTaskRecord[];
  readonly outOfScopeLinks: readonly string[];
  readonly outOfScopeLinkedSites: readonly string[];
  readonly truncatedByBudget: boolean;
  readonly budgetReasons: readonly BudgetReason[];
}

export type AcquisitionStatus =
  | 'acquired'
  | 'partial_acquired'
  | 'acquire_failed'
  | 'cancelled';

export interface AcquisitionScheduleOptions {
  readonly entryUrl: string;
  readonly fetcher: PageFetcher;
  readonly onPage: (task: ScheduledTask, result: FetchResult, signal?: AbortSignal) =>
    Promise<DiscoveredLinks | void> | DiscoveredLinks | void;
  readonly knownDetails?: readonly DiscoveredDetailLink[];
  readonly initialScope?: SiteScope;
  readonly budget?: AcquisitionBudget;
  readonly rateLimit?: HostRateLimit;
  readonly hostRateLimiter?: HostRateLimiter;
  readonly parseBackpressure?: ParseBackpressureSource;
  readonly allowExternalDetails?: boolean;
  readonly authorizeExternalTarget?: ExternalDetailAuthorization['authorizeTarget'];
  readonly requestTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}

export interface AcquisitionScheduleResult {
  readonly status: AcquisitionStatus;
  readonly scope: SiteScope;
  readonly coverage: AcquisitionCoverage;
  readonly detailSourceChannels: ReadonlyMap<string, readonly string[]>;
  readonly completedChannels?: readonly string[];
  readonly incompleteChannels?: ReadonlyMap<string, { readonly taskUrl: string; readonly reason: string }>;
}

const DEFAULT_MAX_LIST_PAGES = 25;
const DEFAULT_MAX_DETAIL_PAGES = 60;
const DEFAULT_MAX_PAGINATION_DEPTH = 5;
const DEFAULT_MAX_SCAN_DURATION_MS = 90_000;
const DEFAULT_MAX_CONCURRENCY_PER_HOST = 2;
const DEFAULT_MIN_INTERVAL_MS_PER_HOST = 500;

const TRACKING_PARAMS = new Set(['fbclid', 'gclid', 'mc_cid', 'mc_eid']);

export function canonicalizeUrl(raw: string, baseUrl: string): URL | undefined {
  let url: URL;
  try {
    url = normalizeScopedHttpUrl(raw, baseUrl);
  } catch {
    return undefined;
  }
  const toDelete: string[] = [];
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) {
    url.searchParams.delete(key);
  }
  return url;
}

function toFailureReason(error: unknown): { reason: string; httpStatus?: number } {
  if (error instanceof FetchError) {
    if (error.code === 'http_error' && error.httpStatus !== undefined) {
      return { reason: `http_${error.httpStatus}`, httpStatus: error.httpStatus };
    }
    return { reason: error.code, httpStatus: error.httpStatus };
  }
  return { reason: 'network_error' };
}

function purposeForTask(kind: ScheduledTaskKind): FetchPurpose {
  if (kind === 'entry') return 'discover';
  if (kind === 'channel' || kind === 'pagination') return 'list';
  return 'detail';
}

export async function runAcquisitionSchedule(
  options: AcquisitionScheduleOptions,
): Promise<AcquisitionScheduleResult> {
  const maxListPages = options.budget?.maxListPages ?? DEFAULT_MAX_LIST_PAGES;
  const maxDetailPages = options.budget?.maxDetailPages ?? DEFAULT_MAX_DETAIL_PAGES;
  const maxPaginationDepth = options.budget?.maxPaginationDepthPerChannel ?? DEFAULT_MAX_PAGINATION_DEPTH;
  const maxScanDurationMs = options.budget?.maxScanDurationMs ?? DEFAULT_MAX_SCAN_DURATION_MS;
  const maxConcurrencyPerHost = Math.max(1, options.rateLimit?.maxConcurrencyPerHost ?? DEFAULT_MAX_CONCURRENCY_PER_HOST);
  const minIntervalMsPerHost = Math.max(0, options.rateLimit?.minIntervalMsPerHost ?? DEFAULT_MIN_INTERVAL_MS_PER_HOST);
  const allowExternalDetails = options.allowExternalDetails ?? true;
  const nowMs = options.nowMs ?? (() => performance.now());

  let scope = options.initialScope ?? deriveSiteScope(options.entryUrl);
  const entryNormalized = normalizeHttpUrl(scope.entryUrl);

  const queues: Record<'channel' | 'pagination' | 'detail' | 'external_detail', ScheduledTask[]> = {
    channel: [],
    pagination: [],
    detail: [],
    external_detail: [],
  };
  const queueOrder = ['channel', 'pagination', 'detail', 'external_detail'] as const;

  const seenUrls = new Set<string>([entryNormalized.href]);
  const detailSourceChannels = new Map<string, string[]>();
  const limiter = options.hostRateLimiter ?? createHostRateLimiter();
  const limitConfig = { maxConcurrencyPerHost, minIntervalMsPerHost };

  const failedChannels: FailedTaskRecord[] = [];
  const failedTasks: FailedTaskRecord[] = [];
  const skippedTasks: SkippedTaskRecord[] = [];
  const outOfScopeLinks = new Set<string>();
  const outOfScopeLinkedSites = new Set<string>();
  const budgetReasons = new Set<BudgetReason>();
  const scannedChannels = new Set<string>();
  const incompleteChannels = new Map<string, { taskUrl: string; reason: string }>();

  let checkedListPages = 0;
  let checkedDetailPages = 0;
  let listPagesStarted = 0;
  let detailPagesStarted = 0;

  const scanController = new AbortController();
  let externalAborted = false;
  let durationExceeded = false;

  const onExternalAbort = () => {
    externalAborted = true;
    scanController.abort(options.signal?.reason);
  };
  if (options.signal?.aborted) {
    onExternalAbort();
  } else {
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const durationTimer = setTimeout(() => {
    durationExceeded = true;
    budgetReasons.add('max_scan_duration');
    scanController.abort(new DOMException('Scan duration exceeded', 'TimeoutError'));
  }, maxScanDurationMs);

  const acquireHostSlotAsync = async (host: string): Promise<boolean> => {
    while (!scanController.signal.aborted) {
      const res = limiter.tryAcquire(host, nowMs(), limitConfig);
      if (res === 'acquired') return true;
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let done = false;
        const cleanup = () => {
          if (done) return;
          done = true;
          if (timer !== undefined) clearTimeout(timer);
          unsub();
          scanController.signal.removeEventListener('abort', cleanup);
          resolve();
        };
        const unsub = limiter.onRelease(cleanup);
        scanController.signal.addEventListener('abort', cleanup, { once: true });
        if (typeof res === 'number') {
          timer = setTimeout(cleanup, Math.max(1, Math.ceil(res - nowMs())));
        }
      });
    }
    return false;
  };

  const recordDetailSource = (detailUrl: string, sourceChannelUrl: string) => {
    let sources = detailSourceChannels.get(detailUrl);
    if (!sources) {
      sources = [];
      detailSourceChannels.set(detailUrl, sources);
    }
    if (!sources.includes(sourceChannelUrl)) {
      sources.push(sourceChannelUrl);
    }
  };

  const recordSkipped = (task: ScheduledTask, reason: BudgetReason) => {
    budgetReasons.add(reason);
    skippedTasks.push({
      url: task.url,
      kind: task.kind,
      ...(task.label ? { label: task.label } : {}),
      reason,
    });
    if (task.kind === 'entry' || task.kind === 'channel' || task.kind === 'pagination') {
      if (!incompleteChannels.has(task.channelUrl)) incompleteChannels.set(task.channelUrl, { taskUrl: task.url, reason });
    }
  };

  const drainQueueWithReason = (
    queueName: keyof typeof queues,
    reason: BudgetReason,
  ) => {
    const queue = queues[queueName];
    while (queue.length > 0) {
      const task = queue.shift()!;
      recordSkipped(task, reason);
    }
  };

  const drainAllQueues = (reason: BudgetReason) => {
    for (const queueName of queueOrder) {
      drainQueueWithReason(queueName, reason);
    }
  };

  const enqueueChannel = (
    rawUrl: string,
    baseUrl: string,
    label?: string,
    priority = 0,
    optionalRootDiscovery = false,
  ) => {
    const canonical = canonicalizeUrl(rawUrl, baseUrl);
    if (!canonical) return;
    const classification = classifySiteLink(scope, canonical.href, 'navigation', baseUrl);
    if (classification !== 'in_scope') {
      outOfScopeLinks.add(canonical.href);
      if (canonical.hostname !== new URL(scope.origin).hostname) {
        outOfScopeLinkedSites.add(canonical.origin + '/');
      }
      return;
    }
    if (seenUrls.has(canonical.href)) return;
    seenUrls.add(canonical.href);

    const task: ScheduledTask = {
      kind: 'channel',
      url: canonical.href,
      host: canonical.host,
      label,
      priority,
      channelUrl: canonical.href,
      paginationDepth: 0,
      ...(optionalRootDiscovery ? { optionalRootDiscovery: true } : {}),
    };

    if (listPagesStarted >= maxListPages) {
      if (!optionalRootDiscovery) recordSkipped(task, 'max_list_pages');
      return;
    }

    const queue = queues.channel;
    let insertAt = queue.length;
    for (let i = 0; i < queue.length; i += 1) {
      if (priority > queue[i].priority) {
        insertAt = i;
        break;
      }
    }
    queue.splice(insertAt, 0, task);
  };

  const enqueuePagination = (rawUrl: string, parentTask: ScheduledTask, baseUrl: string) => {
    const canonical = canonicalizeUrl(rawUrl, baseUrl);
    if (!canonical) return;
    const classification = classifySiteLink(scope, canonical.href, 'navigation', baseUrl);
    if (classification !== 'in_scope') {
      outOfScopeLinks.add(canonical.href);
      return;
    }
    if (seenUrls.has(canonical.href)) return;
    seenUrls.add(canonical.href);

    const nextDepth = parentTask.kind === 'pagination' ? parentTask.paginationDepth + 1 : 1;
    const task: ScheduledTask = {
      kind: 'pagination',
      url: canonical.href,
      host: canonical.host,
      label: parentTask.label,
      priority: parentTask.priority,
      channelUrl: parentTask.channelUrl,
      paginationDepth: nextDepth,
    };

    if (nextDepth > maxPaginationDepth) {
      recordSkipped(task, 'max_pagination_depth');
      return;
    }
    if (listPagesStarted >= maxListPages) {
      recordSkipped(task, 'max_list_pages');
      return;
    }
    queues.pagination.push(task);
  };

  const enqueueDetail = (link: DiscoveredDetailLink, parentTask: ScheduledTask, baseUrl: string) => {
    const canonical = canonicalizeUrl(link.url, baseUrl);
    if (!canonical) return;
    const classification = classifySiteLink(scope, canonical.href, 'notice', baseUrl);
    if (classification === 'out_of_scope') {
      outOfScopeLinks.add(canonical.href);
      return;
    }
    if (classification === 'external_detail' && !allowExternalDetails) {
      outOfScopeLinks.add(canonical.href);
      return;
    }

    const sourceChannel = link.sourceChannelUrl ?? parentTask.channelUrl;
    recordDetailSource(canonical.href, sourceChannel);

    if (seenUrls.has(canonical.href)) return;
    seenUrls.add(canonical.href);

    const kind: ScheduledTaskKind = classification === 'external_detail' ? 'external_detail' : 'detail';
    const task: ScheduledTask = {
      kind,
      url: canonical.href,
      host: canonical.host,
      label: link.title,
      priority: 0,
      channelUrl: sourceChannel,
      paginationDepth: 0,
    };

    if (detailPagesStarted >= maxDetailPages) {
      recordSkipped(task, 'max_detail_pages');
      return;
    }
    queues[kind].push(task);
  };

  const enqueueDiscovered = (
    parentTask: ScheduledTask,
    page: FetchResult,
    discovered: DiscoveredLinks | void,
  ) => {
    if (!discovered) return;
    // D1 invariant: pages fetched via external detail never produce new discovery or detail tasks.
    if (!page.allowDiscovery || parentTask.kind === 'external_detail') {
      return;
    }

    if (parentTask.kind === 'entry' && scope.kind === 'same_origin' && discovered.rootHomeUrl) {
      enqueueChannel(discovered.rootHomeUrl, page.finalUrl, '网站首页', 22, true);
    }
    if (discovered.channelLinks) {
      for (const ch of discovered.channelLinks) {
        enqueueChannel(ch.url, page.finalUrl, ch.label, ch.priority ?? 0);
      }
    }
    if (discovered.nextPageUrl) {
      enqueuePagination(discovered.nextPageUrl, parentTask, page.finalUrl);
    }
    if (discovered.detailLinks) {
      for (const detail of discovered.detailLinks) {
        enqueueDetail(detail, parentTask, page.finalUrl);
      }
    }
  };

  const executeTask = async (task: ScheduledTask): Promise<boolean> => {
    const isListTask = task.kind === 'entry' || task.kind === 'channel' || task.kind === 'pagination';
    const externalDetail: ExternalDetailAuthorization | undefined =
      task.kind === 'external_detail' || (task.kind === 'detail' && allowExternalDetails)
        ? {
            allow: true,
            maxHops: 1,
            ...(options.authorizeExternalTarget
              ? { authorizeTarget: options.authorizeExternalTarget }
              : {}),
          }
        : undefined;

    try {
      const result = await options.fetcher.fetchPage({
        url: task.url,
        scope,
        purpose: purposeForTask(task.kind),
        externalDetail,
        timeoutMs: options.requestTimeoutMs,
        signal: scanController.signal,
      });

      seenUrls.add(result.finalUrl);
      if (isListTask) {
        checkedListPages += 1;
      } else {
        checkedDetailPages += 1;
      }

      const discovered = await options.onPage(task, result, scanController.signal);

      // Refine scope from entry navigation evidence before scheduling any discovery tasks.
      if (task.kind === 'entry' && !options.initialScope && discovered?.navigationLinks?.length) {
        scope = deriveSiteScope(
          result.finalUrl,
          discovered.navigationLinks,
          (discovered.detailLinks ?? []).map((item) => item.url),
        );
      }

      if (!scanController.signal.aborted) {
        enqueueDiscovered(task, result, discovered);
      }
      if (isListTask) scannedChannels.add(task.channelUrl);
      return true;
    } catch (error) {
      if (externalAborted) return false;
      if (durationExceeded) {
        recordSkipped(task, 'max_scan_duration');
        return false;
      }
      const { reason, httpStatus } = toFailureReason(error);
      if (
        task.optionalRootDiscovery === true &&
        (httpStatus === 404 || httpStatus === 410 || reason === 'network_error')
      ) {
        return false;
      }
      const record: FailedTaskRecord = {
        url: task.url,
        kind: task.kind,
        ...(task.label ? { label: task.label } : {}),
        reason,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
      failedTasks.push(record);
      if (isListTask) {
        failedChannels.push(record);
        incompleteChannels.set(task.channelUrl, { taskUrl: task.url, reason });
      }
      return false;
    }
  };

  const buildCoverage = (): AcquisitionCoverage => ({
    checkedListPages,
    checkedDetailPages,
    failedChannels,
    failedTasks,
    skippedTasks,
    outOfScopeLinks: [...outOfScopeLinks],
    outOfScopeLinkedSites: [...outOfScopeLinkedSites],
    truncatedByBudget: budgetReasons.size > 0,
    budgetReasons: [...budgetReasons],
  });

  try {
    if (externalAborted) {
      return {
        status: 'cancelled',
        scope,
        coverage: buildCoverage(),
        detailSourceChannels,
      };
    }

    // Step 1: Always fetch and inspect the entry page first before starting discovery.
    const entryTask: ScheduledTask = {
      kind: 'entry',
      url: entryNormalized.href,
      host: entryNormalized.host,
      priority: 0,
      channelUrl: entryNormalized.href,
      paginationDepth: 0,
    };
    const gotEntrySlot = await acquireHostSlotAsync(entryTask.host);
    if (externalAborted) {
      if (gotEntrySlot) limiter.release(entryTask.host);
      return {
        status: 'cancelled',
        scope,
        coverage: buildCoverage(),
        detailSourceChannels,
      };
    }
    if (!gotEntrySlot) {
      recordSkipped(entryTask, 'max_scan_duration');
      return {
        status: 'acquire_failed',
        scope,
        coverage: buildCoverage(),
        detailSourceChannels,
      };
    }
    listPagesStarted += 1;
    const entryOk = await executeTask(entryTask).finally(() => {
      limiter.release(entryTask.host);
    });

    if (externalAborted) {
      return {
        status: 'cancelled',
        scope,
        coverage: buildCoverage(),
        detailSourceChannels,
      };
    }

    if (!entryOk) {
      return {
        status: 'acquire_failed',
        scope,
        coverage: buildCoverage(),
        detailSourceChannels,
      };
    }

    for (const detail of options.knownDetails ?? []) enqueueDetail(detail, entryTask, entryTask.url);

    // Step 2: Run concurrent per-host rate-limited event-driven dispatch loop across classified queues.
    let activeWorkers = 0;

    await new Promise<void>((resolve) => {
      let wakeupTimer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const unsubLimiter = limiter.onRelease(() => pump());
      const unsubParse = options.parseBackpressure?.onCapacityAvailable(() => pump());

      const clearWakeup = () => {
        if (wakeupTimer !== undefined) {
          clearTimeout(wakeupTimer);
          wakeupTimer = undefined;
        }
      };

      const finish = () => {
        if (finished) return;
        finished = true;
        clearWakeup();
        unsubLimiter();
        unsubParse?.();
        scanController.signal.removeEventListener('abort', onAbort);
        resolve();
      };

      const onAbort = () => {
        clearWakeup();
        if (durationExceeded) {
          drainAllQueues('max_scan_duration');
        }
        if (activeWorkers === 0) finish();
      };
      scanController.signal.addEventListener('abort', onAbort, { once: true });

      const hasQueuedTasks = () =>
        queueOrder.some((name) => queues[name].length > 0);

      const pump = () => {
        if (finished) return;
        clearWakeup();

        if (scanController.signal.aborted) {
          if (durationExceeded) drainAllQueues('max_scan_duration');
          if (activeWorkers === 0) finish();
          return;
        }

        // Enforce list & detail page budgets before picking next tasks.
        if (listPagesStarted >= maxListPages) {
          drainQueueWithReason('channel', 'max_list_pages');
          drainQueueWithReason('pagination', 'max_list_pages');
        }
        if (detailPagesStarted >= maxDetailPages) {
          drainQueueWithReason('detail', 'max_detail_pages');
          drainQueueWithReason('external_detail', 'max_detail_pages');
        }

        let earliestNextAt = Number.POSITIVE_INFINITY;
        let launched = true;

        const pickFromQueue = (queue: ScheduledTask[], predicate?: (task: ScheduledTask) => boolean): boolean => {
          for (let i = 0; i < queue.length; i += 1) {
            const candidate = queue[i];
            if (predicate && !predicate(candidate)) continue;
            const acquired = limiter.tryAcquire(candidate.host, now, limitConfig);
            if (acquired === 'busy') {
              continue;
            }
            if (typeof acquired === 'number') {
              earliestNextAt = Math.min(earliestNextAt, acquired);
              continue;
            }

            // Launch this task.
            queue.splice(i, 1);
            if (candidate.kind === 'channel' || candidate.kind === 'pagination') {
              listPagesStarted += 1;
            } else {
              detailPagesStarted += 1;
            }
            activeWorkers += 1;
            launched = true;

            void executeTask(candidate).finally(() => {
              activeWorkers -= 1;
              limiter.release(candidate.host);
              pump();
            });
            return true;
          }
          return false;
        };

        let now = nowMs();
        while (launched && !scanController.signal.aborted) {
          launched = false;
          if (options.parseBackpressure && !options.parseBackpressure.hasCapacity()) {
            break;
          }
          now = nowMs();

          if (listPagesStarted >= maxListPages) {
            drainQueueWithReason('channel', 'max_list_pages');
            drainQueueWithReason('pagination', 'max_list_pages');
          }
          if (detailPagesStarted >= maxDetailPages) {
            drainQueueWithReason('detail', 'max_detail_pages');
            drainQueueWithReason('external_detail', 'max_detail_pages');
          }

          // Entry's own pagination runs before discovered nav channels so nav links cannot starve entry pages.
          if (pickFromQueue(queues.pagination, (task) => task.channelUrl === entryNormalized.href)) {
            continue;
          }

          for (const queueName of queueOrder) {
            if (pickFromQueue(queues[queueName])) break;
          }
        }

        if (!hasQueuedTasks() && activeWorkers === 0) {
          finish();
          return;
        }

        if (!scanController.signal.aborted && Number.isFinite(earliestNextAt)) {
          const delay = Math.max(1, Math.ceil(earliestNextAt - nowMs()));
          wakeupTimer = setTimeout(pump, delay);
        }
      };

      pump();
    });

    if (externalAborted) {
      return {
        status: 'cancelled',
        scope,
        coverage: buildCoverage(),
        detailSourceChannels,
      };
    }

    const status: AcquisitionStatus =
      failedTasks.length > 0 || budgetReasons.size > 0
        ? 'partial_acquired'
        : 'acquired';

    return {
      status,
      scope,
      coverage: buildCoverage(),
      detailSourceChannels,
      completedChannels: [...scannedChannels].filter((url) => !incompleteChannels.has(url)).sort(),
      incompleteChannels,
    };
  } finally {
    clearTimeout(durationTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
