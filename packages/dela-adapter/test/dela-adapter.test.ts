import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  createDelaCampusAuthResolver,
  createDelaLlmModelAdapter,
  createDelaWebsiteAdapter,
  createElectronPageRenderer,
  type DelaLlmProviderView,
} from '../src/index.ts';

function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'uniwatch-m4-dela-'));
  return { dir, dbPath: join(dir, 'dela-notices.sqlite') };
}

test('createDelaLlmModelAdapter distinguishes cloud vs local loopback provider and extracts structured JSON', async () => {
  const cloudProvider: DelaLlmProviderView = {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini'],
    enabled: true,
  };
  const localProvider: DelaLlmProviderView = {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: ['qwen2.5:7b'],
    enabled: true,
  };

  let capturedProviderId: string | undefined;
  const router = {
    async complete(req: { providerId?: string; modelId: string; user: string }) {
      capturedProviderId = req.providerId;
      const payload = JSON.parse(req.user) as { items: Array<{ id: string }> };
      return '```json\n' + JSON.stringify({
        items: payload.items.map(({ id }) => ({ id, decision: 'included', summary: '路由适配摘要。', focus: false })),
      }) + '\n```';
    },
  };

  const cloudModel = createDelaLlmModelAdapter({ provider: cloudProvider, modelId: 'gpt-4o-mini', router });
  const localModel = createDelaLlmModelAdapter({ provider: localProvider, modelId: 'qwen2.5:7b', router });
  expect(cloudModel.isExternalCloud).toBe(true);
  expect(localModel.isExternalCloud).toBe(false);

  const out = await cloudModel.generate({
    instructions: 'test',
    preference: '',
    window: { start: '2026-11-23', end: '2026-11-25' },
    items: [{ id: 'M1', title: '测试', publishedAt: '2026-11-24', bodyText: '正文', contentScope: 'full_body' }],
  });
  expect(capturedProviderId).toBe('openai');
  expect(out).toEqual({
    items: [{ id: 'M1', decision: 'included', summary: '路由适配摘要。', focus: false }],
  });
});

test('createElectronPageRenderer enforces isolated ephemeral session and sandboxed webPreferences', async () => {
  const createdPartitions: string[] = [];
  let cleared = 0;
  let destroyed = 0;
  let capturedWebPrefs: Record<string, unknown> | undefined;

  const renderer = createElectronPageRenderer({
    settleDelayMs: 0,
    async createEphemeralSession(partition) {
      createdPartitions.push(partition);
      return {
        async clearStorageData() { cleared += 1; },
      };
    },
    async createWindow(options) {
      capturedWebPrefs = options.webPreferences as unknown as Record<string, unknown>;
      return {
        async loadURL() {},
        webContents: {
          async executeJavaScript() {
            return '<html><body><div>动态列表已渲染</div></body></html>';
          },
        },
        destroy() { destroyed += 1; },
      };
    },
  });

  const html = await renderer.render({
    url: 'https://news.example.edu.cn/',
    stage: 'discover',
    html: '<html></html>',
    signal: new AbortController().signal,
  });
  expect(html).toContain('动态列表已渲染');
  expect(createdPartitions[0]).toMatch(/^uniwatch-render-/);
  expect(createdPartitions[0]).not.toBe('persist:dela-campus');
  expect(capturedWebPrefs?.sandbox).toBe(true);
  expect(capturedWebPrefs?.contextIsolation).toBe(true);
  expect(capturedWebPrefs?.nodeIntegration).toBe(false);
  expect(destroyed).toBe(1);
  expect(cleared).toBe(1);

  const failingRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    timeoutMs: 25,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      return {
        async loadURL() { await new Promise(() => {}); },
        webContents: { async executeJavaScript() { return '<html></html>'; } },
        destroy() { destroyed += 1; },
      };
    },
  });
  await expect(failingRenderer.render({
    url: 'https://slow.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow();
  expect(destroyed).toBe(2);
  expect(cleared).toBe(2);
});

test('createDelaCampusAuthResolver matches only allowed campus domains and surfaces CampusAuthError as auth_required', async () => {
  const resolver = createDelaCampusAuthResolver({
    allowedDomains: ['sjtu.edu.cn'],
    async request(url) {
      if (url.includes('expired')) {
        const err = new Error('登录已失效，请重新登录');
        err.name = 'CampusAuthError';
        throw err;
      }
      return '<html><body>ok</body></html>';
    },
  });
  expect(resolver.match(new URL('https://my.sjtu.edu.cn/notices'))).toBe(true);
  expect(resolver.match(new URL('https://evil-sjtu.edu.cn/notices'))).toBe(false);
  await expect(resolver.fetchWithSession({
    url: new URL('https://my.sjtu.edu.cn/expired'),
    headers: {},
    signal: new AbortController().signal,
  })).rejects.toMatchObject({ code: 'auth_required' });

  // Also recognize subclass errors without overridden .name or minified names matching loginError.
  class CampusAuthError extends Error {}
  const subResolver = createDelaCampusAuthResolver({
    allowedDomains: ['sjtu.edu.cn'],
    loginError: 'SESSION_EXPIRED_SENTINEL',
    async request(targetUrl, opts) {
      if (targetUrl.includes('min')) {
        throw new Error(opts.loginError);
      }
      throw new CampusAuthError('expired');
    },
  });
  await expect(subResolver.fetchWithSession({
    url: new URL('https://my.sjtu.edu.cn/sub'),
    headers: {},
    signal: new AbortController().signal,
  })).rejects.toMatchObject({ code: 'auth_required' });
  await expect(subResolver.fetchWithSession({
    url: new URL('https://my.sjtu.edu.cn/min'),
    headers: {},
    signal: new AbortController().signal,
  })).rejects.toMatchObject({ code: 'auth_required' });
});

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

test('createDelaWebsiteAdapter registers builtin sjtuJwcParser by default and extracts JWC notice & captcha attachment', async () => {
  const { dir, dbPath } = tempDbPath();
  const pages: Record<string, string> = {
    'https://jwc.sjtu.edu.cn/index/mxxsdtz.htm': `<!doctype html><html><body>
      <div class="ny_right_con"><div class="Newslist"><ul>
        <li>
          <div class="sj"><h2>24</h2><p>2026.11</p></div>
          <div class="wz"><a href="/info/1001/9001.htm"><h2>关于选课退课的通知</h2></a></div>
        </li>
      </ul></div></div>
    </body></html>`,
    'https://jwc.sjtu.edu.cn/info/1001/9001.htm': `<!doctype html><html><head><title>关于选课退课的通知</title></head><body>
      <h1>关于选课退课的通知</h1>
      <div class="v_news_content"><p>请于规定时间内登录系统办理退课。</p><a href="/system/_content/download.jsp?urltype=news.DownloadAttachUrl&owner=1&wbfileid=2">退课申请表.docx</a></div>
    </body></html>`,
  };

  const adapter = createDelaWebsiteAdapter({
    dbPath,
    defaultModelId: 'qwen2.5:7b',
    defaultModelIsExternalCloud: false,
    autoRefreshOnStart: false,
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        const body = pages[url.href];
        return body
          ? { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: (async function* () { yield Buffer.from(body, 'utf8'); })() }
          : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    router: {
      async complete(req) {
        const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: parsed.items.map(({ id }) => ({ id, decision: 'included', summary: '选课通知。', focus: true })),
        });
      },
    },
  });

  try {
    const job = await adapter.addSite({
      entryUrl: 'https://jwc.sjtu.edu.cn/index/mxxsdtz.htm',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await adapter.whenIdle();
    const card = await adapter.getSiteCard(job.subscriptionId);
    expect(card?.digest?.fullMarkdown).toContain('https://jwc.sjtu.edu.cn/info/1001/9001.htm');
    expect(card?.digest?.fullMarkdown).toContain('download.jsp');
  } finally {
    await adapter.onAppBeforeQuit();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('toDelaNotificationItems counts discovered title-only notices and surfaces brief.text', async () => {
  const { dir, dbPath } = tempDbPath();
  const pages: Record<string, string> = {
    'https://www.cs.sjtu.edu.cn/news.html': `<!doctype html><html><body><ul>
      <li><a href="/news/2073.html">计算机学院并行与分布式系统研究所两篇论文获ATC'26最佳论文奖</a><span>2026-11-24</span></li>
      <li><a href="/news/2074.html">喜报｜上海交通大学计算机学院成果荣获IEEE ISCSLP 2026最佳论文奖</a><span>2026-11-24</span></li>
      <li><a href="/news/2075.html">计算机学院合作成果 SceneReVis 获 ACM MM 2026 杰出论文奖</a><span>2026-11-24</span></li>
    </ul></body></html>`,
  };
  const adapter = createDelaWebsiteAdapter({
    dbPath,
    defaultModelId: 'qwen2.5:7b',
    defaultModelIsExternalCloud: false,
    autoRefreshOnStart: false,
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        if (/\/news\/207[345]\.html$/.test(url.pathname)) {
          return {
            status: 302,
            headers: { location: 'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=test' },
          };
        }
        const body = pages[url.href];
        return body
          ? { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: (async function* () { yield Buffer.from(body, 'utf8'); })() }
          : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    router: {
      async complete(req) {
        const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: parsed.items.map(({ id }) => ({ id, decision: 'included', summary: '', focus: false })),
        });
      },
    },
  });

  try {
    const job = await adapter.addSite({
      entryUrl: 'https://www.cs.sjtu.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-26T08:00:00Z',
    });
    await adapter.whenIdle();
    const card = await adapter.getSiteCard(job.subscriptionId);
    expect(card?.scanStatus).toBe('partial_acquired');
    expect(card?.digest?.brief).toMatchObject({
      confirmedCount: 0,
      titleOnlyCount: 3,
      wechatAuthCount: 3,
      discoveredCount: 3,
      uncertainCount: 0,
      text: '发现 3 条官网动态，均跳转至微信公众号文章，正文需授权后查看（当前仅取得标题和发布日期）。',
    });
    const notifications = await adapter.toDelaNotificationItems();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      count: 3,
      title: 'www.cs.sjtu.edu.cn',
      body: '发现 3 条官网动态，均跳转至微信公众号文章，正文需授权后查看（当前仅取得标题和发布日期）。',
    });
  } finally {
    await adapter.onAppBeforeQuit();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('getSiteCard exposes relatedSubSites for same-institution out-of-scope channels', async () => {
  const { dir, dbPath } = tempDbPath();
  const pages: Record<string, string> = {
    'https://www.cs.sjtu.edu.cn/news.html': `<!doctype html><html><body>
      <nav>
        <a href="https://jwc.sjtu.edu.cn/">教务处</a>
        <a href="https://jaccount.sjtu.edu.cn/">jAccount</a>
        <a href="https://beian.miit.gov.cn/">备案</a>
      </nav>
      <main><ul>
        <li><a href="/news/100.html">学院通知</a><span>2026-11-24</span></li>
      </ul></main>
    </body></html>`,
    'https://www.cs.sjtu.edu.cn/news/100.html': '<article><h1>学院通知</h1><p>发布日期：2026-11-24</p><p>正文内容。</p></article>',
  };
  const adapter = createDelaWebsiteAdapter({
    dbPath,
    defaultModelId: 'qwen2.5:7b',
    defaultModelIsExternalCloud: false,
    autoRefreshOnStart: false,
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        const body = pages[url.href];
        return body
          ? { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: (async function* () { yield Buffer.from(body, 'utf8'); })() }
          : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    router: {
      async complete(req) {
        const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: parsed.items.map(({ id }) => ({ id, decision: 'included', summary: '学院通知。', focus: false })),
        });
      },
    },
  });

  try {
    const job = await adapter.addSite({
      entryUrl: 'https://www.cs.sjtu.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-26T08:00:00Z',
    });
    await adapter.whenIdle();
    const card = await adapter.getSiteCard(job.subscriptionId);
    expect(card?.relatedSubSites).toEqual([
      { url: 'https://jwc.sjtu.edu.cn/', hostname: 'jwc.sjtu.edu.cn' },
    ]);
    expect(card?.digest?.renderData?.materials).toEqual([
      expect.objectContaining({
        title: '学院通知',
        publishedAt: '2026-11-24',
        originalUrl: 'https://www.cs.sjtu.edu.cn/news/100.html',
        archiveOnly: false,
      }),
    ]);
  } finally {
    await adapter.onAppBeforeQuit();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});
