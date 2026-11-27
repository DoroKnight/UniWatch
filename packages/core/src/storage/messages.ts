import { createHash, randomUUID } from 'node:crypto';
import { isVerificationPage } from '../acquire/verification-page.ts';
import { DIGEST_DECISION_POLICY_VERSION } from '../digest/prompt-pack.ts';
import type { PublicationWindow } from '../parse/date-verifier.ts';
import {
  extractNoticeFacts, findNoticeChanges, hasNoticeTextChanges, type NoticeFacts,
} from '../parse/notice-changes.ts';
import type { VerifiedNotice } from '../parse/parsed-acquisition.ts';
import type { AcquisitionSnapshot, TrackerDatabase } from './sqlite-store.ts';

interface MessageScan {
  readonly subscriptionId: string;
  readonly scanRunId: string;
  readonly anchorUtc: string;
  readonly localDate: string;
  readonly activePreferenceVersionId?: string;
}

interface StoredMessage {
  id: string;
  canonicalUrl: string;
  contentFingerprint: string | null;
  cleanedBody: string | null;
  contentScope: 'full_body' | 'partial_body' | 'title_only';
  publishedAt: string;
  publishedEvidence: string | null;
  effectiveAt: string;
  lastMajorUpdateAt: string | null;
  factsJson: string;
  sourceChannelsJson: string;
  firstSeenScanId: string;
}

export interface MirrorDivergenceRecord {
  readonly primaryUrl: string;
  readonly aliasUrl: string;
  readonly reason: 'mirror_content_diverged';
}

export interface ActiveNoticesResult {
  readonly items: readonly { url: string; publishedAt: string; publishedEvidence: string; title: string }[];
  readonly deferredCount: number;
  readonly verificationChannels: ReadonlySet<string>;
}

export function activeNotices(
  db: TrackerDatabase,
  subscriptionId: string,
  window: PublicationWindow,
  limit = 15,
): ActiveNoticesResult {
  const rows = db.prepare<[string, string, string], {
    url: string; publishedAt: string; publishedEvidence: string; title: string; sourceChannelsJson: string;
  }>(`
    SELECT canonical_url AS url, published_at AS publishedAt, published_evidence AS publishedEvidence, title,
      source_channels_json AS sourceChannelsJson
    FROM messages
    WHERE subscription_id = ? AND published_at IS NOT NULL AND published_evidence IS NOT NULL
      AND (effective_at >= ? OR json_extract(key_dates_json, '$.deadline') >= ?)
    ORDER BY last_recheck_seq ASC, canonical_url ASC
  `).all(subscriptionId, shiftLocalDate(window.end, -6), window.end);
  const items: ActiveNoticesResult['items'][number][] = [];
  const verificationChannels = new Set<string>();
  for (const { sourceChannelsJson, ...item } of rows) {
    if (!isVerificationPage(item.url)) {
      items.push(item);
    } else if (item.publishedAt >= window.start) {
      for (const channel of JSON.parse(sourceChannelsJson) as string[]) {
        verificationChannels.add(channel);
      }
    }
  }
  return {
    items: items.slice(0, limit),
    deferredCount: Math.max(0, items.length - limit),
    verificationChannels,
  };
}

export function markRecheckedNotices(
  db: TrackerDatabase,
  subscriptionId: string,
  urls: readonly string[],
): void {
  if (urls.length === 0) return;
  const maxRow = db.prepare<[string], { maxSeq: number }>(
    'SELECT COALESCE(MAX(last_recheck_seq), 0) AS maxSeq FROM messages WHERE subscription_id = ?',
  ).get(subscriptionId);
  const nextSeq = (maxRow?.maxSeq ?? 0) + 1;
  const update = db.prepare(
    'UPDATE messages SET last_recheck_seq = ? WHERE subscription_id = ? AND canonical_url = ?',
  );
  for (const url of urls) {
    update.run(nextSeq, subscriptionId, url);
  }
}

export function shiftLocalDate(date: string, days: number): string {
  const calendar = new Date(date + 'T00:00:00Z');
  calendar.setUTCDate(calendar.getUTCDate() + days);
  return calendar.toISOString().slice(0, 10);
}

function normalizeBodyFingerprint(bodyText: string): string | null {
  const normalized = bodyText.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return createHash('sha256').update(normalized).digest('hex');
}

export interface RecordNoticesResult {
  readonly materials: AcquisitionSnapshot['materials'];
  readonly mirrorDivergences: readonly MirrorDivergenceRecord[];
}

export function recordNotices(
  db: TrackerDatabase, scan: MessageScan, notices: readonly VerifiedNotice[],
  seedOnly = false,
): RecordNoticesResult {
  const getByUrl = db.prepare<[string, string], StoredMessage>(`
    SELECT id, canonical_url AS canonicalUrl, content_fingerprint AS contentFingerprint,
      cleaned_body AS cleanedBody, content_scope AS contentScope,
      published_at AS publishedAt, published_evidence AS publishedEvidence,
      effective_at AS effectiveAt, last_major_update_at AS lastMajorUpdateAt,
      key_dates_json AS factsJson, source_channels_json AS sourceChannelsJson, first_seen_scan_id AS firstSeenScanId
    FROM messages WHERE subscription_id = ? AND canonical_url = ?
  `);
  const getByAlias = seedOnly ? undefined : db.prepare<[string, string], StoredMessage>(`
    SELECT m.id, m.canonical_url AS canonicalUrl, m.content_fingerprint AS contentFingerprint,
      m.cleaned_body AS cleanedBody, m.content_scope AS contentScope,
      m.published_at AS publishedAt, m.published_evidence AS publishedEvidence,
      m.effective_at AS effectiveAt, m.last_major_update_at AS lastMajorUpdateAt,
      m.key_dates_json AS factsJson, m.source_channels_json AS sourceChannelsJson, m.first_seen_scan_id AS firstSeenScanId
    FROM message_url_aliases a
    JOIN messages m ON m.id = a.message_id
    WHERE a.subscription_id = ? AND a.alias_url = ?
  `);
  const findByFingerprint = seedOnly ? undefined : db.prepare<[string, string, string], StoredMessage>(`
    SELECT id, canonical_url AS canonicalUrl, content_fingerprint AS contentFingerprint,
      cleaned_body AS cleanedBody, content_scope AS contentScope,
      published_at AS publishedAt, published_evidence AS publishedEvidence,
      effective_at AS effectiveAt, last_major_update_at AS lastMajorUpdateAt,
      key_dates_json AS factsJson, source_channels_json AS sourceChannelsJson, first_seen_scan_id AS firstSeenScanId
    FROM messages
    WHERE subscription_id = ? AND published_at = ? AND content_fingerprint = ?
    ORDER BY canonical_url ASC
  `);
  const insertAlias = seedOnly ? undefined : db.prepare(`
    INSERT INTO message_url_aliases (subscription_id, alias_url, message_id, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (subscription_id, alias_url) DO NOTHING
  `);
  const mergeChannels = db.prepare(`
    UPDATE messages SET source_channels_json = ?, last_seen_scan_id = ? WHERE id = ?
  `);
  const clearFrozenOnRevision = seedOnly ? undefined : db.prepare(`
    UPDATE messages SET admission_status = 'pending', frozen_decision_json = NULL WHERE id = ?
  `);
  const upsert = db.prepare(`
    INSERT INTO messages (id, subscription_id, canonical_url, content_fingerprint, title, published_at,
      published_precision, published_evidence, last_major_update_at, effective_at, key_dates_json,
      content_scope, access_level, cleaned_body, attachments_json, source_channels_json,
      evaluated_pref_version_id, admission_status, first_seen_scan_id, last_seen_scan_id, expires_at)
    VALUES (@id, @subscriptionId, @url, @fingerprint, @title, @publishedAt,
      'date', @publishedEvidence, @lastMajorUpdateAt, @effectiveAt, @facts,
      @contentScope, @accessLevel, @bodyText, @attachments, @channels,
      @evaluatedPrefVersionId, 'pending', @firstSeenScanId, @scanRunId, @expiresAt)
    ON CONFLICT (subscription_id, canonical_url) DO UPDATE SET
      title = CASE WHEN excluded.content_scope = 'full_body' THEN excluded.title ELSE messages.title END,
      cleaned_body = CASE WHEN excluded.content_scope = 'full_body' THEN excluded.cleaned_body ELSE messages.cleaned_body END,
      attachments_json = CASE WHEN excluded.content_scope = 'full_body' THEN excluded.attachments_json ELSE messages.attachments_json END,
      content_fingerprint = coalesce(excluded.content_fingerprint, messages.content_fingerprint),
      content_scope = CASE WHEN excluded.content_scope = 'full_body' THEN excluded.content_scope ELSE messages.content_scope END,
      access_level = CASE WHEN messages.access_level = 'authenticated' OR excluded.access_level = 'authenticated' THEN 'authenticated' ELSE 'public' END,
      evaluated_pref_version_id = coalesce(messages.evaluated_pref_version_id, excluded.evaluated_pref_version_id),
      last_major_update_at = excluded.last_major_update_at, effective_at = excluded.effective_at,
      key_dates_json = excluded.key_dates_json, source_channels_json = excluded.source_channels_json,
      last_seen_scan_id = excluded.last_seen_scan_id, expires_at = excluded.expires_at
  `);
  const revise = db.prepare(`
    INSERT INTO message_revisions (id, message_id, scan_run_id, detected_at, change_kind,
      diff_summary, before_snapshot_json, after_snapshot_json)
    VALUES (?, ?, ?, ?, 'major_fact_change', ?, ?, ?)
  `);

  const changesByMessage = new Map<string, {
    isNew: boolean;
    changes: ReturnType<typeof findNoticeChanges>;
    textChangePendingReview: boolean;
  }>();
  const mirrorDivergences: MirrorDivergenceRecord[] = [];
  for (const { originalUrl, ...notice } of notices) {
    const observed = extractNoticeFacts(notice.bodyText);
    const fingerprint = normalizeBodyFingerprint(notice.bodyText);

    const direct = getByUrl.get(scan.subscriptionId, originalUrl);
    const aliased = !direct && getByAlias ? getByAlias.get(scan.subscriptionId, originalUrl) : undefined;

    if (aliased) {
      // Known mirror alias: never overwrite primary URL or primary facts if mirror diverges.
      const primaryFacts = JSON.parse(aliased.factsJson) as NoticeFacts;
      const factDiff = findNoticeChanges(primaryFacts, observed);
      const fingerprintDiff = Boolean(fingerprint && aliased.contentFingerprint && fingerprint !== aliased.contentFingerprint);
      const previousSources = JSON.parse(aliased.sourceChannelsJson) as string[];
      const merged = [...new Set([...previousSources, ...notice.sourceChannels])].sort();
      mergeChannels.run(JSON.stringify(merged), scan.scanRunId, aliased.id);
      if (factDiff.length > 0 || fingerprintDiff) {
        mirrorDivergences.push({
          primaryUrl: aliased.canonicalUrl,
          aliasUrl: originalUrl,
          reason: 'mirror_content_diverged',
        });
      }
      continue;
    }

    if (!direct && !seedOnly && fingerprint && findByFingerprint && insertAlias) {
      const sameBodyCandidates = findByFingerprint.all(scan.subscriptionId, notice.publishedAt, fingerprint);
      const match = sameBodyCandidates.find((candidate) => {
        const candidateFacts = JSON.parse(candidate.factsJson) as NoticeFacts;
        return findNoticeChanges(candidateFacts, observed).length === 0;
      });
      if (match) {
        insertAlias.run(scan.subscriptionId, originalUrl, match.id, scan.anchorUtc);
        const previousSources = JSON.parse(match.sourceChannelsJson) as string[];
        const merged = [...new Set([...previousSources, ...notice.sourceChannels])].sort();
        mergeChannels.run(JSON.stringify(merged), scan.scanRunId, match.id);
        continue;
      }
    }

    const previous = direct;
    if (seedOnly && previous) continue;
    const before = previous ? JSON.parse(previous.factsJson) as NoticeFacts : {};
    const facts = { ...before, ...observed };
    if (before.event_time && observed.event_time?.length === 10 && before.event_time.startsWith(observed.event_time)) {
      facts.event_time = before.event_time;
    }
    const changes = findNoticeChanges(before, observed);
    const updated = changes.length > 0;
    const scopeUpgraded = Boolean(previous && previous.contentScope !== 'full_body' && notice.contentScope === 'full_body');
    const textChangePendingReview = Boolean(
      !updated && previous?.cleanedBody && notice.bodyText && hasNoticeTextChanges(previous.cleanedBody, notice.bodyText),
    );
    const id = previous?.id ?? randomUUID();
    const publishedAt = previous?.publishedAt ?? notice.publishedAt;
    const publishedEvidence = previous?.publishedEvidence ?? notice.publishedEvidence;
    const lastMajorUpdateAt = updated ? scan.anchorUtc : previous?.lastMajorUpdateAt ?? null;
    const effectiveAt = updated && scan.localDate > publishedAt ? scan.localDate : previous?.effectiveAt ?? publishedAt;
    const previousSources = previous ? JSON.parse(previous.sourceChannelsJson) as string[] : [];
    const sourceChannels = [...new Set([...previousSources, ...notice.sourceChannels])].sort();
    upsert.run({
      ...scan, id, url: originalUrl, fingerprint, title: notice.title, publishedAt, publishedEvidence,
      lastMajorUpdateAt, effectiveAt, facts: JSON.stringify(facts), contentScope: notice.contentScope,
      accessLevel: notice.accessLevel ?? 'public',
      bodyText: notice.bodyText, attachments: JSON.stringify(notice.attachmentUrls), channels: JSON.stringify(sourceChannels),
      evaluatedPrefVersionId: seedOnly ? null : (scan.activePreferenceVersionId ?? null),
      firstSeenScanId: previous?.firstSeenScanId ?? scan.scanRunId, expiresAt: shiftLocalDate(effectiveAt, 13),
    });
    if (updated) {
      revise.run(randomUUID(), id, scan.scanRunId, scan.anchorUtc,
        JSON.stringify(changes), JSON.stringify(before), JSON.stringify(facts));
    }
    if (updated || scopeUpgraded) {
      clearFrozenOnRevision?.run(id);
    }
    const priorEntry = changesByMessage.get(id);
    changesByMessage.set(id, {
      isNew: priorEntry ? priorEntry.isNew : !previous,
      changes: priorEntry && priorEntry.changes.length > 0 ? priorEntry.changes : changes,
      textChangePendingReview: priorEntry ? (priorEntry.textChangePendingReview || textChangePendingReview) : textChangePendingReview,
    });
  }

  if (seedOnly) return { materials: [], mirrorDivergences };

  const expandedStart = shiftLocalDate(scan.localDate, -6);
  const rows = db.prepare<[string, string, string, string], {
    id: string; url: string; title: string; publishedAt: string; publishedEvidence: string | null;
    effectiveAt: string; contentScope: 'full_body' | 'partial_body' | 'title_only';
    accessLevel: 'public' | 'authenticated';
    bodyText: string | null; attachments: string; channels: string;
    evaluatedPrefVersionId: string | null; admissionStatus: string; frozenDecisionJson: string | null;
  }>(`
    SELECT id, canonical_url AS url, title, published_at AS publishedAt, published_evidence AS publishedEvidence,
      effective_at AS effectiveAt, content_scope AS contentScope, access_level AS accessLevel, cleaned_body AS bodyText,
      attachments_json AS attachments, source_channels_json AS channels,
      evaluated_pref_version_id AS evaluatedPrefVersionId, admission_status AS admissionStatus,
      frozen_decision_json AS frozenDecisionJson
    FROM messages WHERE subscription_id = ? AND expires_at >= ? AND effective_at <= ?
      AND (effective_at >= ? OR admission_status = 'included')
    ORDER BY effective_at DESC, canonical_url
  `).all(scan.subscriptionId, scan.localDate, scan.localDate, expandedStart).filter(({ url }) => !isVerificationPage(url));
  const materials = rows.map(({
    id, url, attachments, channels, bodyText, evaluatedPrefVersionId, admissionStatus, frozenDecisionJson, ...notice
  }) => {
    const archiveOnly = notice.effectiveAt < expandedStart;
    const changeInfo = changesByMessage.get(id) ?? { isNew: false, changes: [], textChangePendingReview: false };
    let frozenDecision: {
      decision: 'included' | 'excluded' | 'uncertain';
      summary: string;
      focus: boolean;
      policyVersion: number;
    } | undefined;
    if (!archiveOnly && changeInfo.changes.length === 0 && admissionStatus !== 'pending' && frozenDecisionJson) {
      try {
        const parsed = JSON.parse(frozenDecisionJson) as {
          decision?: unknown; summary?: unknown; focus?: unknown; policyVersion?: unknown;
        };
        if (
          parsed.policyVersion === DIGEST_DECISION_POLICY_VERSION &&
          (parsed.decision === 'included' || parsed.decision === 'excluded' || parsed.decision === 'uncertain') &&
          typeof parsed.summary === 'string' && typeof parsed.focus === 'boolean'
        ) {
          frozenDecision = {
            decision: parsed.decision,
            summary: parsed.summary,
            focus: parsed.focus,
            policyVersion: DIGEST_DECISION_POLICY_VERSION,
          };
        }
      } catch {
        // Re-evaluate if frozen decision cannot be decoded.
      }
    }
    return {
      key: url, originalUrl: url,
      payload: { ...notice, messageId: id, archiveOnly,
        bodyText: archiveOnly ? '' : bodyText ?? '',
        attachmentUrls: archiveOnly ? [] : JSON.parse(attachments) as string[],
        sourceChannels: JSON.parse(channels) as string[],
        ...(evaluatedPrefVersionId ? { preferenceVersionId: evaluatedPrefVersionId } : {}),
        ...(frozenDecision ? { frozenDecision } : {}),
        ...changeInfo,
      },
    };
  });
  return { materials, mirrorDivergences };
}
