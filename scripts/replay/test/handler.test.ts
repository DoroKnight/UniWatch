import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createReplayHandler } from '../src/server.ts';

import { syntheticManifestUrl as manifest } from '../src/paths.ts';

function send(handler: RequestListener, url: string, method = 'GET', headers: IncomingMessage['headers'] = {}) {
  const result = { status: 0, headers: {} as Record<string, string>, body: '' };
  const response = Object.assign(new EventEmitter(), {
    writeHead(status: number, headers = {}) {
      Object.assign(result, { status, headers });
      return response;
    },
    end(body?: Buffer) { result.body = body?.toString('utf8') ?? ''; },
  });
  handler({ method, url, headers } as IncomingMessage, response as unknown as ServerResponse);
  return result;
}

test('replays exact matched paths, including query, without fetching missing requests', async () => {
  const replay = await createReplayHandler(manifest);
  const page = send(replay.handler, '/cs/news?page=2');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /charset=utf-8/);
  assert.match(page.body, /暑期学校/);
  assert.equal(send(replay.handler, '/cs/news?page=99').status, 404);
  assert.equal(send(replay.handler, 'https://campus.example/cs/').status, 400);
  assert.equal(send(replay.handler, '/cs/', 'POST').status, 405);
  assert.equal(replay.requestCount(), 4);
  replay.resetRequestCount();
  assert.equal(replay.requestCount(), 0);
});

test('confirms an unchanged synthetic representation and changes its ETag when the body changes', async () => {
  const original = await createReplayHandler(manifest);
  const updated = await createReplayHandler(manifest, 'updated');
  const path = '/cs/detail/scholarship';
  const first = send(original.handler, path);
  assert.match(first.headers.etag, /^"[\da-f]{64}"$/);
  const conditional = { 'if-none-match': first.headers.etag };
  const same = send(original.handler, path, 'GET', conditional);
  assert.equal(same.status, 304);
  assert.equal(same.body, '');
  assert.equal(same.headers.etag, first.headers.etag);
  const changed = send(updated.handler, path, 'GET', conditional);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.etag, first.headers.etag);
  assert.match(changed.body, /28 日/);
});

test('injects delay, a 504, and a request that receives no response', async () => {
  const replay = await createReplayHandler(manifest);
  const delayed = send(replay.handler, '/cs/slow');
  const hang = send(replay.handler, '/cs/hang');
  assert.equal(delayed.status, 0);
  assert.equal(send(replay.handler, '/cs/gateway-timeout').status, 504);
  await setTimeout(80);
  assert.equal(delayed.status, 200);
  assert.equal(hang.status, 0);
});

test('switches the body for an updated notice and preserves original date evidence', async () => {
  const original = await createReplayHandler(manifest);
  const updated = await createReplayHandler(manifest, 'updated');
  const path = '/cs/detail/scholarship';
  const firstBody = send(original.handler, path).body;
  const updatedBody = send(updated.handler, path).body;
  assert.match(firstBody, /2026 年 11 月 24 日/);
  assert.match(updatedBody, /延至 2026 年 11 月 28 日/);
  for (const body of [firstBody, updatedBody]) {
    assert.match(body, /article:published_time" content="2026-11-22"/);
    assert.match(body, /\/cs\/files\/apply\.pdf/);
  }
  await assert.rejects(createReplayHandler(manifest, 'missing'), /unknown replay variant/i);
});

test('replays a cross-channel duplicate and an out-of-scope sibling', async () => {
  const replay = await createReplayHandler(manifest);
  const home = send(replay.handler, '/cs/');
  const otherChannel = send(replay.handler, '/cs/slow');
  const sibling = send(replay.handler, '/engineering/');
  await setTimeout(80);

  assert.match(home.body, /href="\/cs\/detail\/scholarship"/);
  assert.match(home.body, /href="\/engineering\/"/);
  assert.match(otherChannel.body, /href="\/cs\/detail\/scholarship"/);
  assert.equal(sibling.status, 200);
  assert.match(sibling.body, /工程学院专项通知/);
});

test('replays recorded redirects on the replay origin and rejects unsafe targets', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'uniwatch-redirect-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = new URL('manifest.json', pathToFileURL(temp + sep));
  const path = '/career/show?recruitmentId=123';
  const detail = '/career/detail.html?positionDetailId=123&';
  const origin = 'https://campus.example';
  const replayWith = async (location: string) => {
    await writeFile(file, JSON.stringify({
      version: 1, kind: 'public', siteId: 'career', entryPath: path,
      routes: [
        { path, sourceUrl: origin + path, status: 302, headers: { location } },
        { path: detail, sourceUrl: origin + detail, status: 200 },
      ],
    }));
    return createReplayHandler(file);
  };

  for (const location of [origin + detail, 'detail.html?positionDetailId=123&']) {
    const replay = await replayWith(location);
    const response = send(replay.handler, path);
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, detail);
    assert.equal(send(replay.handler, response.headers.location).status, 200);
    assert.equal(replay.requestCount(), 2);
  }
  for (const location of [
    'https://other.example/career/detail.html',
    'http://campus.example/career/detail.html',
    'https://user@campus.example/career/detail.html',
    'detail.html#fragment',
    'https://campus.example//other.example/career/detail.html',
    'detail.html\r\nX-Injected: value',
  ]) {
    await assert.rejects(replayWith(location), /invalid replay redirect/i);
  }
});
