import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syntheticManifestUrl } from '../src/paths.ts';
import { validateSiteTruth, verifyRecordedSites } from '../src/site-acceptance.ts';

const manifest = {
  version: 1,
  kind: 'public' as const,
  siteId: 'campus',
  school: 'Campus University',
  templateFamily: 'sample',
  capturedAtUtc: '2026-11-21T16:10:00.000Z',
  siteTimezone: 'Asia/Shanghai',
  entryPath: '/',
  routes: [],
};

const truth = {
  version: 1,
  kind: 'public',
  siteId: 'campus',
  anchorUtc: manifest.capturedAtUtc,
  siteTimezone: manifest.siteTimezone,
  window: { start: '2026-11-20', end: '2026-11-22' },
  items: [{
    title: 'Notice',
    url: 'https://campus.example/news/1',
    publishedAt: '2026-11-20',
    publishedEvidence: 'Detail date',
    inScope: true,
  }],
};

test('binds manual truth to the local capture day across UTC midnight', () => {
  assert.doesNotThrow(() => validateSiteTruth(manifest, truth));
  assert.throws(() => validateSiteTruth(manifest, {
    ...truth, window: { start: '2026-11-19', end: '2026-11-21' },
  }), /local calendar days/);
});

test('does not accept an unknown publication date for an in-scope notice', () => {
  const item = { ...truth.items[0], publishedAt: null, publishedEvidence: undefined };
  assert.throws(() => validateSiteTruth(manifest, { ...truth, items: [item] }), /in-scope notice/i);
  assert.doesNotThrow(() => validateSiteTruth(manifest, {
    ...truth, items: [{ ...item, inScope: false }],
  }));
});

test('requires eight sites for the development corpus while preserving the M0 threshold', async () => {
  const emptyRoot = new URL('bodies/', syntheticManifestUrl);
  await assert.rejects(verifyRecordedSites(emptyRoot), /Found 0\/4 recorded/);
  await assert.rejects(verifyRecordedSites(emptyRoot, 8), /Found 0\/8 recorded/);
});
