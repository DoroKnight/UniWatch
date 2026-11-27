import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { sourceUrl, type ReplayManifest } from './manifest.ts';
import { hasRecordedBodies } from './paths.ts';
import { startReplay } from './server.ts';

interface RecordedManifest extends ReplayManifest {
  school: string;
  templateFamily: string;
  capturedAtUtc: string;
  siteTimezone: string;
}

interface SiteTruth {
  version: number;
  kind: string;
  siteId: string;
  anchorUtc: string;
  siteTimezone: string;
  window: { start: string; end: string };
  items: {
    title: string;
    url: string;
    publishedAt: string | null;
    publishedEvidence?: string;
    inScope: boolean;
  }[];
}

export function validateSiteTruth(manifest: RecordedManifest, truth: SiteTruth): void {
  const captureTime = Date.parse(manifest.capturedAtUtc);
  assert.ok(Number.isFinite(captureTime), 'Invalid capture timestamp.');
  assert.ok(truth?.version === 1 && truth.kind === 'public' && truth.siteId === manifest.siteId
    && Date.parse(truth.anchorUtc) === captureTime && truth.siteTimezone === manifest.siteTimezone,
  'Truth must match the recorded site, capture timestamp and time zone.');

  const parts = new Intl.DateTimeFormat('en', {
    timeZone: manifest.siteTimezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(captureTime);
  const end = ['year', 'month', 'day'].map((type) => parts.find((part) => part.type === type)?.value).join('-');
  const start = new Date(Date.parse(end) - 2 * 86_400_000).toISOString().slice(0, 10);
  assert.ok(truth.window?.start === start && truth.window?.end === end,
    `Truth window must cover the three local calendar days ${start} to ${end}.`);

  assert.ok(Array.isArray(truth.items), 'Truth must list notice records, or an empty list.');
  for (const item of truth.items) {
    assert.ok(item.title?.trim() && typeof item.inScope === 'boolean', 'Invalid notice truth record.');
    sourceUrl(item.url);
    if (item.inScope) {
      const date = item.publishedAt;
      assert.ok(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= start && date <= end
        && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date
        && item.publishedEvidence?.trim(), `In-scope notice needs a date in the window and evidence: ${item.url}`);
    }
  }
}

export async function verifyRecordedSites(root: URL, minimumSites = 4): Promise<void> {
  const directories = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
  assert.ok(directories.length >= minimumSites,
    `Found ${directories.length}/${minimumSites} recorded public sites in ${root.pathname}.`);

  const sites = [];
  for (const directory of directories) {
    const folder = new URL(`${encodeURIComponent(directory.name)}/`, root);
    const manifestFile = new URL('manifest.json', folder);
    const manifest: RecordedManifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    assert.ok(manifest.version === 1 && manifest.kind === 'public' && manifest.siteId === directory.name
      && manifest.school?.trim() && manifest.templateFamily?.trim() && manifest.siteTimezone?.trim(),
    `Invalid public site manifest: ${manifestFile.pathname}`);
    assert.ok(!manifest.routes.some(({ body }) => body) || hasRecordedBodies(folder),
      `Missing local response bodies for ${manifest.siteId}. See fixtures/dev-replay/README.md.`);
    const truth: SiteTruth = JSON.parse(await readFile(new URL('truth.json', folder), 'utf8'));
    validateSiteTruth(manifest, truth);
    const entry = manifest.routes.find((route) => route.path === manifest.entryPath);
    assert.ok(entry, `Missing entry route for ${manifest.siteId}.`);
    sites.push({ manifest, manifestFile, entryUrl: sourceUrl(entry.sourceUrl).href });
  }
  assert.ok(new Set(sites.map(({ entryUrl }) => entryUrl)).size === sites.length, 'Recorded site entry URLs must be distinct.');
  assert.ok(new Set(sites.map(({ manifest }) => manifest.school.trim())).size >= 2, 'M0 requires two universities.');
  assert.ok(new Set(sites.map(({ manifest }) => manifest.templateFamily.trim())).size >= 2, 'M0 requires two template families.');

  for (const { manifest, manifestFile } of sites) {
    const replay = await startReplay(manifestFile);
    try {
      for (const route of manifest.routes) {
        const response = await fetch(new URL(route.path, replay.origin), {
          redirect: 'manual', signal: AbortSignal.timeout(5_000),
        });
        assert.equal(response.status, route.status, `Status mismatch: ${route.sourceUrl}`);
        const expected = route.body ? await readFile(new URL(route.body, manifestFile)) : Buffer.alloc(0);
        assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), `Body mismatch: ${route.sourceUrl}`);
      }
      assert.equal(replay.requestCount(), manifest.routes.length);
      console.log(`${manifest.siteId}: replayed ${replay.requestCount()} routes.`);
    } finally {
      await replay.close();
    }
  }
}
