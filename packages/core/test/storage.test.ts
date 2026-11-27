import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commitAcquisition,
  commitParsedAcquisition,
  openTrackerDatabase,
  publishDigest,
  readAcquisitionSnapshot,
  type TrackerDatabase,
} from '../src/index.ts';
import { createPageFetcher } from '../src/acquire/fetcher.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';
import { migrate, migrations } from '../src/storage/migrations.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const testRoot = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
let folder: string;
let filename: string;
let db: TrackerDatabase;

function seed() {
  db.transaction(() => {
    db.exec(`
      INSERT INTO subscriptions (
        id, entry_url, scope_kind, scope_origin, scope_path_prefix, site_timezone,
        timezone_source, active_preference_version_id, created_at, updated_at
      ) VALUES ('site', 'https://example.edu/', 'same_origin', 'https://example.edu',
                '/', 'Asia/Shanghai', 'domain_inferred', 'pref', 'now', 'now');
      INSERT INTO preference_versions (id, subscription_id, version_no, raw_text, created_at)
      VALUES ('pref', 'site', 1, '', 'now');
      INSERT INTO scan_runs (
        id, subscription_id, trigger_kind, status, anchor_utc,
        window_start_local_date, window_end_local_date, coverage_json, started_at
      ) VALUES
        ('first', 'site', 'initial', 'running', 'now', '2026-11-20', '2026-11-22', '{}', 'now'),
        ('second', 'site', 'manual', 'running', 'now', '2026-11-20', '2026-11-22', '{}', 'now');
    `);
  })();
}

function acquire(scanRunId: string) {
  commitAcquisition(db, {
    scanRunId, status: 'acquired', finishedAt: 'now', coverage: {},
    materials: [{
      key: 'M1', originalUrl: 'https://example.edu/notice', payload: { publishedAt: null },
    }],
  });
}

function publish(scanRunId: string, id: string) {
  publishDigest(db, {
    id, subscriptionId: 'site', scanRunId, preferenceVersionId: 'pref', modelId: 'fixture',
    brief: { text: 'brief' }, fullMarkdown: '# Full', citedMessageIds: [], createdAt: 'now',
  });
}

beforeEach(() => {
  mkdirSync(testRoot, { recursive: true });
  folder = mkdtempSync(join(testRoot, 'sqlite-'));
  filename = join(folder, 'tracker.sqlite');
  db = openTrackerDatabase(filename);
});

afterEach(() => {
  if (db?.open) db.close();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

describe('M0 SQLite storage', () => {
  it('opens a WAL database and safely reapplies a completed migration', () => {
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('synchronous', { simple: true })).toBe(1);
    expect(db.pragma('user_version', { simple: true })).toBe(migrations.length);
    db.close();
    db = openTrackerDatabase(filename);
    expect(db.pragma('user_version', { simple: true })).toBe(migrations.length);
    expect(db.prepare('SELECT name FROM sqlite_schema WHERE type = ?').pluck().all('table'))
      .toContain('captured_materials');
  });

  it('rolls back partial migration DDL and leaves the version intact', () => {
    expect(() => migrate(db, [...migrations, 'CREATE TABLE partial (n INTEGER); INVALID SQL;'])).toThrow();
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'partial'").get()).toBeUndefined();
    expect(db.pragma('user_version', { simple: true })).toBe(migrations.length);
    expect(() => migrate(db, [])).toThrow(/newer schema/i);
  });

  it('recovers committed data after a process exits mid-transaction', () => {
    db.exec('CREATE TABLE crash_probe (value TEXT);');
    db.close();

    const child = spawnSync(process.execPath, ['-e', `
      const db = require('better-sqlite3')(process.argv[1]);
      db.pragma('synchronous = NORMAL');
      db.exec("INSERT INTO crash_probe VALUES ('committed')");
      db.exec("BEGIN IMMEDIATE; INSERT INTO crash_probe VALUES ('uncommitted')");
      require('node:fs').writeSync(1, 'transaction open');
      process.exit(91);
    `, filename], { encoding: 'utf8', cwd: fileURLToPath(new URL('../', import.meta.url)) });
    expect(child.stderr).toBe('');
    expect(child.stdout).toBe('transaction open');
    expect(child.status).toBe(91);

    db = openTrackerDatabase(filename);
    expect(db.prepare('SELECT value FROM crash_probe').pluck().all()).toEqual(['committed']);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it('keeps the previous active digest and captured materials after publication rolls back', () => {
    seed();
    expect(() => publish('first', 'premature')).toThrow(/completed acquisition/i);
    acquire('first');
    publish('first', 'old');
    acquire('second');

    db.exec(`
      CREATE TRIGGER force_failure BEFORE UPDATE OF active_digest_id ON subscriptions
      WHEN NEW.active_digest_id = 'new' BEGIN SELECT RAISE(ABORT, 'forced failure'); END;
    `);
    expect(() => publish('second', 'new')).toThrow(/forced failure/);
    expect(db.prepare('SELECT active_digest_id FROM subscriptions').pluck().get()).toBe('old');
    expect(db.prepare('SELECT id FROM digests').pluck().all()).toEqual(['old']);
    expect(db.prepare('SELECT payload_json FROM captured_materials WHERE scan_run_id = ?')
      .pluck().get('second')).toBe('{"publishedAt":null}');

    db.exec('DROP TRIGGER force_failure');
    publish('second', 'new');
    expect(db.prepare('SELECT active_digest_id FROM subscriptions').pluck().get()).toBe('new');
    expect(db.prepare('SELECT id FROM digests ORDER BY id').pluck().all()).toEqual(['new', 'old']);
  });

  it('rolls back a failed acquisition and rejects replacing a committed snapshot', () => {
    seed();
    expect(() => commitAcquisition(db, {
      scanRunId: 'first', status: 'partial_acquired', finishedAt: 'now', coverage: {},
      materials: [
        { key: 'dup', originalUrl: 'https://example.edu/a', payload: {} },
        { key: 'dup', originalUrl: 'https://example.edu/b', payload: {} },
      ],
    })).toThrow();
    expect(db.prepare('SELECT status FROM scan_runs WHERE id = ?').pluck().get('first'))
      .toBe('running');
    expect(db.prepare('SELECT material_key FROM captured_materials').all()).toEqual([]);
    acquire('first');
    expect(() => acquire('first')).toThrow(/running acquisition/);
  });
});

it('persists a fictional site acquisition and reopens it for digest generation without fetching again', async () => {
  seed();
  const fixture = await createSyntheticReplayFixture({ hostname: 'example.edu' });
  const parsed = await runParsedAcquisition({
    entryUrl: fixture.entryUrl,
    fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 250 }),
    scanAnchorUtc: '2026-11-22T06:30:00Z',
    siteTimezone: 'Asia/Shanghai',
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });
  expect(readAcquisitionSnapshot(db, 'first')).toBeUndefined();
  const mismatched = { ...parsed, window: { start: '2026-11-19', end: '2026-11-21' } };
  expect(() => commitParsedAcquisition(db, 'first', mismatched, '2026-11-22T06:31:00Z')).toThrow(/window/i);
  expect(readAcquisitionSnapshot(db, 'first')).toBeUndefined();
  commitParsedAcquisition(db, 'first', parsed, '2026-11-22T06:31:00Z');
  expect(() => commitParsedAcquisition(db, 'first', parsed, '2026-11-22T06:32:00Z')).toThrow(/running/i);

  fixture.reset();
  db.close();
  db = openTrackerDatabase(filename);
  const stored = readAcquisitionSnapshot(db, 'first');
  expect(stored).toMatchObject({
    status: 'partial_acquired',
    finishedAt: '2026-11-22T06:31:00Z',
    window: { start: '2026-11-20', end: '2026-11-22' },
    coverage: {
      failedChannels: expect.arrayContaining([
        expect.objectContaining({ url: 'https://example.edu/cs/hang' }),
      ]),
    },
  });
  expect(stored?.materials.map(({ originalUrl, payload }) => [originalUrl, payload.publishedAt])).toEqual([
    ['https://example.edu/cs/detail/scholarship', '2026-11-22'],
    ['https://example.edu/cs/detail/summer', '2026-11-20'],
  ]);
  expect(stored?.materials[0].payload.attachmentUrls).toEqual(['https://example.edu/cs/files/apply.pdf']);
  expect(fixture.requestCount()).toBe(0);
});
