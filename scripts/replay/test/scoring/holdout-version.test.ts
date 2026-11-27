import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const executable = fileURLToPath(new URL('../../src/verify-holdout.ts', import.meta.url));

test('writes version 2 predictions and scores previous artifacts with the version 1 report', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'uniwatch-holdout-version-'));
  const currentPath = join(folder, 'current.json');
  const historicalPath = join(folder, 'historical.json');
  const run = (...args: string[]) => spawnSync(process.execPath,
    ['--experimental-strip-types', executable, ...args], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  try {
    const predict = run('predict', folder, currentPath);
    expect(predict.status, predict.stderr).toBe(0);
    const current = JSON.parse(await readFile(currentPath, 'utf8'));
    expect(current.version).toBe(2);

    const newScore = run('score', folder, currentPath);
    expect(newScore.status, newScore.stderr).toBe(1);
    expect(JSON.parse(newScore.stdout).metrics.dynamicRecall).toEqual({ count: 0, total: 0, rate: null });

    await writeFile(historicalPath, JSON.stringify({ ...current, version: 1 }));
    const previousScore = run('score', folder, historicalPath);
    expect(previousScore.status, previousScore.stderr).toBe(1);
    expect(JSON.parse(previousScore.stdout).metrics).not.toHaveProperty('dynamicRecall');
  } finally {
    await Promise.all([rm(currentPath, { force: true }), rm(historicalPath, { force: true })]);
    await rmdir(folder);
  }
});
