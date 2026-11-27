import { expect, test } from 'vitest';
import { scoreHoldout, type HoldoutPrediction, type HoldoutTruth } from '../../src/holdout-score.ts';

const entryUrl = 'https://holdout.example.edu.cn/';
const captureSha256 = 'a'.repeat(64);
const observed: HoldoutPrediction = {
  siteId: 'sample', school: '测试大学', entryUrl,
  templateFamily: 'static-notices', templateEvidence: '公告列表包含独立的发布日期节点',
  contentMode: 'static', captureSha256, traceable: true,
  items: [
    { url: entryUrl + 'notices/current', publishedAt: '2026-11-22', replayHttpOk: true },
    { url: entryUrl + 'notices/older', publishedAt: '2026-11-15', replayHttpOk: true },
    { url: entryUrl + 'login', publishedAt: null, replayHttpOk: true },
  ],
};
const labelled: HoldoutTruth = {
  siteId: 'sample', captureSha256, complete: true,
  items: [
    { url: entryUrl + 'notices/current', publishedAt: '2026-11-22', inScope: true },
    { url: entryUrl + 'notices/older', publishedAt: '2026-11-15', inScope: false },
    { url: entryUrl + 'login', publishedAt: null, inScope: false, exclusion: 'login' },
  ],
};

test('scores correctly copied publication dates independently of inclusion errors', () => {
  const report = scoreHoldout([observed], [labelled], []);

  expect(report.metrics.publicationDateAccuracy).toEqual({ count: 3, total: 3, rate: 1 });
  expect(report.metrics.falseInclusion).toEqual({ count: 2, total: 3, rate: 2 / 3 });
  expect(report.metrics.loginOrNavigationInclusions).toBe(1);
  expect(report.sites[0]?.wrongDates).toEqual([]);
});

test('rejects unknown content modes and string booleans from a prediction artifact', () => {
  const invalidFields = [
    { contentMode: 'unknown' },
    { traceable: 'false' },
    { items: [{ ...observed.items[0], replayHttpOk: 'false' }] },
  ];
  for (const fields of invalidFields) {
    const untrustedJson = JSON.parse(JSON.stringify({ ...observed, ...fields }));
    expect(() => scoreHoldout([untrustedJson], [labelled], [])).toThrow();
  }
});

test('counts dynamic sites only when their frozen dynamic content was exercised', () => {
  const shell = { ...observed, contentMode: 'javascript' as const };
  const missing = scoreHoldout([shell], [labelled], []);
  expect(missing.cohort.dynamicSites).toBe(0);
  expect(missing.blockers).toContain('unverified_dynamic_replay');

  const verified = scoreHoldout([{ ...shell, dynamicReplayVerified: true }], [labelled], []);
  expect(verified.cohort.dynamicSites).toBe(1);
  expect(verified.blockers).not.toContain('unverified_dynamic_replay');
});
