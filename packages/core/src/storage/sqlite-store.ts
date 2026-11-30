import Database from 'better-sqlite3';
import { renderDecayedDigest, type StoredDigestRenderData } from '../digest/validator.ts';
import { createPublicationWindow } from '../parse/date-verifier.ts';
import { migrate } from './migrations.ts';

export type TrackerDatabase = Database.Database;

type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
type JsonObject = { readonly [key: string]: JsonValue };

export interface AcquisitionSnapshot {
  scanRunId: string;
  status: 'acquired' | 'partial_acquired';
  finishedAt: string;
  window?: { readonly start: string; readonly end: string };
  coverage: JsonObject;
  materials: readonly {
    key: string;
    originalUrl: string;
    payload: JsonObject;
  }[];
}

export interface DigestPublication {
  id: string;
  subscriptionId: string;
  scanRunId: string;
  preferenceVersionId: string;
  modelId: string;
  brief: JsonObject;
  fullMarkdown: string;
  citedMessageIds: readonly string[];
  createdAt: string;
  expectedActiveDigestId?: string | null;
  renderData?: StoredDigestRenderData;
}

export interface ReadActiveDigestOptions {
  /** When set, evaluates pure local-calendar-day decay (7d expanded / 8-14d archive / >14d expired) without mutating stored rows. */
  readonly asOfUtc?: string;
}

export function openTrackerDatabase(path: string): TrackerDatabase {
  const db = new Database(path);
  try {
    if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') {
      throw new Error('Tracker storage requires a local SQLite file that supports WAL.');
    }
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function commitAcquisition(db: TrackerDatabase, snapshot: AcquisitionSnapshot): void {
  db.transaction(() => {
    const update = db.prepare(`
      UPDATE scan_runs
      SET status = @status, coverage_json = @coverage, finished_at = @finishedAt
      WHERE id = @scanRunId AND status = 'running'
        AND (@windowStart IS NULL OR (
          window_start_local_date = @windowStart AND window_end_local_date = @windowEnd
        ))
    `).run({
      status: snapshot.status,
      coverage: JSON.stringify(snapshot.coverage),
      finishedAt: snapshot.finishedAt,
      scanRunId: snapshot.scanRunId,
      windowStart: snapshot.window?.start ?? null,
      windowEnd: snapshot.window?.end ?? null,
    });
    if (update.changes !== 1) {
      throw new Error('A running acquisition matching the snapshot window is required.');
    }

    const insert = db.prepare(`
      INSERT INTO captured_materials (scan_run_id, material_key, original_url, payload_json)
      VALUES (?, ?, ?, ?)
    `);
    for (const material of snapshot.materials) {
      insert.run(snapshot.scanRunId, material.key, material.originalUrl, JSON.stringify(material.payload));
    }
  }).immediate();
}

/** Reads the completed snapshot that can be reused when generation is retried. */
export function readAcquisitionSnapshot(
  db: TrackerDatabase,
  scanRunId: string,
  subscriptionId?: string,
): AcquisitionSnapshot | undefined {
  const run = db.prepare<{ scanRunId: string; subscriptionId: string | null }, {
    status: AcquisitionSnapshot['status'];
    finished_at: string;
    window_start_local_date: string;
    window_end_local_date: string;
    coverage_json: string;
  }>(`
    SELECT status, finished_at, window_start_local_date, window_end_local_date, coverage_json
    FROM scan_runs
    WHERE id = @scanRunId AND (@subscriptionId IS NULL OR subscription_id = @subscriptionId)
      AND status IN ('acquired', 'partial_acquired') AND finished_at IS NOT NULL
  `).get({ scanRunId, subscriptionId: subscriptionId ?? null });
  if (!run) return undefined;

  const rows = db.prepare<[string], {
    material_key: string;
    original_url: string;
    payload_json: string;
  }>(`
    SELECT material_key, original_url, payload_json
    FROM captured_materials WHERE scan_run_id = ? ORDER BY material_key
  `).all(scanRunId);
  return {
    scanRunId,
    status: run.status,
    finishedAt: run.finished_at,
    window: { start: run.window_start_local_date, end: run.window_end_local_date },
    coverage: JSON.parse(run.coverage_json) as JsonObject,
    materials: rows.map((row) => ({
      key: row.material_key,
      originalUrl: row.original_url,
      payload: JSON.parse(row.payload_json) as JsonObject,
    })),
  };
}

/** Persists a digest after the caller has validated both rendered summaries. */
export function publishDigest(db: TrackerDatabase, digest: DigestPublication, admissions: readonly {
  id: string;
  status: 'included' | 'excluded' | 'uncertain';
  frozenDecision?: {
    readonly decision: 'included' | 'excluded' | 'uncertain';
    readonly summary: string;
    readonly focus: boolean;
    readonly policyVersion?: number;
  };
}[] = []): void {
  db.transaction(() => {
    const scan = db.prepare(`
      SELECT id FROM scan_runs
      WHERE id = ? AND subscription_id = ? AND status IN ('acquired', 'partial_acquired')
    `).get(digest.scanRunId, digest.subscriptionId);
    if (!scan) throw new Error('A completed acquisition is required to publish a digest.');

    db.prepare(`
      INSERT INTO digests (
        id, subscription_id, scan_run_id, preference_version_id, status, model_id,
        brief_json, full_markdown, cited_message_ids_json, render_data_json, created_at
      )
      VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)
    `).run(
      digest.id, digest.subscriptionId, digest.scanRunId, digest.preferenceVersionId,
      digest.modelId, JSON.stringify(digest.brief), digest.fullMarkdown,
      JSON.stringify(digest.citedMessageIds),
      digest.renderData ? JSON.stringify(digest.renderData) : null,
      digest.createdAt,
    );

    const updated = db.prepare(`
      UPDATE subscriptions SET active_digest_id = @id, updated_at = @createdAt
      WHERE id = @subscriptionId
        AND (@guardActive = 0 OR active_digest_id IS @expectedActiveDigestId)
        AND NOT EXISTS (
          SELECT 1 FROM digests active JOIN scan_runs newer ON newer.id = active.scan_run_id
          WHERE active.id = subscriptions.active_digest_id
            AND newer.rowid > (SELECT rowid FROM scan_runs WHERE id = @scanRunId)
        )
    `).run({
      id: digest.id,
      createdAt: digest.createdAt,
      subscriptionId: digest.subscriptionId,
      scanRunId: digest.scanRunId,
      guardActive: digest.expectedActiveDigestId === undefined ? 0 : 1,
      expectedActiveDigestId: digest.expectedActiveDigestId ?? null,
    });
    if (updated.changes !== 1) throw new Error('The active digest changed while generation was running.');
    if (admissions.length) {
      const save = db.prepare(`
        UPDATE messages
        SET admission_status = ?, frozen_decision_json = coalesce(?, frozen_decision_json)
        WHERE id = ? AND subscription_id = ?
          AND (SELECT rowid FROM scan_runs WHERE id = messages.last_seen_scan_id) <=
              (SELECT rowid FROM scan_runs WHERE id = ?)
      `);
      for (const { id, status, frozenDecision } of admissions) {
        save.run(
          status,
          frozenDecision ? JSON.stringify(frozenDecision) : null,
          id,
          digest.subscriptionId,
          digest.scanRunId,
        );
      }
    }
  }).immediate();
}

export function readDigestContext(db: TrackerDatabase, subscriptionId: string, preferenceVersionId: string) {
  return db.prepare<[string, string], {
    entryUrl: string;
    preference: string;
    activeDigestId: string | null;
    externalLlmConsentAt: string | null;
  }>(`
    SELECT s.entry_url AS entryUrl, p.raw_text AS preference, s.active_digest_id AS activeDigestId,
      s.external_llm_consent_at AS externalLlmConsentAt
    FROM subscriptions s JOIN preference_versions p ON p.subscription_id = s.id
    WHERE s.id = ? AND p.id = ?
  `).get(subscriptionId, preferenceVersionId);
}

/** Records explicit user consent (D4) before sending authenticated notices to an external cloud model. */
export function grantExternalLlmConsent(
  db: TrackerDatabase,
  subscriptionId: string,
  grantedAt = new Date().toISOString(),
): void {
  const result = db.prepare(`
    UPDATE subscriptions SET external_llm_consent_at = ?, updated_at = ? WHERE id = ?
  `).run(grantedAt, grantedAt, subscriptionId);
  if (result.changes !== 1) throw new Error('Unknown subscription.');
}

/** Revokes external cloud LLM consent for a subscription (D4). */
export function revokeExternalLlmConsent(
  db: TrackerDatabase,
  subscriptionId: string,
  revokedAt = new Date().toISOString(),
): void {
  const result = db.prepare(`
    UPDATE subscriptions SET external_llm_consent_at = NULL, updated_at = ? WHERE id = ?
  `).run(revokedAt, subscriptionId);
  if (result.changes !== 1) throw new Error('Unknown subscription.');
}

export function readPreferenceText(
  db: TrackerDatabase,
  subscriptionId: string,
  preferenceVersionId: string,
): string | undefined {
  const row = db.prepare<[string, string], { rawText: string }>(`
    SELECT raw_text AS rawText FROM preference_versions
    WHERE subscription_id = ? AND id = ?
  `).get(subscriptionId, preferenceVersionId);
  return row?.rawText;
}

export function recordDigestFailure(
  db: TrackerDatabase,
  attempt: Pick<DigestPublication, 'id' | 'subscriptionId' | 'scanRunId' | 'preferenceVersionId' | 'modelId' | 'createdAt'>
    & { readonly errorCode: string; readonly errorMessage: string },
): void {
  db.prepare(`
    INSERT INTO digests (
      id, subscription_id, scan_run_id, preference_version_id, status, model_id,
      error_code, error_message, created_at
    )
    VALUES (?, ?, ?, ?, 'model_failed', ?, ?, ?, ?)
  `).run(
    attempt.id, attempt.subscriptionId, attempt.scanRunId, attempt.preferenceVersionId,
    attempt.modelId, attempt.errorCode, attempt.errorMessage, attempt.createdAt,
  );
}

export function readActiveDigest(
  db: TrackerDatabase,
  subscriptionId: string,
  options?: ReadActiveDigestOptions,
): DigestPublication | undefined {
  const row = db.prepare<[string], {
    id: string; scanRunId: string; preferenceVersionId: string; modelId: string;
    brief: string; fullMarkdown: string; citations: string; renderDataJson: string | null;
    siteTimezone: string; createdAt: string;
  }>(`
    SELECT d.id, d.scan_run_id AS scanRunId, d.preference_version_id AS preferenceVersionId,
      d.model_id AS modelId, d.brief_json AS brief, d.full_markdown AS fullMarkdown,
      d.cited_message_ids_json AS citations, d.render_data_json AS renderDataJson,
      s.site_timezone AS siteTimezone, d.created_at AS createdAt
    FROM subscriptions s JOIN digests d ON d.id = s.active_digest_id AND d.subscription_id = s.id
    WHERE s.id = ? AND d.status = 'ready'
  `).get(subscriptionId);
  if (!row) return undefined;
  const { brief, citations, renderDataJson, siteTimezone, ...published } = row;
  if (options?.asOfUtc && renderDataJson) {
    const asOfLocalDate = createPublicationWindow(options.asOfUtc, siteTimezone).end;
    const renderData = JSON.parse(renderDataJson) as StoredDigestRenderData;
    const decayed = renderDecayedDigest(renderData, asOfLocalDate);
    return {
      ...published,
      subscriptionId,
      brief: decayed.brief as unknown as JsonObject,
      fullMarkdown: decayed.fullMarkdown,
      citedMessageIds: decayed.citedMessageIds,
      renderData: decayed.renderData,
    };
  }
  return {
    ...published, subscriptionId,
    brief: JSON.parse(brief) as JsonObject,
    citedMessageIds: JSON.parse(citations) as readonly string[],
    ...(renderDataJson ? { renderData: JSON.parse(renderDataJson) as StoredDigestRenderData } : {}),
  };
}
