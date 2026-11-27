import { canonicalizeUrl } from '../acquire/scheduler.ts';
import { parseDateStringToYmd } from '../parse/date-verifier.ts';
import type { VerifiedNotice } from '../parse/parsed-acquisition.ts';
import { recordNotices } from './messages.ts';
import type { TrackerDatabase } from './sqlite-store.ts';

function readLegacyNotice(row: { url: string; json: string }, windowEnd: string): VerifiedNotice | undefined {
  let value: unknown;
  try { value = JSON.parse(row.json); } catch { return; }
  if (!value || typeof value !== 'object') return;
  const { publishedAt, publishedEvidence, title, bodyText, contentScope, attachmentUrls, sourceChannels, messageId } =
    value as Record<string, unknown>;
  const url = canonicalizeUrl(row.url, row.url);
  if (!url || typeof messageId === 'string' || typeof title !== 'string' || !title.trim() ||
    typeof publishedAt !== 'string' || parseDateStringToYmd(publishedAt, 'UTC') !== publishedAt || publishedAt > windowEnd ||
    typeof publishedEvidence !== 'string' || !publishedEvidence.trim() || typeof bodyText !== 'string' ||
    (contentScope !== 'full_body' && contentScope !== 'title_only')) return;

  const links = (input: unknown): string[] => Array.isArray(input) ? input.flatMap((link: unknown) => {
    if (typeof link !== 'string') return [];
    const normalized = canonicalizeUrl(link, url.href);
    return normalized ? [normalized.href] : [];
  }) : [];
  return { originalUrl: url.href, publishedAt, publishedEvidence, title, bodyText, contentScope,
    attachmentUrls: links(attachmentUrls), sourceChannels: links(sourceChannels) };
}

/** Derive only evidence present in completed pre-M2 snapshots, without generating revisions or decisions. */
export function backfillLegacyNotices(db: TrackerDatabase): void {
  const scans = db.prepare<[], Parameters<typeof recordNotices>[1]>(`
    SELECT id AS scanRunId, subscription_id AS subscriptionId, anchor_utc AS anchorUtc,
      window_end_local_date AS localDate FROM scan_runs
    WHERE status IN ('acquired', 'partial_acquired') AND finished_at IS NOT NULL ORDER BY rowid
  `).all();
  const rows = db.prepare<[string], { url: string; json: string }>(`
    SELECT original_url AS url, payload_json AS json FROM captured_materials WHERE scan_run_id = ?
  `);
  for (const scan of scans) {
    if (parseDateStringToYmd(scan.localDate, 'UTC') !== scan.localDate) continue;
    const notices = rows.all(scan.scanRunId).flatMap((row) => {
      const notice = readLegacyNotice(row, scan.localDate);
      return notice ? [notice] : [];
    });
    if (notices.length) recordNotices(db, scan, notices, true);
  }
}
