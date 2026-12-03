export const DEFAULT_POLLING_ENABLED = false;
export const DEFAULT_POLLING_INTERVAL_MS = 30 * 60 * 1000;
export const MIN_POLLING_INTERVAL_MS = 5 * 60 * 1000;
export const MAX_POLLING_BACKOFF_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_POLLING_MAX_CONCURRENT_POLLS = 2;

export type PollingPauseReason = 'manual' | 'auth_required' | 'consent_required' | 'power_suspend';
export type PollingOutcome = 'success' | 'failed' | 'auth_required' | 'consent_required';

export interface PollingPolicy {
  readonly enabled?: boolean;
  readonly intervalMs?: number;
  readonly minIntervalMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxConcurrentPolls?: number;
  readonly catchupOnPowerResume?: boolean;
}

export interface NormalizedPollingPolicy {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly minIntervalMs: number;
  readonly maxBackoffMs: number;
  readonly maxConcurrentPolls: number;
  readonly catchupOnPowerResume: boolean;
}

export interface SubscriptionPollingState {
  readonly subscriptionId: string;
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly paused: boolean;
  readonly pauseReason: PollingPauseReason | null;
  readonly consecutiveFailures: number;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastOutcome: PollingOutcome | null;
}

export interface PollingSchedulerStatus {
  readonly enabled: boolean;
  readonly powerSuspended: boolean;
  readonly intervalMs: number;
  readonly minIntervalMs: number;
  readonly maxBackoffMs: number;
  readonly maxConcurrentPolls: number;
  readonly subscriptions: readonly SubscriptionPollingState[];
}

export interface PollingSchedulerOptions {
  readonly policy?: PollingPolicy;
  readonly clock?: () => number;
  readonly random?: () => number;
  readonly isScanActive: (subscriptionId: string) => boolean;
  readonly triggerPoll: (subscriptionId: string, trigger: 'periodic' | 'reopen_catchup') => boolean;
  readonly onPaused?: (event: { readonly subscriptionId: string; readonly reason: PollingPauseReason }) => void;
  readonly onResumed?: (event: { readonly subscriptionId: string; readonly nextRunAt: string | null }) => void;
}

export interface PollingScheduler {
  register(
    subscriptionId: string,
    opts?: {
      readonly initialPauseReason?: 'auth_required' | 'consent_required' | null;
      readonly scheduleImmediately?: boolean;
    },
  ): void;
  unregister(subscriptionId: string): void;
  recordScanOutcome(subscriptionId: string, outcome: PollingOutcome): void;
  recordScanCancelled(subscriptionId: string, opts?: { readonly markOverdue?: boolean }): void;
  notifyConsentGranted(subscriptionId: string): void;
  configure(policy: PollingPolicy): PollingSchedulerStatus;
  pause(subscriptionId?: string): void;
  resume(subscriptionId?: string): void;
  suspendPower(): void;
  resumePower(): void;
  getStatus(): PollingSchedulerStatus;
  stop(): void;
}

interface SubscriptionScheduleEntry {
  readonly subscriptionId: string;
  paused: boolean;
  pauseReason: Exclude<PollingPauseReason, 'power_suspend'> | null;
  consecutiveFailures: number;
  dueAtMs: number | null;
  lastRunAtMs: number | null;
  lastOutcome: PollingOutcome | null;
  timer: ReturnType<typeof setTimeout> | null;
  inFlightPoll: boolean;
}

interface QueuedPoll {
  readonly subscriptionId: string;
  readonly trigger: 'periodic' | 'reopen_catchup';
}

function finiteIntegerOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

/** Normalizes and clamps caller polling policy to built-in safety bounds (5 min floor, 30 min default, 6 h cap). */
export function normalizePollingPolicy(
  policy?: PollingPolicy,
  base?: NormalizedPollingPolicy,
): NormalizedPollingPolicy {
  const minFloor = finiteIntegerOr(
    policy?.minIntervalMs,
    base?.minIntervalMs ?? MIN_POLLING_INTERVAL_MS,
  );
  const minIntervalMs = Math.max(MIN_POLLING_INTERVAL_MS, minFloor);

  const rawInterval = finiteIntegerOr(
    policy?.intervalMs,
    base?.intervalMs ?? DEFAULT_POLLING_INTERVAL_MS,
  );
  const intervalMs = Math.max(minIntervalMs, rawInterval);

  const rawMaxBackoff = finiteIntegerOr(
    policy?.maxBackoffMs,
    base?.maxBackoffMs ?? MAX_POLLING_BACKOFF_MS,
  );
  const maxBackoffMs = Math.max(intervalMs, rawMaxBackoff);

  const rawConcurrency = finiteIntegerOr(
    policy?.maxConcurrentPolls,
    base?.maxConcurrentPolls ?? DEFAULT_POLLING_MAX_CONCURRENT_POLLS,
  );
  const maxConcurrentPolls = Math.max(1, rawConcurrency);

  return {
    enabled: policy?.enabled ?? base?.enabled ?? DEFAULT_POLLING_ENABLED,
    intervalMs,
    minIntervalMs,
    maxBackoffMs,
    maxConcurrentPolls,
    catchupOnPowerResume: policy?.catchupOnPowerResume ?? base?.catchupOnPowerResume ?? true,
  };
}

/** Computes next retry delay in ms using Bounded Full Jitter clamped between minIntervalMs and maxBackoffMs. */
export function computePollingBackoffDelayMs(
  intervalMs: number,
  minIntervalMs: number,
  maxBackoffMs: number,
  consecutiveFailures: number,
  random: () => number = Math.random,
): number {
  const effectiveMin = Math.max(MIN_POLLING_INTERVAL_MS, minIntervalMs);
  const effectiveBase = Math.max(effectiveMin, intervalMs);
  const effectiveCap = Math.max(effectiveBase, maxBackoffMs);
  if (consecutiveFailures <= 0) return effectiveBase;

  const exponent = Math.min(30, consecutiveFailures);
  const ceiling = Math.min(effectiveCap, effectiveBase * 2 ** exponent);
  const rawSample = random();
  const sample = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 0.5;
  return Math.round(effectiveMin + sample * Math.max(0, ceiling - effectiveMin));
}

function formatIsoOrNull(timestampMs: number | null): string | null {
  return timestampMs === null ? null : new Date(timestampMs).toISOString();
}

/** Creates an in-memory, single-shot-timer periodic polling scheduler with backoff, pause gates, and power hooks. */
export function createPollingScheduler(options: PollingSchedulerOptions): PollingScheduler {
  const clock = options.clock ?? Date.now;
  const random = options.random ?? Math.random;
  let policy = normalizePollingPolicy(options.policy);
  let powerSuspended = false;
  let stopped = false;
  let activePollCount = 0;

  const entries = new Map<string, SubscriptionScheduleEntry>();
  const pendingQueue: QueuedPoll[] = [];

  const clearEntryTimer = (entry: SubscriptionScheduleEntry) => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const removeFromQueue = (subscriptionId: string) => {
    for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
      if (pendingQueue[i]?.subscriptionId === subscriptionId) {
        pendingQueue.splice(i, 1);
      }
    }
  };

  const enqueueUnique = (subscriptionId: string, trigger: 'periodic' | 'reopen_catchup') => {
    if (!pendingQueue.some((item) => item.subscriptionId === subscriptionId)) {
      pendingQueue.push({ subscriptionId, trigger });
    }
  };

  const canSchedule = (entry: SubscriptionScheduleEntry): boolean =>
    !stopped &&
    policy.enabled &&
    !powerSuspended &&
    !entry.paused &&
    !entry.inFlightPoll &&
    !options.isScanActive(entry.subscriptionId);

  const scheduleAt = (entry: SubscriptionScheduleEntry, dueAtMs: number) => {
    clearEntryTimer(entry);
    if (!canSchedule(entry)) return;
    entry.dueAtMs = dueAtMs;
    const delay = Math.max(0, Math.min(0x7fffffff, Math.round(dueAtMs - clock())));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      dispatchOrEnqueue(entry, 'periodic');
    }, delay);
    entry.timer.unref?.();
  };

  const scheduleNextAfterDelay = (entry: SubscriptionScheduleEntry, delayMs: number) => {
    const dueAtMs = clock() + Math.max(0, delayMs);
    scheduleAt(entry, dueAtMs);
  };

  const computeDelayForEntry = (entry: SubscriptionScheduleEntry): number =>
    computePollingBackoffDelayMs(
      policy.intervalMs,
      policy.minIntervalMs,
      policy.maxBackoffMs,
      entry.consecutiveFailures,
      random,
    );

  const releaseInFlightSlot = (entry: SubscriptionScheduleEntry) => {
    if (entry.inFlightPoll) {
      entry.inFlightPoll = false;
      activePollCount = Math.max(0, activePollCount - 1);
    }
  };

  const dispatchOrEnqueue = (
    entry: SubscriptionScheduleEntry,
    trigger: 'periodic' | 'reopen_catchup',
  ) => {
    if (!canSchedule(entry)) return;
    clearEntryTimer(entry);
    entry.dueAtMs = null;
    if (activePollCount >= policy.maxConcurrentPolls) {
      enqueueUnique(entry.subscriptionId, trigger);
      return;
    }
    entry.inFlightPoll = true;
    activePollCount += 1;
    let started = false;
    try {
      started = options.triggerPoll(entry.subscriptionId, trigger);
    } catch {
      started = false;
    }
    if (!started) {
      releaseInFlightSlot(entry);
      if (canSchedule(entry)) {
        scheduleNextAfterDelay(entry, computeDelayForEntry(entry));
      }
      drainQueue();
    }
  };

  const drainQueue = () => {
    if (stopped || !policy.enabled || powerSuspended) return;
    while (activePollCount < policy.maxConcurrentPolls && pendingQueue.length > 0) {
      const next = pendingQueue.shift();
      if (!next) break;
      const entry = entries.get(next.subscriptionId);
      if (!entry || !canSchedule(entry)) continue;
      dispatchOrEnqueue(entry, next.trigger);
    }
  };

  const setPaused = (
    entry: SubscriptionScheduleEntry,
    reason: Exclude<PollingPauseReason, 'power_suspend'>,
  ) => {
    const alreadySame = entry.paused && entry.pauseReason === reason;
    entry.paused = true;
    entry.pauseReason = reason;
    clearEntryTimer(entry);
    entry.dueAtMs = null;
    removeFromQueue(entry.subscriptionId);
    if (!alreadySame) {
      options.onPaused?.({ subscriptionId: entry.subscriptionId, reason });
    }
  };

  const toState = (entry: SubscriptionScheduleEntry): SubscriptionPollingState => {
    const effectivePaused = entry.paused || powerSuspended;
    const effectiveReason: PollingPauseReason | null =
      entry.pauseReason ?? (powerSuspended ? 'power_suspend' : null);
    return {
      subscriptionId: entry.subscriptionId,
      enabled: policy.enabled && !effectivePaused,
      intervalMs: policy.intervalMs,
      paused: effectivePaused,
      pauseReason: effectiveReason,
      consecutiveFailures: entry.consecutiveFailures,
      nextRunAt: formatIsoOrNull(entry.dueAtMs),
      lastRunAt: formatIsoOrNull(entry.lastRunAtMs),
      lastOutcome: entry.lastOutcome,
    };
  };

  const buildStatus = (): PollingSchedulerStatus => ({
    enabled: policy.enabled,
    powerSuspended,
    intervalMs: policy.intervalMs,
    minIntervalMs: policy.minIntervalMs,
    maxBackoffMs: policy.maxBackoffMs,
    maxConcurrentPolls: policy.maxConcurrentPolls,
    subscriptions: [...entries.values()].map(toState),
  });

  return {
    register(subscriptionId, opts) {
      if (stopped || entries.has(subscriptionId)) return;
      const pauseReason = opts?.initialPauseReason ?? null;
      const entry: SubscriptionScheduleEntry = {
        subscriptionId,
        paused: pauseReason !== null,
        pauseReason,
        consecutiveFailures: 0,
        dueAtMs: null,
        lastRunAtMs: null,
        lastOutcome: null,
        timer: null,
        inFlightPoll: false,
      };
      entries.set(subscriptionId, entry);
      if (opts?.scheduleImmediately && canSchedule(entry)) {
        scheduleNextAfterDelay(entry, policy.intervalMs);
      }
    },

    unregister(subscriptionId) {
      const entry = entries.get(subscriptionId);
      if (!entry) return;
      clearEntryTimer(entry);
      removeFromQueue(subscriptionId);
      releaseInFlightSlot(entry);
      entries.delete(subscriptionId);
      drainQueue();
    },

    recordScanOutcome(subscriptionId, outcome) {
      const entry = entries.get(subscriptionId);
      if (!entry) return;
      releaseInFlightSlot(entry);
      if (stopped) return;

      entry.lastRunAtMs = clock();
      entry.lastOutcome = outcome;

      if (outcome === 'auth_required' || outcome === 'consent_required') {
        setPaused(entry, outcome);
        drainQueue();
        return;
      }

      if (outcome === 'failed') {
        entry.consecutiveFailures += 1;
        if (canSchedule(entry)) {
          scheduleNextAfterDelay(entry, computeDelayForEntry(entry));
        }
        drainQueue();
        return;
      }

      // Success resets failure counter and auto-resumes auth/consent gates.
      entry.consecutiveFailures = 0;
      const autoResuming =
        entry.paused &&
        (entry.pauseReason === 'auth_required' || entry.pauseReason === 'consent_required');
      if (autoResuming) {
        entry.paused = false;
        entry.pauseReason = null;
      }
      if (canSchedule(entry)) {
        scheduleNextAfterDelay(entry, policy.intervalMs);
      }
      if (autoResuming && !powerSuspended) {
        options.onResumed?.({
          subscriptionId: entry.subscriptionId,
          nextRunAt: formatIsoOrNull(entry.dueAtMs),
        });
      }
      drainQueue();
    },

    recordScanCancelled(subscriptionId, opts) {
      const entry = entries.get(subscriptionId);
      if (!entry) return;
      releaseInFlightSlot(entry);
      if (stopped) return;

      if (opts?.markOverdue) {
        clearEntryTimer(entry);
        entry.dueAtMs = clock();
        drainQueue();
        return;
      }
      if (canSchedule(entry)) {
        scheduleNextAfterDelay(entry, computeDelayForEntry(entry));
      }
      drainQueue();
    },

    notifyConsentGranted(subscriptionId) {
      const entry = entries.get(subscriptionId);
      if (!entry || stopped || !entry.paused || entry.pauseReason !== 'consent_required') return;
      entry.paused = false;
      entry.pauseReason = null;
      entry.consecutiveFailures = 0;
      if (canSchedule(entry)) {
        scheduleNextAfterDelay(entry, policy.intervalMs);
      }
      if (!powerSuspended) {
        options.onResumed?.({
          subscriptionId: entry.subscriptionId,
          nextRunAt: formatIsoOrNull(entry.dueAtMs),
        });
      }
    },

    configure(nextPolicy) {
      if (stopped) return buildStatus();
      const prev = policy;
      policy = normalizePollingPolicy(nextPolicy, prev);
      if (!policy.enabled) {
        pendingQueue.length = 0;
        for (const entry of entries.values()) {
          clearEntryTimer(entry);
          entry.dueAtMs = null;
        }
        return buildStatus();
      }

      const intervalChanged = policy.intervalMs !== prev.intervalMs;
      const justEnabled = !prev.enabled && policy.enabled;
      if (!powerSuspended && (justEnabled || intervalChanged)) {
        for (const entry of entries.values()) {
          if (canSchedule(entry) && (entry.dueAtMs === null || intervalChanged)) {
            scheduleNextAfterDelay(entry, computeDelayForEntry(entry));
          }
        }
      }
      drainQueue();
      return buildStatus();
    },

    pause(subscriptionId) {
      if (stopped) return;
      if (subscriptionId !== undefined) {
        const entry = entries.get(subscriptionId);
        if (entry) setPaused(entry, 'manual');
        return;
      }
      for (const entry of entries.values()) {
        setPaused(entry, 'manual');
      }
    },

    resume(subscriptionId) {
      if (stopped) return;
      const targets =
        subscriptionId !== undefined
          ? [entries.get(subscriptionId)].filter((e): e is SubscriptionScheduleEntry => e !== undefined)
          : [...entries.values()];
      for (const entry of targets) {
        const wasPaused = entry.paused;
        entry.paused = false;
        entry.pauseReason = null;
        entry.consecutiveFailures = 0;
        if (canSchedule(entry)) {
          scheduleNextAfterDelay(entry, policy.intervalMs);
        }
        if (wasPaused && !powerSuspended) {
          options.onResumed?.({
            subscriptionId: entry.subscriptionId,
            nextRunAt: formatIsoOrNull(entry.dueAtMs),
          });
        }
      }
      drainQueue();
    },

    suspendPower() {
      if (stopped || powerSuspended) return;
      powerSuspended = true;
      pendingQueue.length = 0;
      for (const entry of entries.values()) {
        clearEntryTimer(entry);
        // Preserve existing dueAtMs; if this subscription was actively executing a poll, mark due now.
        if (entry.inFlightPoll && !entry.paused) {
          entry.dueAtMs = clock();
        }
        if (policy.enabled && !entry.paused) {
          options.onPaused?.({ subscriptionId: entry.subscriptionId, reason: 'power_suspend' });
        }
      }
    },

    resumePower() {
      if (stopped || !powerSuspended) return;
      powerSuspended = false;
      if (!policy.enabled) return;

      const now = clock();
      for (const entry of entries.values()) {
        if (!canSchedule(entry)) continue;
        if (policy.catchupOnPowerResume && entry.dueAtMs !== null && now >= entry.dueAtMs) {
          options.onResumed?.({ subscriptionId: entry.subscriptionId, nextRunAt: null });
          dispatchOrEnqueue(entry, 'reopen_catchup');
          continue;
        }
        if (entry.dueAtMs !== null) {
          scheduleAt(entry, entry.dueAtMs);
        } else {
          scheduleNextAfterDelay(entry, computeDelayForEntry(entry));
        }
        options.onResumed?.({
          subscriptionId: entry.subscriptionId,
          nextRunAt: formatIsoOrNull(entry.dueAtMs),
        });
      }
      drainQueue();
    },

    getStatus() {
      return buildStatus();
    },

    stop() {
      if (stopped) return;
      stopped = true;
      pendingQueue.length = 0;
      for (const entry of entries.values()) {
        clearEntryTimer(entry);
        entry.dueAtMs = null;
        entry.inFlightPoll = false;
      }
      activePollCount = 0;
    },
  };
}
