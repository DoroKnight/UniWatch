import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { syntheticManifestUrl } from '../src/paths.ts';
import { startReplay } from '../src/server.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
const executable = fileURLToPath(new URL('../../../packages/cli/dist/index.js', import.meta.url));

test('the built CLI starts a background scan, reports a 429, and retries without replay requests', { timeout: 15_000 }, async (t) => {
  await mkdir(root, { recursive: true });
  const folder = await mkdtemp(join(root, 'cli-process-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }));
  const replay = await startReplay(syntheticManifestUrl);
  t.after(() => replay.close());
  const dbPath = join(folder, 'tracker.sqlite');
  const run = async (...args: string[]) => (await exec(process.execPath,
    [executable, ...args, '--db', dbPath], { encoding: 'utf8', timeout: 5000, windowsHide: true })).stdout;

  const started = JSON.parse(await run(
    'add', 'https://campus.example/cs/', '--replay', replay.origin, '--mock-429',
    '--anchor', '2026-11-22T06:30:00Z', '--timezone', 'Asia/Shanghai',
  ));
  assert.equal(started.status, 'running');
  assert.match(started.subscriptionId, /^[\da-f-]{36}$/);
  const firstStatus = JSON.parse(await run('status', started.subscriptionId));
  assert.equal(firstStatus.scan.id, started.scanRunId);
  let status = firstStatus;
  const timeout = Date.now() + 8000;
  while (!status.latestDigest && status.scan.status !== 'acquire_failed' && Date.now() < timeout) {
    await sleep(70);
    status = JSON.parse(await run('status', started.subscriptionId));
  }
  assert.equal(status.scan.status, 'partial_acquired');
  assert.equal(status.latestDigest?.status, 'model_failed');
  assert.equal(status.latestDigest?.errorCode, 'rate_limited');
  await assert.rejects(run('show', started.subscriptionId), /no digest/i);

  const requests = replay.requestCount();
  assert.ok(requests > 0);
  assert.equal(JSON.parse(await run('retry', started.subscriptionId)).status, 'ready');
  const shown = JSON.parse(await run('show', started.subscriptionId, '--json'));
  assert.equal(shown.scanRunId, started.scanRunId);
  assert.equal(shown.brief.confirmedCount, 2);
  assert.match(shown.fullMarkdown, /https:\/\/campus\.example\/cs\/detail\/scholarship/);
  assert.match(shown.fullMarkdown, /本次未覆盖的范围/);
  assert.equal(replay.requestCount(), requests);
});

test('the built CLI refreshes a subscription and publishes one deadline revision', { timeout: 15000 }, async (t) => {
  await mkdir(root, { recursive: true });
  const folder = await mkdtemp(join(root, 'cli-refresh-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }));
  const original = await startReplay(syntheticManifestUrl);
  t.after(() => original.close());
  const updated = await startReplay(syntheticManifestUrl, { variant: 'updated' });
  t.after(() => updated.close());
  const dbPath = join(folder, 'tracker.sqlite');
  const run = async (...args: string[]) => (await exec(process.execPath,
    [executable, ...args, '--db', dbPath], { encoding: 'utf8', timeout: 5000, windowsHide: true })).stdout;

  const initial = JSON.parse(await run(
    'add', 'https://campus.example/cs/', '--replay', original.origin, '--foreground',
    '--anchor', '2026-11-22T06:30:00Z', '--timezone', 'Asia/Shanghai',
  ));
  const originalDigest = JSON.parse(await run('show', initial.subscriptionId, '--json'));
  assert.equal(originalDigest.scanRunId, initial.scanRunId);
  assert.equal(originalDigest.brief.updatedCount, 0);

  const refresh = JSON.parse(await run(
    'refresh', initial.subscriptionId, '--replay', updated.origin, '--anchor', '2026-11-23T06:30:00Z',
  ));
  assert.equal(refresh.subscriptionId, initial.subscriptionId);
  assert.notEqual(refresh.scanRunId, initial.scanRunId);
  const shown = JSON.parse(await run('show', initial.subscriptionId, '--json'));
  assert.equal(shown.scanRunId, refresh.scanRunId);
  assert.equal(shown.brief.newCount, 0);
  assert.equal(shown.brief.updatedCount, 1);
  assert.equal(shown.fullMarkdown.split('2026-11-24 → 2026-11-28').length - 1, 1);
});

