import { expect, test } from 'vitest';
import { scoreHoldout, type HoldoutPrediction, type HoldoutTruth } from '../../src/holdout-score.ts';

const base = {
  siteId: 'sample', school: '示例大学', entryUrl: 'https://sample.edu.cn/',
  templateFamily: 'test-template', templateEvidence: '列表使用独立的公告时间节点', contentMode: 'static' as const,
  captureSha256: '1'.repeat(64),
};
const predictions: HoldoutPrediction[] = [{
  ...base, traceable: true,
  items: [
    { url: base.entryUrl + 'notice/a', publishedAt: '2026-11-22', replayHttpOk: true },
    { url: base.entryUrl + 'login', publishedAt: '2026-11-22', replayHttpOk: true },
  ],
}];
const truth: HoldoutTruth[] = [{
  siteId: base.siteId, captureSha256: base.captureSha256, complete: true,
  items: [
    { url: base.entryUrl + 'notice/a', publishedAt: '2026-11-23', inScope: true },
    { url: base.entryUrl + 'notice/b', publishedAt: '2026-11-23', inScope: true },
    { url: base.entryUrl + 'login', publishedAt: null, inScope: false, exclusion: 'login' },
  ],
}];

test('reports misses, false inclusions and wrong dates independently on frozen labels', () => {
  const report = scoreHoldout(predictions, truth, []);
  expect(report.metrics).toMatchObject({
    staticRecall: { count: 1, total: 2, rate: 0.5 },
    falseInclusion: { count: 1, total: 2, rate: 0.5 },
    publicationDateAccuracy: { count: 0, total: 2, rate: 0 },
    officialLinkAgreement: { count: 1, total: 2, rate: 0.5 },
    traceableDigest: { count: 1, total: 1, rate: 1 },
    loginOrNavigationInclusions: 1,
  });
  expect(report.sites[0]).toMatchObject({
    missed: [base.entryUrl + 'notice/b'],
    falseInclusions: [base.entryUrl + 'login'],
    wrongDates: [
      { url: base.entryUrl + 'notice/a', actual: '2026-11-22', expected: '2026-11-23' },
      { url: base.entryUrl + 'login', actual: '2026-11-22', expected: null },
    ],
  });
  expect(report.passed).toBe(false);
});

test('rejects label edits made against a different capture and leaves empty rates null', () => {
  expect(() => scoreHoldout(predictions, [{ ...truth[0], captureSha256: '2'.repeat(64) }], []))
    .toThrow(/capture/i);
  const report = scoreHoldout([{ ...predictions[0], items: [] }], [{ ...truth[0], items: [], complete: false }], []);
  expect(report.metrics.staticRecall.rate).toBeNull();
  expect(report.metrics.falseInclusion.rate).toBeNull();
  expect(report.blockers).toContain('incomplete_truth');
  expect(report.passed).toBe(false);
});

function makeCohort(dynamicObserved = 0, dynamicRelevant = 25) {
  const labels: HoldoutTruth[] = [];
  const observations: HoldoutPrediction[] = [];
  for (let index = 0; index < 15; index++) {
    const siteId = `campus-${index}`;
    const entryUrl = `https://${siteId}.example.edu.cn/`;
    const contentMode = index === 13 ? 'javascript' : index === 14 ? 'embedded_json' : 'static';
    const relevant = index === 13 ? Math.ceil(dynamicRelevant / 2) : index === 14 ? Math.floor(dynamicRelevant / 2) : 1;
    const items = Array.from({ length: relevant }, (_, item) => ({
      url: entryUrl + `notice/${item}`, publishedAt: '2026-11-23',
    }));
    const observed = contentMode === 'static' ? relevant : index === 13
      ? Math.min(dynamicObserved, relevant) : Math.max(0, dynamicObserved - Math.ceil(dynamicRelevant / 2));
    labels.push({
      siteId, captureSha256: base.captureSha256, complete: true,
      items: items.map((item) => ({ ...item, inScope: true })),
    });
    observations.push({
      ...base, siteId, entryUrl, contentMode, school: `学校 ${index}`, templateFamily: `family-${index % 4}`,
      traceable: true, dynamicReplayVerified: contentMode !== 'static',
      items: items.slice(0, observed).map((item) => ({ ...item, replayHttpOk: true })),
    });
  }
  return { labels, observations };
}

test('gates new predictions on labeled dynamic notices and preserves version 1 scoring', () => {
  const { labels, observations } = makeCohort();

  const historical = scoreHoldout(observations, labels, [], 1);
  expect(historical.passed).toBe(true);
  expect(historical.metrics).not.toHaveProperty('dynamicRecall');

  const current = scoreHoldout(observations, labels, [], 2);
  expect(current.blockers).toEqual([]);
  expect(current.passed).toBe(false);
  expect(current.metrics.staticRecall).toEqual({ count: 13, total: 13, rate: 1 });
  expect(current.metrics.dynamicRecall).toEqual({ count: 0, total: 25, rate: 0 });
});

test.each([
  { count: 21, rate: 0.84, passed: false },
  { count: 22, rate: 0.88, passed: true },
])('applies the 88% threshold with $count of 25 dynamic notices', ({ count, rate, passed }) => {
  const { labels, observations } = makeCohort(count);
  const report = scoreHoldout(observations, labels, [], 2);
  expect(report.metrics.dynamicRecall).toEqual({ count, total: 25, rate });
  expect(report.passed).toBe(passed);
});

test('allows empty dynamic recall only when the required replays still pass', () => {
  const { labels, observations } = makeCohort(0, 0);
  const report = scoreHoldout(observations, labels, [], 2);
  expect(report.metrics.dynamicRecall).toEqual({ count: 0, total: 0, rate: null });
  expect(report.blockers).toEqual([]);
  expect(report.passed).toBe(true);

  const withoutOneReplay = observations.map((site) => site.contentMode === 'javascript'
    ? { ...site, dynamicReplayVerified: false }
    : site);
  const unverified = scoreHoldout(withoutOneReplay, labels, [], 2);
  expect(unverified.blockers).toContain('unverified_dynamic_replay');
  expect(unverified.passed).toBe(false);
});
