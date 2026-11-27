import type Database from 'better-sqlite3';
import { backfillLegacyNotices } from './legacy-notices.ts';

const initialSchema = `
  CREATE TABLE subscriptions (
    id TEXT PRIMARY KEY,
    entry_url TEXT NOT NULL,
    site_name TEXT,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('same_origin', 'path_prefix')),
    scope_origin TEXT NOT NULL,
    scope_path_prefix TEXT NOT NULL DEFAULT '/',
    site_timezone TEXT NOT NULL,
    timezone_source TEXT NOT NULL,
    active_preference_version_id TEXT NOT NULL,
    active_digest_id TEXT,
    external_llm_consent_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (id, active_preference_version_id)
      REFERENCES preference_versions (subscription_id, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (id, active_digest_id) REFERENCES digests (subscription_id, id)
  );

  CREATE TABLE preference_versions (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    version_no INTEGER NOT NULL CHECK (version_no >= 1),
    raw_text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (subscription_id, id),
    UNIQUE (subscription_id, version_no)
  );

  CREATE TABLE channel_checkpoints (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    channel_url TEXT NOT NULL,
    channel_label TEXT,
    last_success_at TEXT,
    etag TEXT,
    last_modified TEXT,
    last_error_code TEXT,
    last_error_detail TEXT,
    UNIQUE (subscription_id, channel_url)
  );

  CREATE TABLE scan_runs (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('initial', 'periodic', 'reopen_catchup', 'manual')),
    status TEXT NOT NULL CHECK (status IN (
      'running', 'acquired', 'partial_acquired', 'acquire_failed', 'cancelled'
    )),
    anchor_utc TEXT NOT NULL,
    window_start_local_date TEXT NOT NULL,
    window_end_local_date TEXT NOT NULL,
    coverage_json TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE (subscription_id, id)
  );

  CREATE TABLE captured_materials (
    scan_run_id TEXT NOT NULL REFERENCES scan_runs (id),
    material_key TEXT NOT NULL,
    original_url TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (scan_run_id, material_key)
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    canonical_url TEXT NOT NULL,
    content_fingerprint TEXT,
    title TEXT NOT NULL,
    published_at TEXT,
    published_precision TEXT NOT NULL CHECK (published_precision IN ('date', 'datetime', 'unknown')),
    published_evidence TEXT,
    last_major_update_at TEXT,
    effective_at TEXT NOT NULL,
    key_dates_json TEXT NOT NULL,
    content_scope TEXT NOT NULL CHECK (content_scope IN ('full_body', 'partial_body', 'title_only')),
    access_level TEXT NOT NULL CHECK (access_level IN ('public', 'authenticated')),
    cleaned_body TEXT,
    attachments_json TEXT NOT NULL,
    source_channels_json TEXT NOT NULL,
    evaluated_pref_version_id TEXT,
    admission_status TEXT NOT NULL CHECK (admission_status IN ('pending', 'included', 'excluded', 'uncertain')),
    topic_group TEXT,
    uncertainty_reason TEXT,
    fact_card_json TEXT,
    first_seen_scan_id TEXT NOT NULL,
    last_seen_scan_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (subscription_id, canonical_url),
    FOREIGN KEY (subscription_id, evaluated_pref_version_id)
      REFERENCES preference_versions (subscription_id, id),
    FOREIGN KEY (subscription_id, first_seen_scan_id) REFERENCES scan_runs (subscription_id, id),
    FOREIGN KEY (subscription_id, last_seen_scan_id) REFERENCES scan_runs (subscription_id, id)
  );

  CREATE TABLE message_revisions (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages (id),
    scan_run_id TEXT NOT NULL REFERENCES scan_runs (id),
    detected_at TEXT NOT NULL,
    change_kind TEXT NOT NULL CHECK (change_kind IN ('major_fact_change', 'minor_cosmetic')),
    diff_summary TEXT NOT NULL,
    before_snapshot_json TEXT NOT NULL,
    after_snapshot_json TEXT NOT NULL
  );

  CREATE TABLE digests (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    scan_run_id TEXT NOT NULL,
    preference_version_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ready', 'model_failed')),
    model_id TEXT NOT NULL,
    brief_json TEXT,
    full_markdown TEXT,
    cited_message_ids_json TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (subscription_id, id),
    FOREIGN KEY (subscription_id, scan_run_id) REFERENCES scan_runs (subscription_id, id),
    FOREIGN KEY (subscription_id, preference_version_id)
      REFERENCES preference_versions (subscription_id, id)
  );
`;

const incrementalSchema = `
  CREATE UNIQUE INDEX message_revision_per_scan ON message_revisions (message_id, scan_run_id);
`;

const scanLeaseSchema = `
  CREATE TABLE scan_leases (
    subscription_id TEXT PRIMARY KEY REFERENCES subscriptions (id),
    scan_run_id TEXT NOT NULL,
    owner_token TEXT NOT NULL,
    expires_ms INTEGER NOT NULL,
    FOREIGN KEY (subscription_id, scan_run_id) REFERENCES scan_runs (subscription_id, id)
  );
`;

const resourceCacheSchema = `
  CREATE TABLE resource_cache (
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    cache_key TEXT NOT NULL,
    page_json TEXT NOT NULL,
    PRIMARY KEY (subscription_id, cache_key)
  );
`;

const legacyBaselineSchema = `
  CREATE INDEX messages_active_window ON messages (subscription_id, expires_at);
`;

const incrementalDiscoveryAndAliasesSchema = `
  CREATE TABLE message_url_aliases (
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    alias_url TEXT NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages (id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (subscription_id, alias_url)
  );
  CREATE INDEX messages_fingerprint_date ON messages (subscription_id, published_at, content_fingerprint);
  ALTER TABLE messages ADD COLUMN last_recheck_seq INTEGER NOT NULL DEFAULT 0;
`;

const preferenceFreezingAndFactCardsSchema = `
  ALTER TABLE messages ADD COLUMN frozen_decision_json TEXT;
  CREATE TABLE fact_card_cache (
    cache_key TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    extractor_version TEXT NOT NULL,
    model_id TEXT NOT NULL,
    access_partition TEXT NOT NULL,
    card_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

const runtimeRecoveryAndDecaySchema = `
  ALTER TABLE digests ADD COLUMN render_data_json TEXT;
  CREATE TABLE generation_attempts (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
    scan_run_id TEXT NOT NULL,
    preference_version_id TEXT NOT NULL,
    owner_token TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'interrupted')),
    expires_ms INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    FOREIGN KEY (subscription_id, scan_run_id) REFERENCES scan_runs (subscription_id, id)
  );
  CREATE INDEX generation_attempts_sub_status ON generation_attempts (subscription_id, status);
`;

// Positions in this list are on-disk schema versions. Add new migrations at the end.
export const migrations: readonly string[] = [
  initialSchema,
  incrementalSchema,
  scanLeaseSchema,
  resourceCacheSchema,
  legacyBaselineSchema,
  incrementalDiscoveryAndAliasesSchema,
  preferenceFreezingAndFactCardsSchema,
  runtimeRecoveryAndDecaySchema,
];

export function migrate(db: Database.Database, scripts = migrations): void {
  const apply = db.transaction(() => {
    const current = db.pragma('user_version', { simple: true }) as number;
    if (current < 0 || current > scripts.length) {
      throw new Error(`Cannot open a database with a newer schema or invalid version (${current}).`);
    }

    for (let index = current; index < scripts.length; index += 1) {
      db.exec(scripts[index]);
      if (scripts[index] === legacyBaselineSchema) backfillLegacyNotices(db);
      db.pragma(`user_version = ${index + 1}`);
    }
  });
  apply.immediate();
}
