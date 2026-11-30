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
  beginSubscription,
  listTrackerSubscriptions,
  readTrackerStatus,
  recoverPendingGeneration,
  refreshTracker,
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
  readonly clock?: () => number;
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
  const activeScans = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const listeners = new Map<keyof TrackerEvents, Set<(payload: never) => void>>();
  let closed = false;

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

  const observeScanOutcome = (subscriptionId: string, scanRunId: string) => {
    if (closed) return;
    const status = readTrackerStatus(db, subscriptionId);
    const scan = status?.scan;
    if (!status || !scan || scan.id !== scanRunId) return;
    const coverage = (scan.coverage && typeof scan.coverage === 'object'
      ? scan.coverage
      : {}) as { errorCode?: unknown; authRequired?: unknown; authErrorUrls?: unknown };
    const authUrls = Array.isArray(coverage.authErrorUrls)
      ? coverage.authErrorUrls.filter((u): u is string => typeof u === 'string')
      : [status.entryUrl];

    if (scan.status === 'acquire_failed') {
      const errorCode =
        typeof coverage.errorCode === 'string' ? coverage.errorCode : 'acquire_failed';
      if (errorCode === 'auth_required' || coverage.authRequired === true) {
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
      return;
    }

    if (scan.status === 'acquired' || scan.status === 'partial_acquired') {
      if (coverage.authRequired === true) {
        emit('auth.expired', { subscriptionId, scanRunId, urls: authUrls });
      }
      if (status.latestDigest?.status === 'model_failed') {
        const errorCode = status.latestDigest.errorCode ?? 'model_error';
        if (errorCode === 'consent_required') {
          emit('consent.required', { subscriptionId, scanRunId });
        }
        emit('scan.failed', {
          subscriptionId,
          scanRunId,
          stage: 'model',
          errorCode,
          message:
            errorCode === 'consent_required'
              ? 'External cloud LLM consent is required before summarizing authenticated notices.'
              : 'Model digest generation failed.',
          canRetryModelOnly: true,
        });
      }
    }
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
    emit('scan.started', { subscriptionId: job.subscriptionId, scanRunId: job.scanRunId, trigger });
    const done = (async () => {
      try {
        await runner(controller.signal);
        observeScanOutcome(job.subscriptionId, job.scanRunId);
      } catch (error) {
        if (!closed && !controller.signal.aborted) {
          emit('scan.failed', {
            subscriptionId: job.subscriptionId,
            scanRunId: job.scanRunId,
            stage: 'acquire',
            errorCode: 'unexpected_error',
            message: error instanceof Error ? error.message : 'Scan execution failed.',
            canRetryModelOnly: false,
          });
        }
      } finally {
        if (activeScans.get(job.subscriptionId)?.controller === controller) {
          activeScans.delete(job.subscriptionId);
        }
      }
    })();
    activeScans.set(job.subscriptionId, { controller, done });
  };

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
      const nowIso = new Date((options.clock ?? Date.now)()).toISOString();
      grantExternalLlmConsent(db, subscriptionId, nowIso);
    },

    async revokeExternalLlmConsent(subscriptionId) {
      ensureOpen();
      const nowIso = new Date((options.clock ?? Date.now)()).toISOString();
      revokeExternalLlmConsent(db, subscriptionId, nowIso);
    },

    async unsubscribe(subscriptionId) {
      ensureOpen();
      const active = activeScans.get(subscriptionId);
      if (active) {
        active.controller.abort();
        await active.done;
      }
      unsubscribeTracker(db, subscriptionId, (options.clock ?? Date.now)());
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
        if (options.autoRefreshOnStart !== false && !activeScans.has(sub.subscriptionId)) {
          const trigger = 'reopen_catchup' as const;
          const anchorUtc = new Date((options.clock ?? Date.now)()).toISOString();
          const controller = new AbortController();
          const done = (async () => {
            try {
              const job = await refreshTracker(db, {
                subscriptionId: sub.subscriptionId,
                trigger,
                scanAnchorUtc: anchorUtc,
                ...runOptionsFor(sub.subscriptionId, controller.signal),
              });
              observeScanOutcome(job.subscriptionId, job.scanRunId);
            } catch (error) {
              if (!closed && !controller.signal.aborted) {
                emit('scan.failed', {
                  subscriptionId: sub.subscriptionId,
                  scanRunId: sub.scan?.id ?? '',
                  stage: 'acquire',
                  errorCode: 'unexpected_error',
                  message: error instanceof Error ? error.message : 'Catch-up scan failed.',
                  canRetryModelOnly: false,
                });
              }
            } finally {
              if (activeScans.get(sub.subscriptionId)?.controller === controller) {
                activeScans.delete(sub.subscriptionId);
              }
            }
          })();
          activeScans.set(sub.subscriptionId, { controller, done });
        }
      }
    },

    async pauseAndShutdown() {
      if (closed) return;
      closed = true;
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
      const trigger = opts?.trigger ?? 'manual';
      const scanAnchorUtc = opts?.scanAnchorUtc ?? new Date((options.clock ?? Date.now)()).toISOString();
      // Launch non-blocking refresh and return once scan_run row is created inside refreshTracker,
      // Wait: refreshTracker inserts the scan_run synchronously then awaits runInitialScan;
      // so we start refreshTracker asynchronously and capture the created scanRunId after synchronous pre-await setup.
      const controller = new AbortController();
      const promise = refreshTracker(db, {
        subscriptionId,
        trigger,
        scanAnchorUtc,
        ...runOptionsFor(subscriptionId, controller.signal),
      });
      const created = readTrackerStatus(db, subscriptionId)?.scan;
      const job: InitialScanJob = { subscriptionId, scanRunId: created?.id ?? '' };
      emit('scan.started', { subscriptionId, scanRunId: job.scanRunId, trigger });
      const done = (async () => {
        try {
          const completedJob = await promise;
          observeScanOutcome(completedJob.subscriptionId, completedJob.scanRunId);
        } catch (error) {
          if (!closed && !controller.signal.aborted) {
            emit('scan.failed', {
              subscriptionId,
              scanRunId: job.scanRunId,
              stage: 'acquire',
              errorCode: 'unexpected_error',
              message: error instanceof Error ? error.message : 'Refresh failed.',
              canRetryModelOnly: false,
            });
          }
        } finally {
          if (activeScans.get(subscriptionId)?.controller === controller) {
            activeScans.delete(subscriptionId);
          }
        }
      })();
      activeScans.set(subscriptionId, { controller, done });
      return job;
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
      if (result.status === 'model_failed') {
        if (result.errorCode === 'consent_required') {
          emit('consent.required', { subscriptionId, scanRunId });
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
