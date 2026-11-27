import { randomUUID } from 'node:crypto';
import type { TrackerDatabase } from './sqlite-store.ts';

export interface ScanIdentity {
  readonly subscriptionId: string;
  readonly scanRunId: string;
}

const leaseDurationMs = 30_000;
export const leaseHeartbeatMs = 10_000;

export function claimScan(db: TrackerDatabase, scan: ScanIdentity, nowMs: number): string {
  const owner = randomUUID();
  const insert = db.prepare(`
    INSERT INTO scan_leases (subscription_id, scan_run_id, owner_token, expires_ms)
    SELECT subscription_id, id, ?, ? FROM scan_runs
    WHERE subscription_id = ? AND id = ? AND status = 'running'
    ON CONFLICT (subscription_id) DO NOTHING
  `).run(owner, nowMs + leaseDurationMs, scan.subscriptionId, scan.scanRunId);
  if (insert.changes !== 1) throw new Error('The scan already has an owner or is no longer running.');
  return owner;
}

export function renewScan(db: TrackerDatabase, scan: ScanIdentity, owner: string, nowMs: number): boolean {
  return db.prepare(`
    UPDATE scan_leases SET expires_ms = ?
    WHERE subscription_id = ? AND scan_run_id = ? AND owner_token = ? AND expires_ms > ?
  `).run(nowMs + leaseDurationMs, scan.subscriptionId, scan.scanRunId, owner, nowMs).changes === 1;
}

export function releaseScan(db: TrackerDatabase, scan: ScanIdentity, owner: string): void {
  db.prepare(`DELETE FROM scan_leases WHERE subscription_id = ? AND scan_run_id = ? AND owner_token = ?`)
    .run(scan.subscriptionId, scan.scanRunId, owner);
}

/** The caller holds the write transaction used to register the replacement run. */
export function recoverStalledScan(db: TrackerDatabase, scan: ScanIdentity, nowMs: number): boolean {
  const lease = db.prepare<[string, string], { owner: string; expiresMs: number }>(`
    SELECT owner_token AS owner, expires_ms AS expiresMs FROM scan_leases
    WHERE subscription_id = ? AND scan_run_id = ?
  `).get(scan.subscriptionId, scan.scanRunId);
  if (lease) {
    if (lease.expiresMs > nowMs) return false;
  } else {
    const run = db.prepare<[string, string], { startedAt: string }>(`
      SELECT started_at AS startedAt FROM scan_runs WHERE subscription_id = ? AND id = ? AND status = 'running'
    `).get(scan.subscriptionId, scan.scanRunId);
    if (!run || !(Date.parse(run.startedAt) + leaseDurationMs <= nowMs)) return false;
  }
  const changed = db.prepare(`
    UPDATE scan_runs SET status = 'cancelled', coverage_json = '{"errorCode":"scan_interrupted"}', finished_at = ?
    WHERE subscription_id = ? AND id = ? AND status = 'running'
  `).run(new Date(nowMs).toISOString(), scan.subscriptionId, scan.scanRunId).changes;
  if (changed && lease) releaseScan(db, scan, lease.owner);
  return changed === 1;
}
