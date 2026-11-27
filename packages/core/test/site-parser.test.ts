import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import {
  beginSubscription, createPageFetcher, createSiteParserRegistry, openTrackerDatabase, readAcquisitionSnapshot,
  refreshTracker, runInitialScan, type SiteParserPlugin, type SiteParserResult,
} from '../src/index.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const anchor = '2026-11-22T08:00:00.000Z';
const origin = 'https://campus.example';
const scholarship = origin + '/cs/detail/scholarship';
const lecture = origin + '/cs/detail/lecture';

function detail(title: string): SiteParserResult {
  return { stage: 'detail', page: {
    title, bodyText: title + '\n申请截止日：2026年11月28日', attachmentUrls: ['/cs/files/apply.pdf'],
    dateEvidence: [{ source: 'detail:label', value: '2026年11月22日' }],
  } };
}

test('selects plugins by exact origin, path segment, and stage in initial and refresh scans', async () => {
  const fixture = await createSyntheticReplayFixture();
  const folder = await mkdtemp(join(tmpdir(), 'uni-watch-plugin-'));
  const db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
  try {
    const registry = createSiteParserRegistry();
    const seen: string[] = [];
    registry.registerSiteParser({
      id: 'broad', scopes: [{ origin }], handles: ['detail'],
      parse(page) { seen.push('broad ' + page.finalUrl); return detail('整站适配'); },
    });
    registry.registerSiteParser({
      id: 'lecture-prefix', scopes: [{ origin, pathPrefix: '/cs/detail/lect' }], handles: ['detail'],
      parse() { throw new Error('The prefix does not cover the lecture path segment'); },
    });
    registry.registerSiteParser({
      id: 'different-origin', scopes: [{ origin: 'http://campus.example', pathPrefix: '/cs/detail/scholarship' }],
      handles: ['detail'], parse() { throw new Error('A different origin was selected'); },
    });
    registry.registerSiteParser({
      id: 'scholarship', scopes: [{ origin, pathPrefix: '/cs/detail/scholarship/' }], handles: ['detail'],
      parse(page) {
        expect(page).toMatchObject({ stage: 'detail', contentType: expect.stringContaining('text/html'),
          finalUrl: scholarship, siteTimezone: 'Asia/Shanghai' });
        expect(page.body).toContain('本科生奖学金申请');
        seen.push('scholarship ' + page.finalUrl);
        return detail('专用奖学金适配');
      },
    });
    const job = beginSubscription(db, { entryUrl: fixture.entryUrl, siteTimezone: 'Asia/Shanghai', scanAnchorUtc: anchor });
    const options = {
      siteParsers: registry,
      fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 250 }),
      model: { id: 'test', generate: async () => { throw Object.assign(new Error('Limit'), { status: 429 }); } },
      rateLimit: { minIntervalMsPerHost: 0, maxConcurrencyPerHost: 2 },
    };
    await runInitialScan(db, { ...job, ...options });
    const titles = (scanRunId: string) => Object.fromEntries(readAcquisitionSnapshot(db, scanRunId)!.materials.map(
      ({ originalUrl, payload }) => [originalUrl, payload.title],
    ));
    expect(titles(job.scanRunId)).toMatchObject({ [scholarship]: '专用奖学金适配', [lecture]: '整站适配' });
    expect(seen).toContain('scholarship ' + scholarship);
    expect(seen).toContain('broad ' + lecture);

    seen.length = 0;
    const refreshed = await refreshTracker(db, { ...options, subscriptionId: job.subscriptionId,
      scanAnchorUtc: '2026-11-23T08:00:00.000Z' });
    expect(titles(refreshed.scanRunId)).toMatchObject({ [scholarship]: '专用奖学金适配' });
    expect(seen).toContain('scholarship ' + scholarship);
  } finally {
    db.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test.each([
  { behavior: 'declines the page', parse: () => null },
  { behavior: 'throws', parse: () => { throw new Error('Parser unavailable'); } },
  { behavior: 'uses an unsupported async callback', parse: (async () => {
    throw new Error('Parser unavailable');
  }) as unknown as SiteParserPlugin['parse'] },
  { behavior: 'returns a different stage', parse: () => ({ stage: 'list', page: {
    items: [], channelLinks: [], navigationLinks: [],
  } } as const) },
  { behavior: 'returns invalid publication evidence', parse: () => ({ stage: 'detail', page: {
    title: '错误日期', bodyText: '', attachmentUrls: [],
    dateEvidence: [{ source: 'detail:label', value: '2026-02-31' }],
  } } as const) },
])('uses the embedded parser when a matched plugin $behavior', async ({ parse }) => {
  const fixture = await createSyntheticReplayFixture();
  const siteParsers = createSiteParserRegistry();
  siteParsers.registerSiteParser({ id: 'broken', scopes: [{ origin }], handles: ['detail'], parse });
  const result = await runParsedAcquisition({
    entryUrl: fixture.entryUrl, siteParsers, fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 250 }),
    scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai', rateLimit: { minIntervalMsPerHost: 0, maxConcurrencyPerHost: 2 },
  });
  expect(result.notices.find(({ originalUrl }) => originalUrl === scholarship)).toMatchObject({
    title: '本科生奖学金申请', publishedAt: '2026-11-22',
  });
});

test('passes only fetched page data to a plugin and strips HTML scripts and comments', () => {
  const siteParsers = createSiteParserRegistry();
  let received: Parameters<SiteParserPlugin['parse']>[0] | undefined;
  siteParsers.registerSiteParser({
    id: 'html', scopes: [{ origin }],
    parse(page) { received = page; return detail('标题'); },
  });
  const page = siteParsers.parse({ stage: 'detail', finalUrl: scholarship, siteTimezone: 'Asia/Shanghai',
    contentType: 'text/html; charset=utf-8', body: '<!-- metadata --><script>const local = true;</script><article>公告</article>' });
  expect(received).toEqual({ stage: 'detail', finalUrl: scholarship, siteTimezone: 'Asia/Shanghai',
    contentType: 'text/html; charset=utf-8', body: '<article>公告</article>' });
  expect(page?.attachmentUrls).toEqual([origin + '/cs/files/apply.pdf']);
});

test('routes plugin discovery and follow-up lists through the configured site scope and acquisition budget', async () => {
  const fixture = await createSyntheticReplayFixture();
  const siteParsers = createSiteParserRegistry();
  const stages: string[] = [];
  const plugin: SiteParserPlugin = {
    id: 'discovery', scopes: [{ origin, pathPrefix: '/cs/' }], handles: ['discover', 'list'],
    parse(page) {
      stages.push(page.stage);
      if (page.stage === 'list') return { stage: 'list', page: {
        items: [{ title: '奖学金', url: '/cs/detail/scholarship', publishedAt: null, isPinned: false }],
        navigationLinks: [], channelLinks: [], nextPageUrl: '/cs/news?page=2',
      } };
      return { stage: 'discover', page: {
        items: [], channelLinks: [{ url: '/cs/slow' }, { url: '/engineering/' }],
        navigationLinks: ['/engineering/'],
      } };
    },
  };
  siteParsers.registerSiteParser(plugin);
  const result = await runParsedAcquisition({
    entryUrl: fixture.entryUrl, siteParsers, fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 500 }),
    scanAnchorUtc: anchor, siteTimezone: 'Asia/Shanghai', rateLimit: { minIntervalMsPerHost: 0, maxConcurrencyPerHost: 2 },
    budget: { maxListPages: 2 },
  });
  expect(stages).toEqual(['discover', 'list']);
  expect(result.notices).toContainEqual(expect.objectContaining({ originalUrl: scholarship, publishedAt: '2026-11-22' }));
  expect(fixture.requestedPaths).not.toContain('/engineering/');
  expect(fixture.requestedPaths).not.toContain('/cs/news?page=2');
  expect(result.coverage.truncatedByBudget).toBe(true);
});
