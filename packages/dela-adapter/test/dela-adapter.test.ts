import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  bindElectronPowerMonitor,
  composeAuthSessionResolvers,
  createDelaCampusAuthResolver,
  createDelaLlmModelAdapter,
  createDelaWebsiteAdapter,
  createElectronPageRenderer,
  createElectronWeChatAuthBridge,
  createWeChatAuthSessionResolver,
  isAllowedWeChatAuthTarget,
  sanitizeWeChatArticleUrl,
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

test('createDelaWebsiteAdapter supports network-seam restricted lifecycle, setModel, listSiteCards, updatePreference, registerSiteParser, onAppReady, and removeSite', async () => {
  const { dir, dbPath } = tempDbPath();
  let campusSessionExpired = false;
  let extraNoticePublished = false;
  let fetchCount = 0;
  let llmInvocations = 0;

  const cloudProvider: DelaLlmProviderView = {
    id: 'deepseek',
    name: 'DeepSeek Cloud',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat'],
    enabled: true,
  };
  const localProvider: DelaLlmProviderView = {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: ['qwen2.5:7b'],
    enabled: true,
  };

  const boardChanges: string[] = [];
  const authEvents: string[] = [];
  const consentEvents: string[] = [];
  const failedEvents: Array<{ stage: string; errorCode: string; canRetryModelOnly: boolean }> = [];

  const adapter = createDelaWebsiteAdapter({
    dbPath,
    defaultProvider: cloudProvider,
    defaultModelId: 'deepseek-chat',
    autoRefreshOnStart: false,
    campusAuth: {
      allowedDomains: ['.sjtu.edu.cn'],
      async request(targetUrl) {
        fetchCount += 1;
        if (campusSessionExpired) {
          const err = new Error('校园认证已过期，请重新登录');
          err.name = 'CampusAuthError';
          throw err;
        }
        const parsed = new URL(targetUrl);
        if (parsed.pathname === '/campus/list') {
          return `<!doctype html><html><body><ul>
            <li><a href="/campus/info/101.htm">受限资助申请通知</a><span>2026-11-24</span></li>
            ${extraNoticePublished ? '<li><a href="/campus/info/102.htm">受限门禁补办通知</a><span>2026-11-25</span></li>' : ''}
          </ul></body></html>`;
        }
        if (parsed.pathname === '/campus/info/101.htm' || parsed.pathname === '/campus/info/102.htm') {
          const isSecond = parsed.pathname.endsWith('102.htm');
          const title = isSecond ? '受限门禁补办通知' : '受限资助申请通知';
          const date = isSecond ? '2026-11-25' : '2026-11-24';
          return `<!doctype html><html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>发布日期：${date}</p><p>校内申报材料。</p></article></body></html>`;
        }
        throw new Error('Unexpected campus path: ' + parsed.pathname);
      },
    },
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        fetchCount += 1;
        if (url.hostname === 'public.example.edu.cn') {
          const html = url.pathname === '/custom'
            ? '<html><body><div data-custom-url="/p/201" data-custom-title="公共站自定义通知" data-custom-date="2026-11-24"></div></body></html>'
            : '<article><h1>公共站自定义通知</h1><p>发布日期：2026-11-24</p><p>公共正文。</p></article>';
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: (async function* () { yield Buffer.from(html, 'utf8'); })(),
          };
        }
        return { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
    router: {
      async complete(req) {
        llmInvocations += 1;
        const payload = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: payload.items.map(({ id }) => ({
            id,
            decision: 'included',
            summary: `${req.providerId ?? 'none'}:${req.modelId} 已生成摘要。`,
            focus: true,
          })),
        });
      },
    },
    onBoardChanged: (id) => boardChanges.push(id),
    onAuthRequired: (ev) => authEvents.push(ev.subscriptionId),
    onConsentRequired: (ev) => consentEvents.push(ev.subscriptionId),
    onScanFailed: (ev) => failedEvents.push({ stage: ev.stage, errorCode: ev.errorCode, canRetryModelOnly: ev.canRetryModelOnly }),
  });

  adapter.registerSiteParser({
    id: 'public-custom-parser',
    scopes: [{ origin: 'https://public.example.edu.cn' }],
    handles: ['discover', 'list'],
    parse(page) {
      if (page.stage === 'detail') return null;
      const match = /data-custom-url="([^"]+)"\s+data-custom-title="([^"]+)"\s+data-custom-date="([^"]+)"/.exec(page.body);
      if (!match) return null;
      return {
        stage: page.stage,
        page: {
          navigationLinks: [],
          channelLinks: [],
          items: [{
            url: new URL(match[1], page.finalUrl).href,
            title: match[2],
            publishedAt: match[3],
            publishedEvidence: 'list:date_block',
            isPinned: false,
          }],
        },
      };
    },
  });

  try {
    await adapter.onAppReady();

    // 1. Restricted campus site blocked by D4 consent -> grant -> 0-HTTP retry.
    const campusJob = await adapter.addSite({
      entryUrl: 'https://my.sjtu.edu.cn/campus/list',
      preference: '资助',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
    });
    await adapter.whenIdle();
    expect(consentEvents).toEqual([campusJob.subscriptionId]);
    expect(failedEvents[0]).toEqual({ stage: 'model', errorCode: 'consent_required', canRetryModelOnly: true });
    expect(llmInvocations).toBe(0);

    const hitsAfterAcquire = fetchCount;
    await adapter.grantExternalLlmConsent(campusJob.subscriptionId);
    expect((await adapter.retryModel(campusJob.subscriptionId)).status).toBe('ready');
    expect(fetchCount).toBe(hitsAfterAcquire);
    expect(llmInvocations).toBe(1);

    // 2. Revoking consent re-blocks cloud model on refresh with new notice; switching to local loopback bypasses D4.
    await adapter.revokeExternalLlmConsent(campusJob.subscriptionId);
    extraNoticePublished = true;
    await adapter.refreshSite(campusJob.subscriptionId, '2026-11-25T07:00:00Z');
    await adapter.whenIdle();
    expect((await adapter.getSiteCard(campusJob.subscriptionId))?.consentRequired).toBe(true);

    await adapter.setModel(campusJob.subscriptionId, {
      provider: localProvider,
      modelId: 'qwen2.5:7b',
    });
    expect((await adapter.retryModel(campusJob.subscriptionId)).status).toBe('ready');
    const localCard = await adapter.getSiteCard(campusJob.subscriptionId);
    expect(localCard?.digest?.modelId).toBe('ollama:qwen2.5:7b');
    expect(localCard?.digest?.fullMarkdown).toContain('/campus/info/102.htm');

    // 3. Auth expiry emits onAuthRequired + keeps previous digest.
    campusSessionExpired = true;
    await adapter.refreshSite(campusJob.subscriptionId, '2026-11-25T08:00:00Z');
    await adapter.whenIdle();
    expect(authEvents).toEqual([campusJob.subscriptionId]);
    expect((await adapter.getSiteCard(campusJob.subscriptionId))?.authRequired).toBe(true);

    // 4. Second subscription with per-site local model + custom parser + listSiteCards + updatePreference + removeSite.
    const publicJob = await adapter.addSite({
      entryUrl: 'https://public.example.edu.cn/custom',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-11-24T08:00:00Z',
      provider: localProvider,
      modelId: 'qwen2.5:7b',
      isExternalCloud: false,
    });
    await adapter.whenIdle();

    const cards = await adapter.listSiteCards();
    expect(cards).toHaveLength(2);
    const notifs = await adapter.toDelaNotificationItems();
    expect(notifs).toHaveLength(2);
    expect(boardChanges).toContain(publicJob.subscriptionId);

    const prefUpdated = await adapter.updatePreference(publicJob.subscriptionId, '全部公告', { applyToCached: true });
    expect(prefUpdated.versionNo).toBe(2);

    await adapter.removeSite(publicJob.subscriptionId);
    expect(await adapter.listSiteCards()).toHaveLength(1);
    expect(await adapter.getSiteCard(publicJob.subscriptionId)).toBeUndefined();
  } finally {
    await adapter.onAppBeforeQuit();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('createDelaCampusAuthResolver and createDelaLlmModelAdapter cover abort signals, non-auth errors, fact cards, and cloud defaults', async () => {
  const preAborted = new AbortController();
  preAborted.abort(new Error('pre-aborted'));
  const abortingResolver = createDelaCampusAuthResolver({
    allowedDomains: ['.sjtu.edu.cn'],
    async request(targetUrl) {
      if (targetUrl.includes('network-down')) {
        throw new Error('ECONNRESET');
      }
      return await new Promise(() => {});
    },
  });

  expect(abortingResolver.match(new URL('https://my.sjtu.edu.cn/index'))).toBe(true);
  await expect(abortingResolver.fetchWithSession({
    url: new URL('https://my.sjtu.edu.cn/a'),
    headers: {},
    signal: preAborted.signal,
  })).rejects.toThrow(/pre-aborted/);

  await expect(abortingResolver.fetchWithSession({
    url: new URL('https://my.sjtu.edu.cn/network-down'),
    headers: {},
    signal: new AbortController().signal,
  })).rejects.toThrow(/ECONNRESET/);

  const midFlight = new AbortController();
  setTimeout(() => midFlight.abort(new Error('mid-flight-cancel')), 15);
  await expect(abortingResolver.fetchWithSession({
    url: new URL('https://my.sjtu.edu.cn/slow'),
    headers: {},
    signal: midFlight.signal,
  })).rejects.toThrow(/mid-flight-cancel/);

  const defaultCloudModel = createDelaLlmModelAdapter({
    modelId: 'custom-remote-model',
    router: {
      async complete(req) {
        expect(req.providerId).toBeUndefined();
        return '{"facts":{"deadline":"2026-12-01"},"keyPoints":["截止12月1日"]}';
      },
    },
  });
  expect(defaultCloudModel.id).toBe('custom-remote-model');
  expect(defaultCloudModel.isExternalCloud).toBe(true);
  await expect(defaultCloudModel.extractFactCard!({
    title: '通知',
    publishedAt: '2026-11-24',
    chunkIndex: 0,
    totalChunks: 1,
    chunkText: '截止 2026-12-01',
  })).resolves.toEqual({
    facts: { deadline: '2026-12-01' },
    keyPoints: ['截止12月1日'],
  });

  const forcedLocal = createDelaLlmModelAdapter({
    modelId: 'custom-proxy',
    isExternalCloud: false,
    router: { async complete() { return '{}'; } },
  });
  expect(forcedLocal.isExternalCloud).toBe(false);
});

test('createDelaWebsiteAdapter wires polling policy, powerMonitor hooks, and telemetry callbacks', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
  const { dir, dbPath } = tempDbPath();
  const listeners: Record<'suspend' | 'resume', Array<() => void>> = { suspend: [], resume: [] };
  const scanTriggers: string[] = [];
  const pausedReasons: string[] = [];
  const resumedIds: string[] = [];

  const pages: Record<string, string> = {
    'https://www.cs.sjtu.edu.cn/news.html': `<!doctype html><html><body><main><ul>
      <li><a href="/news/200.html">学期选课通知</a><span>2026-12-02</span></li>
    </ul></main></body></html>`,
    'https://www.cs.sjtu.edu.cn/news/200.html': '<article><h1>学期选课通知</h1><p>发布日期：2026-12-02</p><p>请按时选课。</p></article>',
  };

  const adapter = createDelaWebsiteAdapter({
    dbPath,
    defaultModelId: 'qwen2.5:7b',
    defaultModelIsExternalCloud: false,
    autoRefreshOnStart: false,
    polling: { enabled: true, intervalMs: 60_000 },
    powerMonitor: {
      on(event, fn) {
        listeners[event].push(fn);
      },
      off(event, fn) {
        listeners[event] = listeners[event].filter((item) => item !== fn);
      },
    },
    onScanCompleted(evt) {
      scanTriggers.push(evt.trigger);
    },
    onPollingPaused(evt) {
      pausedReasons.push(evt.reason);
    },
    onPollingResumed(evt) {
      resumedIds.push(evt.subscriptionId);
    },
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
          items: parsed.items.map(({ id }) => ({ id, decision: 'included', summary: '选课通知。', focus: false })),
        });
      },
    },
  });

  try {
    expect(listeners.suspend).toHaveLength(1);
    expect(listeners.resume).toHaveLength(1);
    expect(adapter.getPollingStatus().intervalMs).toBe(5 * 60 * 1000);

    const job = await adapter.addSite({
      entryUrl: 'https://www.cs.sjtu.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await adapter.whenIdle();
    expect(scanTriggers).toEqual(['initial']);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await adapter.whenIdle();
    expect(scanTriggers).toEqual(['initial', 'periodic']);

    listeners.suspend[0]?.();
    expect(pausedReasons).toContain('power_suspend');
    expect(adapter.getPollingStatus().powerSuspended).toBe(true);

    listeners.resume[0]?.();
    await adapter.whenIdle();
    expect(resumedIds).toContain(job.subscriptionId);
    expect(adapter.getPollingStatus().powerSuspended).toBe(false);

    adapter.pausePolling(job.subscriptionId);
    expect(pausedReasons).toContain('manual');
    adapter.resumePolling(job.subscriptionId);
    expect(adapter.getPollingStatus().subscriptions[0]?.paused).toBe(false);
    expect(adapter.configurePolling({ enabled: false }).enabled).toBe(false);
  } finally {
    await adapter.onAppBeforeQuit();
    expect(listeners.suspend).toHaveLength(0);
    expect(listeners.resume).toHaveLength(0);
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('createDelaWebsiteAdapter supports parseWorkerMode, dynamic resolveModel fallback, and onScanStarted', async () => {
  expect(typeof bindElectronPowerMonitor).toBe('function');
  const { dir, dbPath } = tempDbPath();
  let useRouterModel = false;
  const startedTriggers: string[] = [];
  const completedStatuses: string[] = [];
  const pages: Record<string, string> = {
    'https://www.cs.sjtu.edu.cn/news.html': `<!doctype html><html><body><main><ul>
      <li><a href="/news/301.html">研究生学术沙龙通知</a><span>2026-12-02</span></li>
    </ul></main></body></html>`,
    'https://www.cs.sjtu.edu.cn/news/301.html': '<article><h1>研究生学术沙龙通知</h1><p>发布日期：2026-12-02</p><p>欢迎各位同学参加。</p></article>',
  };

  const adapter = createDelaWebsiteAdapter({
    dbPath,
    parseWorkerMode: 'inline',
    autoRefreshOnStart: false,
    router: {
      async complete(req) {
        const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: parsed.items.map(({ id }) => ({ id, decision: 'included', summary: '动态切换后的摘要。', focus: true })),
        });
      },
    },
    resolveModel: () =>
      useRouterModel
        ? {
            provider: {
              id: 'local',
              name: 'Local',
              baseUrl: 'http://127.0.0.1:11434/v1',
              models: ['qwen2.5:7b'],
              enabled: true,
            },
            modelId: 'qwen2.5:7b',
          }
        : undefined,
    onScanStarted(evt) {
      startedTriggers.push(evt.trigger);
    },
    onScanCompleted(evt) {
      completedStatuses.push(evt.status);
    },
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
  });

  try {
    const job = await adapter.addSite({
      entryUrl: 'https://www.cs.sjtu.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-02T08:00:00Z',
    });
    await adapter.whenIdle();
    const firstCard = await adapter.getSiteCard(job.subscriptionId);
    expect(firstCard?.digest?.modelId).toBe('deterministic');
    expect(startedTriggers).toEqual(['initial']);
    expect(completedStatuses).toEqual(['acquired']);

    useRouterModel = true;
    await adapter.refreshSite(job.subscriptionId, '2026-12-03T08:00:00Z');
    await adapter.whenIdle();
    const refreshedCard = await adapter.getSiteCard(job.subscriptionId);
    expect(refreshedCard?.digest?.modelId).toBe('local:qwen2.5:7b');
    expect(startedTriggers).toEqual(['initial', 'manual']);
    expect(completedStatuses).toEqual(['acquired', 'acquired']);
  } finally {
    await adapter.onAppBeforeQuit();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

test('createDelaWebsiteAdapter composes campusAuth and isolated wechatAuth, enforces D4 consent, and revokes storage', async () => {
  const { dir, dbPath } = tempDbPath();
  const campusCalls: string[] = [];
  const wxSessionCalls: string[] = [];
  const publicTransportCalls: string[] = [];
  let wxStorageCleared = 0;
  let llmCalls = 0;
  let capturedPrompt = '';

  const wxArticleHtml = `<!doctype html><html><head><title></title></head><body>
    <h1 id="activity-name">上交计算机学院学术讲座通知</h1>
    <div id="js_content" style="visibility: hidden; opacity: 0;">
      <p>讲座将于2026年12月4日在电信群楼3-200举行，请提前报名参加。</p>
    </div>
    <script>var uin = "secret_wx_uin"; var create_time = "${Math.floor(Date.parse('2026-12-03T06:00:00Z') / 1000)}";</script>
  </body></html>`;

  const pages: Record<string, string> = {
    'https://intranet.sjtu.edu.cn/notices': `<!doctype html><html><body><ul>
      <li><a href="https://intranet.sjtu.edu.cn/info/100">校内会议通知</a><time>2026-12-03</time></li>
    </ul></body></html>`,
    'https://intranet.sjtu.edu.cn/info/100': `<!doctype html><html><body><article><h1>校内会议通知</h1>
      <p>发布时间：2026-12-03</p><p>请各系教师准时参会。</p></article></body></html>`,
    'https://cs.sjtu.edu.cn/news.html': `<!doctype html><html><body><ul>
      <li><a href="https://mp.weixin.qq.com/s/cs-seminar-2026?pass_ticket=leaked_pt&chksm=123">上交计算机学院学术讲座通知</a><time>2026-12-03</time></li>
    </ul></body></html>`,
  };

  expect(typeof createWeChatAuthSessionResolver).toBe('function');
  expect(typeof composeAuthSessionResolvers).toBe('function');
  expect(typeof createElectronWeChatAuthBridge).toBe('function');
  expect(isAllowedWeChatAuthTarget(new URL('https://mp.weixin.qq.com/s/cs-seminar-2026'))).toBe(true);
  expect(sanitizeWeChatArticleUrl('https://mp.weixin.qq.com/s/cs-seminar-2026?pass_ticket=x&chksm=y'))
    .toBe('https://mp.weixin.qq.com/s/cs-seminar-2026');

  const adapter = createDelaWebsiteAdapter({
    dbPath,
    autoRefreshOnStart: false,
    parseWorkerMode: 'inline',
    defaultProvider: {
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-4o-mini'],
      enabled: true,
    },
    defaultModelId: 'gpt-4o-mini',
    defaultModelIsExternalCloud: true,
    router: {
      async complete(req) {
        llmCalls += 1;
        capturedPrompt = req.user;
        const parsed = JSON.parse(req.user) as { items: Array<{ id: string }> };
        return JSON.stringify({
          items: parsed.items.map(({ id }) => ({
            id,
            decision: 'included',
            summary: '12月4日在电信群楼3-200举行学术讲座，需提前报名。',
            focus: false,
          })),
        });
      },
    },
    campusAuth: {
      allowedDomains: ['intranet.sjtu.edu.cn'],
      async request(url) {
        campusCalls.push(url);
        const body = pages[url];
        if (!body) throw new Error(`Missing campus page: ${url}`);
        return body;
      },
    },
    wechatAuth: {
      partition: 'persist:uniwatch-wx-reader',
      minIntervalMs: 0,
      async getSession() {
        return {
          async fetch(url) {
            wxSessionCalls.push(url);
            return {
              status: 200,
              headers: new Headers({
                'content-type': 'text/html; charset=utf-8',
                'set-cookie': 'wap_sid2=super_secret',
              }),
              async arrayBuffer() {
                return Buffer.from(wxArticleHtml, 'utf8').buffer;
              },
            };
          },
          async clearStorageData() {
            wxStorageCleared += 1;
          },
        };
      },
    },
    network: {
      async resolveHost() { return [{ address: '93.184.216.34', family: 4 }]; },
      async transport({ url }) {
        publicTransportCalls.push(url.href);
        const body = pages[url.href];
        return body
          ? { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: (async function* () { yield Buffer.from(body, 'utf8'); })() }
          : { status: 404, headers: {} };
      },
    },
    rateLimit: { maxConcurrencyPerHost: 2, minIntervalMsPerHost: 0 },
  });

  try {
    // 1. Campus site hits only campusAuth and never touches WeChat session
    const campusJob = await adapter.addSite({
      entryUrl: 'https://intranet.sjtu.edu.cn/notices',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-03T08:00:00Z',
    });
    await adapter.whenIdle();
    expect(campusCalls).toEqual([
      'https://intranet.sjtu.edu.cn/notices',
      'https://intranet.sjtu.edu.cn/info/100',
    ]);
    expect(wxSessionCalls).toEqual([]);
    expect((await adapter.getSiteCard(campusJob.subscriptionId))?.consentRequired).toBe(true);

    // 2. Public CS listing linking to WeChat routes only the WeChat article through wechatAuth with stripped params
    const csJob = await adapter.addSite({
      entryUrl: 'https://cs.sjtu.edu.cn/news.html',
      siteTimezone: 'Asia/Shanghai',
      scanAnchorUtc: '2026-12-03T08:00:00Z',
    });
    await adapter.whenIdle();

    expect(publicTransportCalls).toEqual(['https://cs.sjtu.edu.cn/news.html']);
    expect(wxSessionCalls).toEqual(['https://mp.weixin.qq.com/s/cs-seminar-2026']);
    expect(campusCalls).toHaveLength(2);
    expect(llmCalls).toBe(0);

    const blockedCard = await adapter.getSiteCard(csJob.subscriptionId);
    expect(blockedCard?.consentRequired).toBe(true);

    // 3. Grant D4 consent -> zero-refetch retry summarizes full WeChat body without leaking script uin
    await adapter.grantExternalLlmConsent(csJob.subscriptionId);
    const retryRes = await adapter.retryModel(csJob.subscriptionId);
    expect(retryRes.status).toBe('ready');
    expect(llmCalls).toBe(1);
    expect(wxSessionCalls).toHaveLength(1);
    expect(capturedPrompt).toContain('电信群楼3-200');
    expect(capturedPrompt).not.toContain('secret_wx_uin');

    const readyCard = await adapter.getSiteCard(csJob.subscriptionId);
    expect((readyCard?.digest?.brief as { confirmedCount?: number })?.confirmedCount).toBe(1);

    // 4. Revoke WeChat auth clears storage and blocks subsequent WeChat refresh with authRequired
    await adapter.revokeWeChatAuth();
    expect(wxStorageCleared).toBe(1);

    await adapter.refreshSite(csJob.subscriptionId, '2026-12-04T08:00:00Z');
    await adapter.whenIdle();

    expect(wxSessionCalls).toHaveLength(1);
    const afterRevokeCard = await adapter.getSiteCard(csJob.subscriptionId);
    expect(afterRevokeCard?.authRequired).toBe(true);
  } finally {
    await adapter.onAppBeforeQuit();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});
