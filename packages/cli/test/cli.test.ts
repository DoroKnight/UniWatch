import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createPageFetcher, openTrackerDatabase, runInitialScan } from '@uni-watch/core';
import { runCli, type CliHost, type WorkerLaunch } from '../src/cli.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
let folder: string;
let dbPath: string;
let output: string;
let launched: WorkerLaunch | undefined;
const host: CliHost = {
  write: (text) => { output += text; },
  async launchWorker(job) { launched = job; },
};

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'cli-'));
  dbPath = join(folder, 'tracker.sqlite');
  output = '';
  launched = undefined;
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

async function run(...args: string[]) {
  output = '';
  const code = await runCli([...args, '--db', dbPath], host);
  return { code, text: output };
}

test('registers, reports failure, retries from SQLite, and displays both digest views', async () => {
  const replay = await createSyntheticReplayFixture();
  const { code, text } = await run('add', replay.entryUrl, '--pref', '奖学金', '--timezone', 'Asia/Shanghai',
    '--replay', 'http://127.0.0.1:4100', '--anchor', '2026-11-22T06:30:00Z', '--mock-429');
  expect(code).toBe(0);
  const { subscriptionId, scanRunId, status } = JSON.parse(text);
  expect(status).toBe('running');
  expect(launched).toMatchObject({ subscriptionId, scanRunId, dbPath, mock429: true });
  expect(replay.requestCount()).toBe(0);
  expect(JSON.parse((await run('status', subscriptionId)).text).scan.status).toBe('running');
  await expect(run('show', subscriptionId)).rejects.toThrow(/no digest/i);

  const db = openTrackerDatabase(dbPath);
  try {
    await runInitialScan(db, {
      subscriptionId, scanRunId, model: { id: 'mock', generate: async () => { throw { status: 429 }; } },
      fetcher: createPageFetcher({ network: replay.network, timeoutMs: 250 }),
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
  } finally {
    db.close();
  }
  expect(JSON.parse((await run('status', subscriptionId)).text).latestDigest).toMatchObject({ status: 'model_failed' });
  replay.reset();
  expect(JSON.parse((await run('retry', subscriptionId)).text)).toMatchObject({ status: 'ready' });
  expect(replay.requestCount()).toBe(0);
  const read = JSON.parse((await run('show', subscriptionId, '--json')).text);
  expect(read.brief.confirmedCount).toBe(2);
  expect(read.fullMarkdown).toContain('https://campus.example/cs/detail/scholarship');
  expect((await run('show', subscriptionId)).text).toContain('## 本次未覆盖的范围');
});

test('routes foreground refresh to the existing subscription with its replay options', async () => {
  const replayOrigin = 'http://127.0.0.1:4100';
  const anchor = '2026-11-22T06:30:00Z';
  const { text } = await run('add', 'https://campus.example/cs/', '--replay', replayOrigin, '--anchor', anchor);
  const { subscriptionId, scanRunId } = JSON.parse(text);
  const originalWorker = launched;

  await expect(run('refresh', subscriptionId, '--anchor', anchor)).rejects.toThrow(/replay/i);
  await expect(run('refresh', subscriptionId, '--mock-429')).rejects.toThrow(/replay/i);
  await expect(run('refresh', subscriptionId, '--timezone', 'Asia/Shanghai')).rejects.toThrow(/option/i);
  await expect(run('refresh', subscriptionId, '--replay', 'https://campus.example')).rejects.toThrow(/loopback/i);
  await expect(run('refresh', 'unknown', '--replay', replayOrigin)).rejects.toThrow(/unknown subscription/i);
  await expect(run('refresh', subscriptionId, '--replay', replayOrigin, '--anchor', anchor, '--mock-429'))
    .rejects.toThrow(/scan is already running/i);
  expect(launched).toBe(originalWorker);
  expect(JSON.parse((await run('status', subscriptionId)).text).scan.id).toBe(scanRunId);
  expect((await run('--help')).text).toContain('refresh <subscription-id>');
});

test('rejects an invalid replay origin and historical anchor outside replay mode', async () => {
  await expect(run('add', 'https://campus.example/cs/', '--replay', 'https://campus.example'))
    .rejects.toThrow(/loopback/i);
  await expect(run('add', 'https://campus.example/cs/', '--anchor', '2026-11-22T06:30:00Z'))
    .rejects.toThrow(/replay/i);
  expect(launched).toBeUndefined();
});

test('marks the registered scan failed if the worker cannot launch', async () => {
  await expect(runCli(['add', 'https://campus.example/', '--db', dbPath], {
    write: host.write,
    async launchWorker(job) {
      launched = job;
      throw new Error('Unable to start');
    },
  })).rejects.toThrow(/worker/i);
  const current = JSON.parse((await run('status', launched!.subscriptionId)).text);
  expect(current.scan).toMatchObject({ status: 'acquire_failed', coverage: { errorCode: 'worker_unavailable' } });
});
