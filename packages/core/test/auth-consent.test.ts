import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  beginSubscription,
  createOpenAiCompatibleModel,
  createPageFetcher,
  grantExternalLlmConsent,
  isLoopbackBaseUrl,
  openTrackerDatabase,
  readActiveDigest,
  readTrackerStatus,
  refreshTracker,
  retryTrackerDigest,
  revokeExternalLlmConsent,
  runInitialScan,
  type DigestModel,
} from '../src/index.ts';

function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'uniwatch-m4-auth-'));
  return { dir, dbPath: join(dir, 'tracker.sqlite') };
}

test('isolates authSessionResolver to matching hosts, labels access_level, and partitions fact cards', async () => {
  const { dir, dbPath } = tempDbPath();
  const db = openTrackerDatabase(dbPath);
  const authSeenUrls: string[] = [];
  const publicSeenUrls: string[] = [];

  try {
    const htmlPages: Record<string, string> = {
      'https://restricted.sjtu.edu.cn/notices': `<!doctype html><html><body><ul>
        <li><a href="/info/1001.htm">校内通知一</a><span>2026-11-24</span></li>
      </ul></body></html>`,
      'https://restricted.sjtu.edu.cn/info/1001.htm': `<!doctype html><html><head><title>校内通知一</title></head><body>
        <article><h1>校内通知一</h1><p>发布时间：2026-11-24</p><p>${'校内申报资格与经费细则说明。'.repeat(180)}</p></article>
      </body></html>`,
      'https://public.edu.example/notices': `<!doctype html><html><body><ul>
        <li><a href="/info/2001.htm">公开通知二</a><span>2026-11-24</span></li>
      </ul></body></html>`,
      'https://public.edu.example/info/2001.htm': `<!doctype html><html><head><title>公开通知二</title></head><body>
        <article><h1>公开通知二</h1><p>发布时间：2026-11-24</p><p>公开通知正文。</p></article>
      </body></html>`,
    };

    const fetcher = createPageFetcher({
      authSessionResolver: {
        match: (url) => url.hostname === 'restricted.sjtu.edu.cn',
        cachePartition: 'campus-sjtu',
        async fetchWithSession({ url }) {
          authSeenUrls.push(url.href);
          const body = htmlPages[url.href];
          return body
            ? {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
                body: (async function* () { yield Buffer.from(body, 'utf8'); })(),
              }
            : { status: 404, headers: {} };
        },
      },
      network: {
        async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
        async transport({ url }) {
          publicSeenUrls.push(url.href);
          const body = htmlPages[url.href];
          return body
            ? {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
                body: (async function* () { yield Buffer.from(body, 'utf8'); })(),
              }
            : { status: 404, headers: {} };
        },
      },
    });

    const localModel: DigestModel = {
      id: 'local-test',
      isExternalCloud: false,
      async extractFactCard() {
        return { facts: { eligibility: '在校生' }, keyPoints: ['按时提交'] };
      },
      async generate({ items }) {
        return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '校内公告摘要。', focus: false })) };
      },
    };

    const restrictedJob = beginSubscription(db, {
      entryUrl: 'https://restricted.sjtu.edu.cn/notices',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await runInitialScan(db, {
      ...restrictedJob,
      fetcher,
      model: localModel,
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });

    const publicJob = beginSubscription(db, {
      entryUrl: 'https://public.edu.example/notices',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await runInitialScan(db, {
      ...publicJob,
      fetcher,
      model: localModel,
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });

    expect(authSeenUrls).toEqual([
      'https://restricted.sjtu.edu.cn/notices',
      'https://restricted.sjtu.edu.cn/info/1001.htm',
    ]);
    expect(publicSeenUrls).toEqual([
      'https://public.edu.example/notices',
      'https://public.edu.example/info/2001.htm',
    ]);

    const accessRows = db.prepare<[], { url: string; accessLevel: string }>(
      'SELECT canonical_url AS url, access_level AS accessLevel FROM messages ORDER BY canonical_url',
    ).all();
    expect(accessRows).toEqual([
      { url: 'https://public.edu.example/info/2001.htm', accessLevel: 'public' },
      { url: 'https://restricted.sjtu.edu.cn/info/1001.htm', accessLevel: 'authenticated' },
    ]);

    const factPartitions = db.prepare<[], { accessPartition: string }>(
      'SELECT DISTINCT access_partition AS accessPartition FROM fact_card_cache',
    ).all();
    expect(factPartitions).toEqual([{ accessPartition: 'authenticated' }]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('enforces D4 external cloud LLM consent gate and allows zero-refetch retry once granted', async () => {
  const { dir, dbPath } = tempDbPath();
  const db = openTrackerDatabase(dbPath);
  let httpHits = 0;
  let llmCalls = 0;

  try {
    const fetcher = createPageFetcher({
      authSessionResolver: {
        match: (url) => url.hostname === 'campus.sjtu.edu.cn',
        async fetchWithSession({ url }) {
          httpHits += 1;
          const body = url.pathname === '/list'
            ? `<!doctype html><html><body><ul><li><a href="/item/1">内部资助通知</a><span>2026-11-24</span></li></ul></body></html>`
            : `<!doctype html><html><head><title>内部资助通知</title></head><body><article><h1>内部资助通知</h1><p>发布时间：2026-11-24</p><p>仅限校内账号查看的申报通知。</p></article></body></html>`;
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: (async function* () { yield Buffer.from(body, 'utf8'); })(),
          };
        },
      },
      network: {
        async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      },
    });

    const cloudModel: DigestModel = {
      id: 'cloud:gpt-4o-mini',
      isExternalCloud: true,
      async generate({ items }) {
        llmCalls += 1;
        return { items: items.map(({ id }) => ({ id, decision: 'included', summary: '已生成受限公告摘要。', focus: true })) };
      },
    };

    const job = beginSubscription(db, {
      entryUrl: 'https://campus.sjtu.edu.cn/list',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await runInitialScan(db, {
      ...job,
      fetcher,
      model: cloudModel,
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });

    const beforeConsent = readTrackerStatus(db, job.subscriptionId)!;
    expect(beforeConsent.scan?.status).toBe('acquired');
    expect(beforeConsent.latestDigest?.status).toBe('model_failed');
    expect(beforeConsent.latestDigest?.errorCode).toBe('consent_required');
    expect(beforeConsent.activeDigestId).toBeNull();
    expect(llmCalls).toBe(0);
    expect(httpHits).toBe(2);

    grantExternalLlmConsent(db, job.subscriptionId, '2026-11-24T08:05:00Z');
    const retryResult = await retryTrackerDigest(db, job.subscriptionId, cloudModel);
    expect(retryResult.status).toBe('ready');
    expect(httpHits).toBe(2);
    expect(llmCalls).toBe(1);
    expect(readActiveDigest(db, job.subscriptionId)?.fullMarkdown).toContain('https://campus.sjtu.edu.cn/item/1');

    revokeExternalLlmConsent(db, job.subscriptionId);
    expect(readTrackerStatus(db, job.subscriptionId)?.externalLlmConsentAt).toBeNull();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('marks auth_required on jAccount login redirect and preserves active digest & history across expiry', async () => {
  const { dir, dbPath } = tempDbPath();
  const db = openTrackerDatabase(dbPath);
  let sessionValid = true;
  let noticeTwoPosted = false;

  try {
    const fetcher = createPageFetcher({
      authSessionResolver: {
        match: (url) => url.hostname.endsWith('.sjtu.edu.cn'),
        async fetchWithSession({ url }) {
          if (!sessionValid) {
            return {
              status: 302,
              headers: { location: 'https://jaccount.sjtu.edu.cn/oauth2/authorize?client_id=test' },
            };
          }
          if (url.pathname === '/list') {
            const listHtml = `<!doctype html><html><body><ul>
              <li><a href="/info/1">初始校内通知</a><span>2026-11-24</span></li>
              ${noticeTwoPosted ? '<li><a href="/info/2">续期后新增通知</a><span>2026-11-25</span></li>' : ''}
            </ul></body></html>`;
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: (async function* () { yield Buffer.from(listHtml, 'utf8'); })(),
            };
          }
          if (url.pathname === '/info/1' || url.pathname === '/info/2') {
            const title = url.pathname === '/info/1' ? '初始校内通知' : '续期后新增通知';
            const date = url.pathname === '/info/1' ? '2026-11-24' : '2026-11-25';
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: (async function* () {
                yield Buffer.from(`<!doctype html><html><head><title>${title}</title></head><body>
                  <article><h1>${title}</h1><p>发布时间：${date}</p><p>正文内容。</p></article></body></html>`, 'utf8');
              })(),
            };
          }
          return { status: 404, headers: {} };
        },
      },
      network: {
        async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      },
    });

    const localModel = createOpenAiCompatibleModel({
      apiKey: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b',
      async fetchImpl(_url, init) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }> };
        const req = JSON.parse(parsed.messages[1].content) as { items: Array<{ id: string }> };
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                items: req.items.map(({ id }) => ({ id, decision: 'included', summary: '本地模型摘要。', focus: false })),
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    expect(localModel.isExternalCloud).toBe(false);
    expect(isLoopbackBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://api.openai.com/v1')).toBe(false);

    const job = beginSubscription(db, {
      entryUrl: 'https://portal.sjtu.edu.cn/list',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await runInitialScan(db, {
      ...job,
      fetcher,
      model: localModel,
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });

    const digestV1 = readActiveDigest(db, job.subscriptionId);
    expect(digestV1?.fullMarkdown).toContain('https://portal.sjtu.edu.cn/info/1');

    sessionValid = false;
    await refreshTracker(db, {
      subscriptionId: job.subscriptionId,
      fetcher,
      model: localModel,
      scanAnchorUtc: '2026-11-25T08:00:00Z',
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
    const expiredStatus = readTrackerStatus(db, job.subscriptionId)!;
    expect(expiredStatus.scan?.status).toBe('acquire_failed');
    expect((expiredStatus.scan?.coverage as { errorCode?: string }).errorCode).toBe('auth_required');
    expect(readActiveDigest(db, job.subscriptionId)?.id).toBe(digestV1?.id);

    sessionValid = true;
    noticeTwoPosted = true;
    await refreshTracker(db, {
      subscriptionId: job.subscriptionId,
      fetcher,
      model: localModel,
      scanAnchorUtc: '2026-11-25T09:00:00Z',
      rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    });
    const digestV2 = readActiveDigest(db, job.subscriptionId);
    expect(digestV2?.id).not.toBe(digestV1?.id);
    expect(digestV2?.fullMarkdown).toContain('https://portal.sjtu.edu.cn/info/2');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});
