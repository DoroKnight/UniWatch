import { readFile, readdir } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { developmentSitesUrl as sites, hasRecordedBodies } from '../../../scripts/replay/src/paths.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';
import { createPageFetcher } from '../src/acquire/fetcher.ts';
import { parseListPage } from '../src/parse/list-parser.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';

const folders = (await readdir(sites, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
  .map((entry) => entry.name)
  .sort();
const hasPrivateCorpus = folders.some((site) => hasRecordedBodies(new URL(site + '/', sites)));
const compareUrl = (left: { url: string }, right: { url: string }) => left.url.localeCompare(right.url);

interface SiteTruth {
  readonly anchorUtc: string;
  readonly siteTimezone: string;
  readonly window: { start: string; end: string };
  readonly items: readonly {
    url: string;
    publishedAt: string | null;
    inScope: boolean;
    attachmentUrls?: readonly string[];
  }[];
}

test.skipIf(!hasPrivateCorpus)('includes all eight labelled replay sites', () => {
  expect(folders).toEqual(expect.arrayContaining([
    'fudan-academic', 'fudan-cs', 'fudan-graduate-admissions', 'sjtu-academic',
    'sjtu-campus', 'sjtu-portal', 'swpu-academic', 'swpu-cs',
  ]));
});

test.skipIf(!hasPrivateCorpus).each(folders)('%s agrees exactly with the frozen first-round corpus', async (site) => {
  const folder = new URL(site + '/', sites);
  const manifestUrl = new URL('manifest.json', folder);
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8')) as {
    entryPath: string;
    routes: { path: string; sourceUrl: string }[];
  };
  const truth = JSON.parse(await readFile(new URL('truth.json', folder), 'utf8')) as SiteTruth;
  const entry = manifest.routes.find((route) => route.path === manifest.entryPath);
  if (!entry) throw new Error('The fixture is missing its entry route.');
  const fixture = await createSyntheticReplayFixture({ manifestUrl, hostname: new URL(entry.sourceUrl).hostname });
  const result = await runParsedAcquisition({
    entryUrl: entry.sourceUrl,
    fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 1000 }),
    scanAnchorUtc: truth.anchorUtc,
    siteTimezone: truth.siteTimezone,
    allowExternalDetails: false,
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  expect(['acquired', 'partial_acquired']).toContain(result.status);
  expect(result.window).toEqual(truth.window);
  expect(result.notices.map((notice) => ({
    url: notice.originalUrl, publishedAt: notice.publishedAt,
  })).sort(compareUrl)).toEqual(truth.items.filter((record) => record.inScope).map(({ url, publishedAt }) =>
    ({ url, publishedAt }),
  ).sort(compareUrl));

  for (const notice of result.notices) {
    const record = truth.items.find(({ url }) => url === notice.originalUrl);
    if (record?.attachmentUrls) expect(notice.attachmentUrls).toEqual(record.attachmentUrls);
    expect(notice.sourceChannels.length).toBeGreaterThan(0);
    expect(notice.publishedEvidence).not.toBe('');
  }
});

test.each([
  { label: 'updated metadata', html: '<time itemprop="dateModified" datetime="2026-11-22">2026-11-22</time>' },
  { label: 'event metadata', html: '<time itemprop="startDate" datetime="2026-11-22">2026-11-22</time>' },
  { label: 'end metadata', html: '<time itemprop="endDate" datetime="2026-11-22">2026-11-22</time>' },
  { label: 'Open Graph modification metadata', html: '<time property="article:modified_time" datetime="2026-11-22">2026-11-22</time>' },
])('does not promote $label from the list to a publication date', ({ html }) => {
  const result = parseListPage({
    finalUrl: 'https://campus.example/cs/',
    contentType: 'text/html',
    body: '<ul><li><a href="/cs/detail/notice">专项通知</a>' + html + '</li></ul>',
  });
  expect(result.items).toMatchObject([{ url: 'https://campus.example/cs/detail/notice', publishedAt: null }]);
});

test('still reads an explicit publication date when an update date is present first', () => {
  const result = parseListPage({
    finalUrl: 'https://campus.example/cs/',
    contentType: 'text/html',
    body: '<ul><li><a href="/cs/detail/notice">专项通知</a>' +
      '<time itemprop="dateModified" datetime="2026-11-22">2026-11-22</time>' +
      '<time itemprop="datePublished" datetime="2026-11-20">2026-11-20</time></li></ul>',
  });
  expect(result.items).toMatchObject([{ publishedAt: '2026-11-20', publishedEvidence: 'list:time' }]);
});
