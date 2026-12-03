import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  beginSubscription, createPageFetcher, openTrackerDatabase, readAcquisitionSnapshot, readActiveDigest,
  readTrackerStatus, runInitialScan, type AcquisitionSnapshot, type DigestPublication,
} from '../../../packages/core/dist/index.js';
import { packDigestPrompt } from '../../../packages/core/dist/digest/prompt-pack.js';
import { createSyntheticReplayFixture } from './replay-network.ts';
import { developmentSitesUrl } from './paths.ts';
import {
  currentHoldoutPredictionVersion, scoreHoldout,
  type HoldoutContentMode, type HoldoutPrediction, type HoldoutPredictionVersion, type HoldoutTruth,
} from './holdout-score.ts';
import { sourceUrl, type ReplayManifest, type ReplayRoute } from './manifest.ts';
import { validateSiteTruth } from './site-acceptance.ts';

interface CaptureManifest extends ReplayManifest {
  readonly capturedAtUtc: string;
  readonly robotsReviewed: string;
  readonly siteTimezone: string;
  readonly school: string;
  readonly templateFamily: string;
  readonly templateEvidence: string;
  readonly contentMode: HoldoutContentMode;
  readonly routes: (ReplayRoute & { readonly renderedBody?: string })[];
}

interface FrozenPrediction extends HoldoutPrediction {
  readonly anchorUtc: string;
  readonly siteTimezone: string;
  readonly status: string;
  readonly coverage: unknown;
  readonly recordedPaths?: readonly string[];
}

interface PredictionsFile {
  readonly version: HoldoutPredictionVersion;
  readonly engineSha256: string;
  readonly sites: readonly FrozenPrediction[];
}

type ScoredTruthFile = HoldoutTruth & Parameters<typeof validateSiteTruth>[1] & {
  readonly reviewedPaths?: readonly string[];
  readonly coverage?: string;
};

const directoryUrl = (path: string) => pathToFileURL(resolve(path) + sep);

async function subdirectories(root: URL) {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(({ name }) => name).sort();
}

async function engineFingerprint() {
  const root = fileURLToPath(new URL('../../../packages/core/dist/', import.meta.url));
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => join(entry.parentPath, entry.name)).sort();
  if (!files.length) throw new Error('Build core before freezing the evaluation.');
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.slice(root.length).split(sep).join('/')).update('\0');
    hash.update(await readFile(file)).update('\0');
  }
  return hash.digest('hex');
}

async function readCapture(root: URL, siteId: string) {
  if (!/^[a-z][a-z0-9-]*$/.test(siteId)) throw new Error('Invalid holdout site directory.');
  const folder = new URL(siteId + '/', root);
  const manifestUrl = new URL('manifest.json', folder);
  const raw = await readFile(manifestUrl);
  const manifest = JSON.parse(raw.toString('utf8')) as CaptureManifest;
  if (manifest.version !== 1 || manifest.kind !== 'public' || manifest.siteId !== siteId ||
    !manifest.school?.trim() || !manifest.templateFamily?.trim() || !manifest.templateEvidence?.trim() ||
    !/^\d{4}-\d{2}-\d{2}$/.test(manifest.robotsReviewed) || !Number.isFinite(Date.parse(manifest.robotsReviewed)) ||
    !Number.isFinite(Date.parse(manifest.capturedAtUtc)) || !['static', 'javascript', 'embedded_json'].includes(manifest.contentMode)) {
    throw new Error(`Invalid capture metadata: ${siteId}`);
  }
  new Intl.DateTimeFormat('en', { timeZone: manifest.siteTimezone });
  const entry = manifest.routes.find((route) => route.path === manifest.entryPath);
  if (!entry) throw new Error(`Missing entry route: ${siteId}`);
  const entryUrl = sourceUrl(entry.sourceUrl);
  const successfulUrls = new Set<string>();
  const renderedPages = new Map<string, string>();
  let embeddedDataRecorded = false;
  const hash = createHash('sha256').update(createHash('sha256').update(raw).digest());
  for (const route of manifest.routes) {
    const url = sourceUrl(route.sourceUrl);
    if (url.origin !== entryUrl.origin || route.variants || route.hang || route.delayMs !== undefined || route.conditional) {
      throw new Error(`Invalid recorded HTTP route for ${siteId}.`);
    }
    if (!route.body) {
      if (route.renderedBody !== undefined) throw new Error(`A rendered page needs a raw response for ${siteId}.`);
      continue;
    }
    if (!/^bodies\/[a-z0-9][a-z0-9._-]*$/i.test(route.body)) throw new Error(`Invalid body for ${siteId}.`);
    const body = await readFile(new URL(route.body, folder));
    hash.update(createHash('sha256').update(body).digest());
    const successful = route.status >= 200 && route.status < 300;
    if (successful) successfulUrls.add(url.href);
    if (manifest.contentMode === 'embedded_json' && successful) {
      embeddedDataRecorded ||= /^(?:application\/json)(?:;|$)/i.test(route.headers?.['content-type'] ?? '') ||
        /<script\b[^>]*\btype\s*=\s*["']application\/json["']/i.test(body.toString('utf8'));
    }
    if (route.renderedBody !== undefined) {
      if (manifest.contentMode !== 'javascript' || !successful ||
        !/^bodies\/[a-z0-9][a-z0-9._-]*\.html$/i.test(route.renderedBody) || route.renderedBody === route.body) {
        throw new Error(`Invalid rendered page metadata for ${siteId}.`);
      }
      const rendered = await readFile(new URL(route.renderedBody, folder));
      if (!rendered.length || rendered.length > 2 * 1024 * 1024 || rendered.equals(body)) {
        throw new Error(`Invalid rendered HTML for ${siteId}.`);
      }
      hash.update(createHash('sha256').update(rendered).digest());
      renderedPages.set(url.href, rendered.toString('utf8'));
    }
  }
  return { manifest, manifestUrl, entryUrl, successfulUrls, renderedPages, embeddedDataRecorded,
    captureSha256: hash.digest('hex') };
}

function inlineText(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/([\\*_\[\]()<>#~|!&:.\x60])/g, '\\$1').trim();
}

function verifyDigestTrace(
  digest: DigestPublication | undefined, snapshot: AcquisitionSnapshot | undefined, officialUrls: readonly string[],
) {
  const discoveredCount = digest && typeof (digest.brief as { discoveredCount?: unknown }).discoveredCount === 'number'
    ? (digest.brief as { discoveredCount: number }).discoveredCount
    : digest?.brief?.confirmedCount;
  if (!digest || !Array.isArray(digest.brief.items) || discoveredCount !== officialUrls.length ||
    digest.brief.items.length !== officialUrls.length || digest.citedMessageIds.length !== officialUrls.length ||
    !snapshot) return false;
  const remaining = new Set(officialUrls);
  const references = new Set(digest.citedMessageIds);
  const bindings = new Map(packDigestPrompt(snapshot, '').materials.map((item) => [item.id, item]));
  const sections = digest.fullMarkdown.split(/^### /m).slice(1);
  const consumedSections = new Set<number>();
  for (const raw of digest.brief.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const { id, title, fullReference } = raw as { id?: unknown; title?: unknown; fullReference?: unknown };
    if (typeof id !== 'string' || !/^M[1-9]\d*$/.test(id) || fullReference !== '#' + id.toLowerCase() ||
      !references.delete(id)) return false;
    const binding = bindings.get(id);
    if (!binding || binding.title !== title) return false;
    const legacyHeading = id;
    const publishedAt = typeof binding.publishedAt === 'string' ? binding.publishedAt : '';
    const currentHeading = `${inlineText(binding.title)}（${publishedAt}）`;
    const expectedLinkUrl = binding.originalUrl.replace(/[<>\s]/g, encodeURIComponent);
    const sectionIndex = sections.findIndex((part, index) => {
      if (consumedSections.has(index)) return false;
      const firstNewline = part.indexOf('\n');
      const heading = (firstNewline === -1 ? part : part.slice(0, firstNewline)).replace(/\r$/, '');
      if (heading !== legacyHeading && heading !== currentHeading) return false;
      const official = part.match(/^\- \[查看原文\]\(<([^<>\n]+)>\)$/m)?.[1];
      return official === expectedLinkUrl;
    });
    if (sectionIndex === -1 || !remaining.delete(binding.originalUrl)) return false;
    consumedSections.add(sectionIndex);
  }
  return remaining.size === 0 && references.size === 0;
}

async function makePrediction(root: URL, siteId: string): Promise<FrozenPrediction> {
  const capture = await readCapture(root, siteId);
  const { manifest, manifestUrl, entryUrl, successfulUrls, renderedPages, embeddedDataRecorded, captureSha256 } = capture;
  const fixture = await createSyntheticReplayFixture({ manifestUrl, hostname: entryUrl.hostname });
  const temporary = await mkdtemp(join(tmpdir(), 'uniwatch-holdout-'));
  try {
    const db = openTrackerDatabase(join(temporary, 'scan.sqlite'));
    try {
      const job = beginSubscription(db, { entryUrl: entryUrl.href, siteTimezone: manifest.siteTimezone,
        scanAnchorUtc: manifest.capturedAtUtc });
      const renderedUrls = new Set<string>();
      await runInitialScan(db, {
        ...job, fetcher: createPageFetcher({ network: fixture.network, timeoutMs: 1000 }),
        allowExternalDetails: false, rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
        ...(renderedPages.size > 0 ? { pageRenderer: { async render({ url, signal }) {
          signal.throwIfAborted();
          const page = renderedPages.get(url);
          if (page === undefined) throw new Error('No frozen rendered response for this page.');
          renderedUrls.add(url);
          return page;
        } } } : {}),
        model: { id: 'holdout-no-filter', async generate({ items }) {
          return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '保留公告原文。' })) };
        } },
      });
      const snapshot = readAcquisitionSnapshot(db, job.scanRunId);
      const completed = readTrackerStatus(db, job.subscriptionId)?.scan;
      const items = (snapshot?.materials ?? []).map(({ originalUrl, payload }) => ({
        url: originalUrl, publishedAt: typeof payload.publishedAt === 'string' ? payload.publishedAt : null,
        replayHttpOk: successfulUrls.has(originalUrl),
      }));
      const failed = snapshot?.coverage.failedTasks;
      if (Array.isArray(failed)) {
        for (const task of failed) {
          if (task && typeof task === 'object' && 'url' in task && typeof task.url === 'string') renderedUrls.delete(task.url);
        }
      }
      if ((await readCapture(root, siteId)).captureSha256 !== captureSha256) {
        throw new Error(`Capture changed while running ${siteId}.`);
      }
      return { siteId, school: manifest.school, templateFamily: manifest.templateFamily,
        templateEvidence: manifest.templateEvidence, contentMode: manifest.contentMode, entryUrl: entryUrl.href,
        ...(manifest.contentMode !== 'static' ? { dynamicReplayVerified: snapshot !== undefined &&
          (manifest.contentMode === 'javascript' ? renderedUrls.size > 0 : embeddedDataRecorded && items.length > 0) } : {}),
        anchorUtc: manifest.capturedAtUtc, siteTimezone: manifest.siteTimezone,
        recordedPaths: [...successfulUrls].map((url) => { const value = new URL(url); return value.pathname + value.search; }),
        captureSha256, status: completed?.status ?? 'unknown', coverage: completed?.coverage, items,
        traceable: items.every(({ replayHttpOk }) => replayHttpOk) &&
          verifyDigestTrace(readActiveDigest(db, job.subscriptionId), snapshot, items.map(({ url }) => url)) };
    } finally {
      db.close();
    }
  } finally {
    for (const file of ['scan.sqlite', 'scan.sqlite-wal', 'scan.sqlite-shm']) {
      await rm(join(temporary, file), { force: true });
    }
    await rmdir(temporary);
  }
}

const [operation, first, second, extra] = process.argv.slice(2);
if (operation === 'seal' && first && !second) {
  const root = directoryUrl(first);
  const sites = await Promise.all((await subdirectories(root)).map(async (siteId) => {
    const { captureSha256 } = await readCapture(root, siteId);
    return { siteId, captureSha256 };
  }));
  console.log(JSON.stringify(sites, null, 2));
} else if (operation === 'predict' && first && second && !extra) {
  const root = directoryUrl(first);
  const engineSha256 = await engineFingerprint();
  const sites: FrozenPrediction[] = [];
  for (const siteId of await subdirectories(root)) sites.push(await makePrediction(root, siteId));
  if (await engineFingerprint() !== engineSha256) throw new Error('Core was rebuilt during the holdout run.');
  const artifact: PredictionsFile = { version: currentHoldoutPredictionVersion, engineSha256, sites };
  await writeFile(resolve(second), JSON.stringify(artifact, null, 2) + '\n', { flag: 'wx' });
  console.log(`Froze ${sites.length} predictions.`);
} else if (operation === 'score' && first && second && !extra) {
  const root = directoryUrl(first);
  const artifact = JSON.parse(await readFile(second, 'utf8')) as PredictionsFile;
  if ((artifact.version !== 1 && artifact.version !== currentHoldoutPredictionVersion) ||
      !/^[a-f0-9]{64}$/.test(artifact.engineSha256)) {
    throw new Error('Expected a frozen predictions artifact with an engine fingerprint.');
  }
  const labelledSites = await subdirectories(root);
  if (labelledSites.length !== artifact.sites.length) throw new Error('Labels must cover the frozen prediction cohort.');
  const labels = await Promise.all(artifact.sites.map(async (site) => {
    if (!/^[a-z][a-z0-9-]*$/.test(site.siteId)) throw new Error('Invalid holdout site ID.');
    const label = JSON.parse(await readFile(new URL(site.siteId + '/truth.json', root), 'utf8')) as ScoredTruthFile;
    if (typeof label.complete !== 'boolean') throw new Error(`Missing label completeness for ${site.siteId}.`);
    if (label.complete && (!Array.isArray(label.reviewedPaths) || !label.reviewedPaths.length ||
      typeof label.coverage !== 'string' || !label.coverage.trim() ||
      label.reviewedPaths.some((path) => typeof path !== 'string' || !path.startsWith('/') ||
        (site.recordedPaths && !site.recordedPaths.includes(path))))) {
      throw new Error(`Complete labels need coverage evidence from recorded paths for ${site.siteId}.`);
    }
    validateSiteTruth({ version: 1, kind: 'public', entryPath: '/', routes: [], siteId: site.siteId,
      capturedAtUtc: site.anchorUtc, siteTimezone: site.siteTimezone, school: site.school,
      templateFamily: site.templateFamily }, label);
    return label;
  }));
  const schools = await Promise.all((await subdirectories(developmentSitesUrl)).map(async (site) => {
    const manifest = JSON.parse(await readFile(new URL(site + '/manifest.json', developmentSitesUrl), 'utf8')) as { school: string };
    return manifest.school;
  }));
  const report = scoreHoldout(artifact.sites, labels, schools, artifact.version);
  console.log(JSON.stringify({ engineSha256: artifact.engineSha256, ...report }, null, 2));
  if (!report.passed) process.exitCode = 1;
} else {
  console.error('Usage: pnpm holdout seal <capture-dir> | predict <capture-dir> <new-output.json> | score <truth-dir> <predictions.json>');
  process.exitCode = 2;
}
