import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  beginSubscription,
  composeAuthSessionResolvers,
  createPageFetcher,
  createWeChatAuthSessionResolver,
  grantExternalLlmConsent,
  isAllowedWeChatAuthTarget,
  openTrackerDatabase,
  readActiveDigest,
  readTrackerStatus,
  retryTrackerDigest,
  runInitialScan,
  sanitizeWeChatArticleUrl,
  type AuthSessionResolver,
  type DigestModel,
  type WeChatAuthAuditEvent,
} from '../src/index.ts';

function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'uniwatch-wx-auth-'));
  return { dir, dbPath: join(dir, 'tracker.sqlite') };
}

test('isAllowedWeChatAuthTarget and sanitizeWeChatArticleUrl strictly enforce article allowlist and strip tokens', () => {
  expect(isAllowedWeChatAuthTarget(new URL('https://mp.weixin.qq.com/s/VDlxej6xgHThIv79y2zLsA'))).toBe(true);
  expect(isAllowedWeChatAuthTarget(new URL('https://mp.weixin.qq.com/s?__biz=MzA1&mid=265&idx=1&sn=abc123'))).toBe(true);

  expect(isAllowedWeChatAuthTarget(new URL('http://mp.weixin.qq.com/s/VDlxej6xgHThIv79y2zLsA'))).toBe(false);
  expect(isAllowedWeChatAuthTarget(new URL('https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=1'))).toBe(false);
  expect(isAllowedWeChatAuthTarget(new URL('https://mp.weixin.qq.com/mp/profile_ext?action=home'))).toBe(false);
  expect(isAllowedWeChatAuthTarget(new URL('https://mp.weixin.qq.com/cgi-bin/loginpage'))).toBe(false);
  expect(isAllowedWeChatAuthTarget(new URL('https://mp.weixin.qq.com/s'))).toBe(false);
  expect(isAllowedWeChatAuthTarget(new URL('https://wx.qq.com/'))).toBe(false);
  expect(isAllowedWeChatAuthTarget(new URL('https://pay.weixin.qq.com/'))).toBe(false);
  expect(isAllowedWeChatAuthTarget(new URL('https://cs.sjtu.edu.cn/notice.html'))).toBe(false);

  const dirty = 'https://mp.weixin.qq.com/s?__biz=MzA1&mid=265&idx=1&sn=abc&chksm=c1&scene=126&poc_token=tok&pass_ticket=pt&uin=u1&key=k1#wechat_redirect';
  expect(sanitizeWeChatArticleUrl(dirty)).toBe('https://mp.weixin.qq.com/s?__biz=MzA1&mid=265&idx=1&sn=abc');

  const dirtyShort = 'https://mp.weixin.qq.com/s/VDlxej6xgHThIv79y2zLsA?chksm=1&scene=2&pass_ticket=secret&key=k#rd';
  expect(sanitizeWeChatArticleUrl(dirtyShort)).toBe('https://mp.weixin.qq.com/s/VDlxej6xgHThIv79y2zLsA');
});

test('createWeChatAuthSessionResolver strips sensitive headers, enforces serial rate limit, rolling budget, and revocation', async () => {
  const seenRequests: Array<{ url: string; headers: Record<string, string> }> = [];
  const auditEvents: WeChatAuthAuditEvent[] = [];
  let active = true;
  let clockMs = 1_700_000_000_000;
  const sleeps: number[] = [];

  const resolver = createWeChatAuthSessionResolver({
    minIntervalMs: 1000,
    maxRequestsPerWindow: 2,
    windowMs: 60_000,
    nowMs: () => clockMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      clockMs += ms;
    },
    isSessionActive: () => active,
    onAuditLog: (event) => auditEvents.push(event),
    async fetchWithWeChatSession({ url, headers }) {
      seenRequests.push({ url: url.href, headers: { ...headers } });
      return {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'wap_sid2=super_secret; HttpOnly',
          'Set-Cookie2': 'wxuin=12345',
        },
        body: (async function* () {
          yield Buffer.from('<div id="js_content"><p>ok</p></div>', 'utf8');
        })(),
      };
    },
  });

  // Out-of-scope target is rejected before touching session
  await expect(
    resolver.fetchWithSession({
      url: new URL('https://wx.qq.com/cgi-bin/mmwebwx-bin/webwxgetmsg'),
      headers: {},
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'unauthorized_external_detail' });

  // Concurrent calls serialize and strip request/response secrets
  const [res1, res2] = await Promise.all([
    resolver.fetchWithSession({
      url: new URL('https://mp.weixin.qq.com/s/article001?pass_ticket=secret1&chksm=abc'),
      headers: {
        cookie: 'leaked_cookie=1',
        authorization: 'Bearer leaked',
        'x-wechat-key': 'k',
        accept: 'text/html',
      },
      signal: new AbortController().signal,
    }),
    resolver.fetchWithSession({
      url: new URL('https://mp.weixin.qq.com/s/article002?uin=u999&key=k999'),
      headers: { accept: 'text/html' },
      signal: new AbortController().signal,
    }),
  ]);

  expect(seenRequests).toEqual([
    { url: 'https://mp.weixin.qq.com/s/article001', headers: { accept: 'text/html' } },
    { url: 'https://mp.weixin.qq.com/s/article002', headers: { accept: 'text/html' } },
  ]);
  expect(sleeps).toEqual([1000]);
  expect(res1.headers['set-cookie']).toBeUndefined();
  expect(res2.headers['Set-Cookie2']).toBeUndefined();

  // 3rd request within rolling window hits budget cap
  await expect(
    resolver.fetchWithSession({
      url: new URL('https://mp.weixin.qq.com/s/article003'),
      headers: {},
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'verification_required' });

  // Deactivated session immediately blocks with auth_required and zero transport calls
  active = false;
  clockMs += 120_000;
  await expect(
    resolver.fetchWithSession({
      url: new URL('https://mp.weixin.qq.com/s/article004'),
      headers: {},
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'auth_required' });

  expect(seenRequests).toHaveLength(2);
  expect(auditEvents.map((e) => e.outcome)).toEqual(['ok', 'ok', 'budget_exhausted', 'session_inactive']);
  expect(JSON.stringify(auditEvents)).not.toContain('secret1');
  expect(JSON.stringify(auditEvents)).not.toContain('super_secret');
});

test('end-to-end: authorized WeChat articles pass D4 external cloud consent gate, isolate campus auth, and summarize full body', async () => {
  const { dir, dbPath } = tempDbPath();
  const db = openTrackerDatabase(dbPath);
  const wxFetchCalls: string[] = [];
  const campusAuthCalls: string[] = [];
  const publicTransportCalls: string[] = [];

  try {
    const wxArticleHtml = `<!doctype html><html><head><title></title></head><body>
      <h1 id="activity-name">上交计算机学院2026冬季学术论坛通知</h1>
      <div id="js_content" style="visibility: hidden; opacity: 0;">
        <p>各位同学：计算机学院定于2026年11月28日在闵行校区软件大楼召开冬季学术论坛。</p>
        <p>请拟参会同学于2026年11月26日前填写报名问卷。</p>
      </div>
      <script>
        var uin = "private_wx_uin";
        var create_time = "${Math.floor(Date.parse('2026-11-22T06:00:00Z') / 1000)}";
      </script>
    </body></html>`;

    const listHtml = `<!doctype html><html><body><main><ul>
      <li><a href="https://mp.weixin.qq.com/s/sjtu-cs-forum-2026?scene=126&pass_ticket=leak">上交计算机学院2026冬季学术论坛通知</a><time>2026-11-22</time></li>
    </ul></main></body></html>`;

    const campusResolver: AuthSessionResolver = {
      cachePartition: 'campus-sjtu',
      match: (url) => url.hostname === 'intranet.cs.sjtu.edu.cn',
      async fetchWithSession({ url }) {
        campusAuthCalls.push(url.href);
        return { status: 404, headers: {} };
      },
    };

    const wechatResolver = createWeChatAuthSessionResolver({
      minIntervalMs: 0,
      async fetchWithWeChatSession({ url }) {
        wxFetchCalls.push(url.href);
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'wxuin=do_not_cache' },
          body: (async function* () { yield Buffer.from(wxArticleHtml, 'utf8'); })(),
        };
      },
    });

    const fetcher = createPageFetcher({
      authSessionResolver: composeAuthSessionResolvers([campusResolver, wechatResolver]),
      network: {
        async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
        async transport({ url }) {
          publicTransportCalls.push(url.href);
          if (url.hostname === 'cs.sjtu.edu.cn') {
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: (async function* () { yield Buffer.from(listHtml, 'utf8'); })(),
            };
          }
          return { status: 404, headers: {} };
        },
      },
    });

    let externalCloudCalls = 0;
    let capturedPromptBody = '';
    const externalCloudModel: DigestModel = {
      id: 'cloud-test-model',
      isExternalCloud: true,
      async generate({ items }) {
        externalCloudCalls += 1;
        capturedPromptBody = items[0]?.bodyText ?? '';
        return {
          items: items.map((m) => ({
            id: m.id,
            decision: 'included' as const,
            focus: false,
            summary: '11月28日在闵行校区软件大楼举办冬季学术论坛，11月26日前报名。',
          })),
        };
      },
    };

    const sub = beginSubscription(db, {
      entryUrl: 'https://cs.sjtu.edu.cn/notice.html',
      scanAnchorUtc: '2026-11-22T12:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    });

    // 1. External cloud LLM must be blocked with consent_required (0 model calls) for authenticated WeChat body
    await runInitialScan(db, {
      subscriptionId: sub.subscriptionId,
      scanRunId: sub.scanRunId,
      fetcher,
      model: externalCloudModel,
    });

    expect(externalCloudCalls).toBe(0);
    expect(readTrackerStatus(db, sub.subscriptionId)?.latestDigest?.errorCode).toBe('consent_required');
    expect(readTrackerStatus(db, sub.subscriptionId)?.activeDigestId).toBeNull();
    expect(publicTransportCalls).toEqual(['https://cs.sjtu.edu.cn/notice.html']);
    expect(campusAuthCalls).toEqual([]);
    expect(wxFetchCalls).toEqual(['https://mp.weixin.qq.com/s/sjtu-cs-forum-2026']);

    // 2. Grant external LLM consent and retry from SQLite snapshot without re-fetching webpages
    grantExternalLlmConsent(db, sub.subscriptionId);
    await retryTrackerDigest(db, sub.subscriptionId, externalCloudModel);

    expect(externalCloudCalls).toBe(1);
    expect(wxFetchCalls).toHaveLength(1);
    expect(capturedPromptBody).toContain('闵行校区软件大楼');
    expect(capturedPromptBody).not.toContain('private_wx_uin');

    const digest = readActiveDigest(db, sub.subscriptionId);
    expect(digest?.brief.confirmedCount).toBe(1);
    expect(digest?.brief.wechatAuthCount).toBe(0);
    expect(digest?.fullMarkdown).toContain('11月28日在闵行校区软件大楼举办冬季学术论坛');

    // 3. Local loopback model runs directly without external consent
    const localSub = beginSubscription(db, {
      entryUrl: 'https://cs.sjtu.edu.cn/notice.html',
      scanAnchorUtc: '2026-11-22T12:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    });
    const localModel: DigestModel = {
      id: 'local-ollama',
      isExternalCloud: false,
      async generate({ items }) {
        return {
          items: items.map((m) => ({
            id: m.id,
            decision: 'included' as const,
            focus: false,
            summary: '本地模型摘要：冬季学术论坛通知。',
          })),
        };
      },
    };
    await runInitialScan(db, {
      subscriptionId: localSub.subscriptionId,
      scanRunId: localSub.scanRunId,
      fetcher,
      model: localModel,
    });
    expect(readActiveDigest(db, localSub.subscriptionId)?.brief.confirmedCount).toBe(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
