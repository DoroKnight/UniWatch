import {
  createPageFetcher,
  type AuthSessionResolver,
  type FetcherNetworkSeam,
  type PageFetcher,
} from './acquire/fetcher.ts';
import {
  createHostRateLimiter,
  type AcquisitionBudget,
  type HostRateLimit,
  type HostRateLimiter,
} from './acquire/scheduler.ts';
import {
  createPollingScheduler,
  type PollingOutcome,
  type PollingPauseReason,
  type PollingPolicy,
  type PollingSchedulerStatus,
} from './acquire/polling-scheduler.ts';
import type { DigestGenerationResult, DigestModel } from './digest/generate-digest.ts';
import { createDeterministicDigestModel } from './digest/llm-model.ts';
import type { PageRenderer, PageRenderingOptions } from './parse/page-renderer.ts';
import type { ParseWorkerMode } from './parse/parsed-acquisition.ts';
import type { ParseWorkerPool } from './parse/parse-worker-pool.ts';
import {
  createSiteParserRegistry,
  type SiteParserPlugin,
  type SiteParserRegistry,
} from './parse/site-parser.ts';
import {
  grantExternalLlmConsent,
  openTrackerDatabase,
  readAcquisitionSnapshot,
  readActiveDigest,
  revokeExternalLlmConsent,
  type AcquisitionSnapshot,
  type DigestPublication,
  type ReadActiveDigestOptions,
  type TrackerDatabase,
} from './storage/sqlite-store.ts';
import {
  beginRefresh,
  beginSubscription,
  listTrackerSubscriptions,
  readTrackerStatus,
  recoverPendingGeneration,
  retryTrackerDigest,
  runInitialScan,
  unsubscribeTracker,
  updateTrackerPreference,
  type InitialScanJob,
  type PreferenceVersionResult,
  type TrackerStatus,
  type UpdatePreferenceOptions,
} from './tracker.ts';

export interface SubscribeInput {
  readonly entryUrl: string;
  readonly preference?: string;
  readonly siteTimezone?: string;
  readonly scanAnchorUtc?: string;
  readonly model?: DigestModel;
}

export interface TrackerEvents {
  'scan.started': {
    readonly subscriptionId: string;
    readonly scanRunId: string;
    readonly trigger: 'initial' | 'manual' | 'periodic' | 'reopen_catchup';
  };
  'scan.failed': {
    readonly subscriptionId: string;
    readonly scanRunId: string;
    readonly stage: 'acquire' | 'model';
    readonly errorCode: string;
    readonly message: string;
    readonly canRetryModelOnly: boolean;
  };
  'digest.updated': {
    readonly subscriptionId: string;
    readonly scanRunId: string;
    readonly digestId: string;
    readonly preferenceVersionId: string;
    readonly createdAt: string;
  };
  'auth.expired': {
    readonly subscriptionId: string;
    readonly scanRunId: string;
    readonly urls: readonly string[];
  };
  'consent.required': {
    readonly subscriptionId: string;
    readonly scanRunId: string;
  };
  'scan.completed': {
    readonly subscriptionId: string;
    readonly scanRunId: string;
    readonly trigger: 'initial' | 'manual' | 'periodic' | 'reopen_catchup';
    readonly status: 'acquired' | 'partial_acquired' | 'acquire_failed' | 'cancelled';
    readonly digestStatus: 'ready' | 'model_failed' | 'none';
    readonly durationMs: number;
    readonly checkedListPages: number;
    readonly checkedDetailPages: number;
    readonly failedChannels: number;
    readonly failedTasks: number;
    readonly truncatedByBudget: boolean;
    readonly errorCode: string | null;
  };
  'polling.paused': {
    readonly subscriptionId: string;
    readonly reason: PollingPauseReason;
  };
  'polling.resumed': {
    readonly subscriptionId: string;
    readonly nextRunAt: string | null;
  };
}

export interface TrackerEngineOptions extends Omit<PageRenderingOptions, 'pageRenderer'> {
  readonly dbPath: string;
  readonly model?: DigestModel | (() => DigestModel | undefined);
  readonly fetcher?: PageFetcher;
  readonly authSessionResolver?: AuthSessionResolver;
  readonly pageRenderer?: PageRenderer;
  readonly network?: FetcherNetworkSeam;
  readonly siteParsers?: SiteParserRegistry;
  readonly parsePool?: ParseWorkerPool;
  readonly parseWorkerMode?: ParseWorkerMode;
  readonly hostRateLimiter?: HostRateLimiter;
  readonly rateLimit?: HostRateLimit;
  readonly budget?: AcquisitionBudget;
  readonly requestTimeoutMs?: number;
  readonly allowExternalDetails?: boolean;
  readonly autoRefreshOnStart?: boolean;
  readonly polling?: PollingPolicy;
  readonly clock?: () => number;
  readonly random?: () => number;
}

export interface TrackerEngine {
  subscribe(input: SubscribeInput): Promise<InitialScanJob>;
  updatePreference(
    subscriptionId: string,
    rawText: string,
    options?: UpdatePreferenceOptions,
  ): Promise<PreferenceVersionResult>;
  setModelConfig(subscriptionId: string, model: DigestModel): Promise<void>;
  grantExternalLlmConsent(subscriptionId: string): Promise<void>;
  revokeExternalLlmConsent(subscriptionId: string): Promise<void>;
  unsubscribe(subscriptionId: string): Promise<void>;
  start(): Promise<void>;
  pauseAndShutdown(): Promise<void>;
  requestRefresh(
    subscriptionId: string,
    options?: {
      readonly trigger?: 'manual' | 'periodic' | 'reopen_catchup';
      readonly scanAnchorUtc?: string;
    },
  ): Promise<InitialScanJob>;
  retryDigestGeneration(subscriptionId: string): Promise<DigestGenerationResult>;
  getSubscriptionStatus(subscriptionId: string): Promise<TrackerStatus | undefined>;
  listSubscriptions(): Promise<readonly TrackerStatus[]>;
  getActiveDigest(
    subscriptionId: string,
    options?: ReadActiveDigestOptions,
  ): Promise<DigestPublication | undefined>;
  getScanMaterials(
    subscriptionId: string,
    scanRunId: string,
  ): Promise<AcquisitionSnapshot | undefined>;
  registerSiteParser(parser: SiteParserPlugin): void;
  getPollingStatus(): PollingSchedulerStatus;
  configurePolling(policy: PollingPolicy): PollingSchedulerStatus;
  pausePolling(subscriptionId?: string): void;
  resumePolling(subscriptionId?: string): void;
  notifyPowerSuspend(): void;
  notifyPowerResume(): void;
  whenIdle(): Promise<void>;
  on<K extends keyof TrackerEvents>(
    event: K,
    listener: (payload: TrackerEvents[K]) => void,
  ): () => void;
}

/** High-level host facade wrapping SQLite WAL storage, non-blocking background scans, consent gates, and shutdown. */
export function createTrackerEngine(options: TrackerEngineOptions): TrackerEngine {
  const db: TrackerDatabase = openTrackerDatabase(options.dbPath);
  const fetcher: PageFetcher =
    options.fetcher ??
    createPageFetcher({
      authSessionResolver: options.authSessionResolver,
      network: options.network,
      timeoutMs: options.requestTimeoutMs,
    });
  const rateLimiter = options.hostRateLimiter ?? createHostRateLimiter();
  const siteParsers = options.siteParsers ?? createSiteParserRegistry();
  const fallbackModel = createDeterministicDigestModel();
  const modelOverrides = new Map<string, DigestModel>();
  const activeScans = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly done: Promise<void>;
      readonly trigger: 'initial' | 'manual' | 'periodic' | 'reopen_catchup';
      readonly startedAtMs: number;
      powerSuspended: boolean;
    }
  >();
  const listeners = new Map<keyof TrackerEvents, Set<(payload: never) => void>>();
  let closed = false;

  const clock = () => (options.clock ?? Date.now)();

  const ensureOpen = () => {
    if (closed) throw new Error('TrackerEngine has been shut down.');
  };

  const emit = <K extends keyof TrackerEvents>(event: K, payload: TrackerEvents[K]) => {
    const handlers = listeners.get(event);
    if (!handlers?.size) return;
    for (const listener of [...handlers]) {
      (listener as (p: TrackerEvents[K]) => void)(payload);
    }
  };

  const modelFor = (subscriptionId: string): DigestModel => {
    const override = modelOverrides.get(subscriptionId);
    if (override) return override;
    if (typeof options.model === 'function') return options.model() ?? fallbackModel;
    return options.model ?? fallbackModel;
  };

  const detectPersistedPauseReason = (
    status: TrackerStatus,
  ): 'auth_required' | 'consent_required' | null => {
    if (status.scan?.status === 'acquire_failed') {
      const cov = (status.scan.coverage && typeof status.scan.coverage === 'object'
        ? status.scan.coverage
        : {}) as { errorCode?: unknown; authRequired?: unknown };
      if (cov.errorCode === 'auth_required' || cov.authRequired === true) {
        return 'auth_required';
      }
    }
    if (
      status.latestDigest?.status === 'model_failed' &&
      status.latestDigest.errorCode === 'consent_required'
    ) {
      return 'consent_required';
    }
    return null;
  };

  const pollingScheduler = createPollingScheduler({
    policy: options.polling,
    clock: options.clock,
    random: options.random,
    isScanActive: (subscriptionId) => activeScans.has(subscriptionId),
    triggerPoll: (subscriptionId, trigger) => {
      if (closed || activeScans.has(subscriptionId)) return false;
      try {
        startRefreshScan(subscriptionId, trigger);
        return true;
      } catch {
        return false;
      }
    },
    onPaused: (event) => {
      if (!closed) emit('polling.paused', event);
    },
    onResumed: (event) => {
      if (!closed) emit('polling.resumed', event);
    },
  });

  const observeScanOutcome = (
    subscriptionId: string,
    scanRunId: string,
    trigger: 'initial' | 'manual' | 'periodic' | 'reopen_catchup',
    startedAtMs: number,
    abortedForPowerSuspend: boolean,
  ) => {
    if (closed) return;
    const durationMs = Math.max(0, Math.round(clock() - startedAtMs));
    const status = readTrackerStatus(db, subscriptionId);
    const scan = status?.scan;
    if (!status || !scan || scan.id !== scanRunId) return;
    const coverage = (scan.coverage && typeof scan.coverage === 'object'
      ? scan.coverage
      : {}) as {
      errorCode?: unknown;
      authRequired?: unknown;
      authErrorUrls?: unknown;
      checkedListPages?: unknown;
      checkedDetailPages?: unknown;
      failedChannels?: unknown;
      failedTasks?: unknown;
      truncatedByBudget?: unknown;
    };
    const checkedListPages =
      typeof coverage.checkedListPages === 'number' ? coverage.checkedListPages : 0;
    const checkedDetailPages =
      typeof coverage.checkedDetailPages === 'number' ? coverage.checkedDetailPages : 0;
    const failedChannels = Array.isArray(coverage.failedChannels)
      ? coverage.failedChannels.length
      : 0;
    const failedTasks = Array.isArray(coverage.failedTasks) ? coverage.failedTasks.length : 0;
    const truncatedByBudget = coverage.truncatedByBudget === true;
    const authUrls = Array.isArray(coverage.authErrorUrls)
      ? coverage.authErrorUrls.filter((u): u is string => typeof u === 'string')
      : [status.entryUrl];
    const digestStatus: 'ready' | 'model_failed' | 'none' =
      status.latestDigest?.status ?? 'none';
    const finalStatus = scan.status === 'running' ? 'cancelled' : scan.status;

    if (finalStatus === 'cancelled') {
      emit('scan.completed', {
        subscriptionId,
        scanRunId,
        trigger,
        status: 'cancelled',
        digestStatus,
        durationMs,
        checkedListPages,
        checkedDetailPages,
        failedChannels,
        failedTasks,
        truncatedByBudget,
        errorCode: null,
      });
      pollingScheduler.recordScanCancelled(subscriptionId, { markOverdue: abortedForPowerSuspend });
      return;
    }

    if (finalStatus === 'acquire_failed') {
      const errorCode =
        typeof coverage.errorCode === 'string' ? coverage.errorCode : 'acquire_failed';
      const isAuth = errorCode === 'auth_required' || coverage.authRequired === true;
      if (isAuth) {
        emit('auth.expired', { subscriptionId, scanRunId, urls: authUrls });
      }
      emit('scan.failed', {
        subscriptionId,
        scanRunId,
        stage: 'acquire',
        errorCode,
        message:
          errorCode === 'auth_required'
            ? 'Restricted source authentication expired or required.'
            : 'Site acquisition failed.',
        canRetryModelOnly: false,
      });
      emit('scan.completed', {
        subscriptionId,
        scanRunId,
        trigger,
        status: 'acquire_failed',
        digestStatus,
        durationMs,
        checkedListPages,
        checkedDetailPages,
        failedChannels,
        failedTasks,
        truncatedByBudget,
        errorCode,
      });
      pollingScheduler.recordScanOutcome(
        subscriptionId,
        isAuth ? 'auth_required' : 'failed',
      );
      return;
    }

    let modelErrorCode: string | null = null;
    let pollingOutcome: PollingOutcome = 'success';
    if (coverage.authRequired === true) {
      emit('auth.expired', { subscriptionId, scanRunId, urls: authUrls });
    }
    if (status.latestDigest?.status === 'model_failed') {
      modelErrorCode = status.latestDigest.errorCode ?? 'model_error';
      if (modelErrorCode === 'consent_required') {
        emit('consent.required', { subscriptionId, scanRunId });
        pollingOutcome = 'consent_required';
      } else {
        pollingOutcome = 'failed';
      }
      emit('scan.failed', {
        subscriptionId,
        scanRunId,
        stage: 'model',
        errorCode: modelErrorCode,
        message:
          modelErrorCode === 'consent_required'
            ? 'External cloud LLM consent is required before summarizing authenticated notices.'
            : 'Model digest generation failed.',
        canRetryModelOnly: true,
      });
    }
    emit('scan.completed', {
      subscriptionId,
      scanRunId,
      trigger,
      status: finalStatus,
      digestStatus,
      durationMs,
      checkedListPages,
      checkedDetailPages,
      failedChannels,
      failedTasks,
      truncatedByBudget,
      errorCode: modelErrorCode,
    });
    pollingScheduler.recordScanOutcome(subscriptionId, pollingOutcome);
  };

  const runOptionsFor = (subscriptionId: string, signal: AbortSignal) => ({
    fetcher,
    model: modelFor(subscriptionId),
    signal,
    budget: options.budget,
    rateLimit: options.rateLimit,
    hostRateLimiter: rateLimiter,
    parsePool: options.parsePool,
    parseWorkerMode: options.parseWorkerMode,
    siteParsers,
    pageRenderer: options.pageRenderer,
    maxRenderedPages: options.maxRenderedPages,
    renderTimeoutMs: options.renderTimeoutMs,
    requestTimeoutMs: options.requestTimeoutMs,
    allowExternalDetails: options.allowExternalDetails,
    clock: options.clock,
    onDigestUpdated: (event: {
      subscriptionId: string;
      scanRunId: string;
      digestId: string;
      preferenceVersionId: string;
      createdAt: string;
    }) => {
      emit('digest.updated', {
        subscriptionId: event.subscriptionId,
        scanRunId: event.scanRunId,
        digestId: event.digestId,
        preferenceVersionId: event.preferenceVersionId,
        createdAt: event.createdAt,
      });
    },
  });

  const trackScan = (
    job: InitialScanJob,
    trigger: 'initial' | 'manual' | 'periodic' | 'reopen_catchup',
    runner: (signal: AbortSignal) => Promise<void>,
  ) => {
    const controller = new AbortController();
    const startedAtMs = clock();
    const scanEntry = {
      controller,
      done: Promise.resolve(),
      trigger,
      startedAtMs,
      powerSuspended: false,
    };
    emit('scan.started', { subscriptionId: job.subscriptionId, scanRunId: job.scanRunId, trigger });
    const done = (async () => {
      try {
        await runner(controller.signal);
        if (activeScans.get(job.subscriptionId)?.controller === controller) {
          activeScans.delete(job.subscriptionId);
        }
        observeScanOutcome(
          job.subscriptionId,
          job.scanRunId,
          trigger,
          startedAtMs,
          scanEntry.powerSuspended,
        );
      } catch (error) {
        if (activeScans.get(job.subscriptionId)?.controller === controller) {
          activeScans.delete(job.subscriptionId);
        }
        if (!closed) {
          if (scanEntry.powerSuspended || controller.signal.aborted) {
            emit('scan.completed', {
              subscriptionId: job.subscriptionId,
              scanRunId: job.scanRunId,
              trigger,
              status: 'cancelled',
              digestStatus: 'none',
              durationMs: Math.max(0, Math.round(clock() - startedAtMs)),
              checkedListPages: 0,
              checkedDetailPages: 0,
              failedChannels: 0,
              failedTasks: 0,
              truncatedByBudget: false,
              errorCode: null,
            });
            pollingScheduler.recordScanCancelled(job.subscriptionId, {
              markOverdue: scanEntry.powerSuspended,
            });
          } else {
            emit('scan.failed', {
              subscriptionId: job.subscriptionId,
              scanRunId: job.scanRunId,
              stage: 'acquire',
              errorCode: 'unexpected_error',
              message: error instanceof Error ? error.message : 'Scan execution failed.',
              canRetryModelOnly: false,
            });
            emit('scan.completed', {
              subscriptionId: job.subscriptionId,
              scanRunId: job.scanRunId,
              trigger,
              status: 'acquire_failed',
              digestStatus: 'none',
              durationMs: Math.max(0, Math.round(clock() - startedAtMs)),
              checkedListPages: 0,
              checkedDetailPages: 0,
              failedChannels: 0,
              failedTasks: 0,
              truncatedByBudget: false,
              errorCode: 'unexpected_error',
            });
            pollingScheduler.recordScanOutcome(job.subscriptionId, 'failed');
          }
        }
      } finally {
        if (activeScans.get(job.subscriptionId)?.controller === controller) {
          activeScans.delete(job.subscriptionId);
        }
      }
    })();
    scanEntry.done = done;
    activeScans.set(job.subscriptionId, scanEntry);
  };

  function startRefreshScan(
    subscriptionId: string,
    trigger: 'manual' | 'periodic' | 'reopen_catchup',
    explicitAnchorUtc?: string,
  ): InitialScanJob {
    const scanAnchorUtc = explicitAnchorUtc ?? new Date(clock()).toISOString();
    const job = beginRefresh(db, {
      subscriptionId,
      trigger,
      scanAnchorUtc,
      clock: options.clock,
    });
    trackScan(job, trigger, (signal) =>
      runInitialScan(db, { ...job, ...runOptionsFor(subscriptionId, signal) }),
    );
    return job;
  }

  return {
    async subscribe(input) {
      ensureOpen();
      const job = beginSubscription(db, {
        entryUrl: input.entryUrl,
        preference: input.preference,
        siteTimezone: input.siteTimezone,
        scanAnchorUtc: input.scanAnchorUtc,
      });
      if (input.model) modelOverrides.set(job.subscriptionId, input.model);
      pollingScheduler.register(job.subscriptionId, { scheduleImmediately: false });
      trackScan(job, 'initial', (signal) =>
        runInitialScan(db, { ...job, ...runOptionsFor(job.subscriptionId, signal) }),
      );
      return job;
    },

    async updatePreference(subscriptionId, rawText, opts) {
      ensureOpen();
      return updateTrackerPreference(db, subscriptionId, rawText, opts);
    },

    async setModelConfig(subscriptionId, model) {
      ensureOpen();
      if (!readTrackerStatus(db, subscriptionId)) throw new Error('Unknown subscription.');
      modelOverrides.set(subscriptionId, model);
    },

    async grantExternalLlmConsent(subscriptionId) {
      ensureOpen();
      const nowIso = new Date(clock()).toISOString();
      grantExternalLlmConsent(db, subscriptionId, nowIso);
      pollingScheduler.notifyConsentGranted(subscriptionId);
    },

    async revokeExternalLlmConsent(subscriptionId) {
      ensureOpen();
      const nowIso = new Date(clock()).toISOString();
      revokeExternalLlmConsent(db, subscriptionId, nowIso);
    },

    async unsubscribe(subscriptionId) {
      ensureOpen();
      pollingScheduler.unregister(subscriptionId);
      const active = activeScans.get(subscriptionId);
      if (active) {
        active.controller.abort();
        await active.done;
      }
      unsubscribeTracker(db, subscriptionId, clock());
      modelOverrides.delete(subscriptionId);
    },

    async start() {
      ensureOpen();
      const subs = listTrackerSubscriptions(db);
      for (const sub of subs) {
        const recovered = await recoverPendingGeneration(db, sub.subscriptionId, modelFor(sub.subscriptionId), {
          clock: options.clock,
          onDigestUpdated: (event) => {
            emit('digest.updated', {
              subscriptionId: event.subscriptionId,
              scanRunId: event.scanRunId,
              digestId: event.digestId,
              preferenceVersionId: event.preferenceVersionId,
              createdAt: event.createdAt,
            });
          },
        });
        if (recovered?.status === 'model_failed') {
          if (recovered.errorCode === 'consent_required') {
            emit('consent.required', {
              subscriptionId: sub.subscriptionId,
              scanRunId: sub.scan?.id ?? '',
            });
          }
          emit('scan.failed', {
            subscriptionId: sub.subscriptionId,
            scanRunId: sub.scan?.id ?? '',
            stage: 'model',
            errorCode: recovered.errorCode,
            message: 'Pending digest recovery failed.',
            canRetryModelOnly: true,
          });
        }
        const latestStatus = readTrackerStatus(db, sub.subscriptionId) ?? sub;
        const initialPauseReason = detectPersistedPauseReason(latestStatus);
        let startedCatchup = false;
        if (options.autoRefreshOnStart !== false && !activeScans.has(sub.subscriptionId)) {
          try {
            startRefreshScan(sub.subscriptionId, 'reopen_catchup');
            startedCatchup = true;
          } catch {
            // Skip duplicate catch-up if another process already holds an active scan or anchor precedes last scan.
          }
        }
        pollingScheduler.register(sub.subscriptionId, {
          initialPauseReason,
          scheduleImmediately: !startedCatchup,
        });
      }
    },

    async pauseAndShutdown() {
      if (closed) return;
      closed = true;
      pollingScheduler.stop();
      for (const { controller } of activeScans.values()) {
        controller.abort();
      }
      await Promise.allSettled([...activeScans.values()].map(({ done }) => done));
      activeScans.clear();
      if (options.parsePool) await options.parsePool.close();
      db.close();
    },

    async requestRefresh(subscriptionId, opts) {
      ensureOpen();
      const status = readTrackerStatus(db, subscriptionId);
      if (!status) throw new Error('Unknown subscription.');
      if (activeScans.has(subscriptionId)) {
        throw new Error('A scan is already running for this subscription.');
      }
      return startRefreshScan(subscriptionId, opts?.trigger ?? 'manual', opts?.scanAnchorUtc);
    },

    async retryDigestGeneration(subscriptionId) {
      ensureOpen();
      const statusBefore = readTrackerStatus(db, subscriptionId);
      const scanRunId = statusBefore?.scan?.id ?? '';
      const result = await retryTrackerDigest(db, subscriptionId, modelFor(subscriptionId), {
        clock: options.clock,
        onDigestUpdated: (event) => {
          emit('digest.updated', {
            subscriptionId: event.subscriptionId,
            scanRunId: event.scanRunId,
            digestId: event.digestId,
            preferenceVersionId: event.preferenceVersionId,
            createdAt: event.createdAt,
          });
        },
      });
      if (result.status === 'ready') {
        pollingScheduler.recordScanOutcome(subscriptionId, 'success');
      } else if (result.status === 'model_failed') {
        if (result.errorCode === 'consent_required') {
          emit('consent.required', { subscriptionId, scanRunId });
          pollingScheduler.recordScanOutcome(subscriptionId, 'consent_required');
        } else {
          pollingScheduler.recordScanOutcome(subscriptionId, 'failed');
        }
        emit('scan.failed', {
          subscriptionId,
          scanRunId,
          stage: 'model',
          errorCode: result.errorCode,
          message: 'Digest generation retry failed.',
          canRetryModelOnly: true,
        });
      }
      return result;
    },

    getPollingStatus() {
      ensureOpen();
      return pollingScheduler.getStatus();
    },

    configurePolling(policy) {
      ensureOpen();
      return pollingScheduler.configure(policy);
    },

    pausePolling(subscriptionId) {
      ensureOpen();
      pollingScheduler.pause(subscriptionId);
    },

    resumePolling(subscriptionId) {
      ensureOpen();
      pollingScheduler.resume(subscriptionId);
    },

    notifyPowerSuspend() {
      if (closed) return;
      for (const entry of activeScans.values()) {
        if (entry.trigger === 'periodic') {
          entry.powerSuspended = true;
          entry.controller.abort(new Error('Power suspend requested.'));
        }
      }
      pollingScheduler.suspendPower();
    },

    notifyPowerResume() {
      if (closed) return;
      pollingScheduler.resumePower();
    },

    async getSubscriptionStatus(subscriptionId) {
      ensureOpen();
      return readTrackerStatus(db, subscriptionId);
    },

    async listSubscriptions() {
      ensureOpen();
      return listTrackerSubscriptions(db);
    },

    async getActiveDigest(subscriptionId, opts) {
      ensureOpen();
      return readActiveDigest(db, subscriptionId, opts);
    },

    async getScanMaterials(subscriptionId, scanRunId) {
      ensureOpen();
      return readAcquisitionSnapshot(db, scanRunId, subscriptionId);
    },

    registerSiteParser(parser) {
      siteParsers.registerSiteParser(parser);
    },

    async whenIdle() {
      while (activeScans.size > 0) {
        await Promise.allSettled([...activeScans.values()].map(({ done }) => done));
      }
    },

    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener as (payload: never) => void);
      return () => {
        set?.delete(listener as (payload: never) => void);
      };
    },
  };
}
