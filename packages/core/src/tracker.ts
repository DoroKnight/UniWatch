import { randomUUID } from 'node:crypto';
import type { PageFetcher } from './acquire/fetcher.ts';
import type {
  AcquisitionBudget, AcquisitionStatus, HostRateLimit, HostRateLimiter,
} from './acquire/scheduler.ts';
import {
  generateAndPublishDigest, type DigestGenerationResult, type DigestModel, type DigestUpdatedEvent,
} from './digest/generate-digest.ts';
import { createPublicationWindow } from './parse/date-verifier.ts';
import type { PageRenderingOptions } from './parse/page-renderer.ts';
import type { ParseWorkerPool } from './parse/parse-worker-pool.ts';
import { runParsedAcquisition, type ParseWorkerMode } from './parse/parsed-acquisition.ts';
import type { SiteParserRegistry } from './parse/site-parser.ts';
import { deriveSiteScope } from './scope/site-scope.ts';
import { findRecoverableGeneration } from './storage/generation-attempts.ts';
import { activeNotices, markRecheckedNotices, recordNotices, shiftLocalDate } from './storage/messages.ts';
import { stagePageCache } from './storage/page-caches.ts';
import { commitParsedAcquisition } from './storage/parsed-snapshot.ts';
import { claimScan, leaseHeartbeatMs, recoverStalledScan, releaseScan, renewScan } from './storage/scan-lease.ts';
import {
  grantExternalLlmConsent, revokeExternalLlmConsent, type TrackerDatabase,
} from './storage/sqlite-store.ts';

export interface InitialScanJob {
  readonly subscriptionId: string;
  readonly scanRunId: string;
}

export interface BeginSubscriptionOptions {
  readonly entryUrl: string;
  readonly preference?: string;
  readonly siteTimezone?: string;
  readonly scanAnchorUtc?: string;
}

interface StoredScan {
  readonly id: string;
  readonly status: AcquisitionStatus | 'running';
  readonly anchorUtc: string;
  readonly finishedAt: string | null;
}

interface StoredAttempt {
  readonly id: string;
  readonly status: 'ready' | 'model_failed';
  readonly preferenceVersionId: string;
  readonly errorCode: string | null;
}

export interface TrackerStatus {
  readonly subscriptionId: string;
  readonly entryUrl: string;
  readonly siteTimezone: string;
  readonly preferenceVersionId: string;
  readonly activeDigestId: string | null;
  readonly externalLlmConsentAt: string | null;
  readonly scan: (StoredScan & { readonly coverage: unknown }) | null;
  readonly latestDigest: StoredAttempt | null;
}

function siteTime(entryUrl: string, explicit?: string) {
  if (explicit !== undefined) return { zone: explicit, source: 'explicit' };
  const host = new URL(entryUrl).hostname;
  if (host.endsWith('.edu.cn') || host.endsWith('.ac.cn')) {
    return { zone: 'Asia/Shanghai', source: 'domain_inferred' };
  }
  if (host.endsWith('.ac.uk')) return { zone: 'Europe/London', source: 'domain_inferred' };
  return { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, source: 'host_fallback' };
}

/** Stores the registration and its observable running scan before acquisition begins. */
export function beginSubscription(db: TrackerDatabase, options: BeginSubscriptionOptions): InitialScanJob {
  const scope = deriveSiteScope(options.entryUrl);
  const time = siteTime(scope.entryUrl, options.siteTimezone);
  const now = new Date().toISOString();
  const anchor = options.scanAnchorUtc ?? now;
  const window = createPublicationWindow(anchor, time.zone);
  const subscriptionId = randomUUID();
  const preferenceVersionId = randomUUID();
  const scanRunId = randomUUID();

  db.transaction(() => {
    db.prepare(`
      INSERT INTO subscriptions (
        id, entry_url, scope_kind, scope_origin, scope_path_prefix, site_timezone,
        timezone_source, active_preference_version_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(subscriptionId, scope.entryUrl, scope.kind, scope.origin, scope.pathPrefix,
      time.zone, time.source, preferenceVersionId, now, now);
    db.prepare(`
      INSERT INTO preference_versions (id, subscription_id, version_no, raw_text, created_at)
      VALUES (?, ?, 1, ?, ?)
    `).run(preferenceVersionId, subscriptionId, options.preference ?? '', now);
    db.prepare(`
      INSERT INTO scan_runs (id, subscription_id, trigger_kind, status, anchor_utc,
        window_start_local_date, window_end_local_date, coverage_json, started_at)
      VALUES (?, ?, 'initial', 'running', ?, ?, ?, '{}', ?)
    `).run(scanRunId, subscriptionId, anchor, window.start, window.end, now);
  }).immediate();
  return { subscriptionId, scanRunId };
}

export function readTrackerStatus(db: TrackerDatabase, subscriptionId: string): TrackerStatus | undefined {
  return db.transaction(() => {
    const subscription = db.prepare<[string], Omit<TrackerStatus, 'scan' | 'latestDigest'>>(`
      SELECT id AS subscriptionId, entry_url AS entryUrl, site_timezone AS siteTimezone,
        active_preference_version_id AS preferenceVersionId, active_digest_id AS activeDigestId,
        external_llm_consent_at AS externalLlmConsentAt
      FROM subscriptions WHERE id = ?
    `).get(subscriptionId);
    if (!subscription) return undefined;
    const stored = db.prepare<[string], StoredScan & { coverageJson: string }>(`
      SELECT id, status, anchor_utc AS anchorUtc, finished_at AS finishedAt, coverage_json AS coverageJson
      FROM scan_runs WHERE subscription_id = ? ORDER BY rowid DESC LIMIT 1
    `).get(subscriptionId);
    if (!stored) return { ...subscription, scan: null, latestDigest: null };
    const { coverageJson, ...scan } = stored;
    const latestDigest = db.prepare<[string, string], StoredAttempt>(`
      SELECT id, status, preference_version_id AS preferenceVersionId, error_code AS errorCode
      FROM digests WHERE subscription_id = ? AND scan_run_id = ? ORDER BY rowid DESC LIMIT 1
    `).get(subscriptionId, scan.id);
    return {
      ...subscription, scan: { ...scan, coverage: JSON.parse(coverageJson) as unknown },
      latestDigest: latestDigest ?? null,
    };
  })();
}

export function listTrackerSubscriptions(db: TrackerDatabase): TrackerStatus[] {
  const rows = db.prepare<[], { id: string }>('SELECT id FROM subscriptions ORDER BY created_at ASC, rowid ASC').all();
  return rows
    .map(({ id }) => readTrackerStatus(db, id))
    .filter((item): item is TrackerStatus => item !== undefined);
}

function finishIncompleteScan(
  db: TrackerDatabase, job: InitialScanJob, status: 'acquire_failed' | 'cancelled', coverage: object,
): void {
  db.prepare(`
    UPDATE scan_runs SET status = ?, coverage_json = ?, finished_at = ?
    WHERE id = ? AND subscription_id = ? AND status = 'running'
  `).run(status, JSON.stringify(coverage), new Date().toISOString(), job.scanRunId, job.subscriptionId);
}

export function failInitialScan(db: TrackerDatabase, job: InitialScanJob): void {
  db.transaction(() => {
    const active = db.prepare('SELECT 1 FROM scan_leases WHERE subscription_id = ?').get(job.subscriptionId);
    if (!active) finishIncompleteScan(db, job, 'acquire_failed', { errorCode: 'worker_unavailable' });
  }).immediate();
}

export interface RunInitialScanOptions extends InitialScanJob, PageRenderingOptions {
  readonly fetcher: PageFetcher;
  readonly model: DigestModel;
  readonly signal?: AbortSignal;
  readonly budget?: AcquisitionBudget;
  readonly rateLimit?: HostRateLimit;
  readonly hostRateLimiter?: HostRateLimiter;
  readonly parsePool?: ParseWorkerPool;
  readonly parseWorkerMode?: ParseWorkerMode;
  readonly siteParsers?: SiteParserRegistry;
  readonly requestTimeoutMs?: number;
  readonly allowExternalDetails?: boolean;
  readonly clock?: () => number;
  readonly onDigestUpdated?: (event: DigestUpdatedEvent) => void;
}

export async function runInitialScan(db: TrackerDatabase, options: RunInitialScanOptions): Promise<void> {
  const status = readTrackerStatus(db, options.subscriptionId);
  const scan = status?.scan;
  if (!status || !scan || scan.id !== options.scanRunId || scan.status !== 'running') {
    throw new Error('A running scan for this subscription is required.');
  }
  const clock = options.clock ?? Date.now;
  const owner = claimScan(db, options, clock());
  const lostOwnership = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lostOwnership.signal]) : lostOwnership.signal;
  const stillOwns = () => renewScan(db, options, owner, clock());
  const heartbeat = setInterval(() => {
    try {
      if (!stillOwns()) lostOwnership.abort();
    } catch (error) {
      lostOwnership.abort(error);
    }
  }, leaseHeartbeatMs);
  heartbeat.unref();
  const finish = (scanStatus: 'acquire_failed' | 'cancelled', coverage: object) => db.transaction(() => {
    if (stillOwns()) finishIncompleteScan(db, options, scanStatus, coverage);
  }).immediate();
  let committedPrefVersionId = status.preferenceVersionId;
  let result: Awaited<ReturnType<typeof runParsedAcquisition>>;
  try {
    if (signal.aborted) {
      finish('cancelled', {});
      return;
    }
    const cache = stagePageCache(db, options.subscriptionId, options.fetcher);
    const scanWindow = createPublicationWindow(scan.anchorUtc, status.siteTimezone);
    const priorCheckpoints = db.prepare<[string], { channelUrl: string; lastSuccessAt: string | null }>(`
      SELECT channel_url AS channelUrl, last_success_at AS lastSuccessAt
      FROM channel_checkpoints WHERE subscription_id = ? ORDER BY channel_url ASC
    `).all(options.subscriptionId);
    const channelWindowStarts = new Map<string, string>();
    for (const cp of priorCheckpoints) {
      if (!cp.lastSuccessAt) continue;
      const cpDate = createPublicationWindow(cp.lastSuccessAt, status.siteTimezone).end;
      const clamped = cpDate < scanWindow.start ? scanWindow.start : cpDate > scanWindow.end ? scanWindow.end : cpDate;
      channelWindowStarts.set(cp.channelUrl, clamped);
    }
    const { items: known, deferredCount: deferredRecheckCount, verificationChannels } =
      activeNotices(db, options.subscriptionId, scanWindow);
    for (const channel of verificationChannels) {
      channelWindowStarts.delete(channel);
    }
    result = await runParsedAcquisition({
      entryUrl: status.entryUrl, siteTimezone: status.siteTimezone, scanAnchorUtc: scan.anchorUtc,
      fetcher: cache.fetcher, signal,
      budget: options.budget,
      rateLimit: options.rateLimit,
      hostRateLimiter: options.hostRateLimiter,
      parsePool: options.parsePool,
      parseWorkerMode: options.parseWorkerMode,
      siteParsers: options.siteParsers,
      pageRenderer: options.pageRenderer,
      maxRenderedPages: options.maxRenderedPages,
      renderTimeoutMs: options.renderTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs,
      allowExternalDetails: options.allowExternalDetails,
      channelWindowStarts,
      knownDetails: known,
      knownNotices: new Map(known.map((notice) => [notice.url, notice])),
    });
    if (result.status === 'cancelled' || result.status === 'acquire_failed') {
      finish(result.status, {
        ...result.coverage,
        ...(result.authRequired
          ? { errorCode: 'auth_required', authRequired: true, authErrorUrls: result.authErrorUrls ?? [] }
          : {}),
      });
      return;
    }
    const committed = db.transaction(() => {
      if (!stillOwns()) return false;
      if (signal.aborted) {
        finishIncompleteScan(db, options, 'cancelled', {});
        return false;
      }
      const gapEnd = shiftLocalDate(result.window.start, -1);
      const anchorMs = Date.parse(scan.anchorUtc);
      let unscannedInterval: { start: string; end: string } | undefined;
      let channelUnscannedIntervals: Array<{ channelUrl: string; start: string; end: string }> | undefined;
      const succeededCheckpoints = priorCheckpoints.filter(
        (cp): cp is { channelUrl: string; lastSuccessAt: string } => cp.lastSuccessAt !== null,
      );
      if (succeededCheckpoints.length > 0) {
        const gaps: Array<{ channelUrl: string; start: string; end: string }> = [];
        let allHadGap = true;
        for (const cp of succeededCheckpoints) {
          const cpDate = createPublicationWindow(cp.lastSuccessAt, status.siteTimezone).end;
          const start = shiftLocalDate(cpDate, 1);
          if (start <= gapEnd && anchorMs - Date.parse(cp.lastSuccessAt) > 72 * 3_600_000) {
            gaps.push({ channelUrl: cp.channelUrl, start, end: gapEnd });
          } else {
            allHadGap = false;
          }
        }
        if (gaps.length > 0) {
          const first = gaps[0];
          const allSame = allHadGap
            && gaps.every((g) => g.start === first.start && g.end === first.end);
          if (allSame) {
            unscannedInterval = { start: first.start, end: first.end };
          } else {
            channelUnscannedIntervals = gaps;
          }
        }
      } else {
        const previous = db.prepare<[string, string], { anchor: string; date: string }>(`
          SELECT anchor_utc AS anchor, window_end_local_date AS date FROM scan_runs
          WHERE subscription_id = ? AND id <> ? AND status IN ('acquired', 'partial_acquired')
          ORDER BY rowid DESC LIMIT 1
        `).get(options.subscriptionId, options.scanRunId);
        const start = previous ? shiftLocalDate(previous.date, 1) : null;
        if (previous && start && start <= gapEnd && anchorMs - Date.parse(previous.anchor) > 72 * 3_600_000) {
          unscannedInterval = { start, end: gapEnd };
        }
      }
      const activePrefRow = db.prepare<[string], { activePrefId: string }>(
        'SELECT active_preference_version_id AS activePrefId FROM subscriptions WHERE id = ?',
      ).get(options.subscriptionId);
      committedPrefVersionId = activePrefRow?.activePrefId ?? status.preferenceVersionId;
      const { materials, mirrorDivergences } = recordNotices(db, {
        subscriptionId: options.subscriptionId, scanRunId: options.scanRunId,
        anchorUtc: scan.anchorUtc, localDate: result.window.end,
        activePreferenceVersionId: committedPrefVersionId,
      }, result.notices);
      markRecheckedNotices(db, options.subscriptionId, result.attemptedRecheckUrls);
      const { failedTasks, skippedTasks } = result.coverage;
      cache.commit(new Set([...failedTasks, ...skippedTasks].map(({ url }) => url)));
      const checkpoint = db.prepare(`
        INSERT INTO channel_checkpoints (id, subscription_id, channel_url, last_success_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (subscription_id, channel_url) DO UPDATE SET last_success_at = excluded.last_success_at,
          last_error_code = NULL, last_error_detail = NULL
      `);
      for (const url of result.completedChannels ?? []) {
        checkpoint.run(randomUUID(), options.subscriptionId, url, scan.anchorUtc);
      }
      if (result.incompleteChannels?.size) {
        const noteFailure = db.prepare(`
          INSERT INTO channel_checkpoints (id, subscription_id, channel_url, last_error_code, last_error_detail)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (subscription_id, channel_url) DO UPDATE SET
            last_error_code = excluded.last_error_code, last_error_detail = excluded.last_error_detail
        `);
        for (const [channel, { reason, taskUrl }] of result.incompleteChannels) {
          noteFailure.run(randomUUID(), options.subscriptionId, channel, reason, taskUrl);
        }
      }
      commitParsedAcquisition(db, options.scanRunId, result, new Date().toISOString(), materials, {
        displayStart: shiftLocalDate(result.window.end, -6),
        ...(unscannedInterval ? { unscannedInterval } : {}),
        ...(channelUnscannedIntervals?.length ? { channelUnscannedIntervals } : {}),
        ...(result.incompleteRechecks.length
          ? { incompleteRechecks: result.incompleteRechecks.map((item) => ({ ...item })) }
          : {}),
        ...(deferredRecheckCount > 0 ? { deferredRecheckCount } : {}),
        ...(result.authRequired
          ? { authRequired: true, authErrorUrls: result.authErrorUrls ?? [] }
          : {}),
        ...(mirrorDivergences.length
          ? { mirrorDivergences: mirrorDivergences.map((item) => ({ ...item })) }
          : {}),
      });
      const scope = result.scope;
      db.prepare(`
        UPDATE subscriptions SET scope_kind = ?, scope_origin = ?, scope_path_prefix = ? WHERE id = ?
      `).run(scope.kind, scope.origin, scope.pathPrefix, options.subscriptionId);
      return true;
    }).immediate();
    if (!committed) return;
  } catch (error) {
    if (lostOwnership.signal.aborted) return;
    finish(options.signal?.aborted ? 'cancelled' : 'acquire_failed', {
      errorCode: options.signal?.aborted ? 'cancelled' : 'acquisition_error',
    });
    throw error;
  } finally {
    clearInterval(heartbeat);
    releaseScan(db, options, owner);
  }
  if (options.signal?.aborted) return;
  await generateAndPublishDigest(db, {
    subscriptionId: options.subscriptionId, scanRunId: options.scanRunId,
    preferenceVersionId: committedPrefVersionId, model: options.model, signal: options.signal,
    clock: options.clock, onDigestUpdated: options.onDigestUpdated,
  });
}

export interface RefreshTrackerOptions extends Omit<RunInitialScanOptions, 'scanRunId'> {
  readonly scanAnchorUtc?: string;
  readonly trigger?: 'manual' | 'periodic' | 'reopen_catchup';
}

/** Registers a new running refresh scan_run synchronously before acquisition starts. */
export function beginRefresh(
  db: TrackerDatabase,
  options: Pick<RefreshTrackerOptions, 'subscriptionId' | 'scanAnchorUtc' | 'trigger' | 'clock'>,
): InitialScanJob {
  const { subscriptionId } = options;
  const scanRunId = randomUUID();
  const nowMs = (options.clock ?? Date.now)();
  const now = new Date(nowMs).toISOString();
  const anchor = options.scanAnchorUtc ?? now;
  db.transaction(() => {
    const status = readTrackerStatus(db, subscriptionId);
    if (!status) throw new Error('Unknown subscription.');
    if (status.scan?.status === 'running' && !recoverStalledScan(db, { subscriptionId, scanRunId: status.scan.id }, nowMs)) {
      throw new Error('A scan is already running for this subscription.');
    }
    const window = createPublicationWindow(anchor, status.siteTimezone);
    if (status.scan && Date.parse(anchor) < Date.parse(status.scan.anchorUtc)) {
      throw new Error('A refresh anchor cannot precede the previous scan.');
    }
    db.prepare(`
      INSERT INTO scan_runs (id, subscription_id, trigger_kind, status, anchor_utc,
        window_start_local_date, window_end_local_date, coverage_json, started_at)
      VALUES (?, ?, ?, 'running', ?, ?, ?, '{}', ?)
    `).run(scanRunId, subscriptionId, options.trigger ?? 'manual', anchor, window.start, window.end, now);
  }).immediate();
  return { subscriptionId, scanRunId };
}

export async function refreshTracker(db: TrackerDatabase, options: RefreshTrackerOptions): Promise<InitialScanJob> {
  const job = beginRefresh(db, options);
  await runInitialScan(db, { ...options, scanRunId: job.scanRunId });
  return job;
}

export interface UpdatePreferenceOptions {
  /** When false (default, per D3), existing cached notices retain their original bound preference and decision. */
  readonly applyToCached?: boolean;
}

export interface PreferenceVersionResult {
  readonly preferenceVersionId: string;
  readonly versionNo: number;
}

export function updateTrackerPreference(
  db: TrackerDatabase,
  subscriptionId: string,
  rawText: string,
  options: UpdatePreferenceOptions = {},
): PreferenceVersionResult {
  const now = new Date().toISOString();
  const preferenceVersionId = randomUUID();
  return db.transaction(() => {
    const sub = db.prepare<[string], { id: string }>('SELECT id FROM subscriptions WHERE id = ?').get(subscriptionId);
    if (!sub) throw new Error('Unknown subscription.');
    const latest = db.prepare<[string], { maxNo: number }>(
      'SELECT COALESCE(MAX(version_no), 0) AS maxNo FROM preference_versions WHERE subscription_id = ?',
    ).get(subscriptionId);
    const versionNo = (latest?.maxNo ?? 0) + 1;
    db.prepare(`
      INSERT INTO preference_versions (id, subscription_id, version_no, raw_text, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(preferenceVersionId, subscriptionId, versionNo, rawText, now);
    db.prepare(`
      UPDATE subscriptions SET active_preference_version_id = ?, updated_at = ? WHERE id = ?
    `).run(preferenceVersionId, now, subscriptionId);
    if (options.applyToCached) {
      db.prepare(`
        UPDATE messages
        SET evaluated_pref_version_id = ?, admission_status = 'pending', frozen_decision_json = NULL
        WHERE subscription_id = ?
      `).run(preferenceVersionId, subscriptionId);
    }
    return { preferenceVersionId, versionNo };
  }).immediate();
}

export interface RetryDigestOptions {
  readonly signal?: AbortSignal;
  readonly clock?: () => number;
  readonly onDigestUpdated?: (event: DigestUpdatedEvent) => void;
}

export async function retryTrackerDigest(
  db: TrackerDatabase,
  subscriptionId: string,
  model: DigestModel,
  options: RetryDigestOptions = {},
): Promise<DigestGenerationResult> {
  const status = readTrackerStatus(db, subscriptionId);
  const scan = status?.scan;
  if (!status || !scan || (scan.status !== 'acquired' && scan.status !== 'partial_acquired')) {
    throw new Error('A completed acquisition is required to retry generation.');
  }
  return generateAndPublishDigest(db, {
    subscriptionId, scanRunId: scan.id, model,
    preferenceVersionId: status.latestDigest?.status === 'model_failed'
      ? status.latestDigest.preferenceVersionId
      : status.preferenceVersionId,
    signal: options.signal, clock: options.clock, onDigestUpdated: options.onDigestUpdated,
  });
}

/** Recovers an interrupted or failed generation attempt from its persisted acquisition snapshot without re-fetching pages. */
export async function recoverPendingGeneration(
  db: TrackerDatabase,
  subscriptionId: string,
  model: DigestModel,
  options: RetryDigestOptions = {},
): Promise<DigestGenerationResult | undefined> {
  const clock = options.clock ?? Date.now;
  const recoverable = findRecoverableGeneration(db, subscriptionId, clock());
  if (!recoverable) return undefined;
  return generateAndPublishDigest(db, {
    subscriptionId,
    scanRunId: recoverable.scanRunId,
    preferenceVersionId: recoverable.preferenceVersionId,
    model,
    signal: options.signal,
    clock,
    onDigestUpdated: options.onDigestUpdated,
  });
}

export { grantExternalLlmConsent, revokeExternalLlmConsent };

/** Removes a subscription and its local state when no active scan lease is held. */
export function unsubscribeTracker(db: TrackerDatabase, subscriptionId: string, nowMs = Date.now()): void {
  db.transaction(() => {
    const existing = db.prepare<[string], { id: string }>('SELECT id FROM subscriptions WHERE id = ?').get(subscriptionId);
    if (!existing) throw new Error('Unknown subscription.');
    const activeLease = db.prepare<[string, number], { subscriptionId: string }>(
      'SELECT subscription_id AS subscriptionId FROM scan_leases WHERE subscription_id = ? AND expires_ms > ?',
    ).get(subscriptionId, nowMs);
    if (activeLease) throw new Error('Cannot unsubscribe while a scan is active.');
    db.prepare('UPDATE subscriptions SET active_digest_id = NULL WHERE id = ?').run(subscriptionId);
    db.prepare('DELETE FROM generation_attempts WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM digests WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM message_url_aliases WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM message_revisions WHERE message_id IN (SELECT id FROM messages WHERE subscription_id = ?)').run(subscriptionId);
    db.prepare('DELETE FROM messages WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM captured_materials WHERE scan_run_id IN (SELECT id FROM scan_runs WHERE subscription_id = ?)').run(subscriptionId);
    db.prepare('DELETE FROM channel_checkpoints WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM resource_cache WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM scan_leases WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM scan_runs WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM preference_versions WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM subscriptions WHERE id = ?').run(subscriptionId);
  }).immediate();
}
