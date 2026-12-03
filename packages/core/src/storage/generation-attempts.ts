import { randomUUID } from 'node:crypto';
import type { TrackerDatabase } from './sqlite-store.ts';

const attemptLeaseDurationMs = 30_000;
export const generationLeaseHeartbeatMs = 10_000;

export interface GenerationAttemptIdentity {
  readonly subscriptionId: string;
  readonly scanRunId: string;
  readonly preferenceVersionId: string;
}

export interface RecordedGenerationAttempt {
  readonly id: string;
  readonly ownerToken: string;
}

export function recoverExpiredGenerationAttempts(
  db: TrackerDatabase,
  subscriptionId: string,
  nowMs: number,
): number {
  return db.prepare(`
    UPDATE generation_attempts
    SET status = 'interrupted', finished_at = ?
    WHERE subscription_id = ? AND status = 'running' AND expires_ms <= ?
  `).run(new Date(nowMs).toISOString(), subscriptionId, nowMs).changes;
}

export function startGenerationAttempt(
  db: TrackerDatabase,
  target: GenerationAttemptIdentity,
  nowMs: number,
): RecordedGenerationAttempt {
  const id = randomUUID();
  const ownerToken = randomUUID();
  const nowIso = new Date(nowMs).toISOString();
  db.transaction(() => {
    recoverExpiredGenerationAttempts(db, target.subscriptionId, nowMs);
    db.prepare(`
      INSERT INTO generation_attempts (
        id, subscription_id, scan_run_id, preference_version_id, owner_token,
        status, expires_ms, started_at
      ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)
    `).run(
      id,
      target.subscriptionId,
      target.scanRunId,
      target.preferenceVersionId,
      ownerToken,
      nowMs + attemptLeaseDurationMs,
      nowIso,
    );
  }).immediate();
  return { id, ownerToken };
}

export function renewGenerationAttempt(
  db: TrackerDatabase,
  attempt: RecordedGenerationAttempt,
  nowMs: number,
): boolean {
  return db.prepare(`
    UPDATE generation_attempts
    SET expires_ms = ?
    WHERE id = ? AND owner_token = ? AND status = 'running' AND expires_ms > ?
  `).run(nowMs + attemptLeaseDurationMs, attempt.id, attempt.ownerToken, nowMs).changes === 1;
}

export function finishGenerationAttempt(
  db: TrackerDatabase,
  attempt: RecordedGenerationAttempt,
  status: 'completed' | 'failed' | 'interrupted',
  nowMs: number,
): void {
  db.prepare(`
    UPDATE generation_attempts
    SET status = ?, finished_at = ?
    WHERE id = ? AND owner_token = ? AND status = 'running'
  `).run(status, new Date(nowMs).toISOString(), attempt.id, attempt.ownerToken);
}

export function findRecoverableGeneration(
  db: TrackerDatabase,
  subscriptionId: string,
  nowMs: number,
): { readonly scanRunId: string; readonly preferenceVersionId: string } | undefined {
  return db.transaction(() => {
    recoverExpiredGenerationAttempts(db, subscriptionId, nowMs);
    const active = db.prepare<[string, number], { id: string }>(`
      SELECT id FROM generation_attempts
      WHERE subscription_id = ? AND status = 'running' AND expires_ms > ?
      LIMIT 1
    `).get(subscriptionId, nowMs);
    if (active) return undefined;

    const row = db.prepare<[string], {
      scanRunId: string;
      preferenceVersionId: string;
      activeScanRunId: string | null;
    }>(`
      SELECT ga.scan_run_id AS scanRunId, ga.preference_version_id AS preferenceVersionId,
        d.scan_run_id AS activeScanRunId
      FROM generation_attempts ga
      JOIN scan_runs sr ON sr.id = ga.scan_run_id AND sr.subscription_id = ga.subscription_id
      JOIN subscriptions s ON s.id = ga.subscription_id
      LEFT JOIN digests d ON d.id = s.active_digest_id
      WHERE ga.subscription_id = ?
        AND ga.status IN ('interrupted', 'failed')
        AND sr.status IN ('acquired', 'partial_acquired')
        AND sr.finished_at IS NOT NULL
      ORDER BY ga.rowid DESC
      LIMIT 1
    `).get(subscriptionId);
    if (!row || row.activeScanRunId === row.scanRunId) return undefined;
    return { scanRunId: row.scanRunId, preferenceVersionId: row.preferenceVersionId };
  }).immediate();
}
