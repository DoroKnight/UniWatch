import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { syntheticManifestUrl as fixture } from '../src/paths.ts';
import { startReplay } from '../src/server.ts';

test('serves evidence, pagination and an attachment link from an offline public-origin fixture', async () => {
  const replay = await startReplay(fixture);
  try {
    assert.match(replay.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const entry = await fetch(new URL(replay.entryPath, replay.origin));
    assert.equal(entry.status, 200);
    assert.match(entry.headers.get('content-type') ?? '', /charset=utf-8/i);
    const body = await entry.text();
    assert.match(body, /置顶/);
    assert.match(body, /\/cs\/news\?page=2/);

    const next = await fetch(`${replay.origin}/cs/news?page=2`);
    assert.equal(next.status, 200);
    assert.match(await next.text(), /暑期学校/);
    const detail = await fetch(`${replay.origin}/cs/detail/scholarship`);
    assert.match(await detail.text(), /\/cs\/files\/apply\.pdf/);
    const unknown = await fetch(`${replay.origin}/cs/missing`);
    assert.equal(unknown.status, 404);
    const post = await fetch(`${replay.origin}/cs/`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(replay.requestCount(), 5);
    replay.resetRequestCount();
    assert.equal(replay.requestCount(), 0);
  } finally {
    await replay.close();
  }
});

test('distinguishes a slow response, a gateway status and a client timeout', async () => {
  const replay = await startReplay(fixture);
  try {
    const started = performance.now();
    const slow = await fetch(`${replay.origin}/cs/slow`);
    assert.equal(slow.status, 200);
    assert.ok(performance.now() - started >= 40);
    const gateway = await fetch(`${replay.origin}/cs/gateway-timeout`);
    assert.equal(gateway.status, 504);
    await assert.rejects(fetch(`${replay.origin}/cs/hang`, { signal: AbortSignal.timeout(100) }), {
      name: 'TimeoutError',
    });
    assert.equal(replay.requestCount(), 3);
  } finally {
    await replay.close();
  }
});

test('replays the updated body without changing the official URL', async () => {
  const fixtureData = JSON.parse(await readFile(fixture, 'utf8'));
  const expected = JSON.parse(await readFile(new URL('truth.json', fixture), 'utf8'));
  assert.equal(expected.kind, 'synthetic');
  for (const item of expected.items) {
    assert.ok(fixtureData.routes.some((route: { sourceUrl: string }) => route.sourceUrl === item.url));
  }

  const replay = await startReplay(fixture, { variant: 'updated' });
  try {
    const detail = await fetch(`${replay.origin}/cs/detail/scholarship`);
    assert.match(await detail.text(), /延至 2026 年 11 月 28 日/);
  } finally {
    await replay.close();
  }
  await assert.rejects(startReplay(fixture, { variant: 'missing' }), /unknown replay variant/i);
});
