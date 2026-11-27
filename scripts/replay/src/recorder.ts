import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { replayHeaderNames, sourceUrl, type ReplayManifest, type ReplayRoute } from './manifest.ts';

const pageLimit = 2 * 1024 * 1024;

export interface CapturePlan {
  siteId: string;
  school: string;
  timezone: string;
  templateFamily: string;
  robotsReviewed: string;
  entryUrl: string;
  pages: string[];
}

async function readBody(body: NonNullable<Response['body']>): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > pageLimit) {
        await reader.cancel();
        throw new Error('Response body exceeds the 2 MiB recording limit.');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, length);
  } finally {
    reader.releaseLock();
  }
}

/** Records a manually reviewed list of public URLs. Each invocation creates one new fixture directory. */
export async function recordSite(plan: CapturePlan, outputRoot: string, fetchPage = fetch): Promise<string> {
  if (!/^[a-z][a-z0-9-]*$/.test(plan.siteId) || !plan.school?.trim() || !plan.templateFamily?.trim()
    || !/^\d{4}-\d{2}-\d{2}$/.test(plan.robotsReviewed) || !plan.timezone
    || !Array.isArray(plan.pages) || plan.pages.length < 1 || plan.pages.length > 39) {
    throw new Error('Expected a site ID, school, confirmed template family, time zone, robots review date and 1–39 pages.');
  }
  new Intl.DateTimeFormat('en', { timeZone: plan.timezone });

  const entry = sourceUrl(plan.entryUrl);
  const pages = [entry, ...plan.pages.map(sourceUrl)];
  if (pages.some((url) => url.origin !== entry.origin)) {
    throw new Error('All capture URLs must be same origin.');
  }
  if (new Set(pages.map((url) => url.href)).size !== pages.length) {
    throw new Error('The capture plan contains duplicate URLs.');
  }

  const capturedAtUtc = new Date().toISOString();
  const snapshots: Array<{ route: ReplayRoute & { body: string }; content: Buffer }> = [];
  for (const [index, url] of pages.entries()) {
    if (index > 0) await setTimeout(500);
    const response = await fetchPage(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'user-agent': 'UniWatch-FixtureRecorder/0.1',
        accept: 'text/html, application/xhtml+xml, application/xml, text/xml',
      },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${url.href}: HTTP ${response.status}`);
    }
    const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (!mime || !['text/html', 'application/xhtml+xml', 'application/xml', 'text/xml',
      'application/rss+xml', 'application/atom+xml'].includes(mime) || !response.body) {
      await response.body?.cancel();
      throw new Error(`${url.href}: expected a public HTML or XML document.`);
    }
    const headers: Record<string, string> = {};
    for (const name of replayHeaderNames) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    const extension = mime === 'text/html' || mime === 'application/xhtml+xml' ? 'html' : 'xml';
    snapshots.push({
      route: {
        path: url.pathname + url.search,
        sourceUrl: url.href,
        status: response.status,
        headers,
        body: `bodies/${String(index).padStart(2, '0')}.${extension}`,
      },
      content: await readBody(response.body),
    });
  }

  const directory = join(outputRoot, plan.siteId);
  await mkdir(directory);
  await mkdir(join(directory, 'bodies'));
  for (const { route, content } of snapshots) {
    await writeFile(join(directory, route.body), content, { flag: 'wx' });
  }
  const manifest: ReplayManifest = {
    version: 1,
    kind: 'public',
    siteId: plan.siteId,
    entryPath: entry.pathname + entry.search,
    routes: snapshots.map(({ route }) => route),
  };
  const contents = { ...manifest, capturedAtUtc, school: plan.school, siteTimezone: plan.timezone,
    templateFamily: plan.templateFamily, robotsReviewed: plan.robotsReviewed };
  const manifestPath = join(directory, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(contents, null, 2) + '\n', { flag: 'wx' });
  return manifestPath;
}
