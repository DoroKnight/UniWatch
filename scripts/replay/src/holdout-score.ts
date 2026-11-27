import { sourceUrl } from './manifest.ts';

export type HoldoutContentMode = 'static' | 'javascript' | 'embedded_json';

export interface HoldoutPrediction {
  readonly siteId: string;
  readonly school: string;
  readonly entryUrl: string;
  readonly templateFamily: string;
  readonly templateEvidence: string;
  readonly contentMode: HoldoutContentMode;
  readonly dynamicReplayVerified?: boolean;
  readonly captureSha256: string;
  readonly traceable: boolean;
  readonly items: readonly { url: string; publishedAt: string | null; replayHttpOk: boolean }[];
}

export interface HoldoutTruth {
  readonly siteId: string;
  readonly captureSha256: string;
  readonly complete: boolean;
  readonly items: readonly {
    url: string;
    publishedAt: string | null;
    inScope: boolean;
    exclusion?: 'login' | 'navigation' | 'other';
  }[];
}

function indexUnique<T>(items: readonly T[], keyFor: (item: T) => string, label: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const item of items) {
    const key = keyFor(item);
    if (result.has(key)) throw new Error(`Duplicate ${label}: ${key}`);
    result.set(key, item);
  }
  return result;
}

function ratio(count: number, total: number) {
  return { count, total, rate: total > 0 ? count / total : null };
}

export type HoldoutPredictionVersion = 1 | 2;
export const currentHoldoutPredictionVersion = 2;

export function scoreHoldout(
  predictions: readonly HoldoutPrediction[], truth: readonly HoldoutTruth[], developmentSchools: readonly string[],
  version: HoldoutPredictionVersion = currentHoldoutPredictionVersion,
) {
  for (const prediction of predictions) {
    if (!['static', 'javascript', 'embedded_json'].includes(prediction.contentMode) ||
      typeof prediction.traceable !== 'boolean' ||
      (prediction.dynamicReplayVerified !== undefined && typeof prediction.dynamicReplayVerified !== 'boolean') ||
      prediction.items.some(({ replayHttpOk }) => typeof replayHttpOk !== 'boolean')) {
      throw new Error(`Invalid prediction types for ${prediction.siteId}.`);
    }
  }
  const labels = indexUnique(truth, ({ siteId }) => siteId, 'truth site ID');
  indexUnique(predictions, ({ siteId }) => siteId, 'prediction site ID');
  indexUnique(predictions, ({ entryUrl }) => sourceUrl(entryUrl).href, 'entry URL');
  if (predictions.length !== labels.size) throw new Error('Predictions and labels must cover the same sites.');

  const sites = predictions.map((prediction) => {
    const manual = labels.get(prediction.siteId);
    if (!manual || !/^[a-f0-9]{64}$/.test(prediction.captureSha256) ||
      manual.captureSha256 !== prediction.captureSha256) {
      throw new Error(`Labels are missing or bind to a different capture for ${prediction.siteId}.`);
    }
    const observed = indexUnique(prediction.items, ({ url }) => sourceUrl(url).href, 'observed notice URL');
    const expected = indexUnique(manual.items, ({ url }) => sourceUrl(url).href, 'labelled notice URL');
    const missed = [...expected].filter(([url, item]) => item.inScope && !observed.has(url)).map(([url]) => url);
    const knownFalse = [...observed].filter(([url]) => expected.get(url)?.inScope === false).map(([url]) => url);
    const unlabelled = [...observed].filter(([url]) => !expected.has(url)).map(([url]) => url);
    const falseInclusions = manual.complete ? [...knownFalse, ...unlabelled] : knownFalse;
    const wrongDates = [...observed].flatMap(([url, actual]) => {
      const label = expected.get(url);
      return label && actual.publishedAt !== label.publishedAt
        ? [{ url, actual: actual.publishedAt, expected: label.publishedAt }] : [];
    });
    const exactDates = [...observed].filter(([url, item]) => {
      const label = expected.get(url);
      return label && item.publishedAt === label.publishedAt;
    }).length;
    const relevant = [...expected.values()].filter(({ inScope }) => inScope).length;
    const officialLinks = [...observed].filter(([url, item]) => expected.get(url)?.inScope && item.replayHttpOk).length;
    const excludedPages = falseInclusions.filter((url) => {
      const exclusion = expected.get(url)?.exclusion;
      return exclusion === 'login' || exclusion === 'navigation';
    }).length;
    return {
      siteId: prediction.siteId, school: prediction.school, contentMode: prediction.contentMode,
      complete: manual.complete, relevant, matched: relevant - missed.length, observed: observed.size, officialLinks,
      missed, falseInclusions, unlabelled, wrongDates, exactDates, excludedPages, traceable: prediction.traceable,
    };
  });

  const staticSites = sites.filter(({ contentMode }) => contentMode === 'static');
  const sum = (rows: typeof sites, count: (row: typeof sites[number]) => number) =>
    rows.reduce((total, row) => total + count(row), 0);
  const observed = sum(sites, (site) => site.observed);
  const metrics = {
    staticRecall: ratio(sum(staticSites, (site) => site.matched), sum(staticSites, (site) => site.relevant)),
    falseInclusion: ratio(sum(sites, (site) => site.falseInclusions.length), observed),
    publicationDateAccuracy: ratio(sum(sites, (site) => site.exactDates), observed),
    officialLinkAgreement: ratio(sum(sites, (site) => site.officialLinks), observed),
    traceableDigest: ratio(sites.filter(({ traceable }) => traceable).length, sites.length),
    loginOrNavigationInclusions: sum(sites, (site) => site.excludedPages),
  };
  const dev = new Set(developmentSchools.map((school) => school.trim()));
  const universities = new Set(predictions.map(({ school }) => school.trim()));
  const families = new Set(predictions.filter(({ templateEvidence }) => templateEvidence.trim())
    .map(({ templateFamily }) => templateFamily.trim()).filter(Boolean));
  const dynamicCandidates = predictions.filter(({ contentMode }) => contentMode !== 'static');
  const dynamicSites = dynamicCandidates.filter(({ templateEvidence, dynamicReplayVerified }) =>
    templateEvidence.trim() && dynamicReplayVerified === true).length;
  const blockers = [
    ...(sites.length < 15 ? ['fewer_than_15_sites'] : []),
    ...(universities.size < 5 ? ['fewer_than_5_universities'] : []),
    ...([...universities].some((school) => !school || dev.has(school)) ? ['invalid_or_development_university'] : []),
    ...(families.size < 4 ? ['fewer_than_4_template_families'] : []),
    ...(dynamicSites < 2 ? ['fewer_than_2_dynamic_sites'] : []),
    ...(dynamicSites !== dynamicCandidates.length ? ['unverified_dynamic_replay'] : []),
    ...(sites.some(({ complete }) => !complete) ? ['incomplete_truth'] : []),
    ...(Object.values(metrics).some((value) => typeof value === 'object' && value.rate === null) ? ['empty_denominator'] : []),
  ];
  const minimumRecall = 0.88;
  const dynamicRows = sites.filter(({ contentMode }) => contentMode !== 'static');
  const dynamicRecall = version === 2
    ? ratio(sum(dynamicRows, (site) => site.matched), sum(dynamicRows, (site) => site.relevant))
    : undefined;
  const passed = blockers.length === 0 && (metrics.staticRecall.rate ?? 0) >= minimumRecall &&
    (dynamicRecall?.rate ?? 1) >= minimumRecall &&
    (metrics.falseInclusion.rate ?? 1) <= 0.03 && (metrics.publicationDateAccuracy.rate ?? 0) >= 0.96 &&
    metrics.officialLinkAgreement.rate === 1 && metrics.traceableDigest.rate === 1 && metrics.loginOrNavigationInclusions === 0;
  return { metrics: { ...metrics, ...(dynamicRecall && { dynamicRecall }) }, sites, blockers, passed,
    cohort: { sites: sites.length, universities: universities.size, families: families.size, dynamicSites } };
}
