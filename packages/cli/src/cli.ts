import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  beginSubscription, createDeterministicDigestModel, createModelFromEnv, createPageFetcher, failInitialScan,
  grantExternalLlmConsent, listTrackerSubscriptions, openTrackerDatabase, readActiveDigest, readTrackerStatus,
  refreshTracker, retryTrackerDigest, revokeExternalLlmConsent, runInitialScan, unsubscribeTracker,
  updateTrackerPreference,
  type DigestModel, type InitialScanJob, type RunInitialScanOptions, type TrackerDatabase,
} from '@uni-watch/core';
import { createReplayFetcher, normalizeReplayOrigin } from './replay-fetcher.ts';

export interface WorkerLaunch extends InitialScanJob {
  readonly dbPath: string;
  readonly replayOrigin?: string;
  readonly mock429?: boolean;
  readonly liveModel?: boolean;
}

export interface CliHost {
  write(text: string): void;
  launchWorker(job: WorkerLaunch): Promise<void>;
}

const usage = [
  'Usage: uniwatch <command> [--db <file>]',
  '',
  '  add <url> [--pref <text>] [--timezone <IANA zone>] [--foreground] [--live-model]',
  '  refresh <subscription-id> [--live-model]',
  '  pref <subscription-id> <text> [--apply-to-cached]',
  '  list',
  '  status <subscription-id>',
  '  show <subscription-id> [--json] [--as-of <ISO timestamp>]',
  '  retry <subscription-id> [--live-model]',
  '  consent <subscription-id> [--revoke]',
  '  remove <subscription-id>',
  '',
  'Live LLM config: set UNIWATCH_LLM_API_KEY (+ UNIWATCH_LLM_BASE_URL, UNIWATCH_LLM_MODEL) or GEMINI_API_KEY in .env or environment.',
  'Without an API key (and outside --replay mode unless --live-model is set), a zero-LLM deterministic digest model is used.',
  'Replay-only add and refresh options: --replay <http://127.0.0.1:port> --anchor <ISO timestamp> --mock-429',
  'Default database: .local/uniwatch.sqlite',
].join('\n') + '\n';

function loadDotEnvIfPresent(): void {
  const envPath = resolve('.env');
  if (!existsSync(envPath)) return;
  let content: string;
  try {
    content = readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function mockModel(failWith429 = false): DigestModel {
  return {
    id: 'mock',
    async generate({ items }) {
      if (failWith429) throw Object.assign(new Error('Simulated rate limit'), { status: 429 });
      return {
        items: items.map(({ id, contentScope }) => ({
          id, decision: 'included',
          summary: contentScope === 'title_only' ? '本轮已记录标题，具体内容请核对原文。' : '本轮已收录此公告，办理条件请核对原文。',
        })),
      };
    },
  };
}

function selectModel(options: { replayOrigin?: string; mock429?: boolean; liveModel?: boolean }): DigestModel {
  if (options.mock429) return mockModel(true);
  if (options.replayOrigin && !options.liveModel) return mockModel(false);
  loadDotEnvIfPresent();
  const realModel = createModelFromEnv();
  if (realModel) return realModel;
  if (options.liveModel) {
    throw new Error('No LLM API key configured. Fill UNIWATCH_LLM_API_KEY (or GEMINI_API_KEY) in .env.');
  }
  return createDeterministicDigestModel();
}

async function runWithScanOptions<T>(
  db: TrackerDatabase,
  job: Pick<WorkerLaunch, 'subscriptionId' | 'replayOrigin' | 'mock429' | 'liveModel'>,
  scan: (options: Omit<RunInitialScanOptions, 'scanRunId'>) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const status = readTrackerStatus(db, job.subscriptionId);
    if (!status) throw new Error('Unknown subscription.');
    const fetcher = job.replayOrigin ? createReplayFetcher(status.entryUrl, job.replayOrigin) : createPageFetcher();
    return await scan({
      subscriptionId: job.subscriptionId, fetcher, signal: controller.signal, model: selectModel(job),
      ...(job.replayOrigin ? {
        allowExternalDetails: false,
        rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
      } : {}),
    });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

async function runWorker(db: TrackerDatabase, job: WorkerLaunch): Promise<void> {
  await runWithScanOptions(db, job, (options) => runInitialScan(db, { ...options, scanRunId: job.scanRunId }));
}

export async function runCli(args: readonly string[], host: CliHost): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args], allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      db: { type: 'string' },
      pref: { type: 'string' },
      timezone: { type: 'string' },
      replay: { type: 'string' },
      anchor: { type: 'string' },
      'as-of': { type: 'string' },
      'apply-to-cached': { type: 'boolean' },
      revoke: { type: 'boolean' },
      'live-model': { type: 'boolean' },
      'mock-429': { type: 'boolean' },
      foreground: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  if (values.help || positionals.length === 0) {
    host.write(usage);
    return 0;
  }
  const [command, subject, secondArg, ...extra] = positionals;
  const worker = command === '_scan';
  const add = command === 'add';
  const refresh = command === 'refresh';
  const prefCmd = command === 'pref';
  const listCmd = command === 'list';
  const removeCmd = command === 'remove';
  const consentCmd = command === 'consent';
  const scans = add || refresh || worker;
  const supported = scans || prefCmd || listCmd || removeCmd || consentCmd ||
    command === 'status' || command === 'show' || command === 'retry';
  const needsZeroArgs = listCmd;
  const needsSecondArg = worker || prefCmd;
  if (!supported || extra.length > 0 ||
    (needsZeroArgs ? subject !== undefined : (!subject || needsSecondArg !== (secondArg !== undefined)))) {
    throw new Error('Unknown argument. Run uniwatch --help for usage.');
  }
  if ((!add && (values.pref !== undefined || values.timezone !== undefined || values.foreground)) ||
    (!add && !refresh && values.anchor !== undefined) ||
    (!scans && (values.replay !== undefined || values['mock-429'])) ||
    (values.json && command !== 'show') ||
    (values['as-of'] !== undefined && command !== 'show') ||
    (values['apply-to-cached'] && !prefCmd) ||
    (values.revoke && !consentCmd) ||
    (values['live-model'] && !scans && command !== 'retry')) {
    throw new Error('An option is not supported for this command.');
  }
  const replayOrigin = values.replay === undefined ? undefined : normalizeReplayOrigin(values.replay);
  if ((values.anchor !== undefined || values['mock-429']) && !replayOrigin) {
    throw new Error('A historical anchor and simulated 429 are available in replay mode.');
  }
  const dbPath = resolve(values.db ?? '.local/uniwatch.sqlite');
  if (add) mkdirSync(dirname(dbPath), { recursive: true });
  else if (!existsSync(dbPath)) throw new Error('No tracker database exists. Run add first.');
  const db = openTrackerDatabase(dbPath);
  const writeJson = (value: unknown) => host.write(JSON.stringify(value) + '\n');
  try {
    if (add) {
      const job = beginSubscription(db, {
        entryUrl: subject, preference: values.pref, siteTimezone: values.timezone,
        scanAnchorUtc: values.anchor,
      });
      const launch: WorkerLaunch = {
        ...job, dbPath, replayOrigin, mock429: values['mock-429'], liveModel: values['live-model'],
      };
      if (values.foreground) {
        writeJson({ ...job, status: 'running' });
        await runWorker(db, launch);
        return 0;
      }
      try {
        await host.launchWorker(launch);
      } catch {
        failInitialScan(db, job);
        throw new Error('Unable to start the scan worker for subscription ' + job.subscriptionId + '.');
      }
      writeJson({ ...job, status: 'running' });
      return 0;
    }
    if (worker) {
      await runWorker(db, {
        subscriptionId: subject!, scanRunId: secondArg!, dbPath, replayOrigin,
        mock429: values['mock-429'], liveModel: values['live-model'],
      });
      return 0;
    }
    if (refresh) {
      const job = await runWithScanOptions(
        db,
        { subscriptionId: subject!, replayOrigin, mock429: values['mock-429'], liveModel: values['live-model'] },
        (options) => refreshTracker(db, { ...options, scanAnchorUtc: values.anchor }),
      );
      if (!job) return 1;
      writeJson(job);
      return 0;
    }
    if (prefCmd) {
      const updated = updateTrackerPreference(db, subject!, secondArg!, {
        applyToCached: values['apply-to-cached'],
      });
      writeJson(updated);
      return 0;
    }
    if (listCmd) {
      writeJson(listTrackerSubscriptions(db));
      return 0;
    }
    if (removeCmd) {
      unsubscribeTracker(db, subject!);
      writeJson({ subscriptionId: subject, removed: true });
      return 0;
    }
    if (consentCmd) {
      if (values.revoke) revokeExternalLlmConsent(db, subject!);
      else grantExternalLlmConsent(db, subject!);
      writeJson({ subscriptionId: subject, externalLlmConsent: !values.revoke });
      return 0;
    }
    if (command === 'status') {
      const status = readTrackerStatus(db, subject!);
      if (!status) throw new Error('Unknown subscription.');
      writeJson(status);
      return 0;
    }
    if (command === 'show') {
      const digest = readActiveDigest(db, subject!, values['as-of'] ? { asOfUtc: values['as-of'] } : undefined);
      if (!digest) throw new Error('No digest has been published for this subscription.');
      if (values.json) writeJson(digest);
      else host.write(digest.fullMarkdown);
      return 0;
    }
    const latestModel = db.prepare<[string], { modelId: string }>(`
      SELECT model_id AS modelId FROM digests WHERE subscription_id = ? ORDER BY rowid DESC LIMIT 1
    `).get(subject!)?.modelId;
    const retryModel = !values['live-model'] && latestModel === 'mock'
      ? mockModel(false)
      : selectModel({ liveModel: values['live-model'] });
    const result = await retryTrackerDigest(db, subject!, retryModel);
    writeJson(result);
    return result.status === 'ready' ? 0 : 1;
  } finally {
    db.close();
  }
}
