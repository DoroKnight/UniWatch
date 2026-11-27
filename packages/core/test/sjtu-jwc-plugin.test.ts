import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { developmentSitesUrl, hasRecordedBodies } from '../../../scripts/replay/src/paths.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';
import { createPageFetcher } from '../src/acquire/fetcher.ts';
import { sjtuJwcParser } from '../src/parse/examples/sjtu-jwc.ts';
import { runParsedAcquisition } from '../src/parse/parsed-acquisition.ts';
import { createSiteParserRegistry } from '../src/parse/site-parser.ts';

const origin = 'https://jwc.sjtu.edu.cn';
const siteTimezone = 'Asia/Shanghai';
const fixture = new URL('sjtu-academic/', developmentSitesUrl);
const testWithRecording = test.skipIf(!hasRecordedBodies(fixture));
const prpPath = '/info/1258/129491.htm';
const firstAttachment = origin + '/system/_content/download.jsp?urltype=news.DownloadAttachUrl&owner=1707467176&wbfileid=1550501277703CF1A613B05BF8010811';

async function readPage(path: string, file: string) {
  return {
    finalUrl: new URL(path, origin).href,
    contentType: 'text/html',
    body: await readFile(new URL('bodies/' + file, fixture), 'utf8'),
    siteTimezone,
  };
}

testWithRecording('reads the split publication calendar and next-page link from the frozen notice listing', async () => {
  const listing = await readPage('/xwtg/tztg.htm', '01.html');
  const result = sjtuJwcParser.parse({ ...listing, stage: 'list' });

  expect(result).toMatchObject({
    stage: 'list',
    page: {
      channelLabel: '通知通告',
      nextPageUrl: origin + '/xwtg/tztg/237.htm',
      items: expect.arrayContaining([{
        title: '关于2027年学生免费参加国家普通话水平测试的报名通知',
        url: origin + '/content.jsp?urltype=news.NewsContentUrl&wbtreeid=1222&wbnewsid=129741',
        publishedAt: '2026-11-16',
        publishedEvidence: 'list:date_block',
        isPinned: false,
      }]),
    },
  });

  const next = await readPage('/xwtg/tztg/237.htm', '02.html');
  expect(sjtuJwcParser.parse({ ...next, stage: 'list' })).toMatchObject({
    stage: 'list',
    page: { nextPageUrl: origin + '/xwtg/tztg/236.htm' },
  });
});

testWithRecording('reads the frozen PRP detail publication label and exposes its original attachment links', async () => {
  const detail = await readPage(prpPath, '04.html');
  const result = sjtuJwcParser.parse({ ...detail, stage: 'detail' });

  expect(result).toMatchObject({
    stage: 'detail',
    page: {
      title: '关于上海交通大学第50期PRP项目中期检查的通知',
      bodyText: expect.stringContaining('PRP工作管理规定'),
      dateEvidence: expect.arrayContaining([{ source: 'detail:label', value: '2026-11-02' }]),
      attachmentUrls: expect.arrayContaining([firstAttachment]),
    },
  });
  if (result?.stage === 'detail') expect(result.page.attachmentUrls).toHaveLength(4);
});

testWithRecording('defers the homepage and unrecognized detail templates to the generic parser', async () => {
  const home = await readPage('/', '00.html');
  expect(sjtuJwcParser.parse({ ...home, stage: 'discover' })).toBeNull();
  expect(sjtuJwcParser.parse({
    ...home, finalUrl: origin + prpPath,
    body: '<main><article><h1>普通模板</h1><p>发布日期：2026-11-22</p></article></main>',
    stage: 'detail',
  })).toBeNull();
});

testWithRecording('acquires the historical notice through the registry and keeps attachment requests out of the scan', async () => {
  const replay = await createSyntheticReplayFixture({
    manifestUrl: new URL('manifest.json', fixture), hostname: new URL(origin).hostname,
  });
  const siteParsers = createSiteParserRegistry();
  siteParsers.registerSiteParser(sjtuJwcParser);
  const scan = (scanAnchorUtc: string) => runParsedAcquisition({
    entryUrl: origin + '/xwtg/tztg.htm', scanAnchorUtc, siteTimezone, siteParsers,
    fetcher: createPageFetcher({ network: replay.network, timeoutMs: 1000 }),
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  // Use a historical anchor to exercise the recorded PRP detail within its publication window.
  const historical = await scan('2026-11-03T06:00:00Z');
  expect(historical.notices.find(({ originalUrl }) => originalUrl === origin + prpPath)).toMatchObject({
    title: '关于上海交通大学第50期PRP项目中期检查的通知', publishedAt: '2026-11-02',
    publishedEvidence: 'detail:label', contentScope: 'full_body',
    attachmentUrls: expect.arrayContaining([firstAttachment]),
  });
  expect(replay.requestedPaths).toContain(prpPath);
  expect(replay.requestedPaths.some((path) => path.startsWith('/system/_content/download.jsp'))).toBe(false);

  const captureWindow = await scan('2026-11-22T10:13:59.298Z');
  expect(captureWindow.notices).toEqual([]);
});
