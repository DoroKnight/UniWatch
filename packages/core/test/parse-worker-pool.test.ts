import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { createParseWorkerPool, ParseQueueFullError } from '../src/parse/parse-worker-pool.ts';

const testWorker = new URL('data:text/javascript,' + encodeURIComponent(`
  import { parentPort } from 'node:worker_threads';
  parentPort.on('message', ({ id, input }) => {
    if (input.body === 'crash') process.exit(9);
    if (input.body === 'busy') {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      return;
    }
    if (input.body === 'later') parentPort.postMessage({ id: id - 1, value: { title: 'stale result' } });
    parentPort.postMessage({ id, value: { title: input.body, bodyText: '', attachmentUrls: [], dateEvidence: [] } });
  });
`));
const detail = (body: string) => ({ finalUrl: 'https://campus.example/cs/detail/scholarship', body });

test('bounds the two capacities, resumes queued work, and ignores results from earlier tasks', async () => {
  const pool = createParseWorkerPool({ maxWorkers: 1, maxQueuedTasks: 1, workerUrl: testWorker });
  try {
    const first = pool.parseDetail(detail('first'));
    const queued = pool.parseDetail(detail('queued'));
    await expect(pool.parseDetail(detail('overflow'))).rejects.toBeInstanceOf(ParseQueueFullError);
    await expect(first).resolves.toMatchObject({ title: 'first' });
    await expect(queued).resolves.toMatchObject({ title: 'queued' });
    await expect(pool.parseDetail(detail('later'))).resolves.toMatchObject({ title: 'later' });
  } finally {
    await pool.close();
  }
});

test('cancels queued and running requests independently, then restarts the vacated worker', async () => {
  const pool = createParseWorkerPool({ maxWorkers: 1, maxQueuedTasks: 1, workerUrl: testWorker });
  try {
    const running = new AbortController();
    const queued = new AbortController();
    const activeResult = pool.parseDetail(detail('busy'), running.signal);
    const queuedResult = pool.parseDetail(detail('queued'), queued.signal);
    queued.abort(new Error('queued cancellation'));
    await expect(queuedResult).rejects.toThrow('queued cancellation');
    const replacement = pool.parseDetail(detail('replacement'));
    running.abort(new Error('running cancellation'));
    await expect(activeResult).rejects.toThrow('running cancellation');
    await expect(replacement).resolves.toMatchObject({ title: 'replacement' });
  } finally {
    await pool.close();
  }
});

test('reports worker exit and serves subsequent tasks, then closes the pool', async () => {
  const pool = createParseWorkerPool({ maxWorkers: 1, maxQueuedTasks: 1, workerUrl: testWorker });
  try {
    const failed = pool.parseDetail(detail('crash'));
    const next = pool.parseDetail(detail('after crash'));
    await expect(failed).rejects.toThrow(/exited with code 9/);
    await expect(next).resolves.toMatchObject({ title: 'after crash' });
    await pool.close();
    await expect(pool.parseDetail(detail('closed'))).rejects.toThrow(/closed/);
  } finally {
    await pool.close();
  }
});

test('times out a compute-bound worker and restores its capacity', async () => {
  const pool = createParseWorkerPool({ maxWorkers: 1, maxQueuedTasks: 1, taskTimeoutMs: 500, workerUrl: testWorker });
  try {
    const timedOut = pool.parseDetail(detail('busy'));
    const next = pool.parseDetail(detail('after timeout'));
    await expect(timedOut).rejects.toThrow(/timed out/);
    await expect(next).resolves.toMatchObject({ title: 'after timeout' });
  } finally {
    await pool.close();
  }
});

test('parses a synthetic entry and an updated notice with the same worker thread', async () => {
  const pool = createParseWorkerPool({
    maxWorkers: 1, workerUrl: new URL('../src/parse/parse-worker.ts', import.meta.url),
  });
  try {
    const fixture = new URL('../../../fixtures/dev-replay/synthetic/bodies/', import.meta.url);
    const [entry, scholarship] = await Promise.all([
      readFile(new URL('index.html', fixture), 'utf8'),
      readFile(new URL('scholarship-updated.html', fixture), 'utf8'),
    ]);
    const list = await pool.parseList({
      finalUrl: 'https://campus.example/cs/', body: entry, contentType: 'text/html', siteTimezone: 'Asia/Shanghai',
    });
    expect(list.channelLinks).toContainEqual(expect.objectContaining({
      url: 'https://campus.example/cs/slow', label: '合作公告',
    }));
    const notice = await pool.parseDetail(detail(scholarship));
    expect(notice.title).toBe('本科生奖学金申请');
    expect(notice.bodyText).toContain('28 日');
  } finally {
    await pool.close();
  }
});
