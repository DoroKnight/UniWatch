import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recordSite } from '../src/recorder.ts';

const tempRoot = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
const plan = {
  siteId: 'sample-college',
  school: 'Example University',
  timezone: 'Asia/Shanghai',
  templateFamily: 'fixture',
  robotsReviewed: '2026-11-22',
  entryUrl: 'https://campus.example/cs/',
  pages: ['https://campus.example/cs/notice?page=1'],
};

test('records exact bytes, source metadata and only replayable headers', async () => {
  await mkdir(tempRoot, { recursive: true });
  const output = await mkdtemp(join(tempRoot, 'record-'));
  const requested: string[] = [];
  const html = Buffer.from('<title>通知</title>');
  try {
    await recordSite(plan, output, async (url, init) => {
      requested.push(String(url));
      assert.equal(init?.redirect, 'manual');
      const headers = new Headers(init?.headers);
      assert.equal(headers.has('cookie'), false);
      assert.equal(headers.has('authorization'), false);
      return new Response(html, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'do-not-store=123' },
      });
    });

    assert.deepEqual(requested, [plan.entryUrl, ...plan.pages]);
    const site = join(output, plan.siteId);
    const result = JSON.parse(await readFile(join(site, 'manifest.json'), 'utf8'));
    assert.equal(result.kind, 'public');
    assert.equal(result.routes[1].path, '/cs/notice?page=1');
    assert.equal(result.routes[0].sourceUrl, plan.entryUrl);
    assert.deepEqual(result.routes[0].headers, { 'content-type': 'text/html; charset=utf-8' });
    assert.deepEqual(await readFile(join(site, result.routes[0].body)), html);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test('leaves no replay manifest when site scope or acquisition fails', async () => {
  await mkdir(tempRoot, { recursive: true });
  const output = await mkdtemp(join(tempRoot, 'record-'));
  try {
    const offsite = { ...plan, pages: ['https://other.example/cs/'] };
    await assert.rejects(recordSite(offsite, output, async () => assert.fail('unexpected fetch')),
      /same origin/i);
    await assert.rejects(recordSite(plan, output, async () => new Response(null, {
      status: 302, headers: { location: 'https://other.example/cs/' },
    })), /HTTP 302/);
    assert.deepEqual(await readdir(output), []);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
