import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  beginSubscription,
  composeAuthSessionResolvers,
  createPageFetcher,
  createParseWorkerPool,
  createWeChatAuthSessionResolver,
  FetchError,
  grantExternalLlmConsent,
  isWeChatArticleUrl,
  openTrackerDatabase,
  readAcquisitionSnapshot,
  readActiveDigest,
  readTrackerStatus,
  retryTrackerDigest,
  runInitialScan,
  sanitizeWeChatArticleUrl,
  type DigestModel,
  type FetcherNetworkSeam,
  type FetchTransportResponse,
} from '../../../packages/core/dist/index.js';
import { verifyPublicationDate } from '../../../packages/core/dist/parse/date-verifier.js';
import { parseDetailPage } from '../../../packages/core/dist/parse/detail-parser.js';
import { parseListPage } from '../../../packages/core/dist/parse/list-parser.js';

interface CohortSite {
  readonly siteId: string;
  readonly school: string;
  readonly templateFamily: string;
  readonly entryUrl: string;
}

const COHORT: readonly CohortSite[] = [
  { siteId: 'sjtu-seiee', school: '上海交通大学', templateFamily: 'sjtu-cms', entryUrl: 'https://www.seiee.sjtu.edu.cn/' },
  { siteId: 'sjtu-ai', school: '上海交通大学', templateFamily: 'sjtu-cms', entryUrl: 'https://soai.sjtu.edu.cn/' },
  { siteId: 'sjtu-law', school: '上海交通大学', templateFamily: 'sjtu-cms', entryUrl: 'https://law.sjtu.edu.cn/' },
  { siteId: 'fudan-gsao', school: '复旦大学', templateFamily: 'webplus', entryUrl: 'https://gsao.fudan.edu.cn/' },
  { siteId: 'sufe-news', school: '上海财经大学', templateFamily: 'webplus', entryUrl: 'https://news.sufe.edu.cn/179/list.htm' },
  { siteId: 'hhu-home', school: '河海大学', templateFamily: 'webplus', entryUrl: 'https://www.hhu.edu.cn/' },
  { siteId: 'qlu-home', school: '齐鲁工业大学', templateFamily: 'webplus', entryUrl: 'https://www.qlu.edu.cn/' },
  { siteId: 'imu-home', school: '内蒙古大学', templateFamily: 'vsb', entryUrl: 'https://www.imu.edu.cn/' },
  { siteId: 'cuit-home', school: '成都信息工程大学', templateFamily: 'vsb', entryUrl: 'https://www.cuit.edu.cn/' },
  { siteId: 'lcu-home', school: '聊城大学', templateFamily: 'custom-cms', entryUrl: 'https://www.lcu.edu.cn/' },
];

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_WECHAT_PER_SITE = 5;
const WECHAT_PACING_MS = 1200;
const MAX_CAPTURE_BYTES = 6 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REPLAYABLE_HEADERS = ['content-type', 'location', 'etag', 'last-modified', 'cache-control'] as const;

interface RecordedRoute {
  readonly url: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly bodyFile?: string;
  readonly bytes: number;
  readonly fetchMs: number;
}

interface WeChatRootRef {
  readonly url: string;
  readonly source: 'list_parser' | 'href_scan';
  readonly listTitle?: string;
  readonly listPublishedAt?: string | null;
}

interface SiteCaptureManifest {
  readonly version: 1;
  readonly siteId: string;
  readonly school: string;
  readonly templateFamily: string;
  readonly entryUrl: string;
  readonly capturedAtUtc: string;
  readonly siteTimezone: string;
  readonly routes: readonly RecordedRoute[];
  readonly wechatRoots: readonly WeChatRootRef[];
  readonly listItemCount: number;
  readonly datedWechatItemCount: number;
}

interface SealFile {
  readonly version: 1;
  readonly createdAtUtc: string;
  readonly corpusSha256: string;
  readonly sites: readonly { readonly siteId: string; readonly captureSha256: string; readonly routeCount: number; readonly wechatRootCount: number }[];
}

interface WeChatArticlePrediction {
  readonly url: string;
  readonly sanitizedUrl: string;
  readonly fetchStatus: string;
  readonly httpStatus?: number;
  readonly bytes: number;
  readonly parseMs: number;
  readonly title: string;
  readonly bodyLen: number;
  readonly bodyPreview: string;
  readonly bodyCompactHead: string;
  readonly publishedAt: string | null;
  readonly publishedEvidence?: string;
  readonly eventDates: readonly string[];
  readonly hasScriptLeak: boolean;
  readonly errorMessage?: string;
}

interface SiteBlindPrediction {
  readonly siteId: string;
  readonly school: string;
  readonly templateFamily: string;
  readonly entryUrl: string;
  readonly evalAnchorUtc: string;
  readonly articles: readonly WeChatArticlePrediction[];
  readonly pipeline: {
    readonly scanStatus: string;
    readonly discoveredItems: number;
    readonly wechatFullBodyInDigest: number;
    readonly wechatTitleOnlyInDigest: number;
    readonly wechatAuthCount: number;
    readonly digestTraceable: boolean;
    readonly failedTasks: readonly { readonly url: string; readonly reason: string }[];
  };
}

interface BlindPredictionsFile {
  readonly version: 1;
  readonly engineSha256: string;
  readonly corpusSha256: string;
  readonly sites: readonly SiteBlindPrediction[];
  readonly authConsentCheck: {
    readonly siteId: string;
    readonly articleUrl: string;
    readonly blockedBeforeConsent: boolean;
    readonly llmCallsBeforeConsent: number;
    readonly readyAfterConsent: boolean;
    readonly zeroRefetchVerified: boolean;
    readonly bodyLenDelivered: number;
    readonly passed: boolean;
  };
}

type ExpectedOutcome = 'full_body' | 'verification_required' | 'deleted_or_empty' | 'http_error';

interface TruthArticleLabel {
  readonly url: string;
  readonly finalUrl: string;
  readonly finalStatus: number;
  readonly expectedOutcome: ExpectedOutcome;
  readonly expectedTitle: string;
  readonly expectedPublishedAt: string | null;
  readonly expectedMinBodyLen: number;
  readonly expectedSnippet: string;
}

interface SiteTruthFile {
  readonly version: 1;
  readonly siteId: string;
  readonly school: string;
  readonly articles: readonly TruthArticleLabel[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripTagBlocks(html: string, tagName: 'script' | 'style'): string {
  const lower = html.toLowerCase();
  const openPrefix = `<${tagName}`;
  const closePrefix = `</${tagName}`;
  const out: string[] = [];
  let cursor = 0;
  while (cursor < html.length) {
    const start = lower.indexOf(openPrefix, cursor);
    if (start === -1) {
      out.push(html.slice(cursor));
      break;
    }
    const nextChar = lower[start + openPrefix.length];
    if (nextChar !== undefined && !/[\s>/]/.test(nextChar)) {
      out.push(html.slice(cursor, start + openPrefix.length));
      cursor = start + openPrefix.length;
      continue;
    }
    out.push(html.slice(cursor, start));
    const openEnd = lower.indexOf('>', start + openPrefix.length);
    if (openEnd === -1) break;
    if (lower[openEnd - 1] === '/') {
      cursor = openEnd + 1;
      continue;
    }
    const closeStart = lower.indexOf(closePrefix, openEnd + 1);
    if (closeStart === -1) break;
    const closeEnd = lower.indexOf('>', closeStart + closePrefix.length);
    if (closeEnd === -1) break;
    cursor = closeEnd + 1;
  }
  return out.join('');
}

async function rawHttpGet(url: URL, timeoutMs = 12_000): Promise<{
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  fetchMs: number;
}> {
  const started = performance.now();
  return new Promise((resolvePromise, rejectPromise) => {
    const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = reqFn(
      url,
      {
        method: 'GET',
        headers: {
          'user-agent': BROWSER_UA,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-encoding': 'identity',
          'accept-language': 'zh-CN,zh;q=0.9',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_CAPTURE_BYTES) {
            overflow = true;
            req.destroy(new Error(`Response exceeded ${MAX_CAPTURE_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (overflow) return;
          const headers: Record<string, string> = {};
          for (const key of REPLAYABLE_HEADERS) {
            const val = res.headers[key];
            if (typeof val === 'string' && val.trim()) headers[key] = val.trim();
            else if (Array.isArray(val) && val[0]?.trim()) headers[key] = val[0].trim();
          }
          resolvePromise({
            status: res.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks, total),
            fetchMs: Math.round(performance.now() - started),
          });
        });
        res.on('error', rejectPromise);
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms: ${url.href}`));
    });
    req.on('error', rejectPromise);
    req.end();
  });
}

function extractRawWeChatLinksFromHtml(html: string, baseUrl: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const attrRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const match of html.matchAll(attrRe)) {
    const rawHref = decodeHtmlEntities((match[1] ?? match[2] ?? '').trim());
    if (!rawHref) continue;
    let parsed: URL | null = null;
    try {
      parsed = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }
    if (!isWeChatArticleUrl(parsed)) continue;
    // Strip trailing CJK title fragments if malformed site HTML omitted closing quote boundaries
    if (/[\u4e00-\u9fff]/.test(parsed.pathname)) continue;
    const key = parsed.href;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

async function engineFingerprint(): Promise<string> {
  const root = fileURLToPath(new URL('../../../packages/core/dist/', import.meta.url));
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  if (!files.length) throw new Error('Build core before running blind predict.');
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.slice(root.length).split(sep).join('/')).update('\0');
    hash.update(await readFile(file)).update('\0');
  }
  return hash.digest('hex');
}

async function runCapture(outputDir: string): Promise<void> {
  const absOut = resolve(outputDir);
  const capturesDir = join(absOut, 'captures');
  await mkdir(capturesDir, { recursive: true });

  const liveSummarySites: Array<Record<string, unknown>> = [];

  for (const site of COHORT) {
    const siteDir = join(capturesDir, site.siteId);
    const bodiesDir = join(siteDir, 'bodies');
    await mkdir(bodiesDir, { recursive: true });

    const routes: RecordedRoute[] = [];
    const seenRouteUrls = new Set<string>();
    let bodyCounter = 0;

    const recordUrlChain = async (startUrl: string): Promise<{ finalUrl: string; finalBody?: Buffer; finalContentType?: string }> => {
      let current = startUrl;
      for (let hop = 0; hop <= 5; hop += 1) {
        if (seenRouteUrls.has(current)) {
          const existing = routes.find((r) => r.url === current);
          if (existing?.bodyFile) {
            const buf = await readFile(join(siteDir, existing.bodyFile));
            return { finalUrl: current, finalBody: buf, finalContentType: existing.headers['content-type'] };
          }
          return { finalUrl: current };
        }
        seenRouteUrls.add(current);
        const target = new URL(current);
        const resp = await rawHttpGet(target, 12_000);
        let bodyFile: string | undefined;
        if (!REDIRECT_STATUSES.has(resp.status) && resp.body.byteLength > 0) {
          bodyFile = `bodies/${String(bodyCounter).padStart(2, '0')}.html`;
          bodyCounter += 1;
          await writeFile(join(siteDir, bodyFile), resp.body);
        }
        routes.push({
          url: current,
          status: resp.status,
          headers: resp.headers,
          ...(bodyFile ? { bodyFile } : {}),
          bytes: resp.body.byteLength,
          fetchMs: resp.fetchMs,
        });

        if (REDIRECT_STATUSES.has(resp.status) && resp.headers.location) {
          current = new URL(resp.headers.location, current).href;
          continue;
        }
        return { finalUrl: current, finalBody: resp.body, finalContentType: resp.headers['content-type'] };
      }
      return { finalUrl: current };
    };

    const capturedAtUtc = new Date().toISOString();
    console.log(`[capture] ${site.siteId} (${site.school}) -> ${site.entryUrl}`);
    const entryRes = await recordUrlChain(site.entryUrl);
    const entryHtml = entryRes.finalBody ? entryRes.finalBody.toString('utf8') : '';

    const parsedList = entryHtml
      ? parseListPage({
          finalUrl: entryRes.finalUrl,
          body: entryHtml,
          contentType: entryRes.finalContentType ?? 'text/html',
          siteTimezone: 'Asia/Shanghai',
        })
      : { items: [], channelLinks: [], navigationLinks: [], finalUrl: entryRes.finalUrl };

    const wechatRoots: WeChatRootRef[] = [];
    const seenRootSet = new Set<string>();
    let datedWechatCount = 0;

    for (const item of parsedList.items) {
      if (!isWeChatArticleUrl(item.url)) continue;
      if (item.publishedAt) datedWechatCount += 1;
      if (!seenRootSet.has(item.url) && wechatRoots.length < MAX_WECHAT_PER_SITE) {
        seenRootSet.add(item.url);
        wechatRoots.push({
          url: item.url,
          source: 'list_parser',
          listTitle: item.title,
          listPublishedAt: item.publishedAt,
        });
      }
    }

    for (const rawUrl of extractRawWeChatLinksFromHtml(entryHtml, entryRes.finalUrl)) {
      if (wechatRoots.length >= MAX_WECHAT_PER_SITE) break;
      if (!seenRootSet.has(rawUrl)) {
        seenRootSet.add(rawUrl);
        wechatRoots.push({ url: rawUrl, source: 'href_scan' });
      }
    }

    for (const root of wechatRoots) {
      await sleep(WECHAT_PACING_MS);
      try {
        await recordUrlChain(root.url);
      } catch (err) {
        routes.push({
          url: root.url,
          status: 0,
          headers: {},
          bytes: 0,
          fetchMs: 0,
        });
        console.warn(`  [warn] ${site.siteId} fetch failed for ${root.url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const manifest: SiteCaptureManifest = {
      version: 1,
      siteId: site.siteId,
      school: site.school,
      templateFamily: site.templateFamily,
      entryUrl: site.entryUrl,
      capturedAtUtc,
      siteTimezone: 'Asia/Shanghai',
      routes,
      wechatRoots,
      listItemCount: parsedList.items.length,
      datedWechatItemCount: datedWechatCount,
    };
    await writeFile(join(siteDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    const wxRoutes = routes.filter((r) => isWeChatArticleUrl(r.url) && r.status === 200);
    const captchaRedirects = routes.filter((r) => (r.headers.location ?? '').includes('wappoc_appmsgcaptcha')).length;
    liveSummarySites.push({
      siteId: site.siteId,
      school: site.school,
      entryUrl: site.entryUrl,
      listItemCount: parsedList.items.length,
      datedWechatItemCount: datedWechatCount,
      wechatRootsCaptured: wechatRoots.length,
      wechat200Count: wxRoutes.length,
      captchaRedirects,
      maxWxBytes: wxRoutes.reduce((max, r) => Math.max(max, r.bytes), 0),
    });
  }

  // Live real-machine runInitialScan spot check on top 3 SJTU/WebPlus sites via live PageFetcher
  const liveScanResults: Array<Record<string, unknown>> = [];
  const liveFetcher = createPageFetcher({
    userAgent: BROWSER_UA,
    timeoutMs: 12_000,
    network: { allowFakeIpProxy: true },
  });
  const liveTemp = await mkdtemp(join(tmpdir(), 'uniwatch-live-wx-'));
  try {
    const db = openTrackerDatabase(join(liveTemp, 'live.sqlite'));
    try {
      for (const site of COHORT.slice(0, 3)) {
        const job = beginSubscription(db, {
          entryUrl: site.entryUrl,
          siteTimezone: 'Asia/Shanghai',
        });
        let liveFullBody = 0;
        let liveTitleOnly = 0;
        const model: DigestModel = {
          id: 'live-probe-model',
          async generate({ items }) {
            liveFullBody = items.filter((m) => m.contentScope === 'full_body').length;
            liveTitleOnly = items.filter((m) => m.contentScope === 'title_only').length;
            return {
              items: items.map((m) => ({
                id: m.id,
                decision: 'included' as const,
                focus: false,
                summary: m.bodyText ? m.bodyText.slice(0, 60) : '',
              })),
            };
          },
        };
        await runInitialScan(db, {
          ...job,
          fetcher: liveFetcher,
          model,
          allowExternalDetails: true,
          budget: { maxListPages: 4, maxDetailPages: 8 },
          rateLimit: { maxConcurrencyPerHost: 1, minIntervalMsPerHost: 1000 },
        });
        const status = readTrackerStatus(db, job.subscriptionId);
        const digest = readActiveDigest(db, job.subscriptionId);
        liveScanResults.push({
          siteId: site.siteId,
          scanStatus: status?.scan?.status ?? 'unknown',
          discoveredCount: digest?.brief.discoveredCount ?? 0,
          confirmedCount: digest?.brief.confirmedCount ?? 0,
          wechatAuthCount: digest?.brief.wechatAuthCount ?? 0,
          liveFullBody,
          liveTitleOnly,
        });
      }
    } finally {
      db.close();
    }
  } finally {
    await rm(liveTemp, { recursive: true, force: true });
  }

  await writeFile(
    join(absOut, 'live-probe-summary.json'),
    JSON.stringify({ capturedAtUtc: new Date().toISOString(), sites: liveSummarySites, liveScanSpotCheck: liveScanResults }, null, 2) + '\n',
    'utf8',
  );
  console.log(`[capture] Completed ${COHORT.length} sites into ${absOut}`);
}

async function computeCorpusSeal(capturesDir: string): Promise<SealFile> {
  const absCaptures = resolve(capturesDir);
  const entries = (await readdir(absCaptures, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();

  const corpusHash = createHash('sha256');
  const sites: Array<{ siteId: string; captureSha256: string; routeCount: number; wechatRootCount: number }> = [];

  for (const siteId of entries) {
    const siteDir = join(absCaptures, siteId);
    const rawManifest = await readFile(join(siteDir, 'manifest.json'));
    const manifest = JSON.parse(rawManifest.toString('utf8')) as SiteCaptureManifest;
    const siteHash = createHash('sha256').update(sha256Hex(rawManifest)).update('\0');

    for (const route of manifest.routes) {
      if (!route.bodyFile) continue;
      if (!/^bodies\/[a-z0-9][a-z0-9._-]*$/i.test(route.bodyFile)) {
        throw new Error(`Invalid bodyFile path in ${siteId}: ${route.bodyFile}`);
      }
      const bytes = await readFile(join(siteDir, route.bodyFile));
      siteHash.update(route.bodyFile).update('\0').update(sha256Hex(bytes)).update('\0');
    }
    const captureSha256 = siteHash.digest('hex');
    corpusHash.update(siteId).update('\0').update(captureSha256).update('\0');
    sites.push({
      siteId,
      captureSha256,
      routeCount: manifest.routes.length,
      wechatRootCount: manifest.wechatRoots.length,
    });
  }

  return {
    version: 1,
    createdAtUtc: new Date().toISOString(),
    corpusSha256: corpusHash.digest('hex'),
    sites,
  };
}

async function verifySeal(capturesDir: string, sealPath: string): Promise<SealFile> {
  const expected = JSON.parse(await readFile(resolve(sealPath), 'utf8')) as SealFile;
  const actual = await computeCorpusSeal(capturesDir);
  if (actual.corpusSha256 !== expected.corpusSha256) {
    throw new Error(`Corpus seal mismatch! Expected ${expected.corpusSha256}, got ${actual.corpusSha256}`);
  }
  return expected;
}

function buildOfflineNetworkSeam(siteDir: string, manifest: SiteCaptureManifest): FetcherNetworkSeam {
  const routeMap = new Map<string, RecordedRoute>();
  const allowedHosts = new Set<string>();
  for (const route of manifest.routes) {
    routeMap.set(route.url, route);
    const parsed = URL.parse(route.url);
    if (parsed) {
      allowedHosts.add(parsed.hostname.toLowerCase());
      parsed.hash = '';
      if (!routeMap.has(parsed.href)) {
        routeMap.set(parsed.href, route);
      }
    }
  }

  return {
    async resolveHost(hostname) {
      if (!allowedHosts.has(hostname.toLowerCase())) {
        throw new Error(`Unrecorded host in offline blind run: ${hostname}`);
      }
      return [{ address: '93.184.216.34', family: 4 }];
    },
    async transport({ url }): Promise<FetchTransportResponse> {
      const route = routeMap.get(url.href);
      if (!route || route.status === 0) {
        return { status: 404, headers: {} };
      }
      const bodyBuf = route.bodyFile ? await readFile(join(siteDir, route.bodyFile)) : Buffer.alloc(0);
      return {
        status: route.status,
        headers: route.headers,
        body: (async function* () {
          if (bodyBuf.byteLength > 0) yield bodyBuf;
        })(),
      };
    },
  };
}

async function runPredict(capturesDir: string, sealPath: string, outputPath: string): Promise<void> {
  const seal = await verifySeal(capturesDir, sealPath);
  const absCaptures = resolve(capturesDir);
  const engineSha256 = await engineFingerprint();
  const pool = createParseWorkerPool({
    maxWorkers: 2,
    maxQueuedTasks: 32,
    taskTimeoutMs: 10_000,
    workerUrl: new URL('../../../packages/core/dist/parse/parse-worker.js', import.meta.url),
  });

  const sitePredictions: SiteBlindPrediction[] = [];
  let authConsentCheck: BlindPredictionsFile['authConsentCheck'] | undefined;

  try {
    for (const sealedSite of seal.sites) {
      const siteDir = join(absCaptures, sealedSite.siteId);
      const manifest = JSON.parse(await readFile(join(siteDir, 'manifest.json'), 'utf8')) as SiteCaptureManifest;
      const network = buildOfflineNetworkSeam(siteDir, manifest);
      const fetcher = createPageFetcher({ network, timeoutMs: 5000 });
      const entryUrl = new URL(manifest.entryUrl);
      const scope = { kind: 'same_origin' as const, origin: entryUrl.origin, entryUrl: entryUrl.href, pathPrefix: '/' };

      // A. Direct multi-host PageFetcher + parseDetailPage + verifyPublicationDate on each WeChat link
      const articles: WeChatArticlePrediction[] = [];
      for (const root of manifest.wechatRoots) {
        const sanitized = sanitizeWeChatArticleUrl(root.url);
        try {
          const fetched = await fetcher.fetchPage({
            url: root.url,
            scope,
            purpose: 'detail',
            externalDetail: { allow: true, maxHops: 1 },
          });
          if (fetched.status !== 'ok') {
            articles.push({
              url: root.url,
              sanitizedUrl: sanitized,
              fetchStatus: 'not_modified',
              httpStatus: fetched.httpStatus,
              bytes: 0,
              parseMs: 0,
              title: '',
              bodyLen: 0,
              bodyPreview: '',
              bodyCompactHead: '',
              publishedAt: null,
              eventDates: [],
              hasScriptLeak: false,
            });
            continue;
          }
          const t0 = performance.now();
          const detail = parseDetailPage({
            finalUrl: fetched.finalUrl,
            body: fetched.body,
            contentType: fetched.contentType,
            siteTimezone: manifest.siteTimezone,
          });
          const parseMs = Number((performance.now() - t0).toFixed(2));
          const verified = verifyPublicationDate(detail.dateEvidence, manifest.siteTimezone);
          const hasScriptLeak = /\b(?:var\s+uin|pass_ticket|secitptpage)\b|<script/i.test(detail.bodyText);

          articles.push({
            url: root.url,
            sanitizedUrl: sanitized,
            fetchStatus: 'ok',
            httpStatus: fetched.httpStatus,
            bytes: Buffer.byteLength(fetched.body, 'utf8'),
            parseMs,
            title: detail.title,
            bodyLen: detail.bodyText.length,
            bodyPreview: detail.bodyText.replace(/\s+/g, ' ').slice(0, 80),
            bodyCompactHead: detail.bodyText.replace(/\s+/g, '').slice(0, 200),
            publishedAt: verified.publishedAt,
            ...(verified.publishedEvidence ? { publishedEvidence: verified.publishedEvidence } : {}),
            eventDates: detail.eventDates ?? [],
            hasScriptLeak,
          });
        } catch (err) {
          const code = err instanceof FetchError ? err.code : 'unexpected_error';
          const httpStatus = err instanceof FetchError ? err.httpStatus : undefined;
          articles.push({
            url: root.url,
            sanitizedUrl: sanitized,
            fetchStatus: code,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            bytes: 0,
            parseMs: 0,
            title: '',
            bodyLen: 0,
            bodyPreview: '',
            bodyCompactHead: '',
            publishedAt: null,
            eventDates: [],
            hasScriptLeak: false,
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // B. Full TrackerEngine end-to-end offline scan
      const datedDates = manifest.wechatRoots
        .map((w) => w.listPublishedAt)
        .filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort();
      const evalAnchorUtc = datedDates.length > 0
        ? `${datedDates[datedDates.length - 1]}T12:00:00Z`
        : manifest.capturedAtUtc;

      const tmpDir = await mkdtemp(join(tmpdir(), 'uniwatch-wx-blind-'));
      try {
        const db = openTrackerDatabase(join(tmpDir, 'blind.sqlite'));
        try {
          const job = beginSubscription(db, {
            entryUrl: manifest.entryUrl,
            siteTimezone: manifest.siteTimezone,
            scanAnchorUtc: evalAnchorUtc,
          });
          let wechatFullBodyInDigest = 0;
          let wechatTitleOnlyInDigest = 0;
          const model: DigestModel = {
            id: 'blind-eval-model',
            async generate({ items }) {
              return {
                items: items.map((m) => ({
                  id: m.id,
                  decision: 'included' as const,
                  focus: false,
                  summary: m.bodyText ? m.bodyText.slice(0, 80) : '',
                })),
              };
            },
          };
          await runInitialScan(db, {
            ...job,
            fetcher,
            model,
            parsePool: pool,
            allowExternalDetails: true,
            budget: { maxListPages: 1, maxDetailPages: 25 },
            rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
          });

          const status = readTrackerStatus(db, job.subscriptionId);
          const snapshot = readAcquisitionSnapshot(db, job.scanRunId);
          const digest = readActiveDigest(db, job.subscriptionId);
          for (const mat of snapshot?.materials ?? []) {
            if (!isWeChatArticleUrl(mat.originalUrl)) continue;
            if (mat.payload.contentScope === 'full_body') wechatFullBodyInDigest += 1;
            else wechatTitleOnlyInDigest += 1;
          }
          const rawFailed = (status?.scan?.coverage as { failedTasks?: Array<{ url: string; reason: string }> } | undefined)?.failedTasks ?? [];
          const discoveredItems = typeof digest?.brief.discoveredCount === 'number' ? digest.brief.discoveredCount : 0;
          const wechatAuthCount = typeof digest?.brief.wechatAuthCount === 'number' ? digest.brief.wechatAuthCount : 0;

          sitePredictions.push({
            siteId: manifest.siteId,
            school: manifest.school,
            templateFamily: manifest.templateFamily,
            entryUrl: manifest.entryUrl,
            evalAnchorUtc,
            articles,
            pipeline: {
              scanStatus: status?.scan?.status ?? 'unknown',
              discoveredItems,
              wechatFullBodyInDigest,
              wechatTitleOnlyInDigest,
              wechatAuthCount,
              digestTraceable: digest !== undefined && digest.citedMessageIds.length === discoveredItems,
              failedTasks: rawFailed.map((f) => ({ url: f.url, reason: f.reason })),
            },
          });

          // C. Run D4 Consent + AuthSessionResolver check on the first site with a dated full-body WeChat article
          if (!authConsentCheck && wechatFullBodyInDigest > 0) {
            const firstDatedWx = manifest.wechatRoots.find((r) => r.source === 'list_parser' && r.listPublishedAt);
            const firstExtracted = firstDatedWx ? articles.find((a) => a.url === firstDatedWx.url && a.bodyLen > 20) : undefined;
            if (firstDatedWx && firstExtracted) {
              let wxSessionCalls = 0;
              const wxAuthResolver = createWeChatAuthSessionResolver({
                minIntervalMs: 0,
                async fetchWithWeChatSession({ url, headers, signal }) {
                  wxSessionCalls += 1;
                  return network.transport!({
                    url,
                    address: { address: '93.184.216.34', family: 4 },
                    headers,
                    signal,
                  });
                },
              });
              const authFetcher = createPageFetcher({
                network,
                timeoutMs: 5000,
                authSessionResolver: composeAuthSessionResolvers([wxAuthResolver]),
              });
              let llmCalls = 0;
              let deliveredBodyLen = 0;
              const cloudModel: DigestModel = {
                id: 'blind-cloud-consent-check',
                isExternalCloud: true,
                async generate({ items }) {
                  llmCalls += 1;
                  const target = items.find((m) => m.bodyText.length > 20);
                  deliveredBodyLen = target?.bodyText.length ?? 0;
                  return {
                    items: items.map((m) => ({
                      id: m.id,
                      decision: 'included' as const,
                      focus: false,
                      summary: m.bodyText.slice(0, 60),
                    })),
                  };
                },
              };
              const authJob = beginSubscription(db, {
                entryUrl: manifest.entryUrl,
                siteTimezone: manifest.siteTimezone,
                scanAnchorUtc: evalAnchorUtc,
              });
              await runInitialScan(db, {
                ...authJob,
                fetcher: authFetcher,
                model: cloudModel,
                parsePool: pool,
                allowExternalDetails: true,
                budget: { maxListPages: 1, maxDetailPages: 25 },
                rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
              });
              const blockedStatus = readTrackerStatus(db, authJob.subscriptionId);
              const blockedBeforeConsent = blockedStatus?.latestDigest?.errorCode === 'consent_required';
              const llmCallsBeforeConsent = llmCalls;
              const wxCallsBeforeRetry = wxSessionCalls;
              grantExternalLlmConsent(db, authJob.subscriptionId);
              const retryRes = await retryTrackerDigest(db, authJob.subscriptionId, cloudModel);
              const readyAfterConsent = retryRes.status === 'ready';
              const zeroRefetchVerified = wxSessionCalls === wxCallsBeforeRetry;
              authConsentCheck = {
                siteId: manifest.siteId,
                articleUrl: sanitizeWeChatArticleUrl(firstDatedWx.url),
                blockedBeforeConsent,
                llmCallsBeforeConsent,
                readyAfterConsent,
                zeroRefetchVerified,
                bodyLenDelivered: deliveredBodyLen,
                passed: blockedBeforeConsent && llmCallsBeforeConsent === 0 && readyAfterConsent && zeroRefetchVerified && deliveredBodyLen > 20,
              };
            }
          }
        } finally {
          db.close();
        }
      } finally {
        for (const f of ['blind.sqlite', 'blind.sqlite-wal', 'blind.sqlite-shm']) {
          await rm(join(tmpDir, f), { force: true });
        }
        await rmdir(tmpDir);
      }
    }
  } finally {
    await pool.close();
  }

  if (!authConsentCheck) {
    throw new Error('No site in cohort yielded a dated WeChat full-body article for D4 auth-consent verification.');
  }

  const out: BlindPredictionsFile = {
    version: 1,
    engineSha256,
    corpusSha256: seal.corpusSha256,
    sites: sitePredictions,
    authConsentCheck,
  };
  await writeFile(resolve(outputPath), JSON.stringify(out, null, 2) + '\n', { flag: 'wx' });
  console.log(`[predict] Wrote frozen blind predictions for ${sitePredictions.length} sites to ${outputPath}`);
}

/** Extracts inner HTML of an element by id using balanced tag depth (independent of Cheerio/detail-parser). */
function extractElementInnerHtmlById(html: string, id: string): string {
  const idRe = new RegExp(`\\bid\\s*=\\s*(?:"${id}"|'${id}')`, 'i');
  const idMatch = idRe.exec(html);
  if (!idMatch) return '';
  const openStart = html.lastIndexOf('<', idMatch.index);
  if (openStart === -1) return '';
  const tagMatch = /^<([a-z0-9]+)/i.exec(html.slice(openStart));
  if (!tagMatch) return '';
  const tagName = tagMatch[1]!.toLowerCase();
  const openEnd = html.indexOf('>', idMatch.index);
  if (openEnd === -1) return '';

  const lower = html.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let depth = 1;
  let pos = openEnd + 1;
  while (pos < html.length && depth > 0) {
    const nextOpen = lower.indexOf(openToken, pos);
    const nextClose = lower.indexOf(closeToken, pos);
    if (nextClose === -1) return html.slice(openEnd + 1);
    if (nextOpen !== -1 && nextOpen < nextClose) {
      const ch = lower[nextOpen + openToken.length];
      if (ch && /[\s>]/.test(ch)) depth += 1;
      pos = nextOpen + openToken.length;
    } else {
      depth -= 1;
      if (depth === 0) return html.slice(openEnd + 1, nextClose);
      pos = nextClose + closeToken.length;
    }
  }
  return '';
}

function htmlToPlainText(fragment: string): string {
  const noScripts = stripTagBlocks(stripTagBlocks(fragment, 'style'), 'script');
  const text = noScripts
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|section)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(text).replace(/\s+/g, ' ').trim();
}

function formatEpochShanghaiYmd(epochSec: number): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(epochSec * 1000);
  const y = parts.find((p) => p.type === 'year')?.value ?? '';
  const m = parts.find((p) => p.type === 'month')?.value ?? '';
  const d = parts.find((p) => p.type === 'day')?.value ?? '';
  return `${y}-${m}-${d}`;
}

async function runLabelTruth(capturesDir: string, sealPath: string, truthDir: string): Promise<void> {
  const seal = await verifySeal(capturesDir, sealPath);
  const absCaptures = resolve(capturesDir);
  const absTruth = resolve(truthDir);
  await mkdir(absTruth, { recursive: true });

  for (const sealedSite of seal.sites) {
    const siteDir = join(absCaptures, sealedSite.siteId);
    const manifest = JSON.parse(await readFile(join(siteDir, 'manifest.json'), 'utf8')) as SiteCaptureManifest;
    const routeByUrl = new Map(manifest.routes.map((r) => [r.url, r]));

    const articles: TruthArticleLabel[] = [];
    for (const root of manifest.wechatRoots) {
      let curUrl = root.url;
      let curRoute = routeByUrl.get(curUrl);
      let verificationByRedirect = false;
      for (let hop = 0; hop < 5 && curRoute && REDIRECT_STATUSES.has(curRoute.status) && curRoute.headers.location; hop += 1) {
        const next = new URL(curRoute.headers.location, curUrl).href;
        if (next.includes('/mp/wappoc_appmsgcaptcha')) {
          verificationByRedirect = true;
          curUrl = next;
          break;
        }
        curUrl = next;
        curRoute = routeByUrl.get(curUrl);
      }

      if (verificationByRedirect) {
        articles.push({
          url: root.url,
          finalUrl: curUrl,
          finalStatus: 302,
          expectedOutcome: 'verification_required',
          expectedTitle: '',
          expectedPublishedAt: null,
          expectedMinBodyLen: 0,
          expectedSnippet: '',
        });
        continue;
      }

      if (!curRoute || curRoute.status === 0 || curRoute.status >= 400 || !curRoute.bodyFile) {
        articles.push({
          url: root.url,
          finalUrl: curUrl,
          finalStatus: curRoute?.status ?? 0,
          expectedOutcome: 'http_error',
          expectedTitle: '',
          expectedPublishedAt: null,
          expectedMinBodyLen: 0,
          expectedSnippet: '',
        });
        continue;
      }

      const rawHtml = (await readFile(join(siteDir, curRoute.bodyFile))).toString('utf8');
      const hasJsContent = /\bid\s*=\s*["']js_content["']/i.test(rawHtml);
      const isInlineCaptcha = !hasJsContent && (
        /wappoc_appmsgcaptcha|secitptpage/i.test(rawHtml)
        || (rawHtml.includes('环境异常') && /(?:安全验证|去验证|weui-msg)/i.test(rawHtml))
      );

      if (isInlineCaptcha) {
        articles.push({
          url: root.url,
          finalUrl: curUrl,
          finalStatus: curRoute.status,
          expectedOutcome: 'verification_required',
          expectedTitle: '',
          expectedPublishedAt: null,
          expectedMinBodyLen: 0,
          expectedSnippet: '',
        });
        continue;
      }

      const titleRaw = htmlToPlainText(extractElementInnerHtmlById(rawHtml, 'activity-name'))
        || decodeHtmlEntities(/<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']*)["']/i.exec(rawHtml)?.[1] ?? '').trim()
        || decodeHtmlEntities(/\bvar\s+msg_title\s*=\s*["']([^"'\r\n]{1,300})["']/.exec(rawHtml)?.[1] ?? '').trim();

      const ctMatch = /(?:\bvar\s+create_time\b|\bct\b)\s*[:=]\s*["']?(\d{10})["']?/.exec(rawHtml);
      let expectedPublishedAt: string | null = null;
      if (ctMatch) {
        const epoch = Number(ctMatch[1]);
        if (Number.isInteger(epoch) && epoch >= 1_262_304_000 && epoch <= 4_102_444_800) {
          expectedPublishedAt = formatEpochShanghaiYmd(epoch);
        }
      }

      const bodyPlain = htmlToPlainText(extractElementInnerHtmlById(rawHtml, 'js_content'));
      const compactBody = bodyPlain.replace(/\s+/g, '');
      const isDeletedNotice = /(?:该内容已被发布者删除|此内容因违规无法查看|此内容发送失败)/.test(rawHtml) && compactBody.length < 40;
      if (isDeletedNotice || compactBody.length < 20) {
        articles.push({
          url: root.url,
          finalUrl: curUrl,
          finalStatus: curRoute.status,
          expectedOutcome: 'deleted_or_empty',
          expectedTitle: titleRaw,
          expectedPublishedAt,
          expectedMinBodyLen: compactBody.length,
          expectedSnippet: '',
        });
        continue;
      }

      const snippet = compactBody.slice(0, Math.min(24, compactBody.length));
      articles.push({
        url: root.url,
        finalUrl: curUrl,
        finalStatus: curRoute.status,
        expectedOutcome: 'full_body',
        expectedTitle: titleRaw,
        expectedPublishedAt,
        expectedMinBodyLen: Math.floor(compactBody.length * 0.5),
        expectedSnippet: snippet,
      });
    }

    const outDir = join(absTruth, manifest.siteId);
    await mkdir(outDir, { recursive: true });
    const truth: SiteTruthFile = {
      version: 1,
      siteId: manifest.siteId,
      school: manifest.school,
      articles,
    };
    await writeFile(join(outDir, 'truth.json'), JSON.stringify(truth, null, 2) + '\n', 'utf8');
  }

  console.log(`[label-truth] Independently labeled ${seal.sites.length} sites into ${absTruth}`);
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function runScore(truthDir: string, predictionsPath: string, reportPath: string): Promise<void> {
  const absTruth = resolve(truthDir);
  const predictions = JSON.parse(await readFile(resolve(predictionsPath), 'utf8')) as BlindPredictionsFile;

  let totalArticles = 0;
  const outcomeCounts: Record<ExpectedOutcome, number> = {
    full_body: 0,
    verification_required: 0,
    deleted_or_empty: 0,
    http_error: 0,
  };
  let fullBodyMatched = 0;
  let titleMatched = 0;
  let dateExpectedCount = 0;
  let dateMatched = 0;
  let verificationDetected = 0;
  let falsePositiveVerification = 0;
  let leakViolations = 0;
  const parseTimes: number[] = [];
  const mismatches: Array<Record<string, unknown>> = [];

  for (const sitePred of predictions.sites) {
    const truth = JSON.parse(await readFile(join(absTruth, sitePred.siteId, 'truth.json'), 'utf8')) as SiteTruthFile;
    const predByUrl = new Map(sitePred.articles.map((a) => [a.url, a]));

    for (const expected of truth.articles) {
      totalArticles += 1;
      outcomeCounts[expected.expectedOutcome] += 1;
      const pred = predByUrl.get(expected.url);
      if (!pred) {
        mismatches.push({ siteId: sitePred.siteId, url: expected.url, issue: 'missing_prediction' });
        continue;
      }

      if (pred.parseMs > 0) parseTimes.push(pred.parseMs);
      if (pred.hasScriptLeak || /[?&](?:pass_ticket|uin|key|chksm)=/i.test(pred.sanitizedUrl)) {
        leakViolations += 1;
        mismatches.push({ siteId: sitePred.siteId, url: expected.url, issue: 'leak_or_unsanitized_url' });
      }

      if (expected.expectedOutcome === 'verification_required') {
        if (pred.fetchStatus === 'verification_required') {
          verificationDetected += 1;
        } else {
          mismatches.push({
            siteId: sitePred.siteId,
            url: expected.url,
            issue: 'missed_verification',
            expected: 'verification_required',
            actual: pred.fetchStatus,
          });
        }
        continue;
      }

      if (expected.expectedOutcome === 'full_body') {
        if (pred.fetchStatus === 'verification_required') {
          falsePositiveVerification += 1;
        }
        const okFetch = pred.fetchStatus === 'ok';
        const okLen = pred.bodyLen >= 20 && pred.bodyLen >= expected.expectedMinBodyLen;
        const okSnippet = !expected.expectedSnippet || pred.bodyCompactHead.includes(expected.expectedSnippet);
        if (okFetch && okLen && okSnippet) {
          fullBodyMatched += 1;
        } else {
          mismatches.push({
            siteId: sitePred.siteId,
            url: expected.url,
            issue: 'full_body_miss',
            fetchStatus: pred.fetchStatus,
            bodyLen: pred.bodyLen,
            expectedMinBodyLen: expected.expectedMinBodyLen,
            okSnippet,
          });
        }
        const norm = (s: string) => s.replace(/\s+/g, '');
        if (expected.expectedTitle && norm(pred.title) === norm(expected.expectedTitle)) {
          titleMatched += 1;
        } else if (expected.expectedTitle) {
          mismatches.push({
            siteId: sitePred.siteId,
            url: expected.url,
            issue: 'title_mismatch',
            expected: expected.expectedTitle,
            actual: pred.title,
          });
        }
        if (expected.expectedPublishedAt) {
          dateExpectedCount += 1;
          if (pred.publishedAt === expected.expectedPublishedAt) {
            dateMatched += 1;
          } else {
            mismatches.push({
              siteId: sitePred.siteId,
              url: expected.url,
              issue: 'date_mismatch',
              expected: expected.expectedPublishedAt,
              actual: pred.publishedAt,
            });
          }
        }
      }
    }
  }

  parseTimes.sort((a, b) => a - b);
  const report = {
    version: 2,
    predictionsVersion: predictions.version,
    engineSha256: predictions.engineSha256,
    corpusSha256: predictions.corpusSha256,
    totalSites: predictions.sites.length,
    totalArticles,
    outcomeCounts,
    metrics: {
      fullBodyRecall: outcomeCounts.full_body ? Number((fullBodyMatched / outcomeCounts.full_body).toFixed(4)) : 1,
      fullBodyMatched,
      fullBodyExpected: outcomeCounts.full_body,
      titleAccuracy: outcomeCounts.full_body ? Number((titleMatched / outcomeCounts.full_body).toFixed(4)) : 1,
      dateAccuracy: dateExpectedCount ? Number((dateMatched / dateExpectedCount).toFixed(4)) : 1,
      dateMatched,
      dateExpectedCount,
      verificationDetectionRate: outcomeCounts.verification_required
        ? Number((verificationDetected / outcomeCounts.verification_required).toFixed(4))
        : 1,
      verificationDetected,
      verificationExpected: outcomeCounts.verification_required,
      falsePositiveVerification,
      zeroLeakagePassed: leakViolations === 0,
      leakViolations,
      parseLatencyMs: {
        p50: percentile(parseTimes, 50),
        p95: percentile(parseTimes, 95),
        max: parseTimes[parseTimes.length - 1] ?? 0,
      },
      sitesWithWechatFullBodyInDigest: predictions.sites.filter((s) => s.pipeline.wechatFullBodyInDigest > 0).length,
      totalWechatFullBodyInDigest: predictions.sites.reduce((sum, s) => sum + s.pipeline.wechatFullBodyInDigest, 0),
      digestTraceableSites: predictions.sites.filter((s) => s.pipeline.digestTraceable).length,
      authConsentCheckPassed: predictions.authConsentCheck.passed,
    },
    mismatches,
  };

  await writeFile(resolve(reportPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

const [cmd, arg1, arg2, arg3] = process.argv.slice(2);
if (cmd === 'capture' && arg1 && !arg2) {
  await runCapture(arg1);
} else if (cmd === 'seal' && arg1 && arg2 && !arg3) {
  const seal = await computeCorpusSeal(arg1);
  await writeFile(resolve(arg2), JSON.stringify(seal, null, 2) + '\n', { flag: 'wx' });
  console.log(`[seal] Corpus SHA-256 = ${seal.corpusSha256} (${seal.sites.length} sites)`);
} else if (cmd === 'predict' && arg1 && arg2 && arg3) {
  await runPredict(arg1, arg2, arg3);
} else if (cmd === 'label-truth' && arg1 && arg2 && arg3) {
  await runLabelTruth(arg1, arg2, arg3);
} else if (cmd === 'score' && arg1 && arg2 && arg3) {
  await runScore(arg1, arg2, arg3);
} else {
  console.error('Usage: wechat-blind <capture outDir | seal capturesDir outJson | predict capturesDir sealJson outJson | label-truth capturesDir sealJson truthDir | score truthDir predJson reportJson>');
  process.exitCode = 2;
}
