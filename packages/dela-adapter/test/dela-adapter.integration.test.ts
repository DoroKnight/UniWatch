import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createDelaWebsiteAdapter, type DelaLlmProviderView } from '../src/index.ts';

function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'uniwatch-m4-dela-int-'));
  return { dir, dbPath: join(dir, 'dela-notices.sqlite') };
}

test('end-to-end restricted source over local HTTP server: D4 consent block, retry, session expiry, recovery, and notification export', async () => {
  const { dir, dbPath } = tempDbPath();
  let serverSessionValid = true;
  let secondNoticePublished = false;
  let httpRequestCount = 0;

  const server = createServer((req, res) => {
    httpRequestCount += 1;
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const cookie = req.headers.cookie ?? '';
    if (!cookie.includes('JAAuthCookie=valid') || !serverSessionValid) {
      res.writeHead(302, { location: 'https://jaccount.sjtu.edu.cn/oauth2/authorize' });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/campus/notices') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><ul>
        <li><a href="/campus/info/101.htm">2026年春季资助申请（需校内认证）</a><span>2026-11-24</span></li>
        ${secondNoticePublished ? '<li><a href="/campus/info/102.htm">关于补办校内门禁卡的紧急通知</a><span>2026-11-25</span></li>' : ''}
      </ul></body></html>`);
      return;
    }
    if (reqUrl.pathname === '/campus/info/101.htm' || reqUrl.pathname === '/campus/info/102.htm') {
      const isSecond = reqUrl.pathname.endsWith('102.htm');
      const title = isSecond ? '关于补办校内门禁卡的紧急通知' : '2026年春季资助申请（需校内认证）';
      const date = isSecond ? '2026-11-25' : '2026-11-24';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${title}</title></head><body>
        <article><h1>${title}</h1><p>发布时间：${date}</p><p>请通过校内门户在线填报并提交材料。</p></article>
      </body></html>`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const entryUrl = `http://127.0.0.1:${address.port}/campus/notices`;

  let llmInvocations = 0;
  const boardUpdates: string[] = [];
  const authExpiredEvents: Array<{ subscriptionId: string; urls: readonly string[] }> = [];
  const consentEvents: Array<{ subscriptionId: string; scanRunId: string }> = [];

  const cloudProvider: DelaLlmProviderView = {
    id: 'deepseek',
    name: 'DeepSeek Cloud',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat'],
    enabled: true,
  };

  const adapter = createDelaWebsiteAdapter({
    dbPath,
    defaultProvider: cloudProvider,
    defaultModelId: 'deepseek-chat',
    autoRefreshOnStart: false,
    network: { allowLoopback: true },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    campusAuth: {
      allowedDomains: ['127.0.0.1'],
      async request(targetUrl) {
        const res = await fetch(targetUrl, {
          redirect: 'manual',
          headers: { cookie: 'JAAuthCookie=valid' },
        });
        if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
          const err = new Error('校园认证已过期，请重新登录');
          err.name = 'CampusAuthError';
          throw err;
        }
        return res.text();
      },
    },
    router: {
      async complete(req) {
        llmInvocations += 1;
        const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: parsed.items.map(({ id }) => ({
            id,
            decision: 'included',
            summary: '受限校内通知已核验。',
            focus: true,
          })),
        });
      },
    },
    onBoardChanged: (id) => boardUpdates.push(id),
    onAuthRequired: (ev) => authExpiredEvents.push(ev),
    onConsentRequired: (ev) => consentEvents.push(ev),
  });

  try {
    const job = await adapter.addSite({
      entryUrl,
      preference: '关注校内资助与门禁通知',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await adapter.whenIdle();

    // Step 1: Blocked by D4 consent gate with 0 LLM calls.
    expect(consentEvents).toHaveLength(1);
    expect(llmInvocations).toBe(0);
    const blockedCard = await adapter.getSiteCard(job.subscriptionId);
    expect(blockedCard?.consentRequired).toBe(true);
    expect(blockedCard?.digest).toBeNull();

    // Step 2: Grant consent -> retry uses 0 HTTP requests and publishes digest + Dela notification item.
    const hitsAfterScan = httpRequestCount;
    await adapter.grantExternalLlmConsent(job.subscriptionId);
    const retryRes = await adapter.retryModel(job.subscriptionId);
    expect(retryRes.status).toBe('ready');
    expect(httpRequestCount).toBe(hitsAfterScan);
    expect(llmInvocations).toBe(1);
    expect(boardUpdates).toEqual([job.subscriptionId]);

    const notifItems = await adapter.toDelaNotificationItems();
    expect(notifItems).toHaveLength(1);
    expect(notifItems[0].source).toBe('website');
    expect(notifItems[0].count).toBe(1);
    expect(notifItems[0].href.subscriptionId).toBe(job.subscriptionId);

    // Step 3: Session expires -> refresh emits authRequired and preserves prior digest!
    serverSessionValid = false;
    await adapter.refreshSite(job.subscriptionId, '2026-11-25T08:00:00Z');
    await adapter.whenIdle();
    expect(authExpiredEvents).toHaveLength(1);
    const expiredCard = await adapter.getSiteCard(job.subscriptionId);
    expect(expiredCard?.authRequired).toBe(true);
    expect(expiredCard?.digest?.fullMarkdown).toContain('/campus/info/101.htm');

    // Step 4: Re-authenticated -> refresh picks up newly posted restricted notice.
    serverSessionValid = true;
    secondNoticePublished = true;
    await adapter.refreshSite(job.subscriptionId, '2026-11-25T09:00:00Z');
    await adapter.whenIdle();
    const recoveredCard = await adapter.getSiteCard(job.subscriptionId);
    expect(recoveredCard?.authRequired).toBe(false);
    expect(recoveredCard?.digest?.fullMarkdown).toContain('/campus/info/102.htm');
  } finally {
    await adapter.onAppBeforeQuit();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});
