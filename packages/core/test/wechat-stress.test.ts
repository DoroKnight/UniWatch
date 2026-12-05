import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  beginSubscription,
  createHostRateLimiter,
  createPageFetcher,
  createParseWorkerPool,
  openTrackerDatabase,
  readActiveDigest,
  readTrackerStatus,
  runInitialScan,
  type DigestModel,
  type FetchTransport,
  type TrackerDatabase,
} from '../src/index.ts';
import { parseDetailPage } from '../src/parse/detail-parser.ts';

const root = fileURLToPath(new URL('../../../.test-tmp/', import.meta.url));
const NOV_22_EPOCH = Math.floor(Date.parse('2026-11-22T06:00:00Z') / 1000);

let folder: string;
let db: TrackerDatabase;

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  folder = mkdtempSync(join(root, 'wx-stress-'));
  db = openTrackerDatabase(join(folder, 'tracker.sqlite'));
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

async function* chunk(html: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(html, 'utf8');
}

function buildRealisticWechatHtml(opts: {
  title: string;
  bodyParagraphs: string[];
  createTimeUnix: number;
  padBytes: number;
  hiddenJsContent?: boolean;
  captchaBody?: boolean;
}): string {
  if (opts.captchaBody) {
    return `<!doctype html><html><head><title>验证</title></head><body>
      <div class="weui-msg"><h2 class="weui-msg__title">环境异常</h2>
      <p class="weui-msg__desc">当前环境存在异常，请完成安全验证后继续访问。</p></div>
      <script>window.secitptpage = true;</script>
    </body></html>`;
  }
  const styleAttr = opts.hiddenJsContent === false ? '' : ' style="visibility: hidden; opacity: 0; "';
  const bodyHtml = opts.bodyParagraphs.map((p) => `<p>${p}</p>`).join('\n');
  const fillerUnit = '/* wx-inline-css-js-payload-0123456789abcdef */\n';
  const repeats = Math.max(0, Math.floor(opts.padBytes / fillerUnit.length));
  const filler = fillerUnit.repeat(repeats);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title></title>
  <style>${filler}</style>
</head>
<body>
  <div id="img-content" class="rich_media_wrp">
    <h1 class="rich_media_title" id="activity-name"><span class="js_title_inner">${opts.title}</span></h1>
    <div id="meta_content" class="rich_media_meta_list">
      <span class="rich_media_meta rich_media_meta_text">上海交大计算机学院</span>
      <em id="publish_time" class="rich_media_meta rich_media_meta_text"></em>
    </div>
    <div class="rich_media_content js_underline_content autoTypeSetting24psection"${styleAttr} id="js_content">
      ${bodyHtml}
      <p style="display:none">hidden-child-text-should-stay-excluded</p>
      <div id="js_pc_qr_code">微信扫一扫关注该公众号</div>
    </div>
  </div>
  <script>
    var uin = "secret_uin_should_not_leak";
    var pass_ticket = "secret_pass_ticket";
    var create_time = "${opts.createTimeUnix}";
    var ct = "${opts.createTimeUnix}";
  </script>
</body>
</html>`;
}

test('extracts 3.85 MiB WeChat articles cleanly, strips scripts/hidden children, and detects inline captcha', async () => {
  const smallWxHtml = buildRealisticWechatHtml({
    title: '2026年计算机学院学术报告通知',
    bodyParagraphs: [
      '各位同学：学院定于2026年11月25日下午14:00在电信群楼3号楼200号报告厅举办学术讲座。',
      '请有意参加的同学于11月24日17:00前完成在线报名。',
    ],
    createTimeUnix: NOV_22_EPOCH,
    padBytes: 256 * 1024,
    hiddenJsContent: true,
  });
  const largeWxHtml = buildRealisticWechatHtml({
    title: '转发：2026年CCF学术会议征文通知',
    bodyParagraphs: [
      '本次会议将于2026年12月在上海召开，截稿日期为2026年11月30日。',
      '说明：若在校园网外打开链接偶发“环境异常”提示，请切换网络或通过学院内网入口访问。',
    ],
    createTimeUnix: NOV_22_EPOCH,
    padBytes: 3_850_000,
    hiddenJsContent: true,
  });
  const oversizedWxHtml = buildRealisticWechatHtml({
    title: '超限页面',
    bodyParagraphs: ['超过6MiB安全上限的恶意或异常页面'],
    createTimeUnix: NOV_22_EPOCH,
    padBytes: 6_400_000,
    hiddenJsContent: true,
  });
  const inlineCaptchaHtml = buildRealisticWechatHtml({
    title: '',
    bodyParagraphs: [],
    createTimeUnix: NOV_22_EPOCH,
    padBytes: 0,
    captchaBody: true,
  });

  // 1. Direct parseDetailPage benchmarks on realistic WeChat HTML
  const t0 = performance.now();
  const parsedSmall = parseDetailPage({
    finalUrl: 'https://mp.weixin.qq.com/s/test-small',
    body: smallWxHtml,
    contentType: 'text/html',
    siteTimezone: 'Asia/Shanghai',
  });
  const smallParseMs = performance.now() - t0;

  const t1 = performance.now();
  const parsedLarge = parseDetailPage({
    finalUrl: 'https://mp.weixin.qq.com/s/test-large',
    body: largeWxHtml,
    contentType: 'text/html',
    siteTimezone: 'Asia/Shanghai',
  });
  const largeParseMs = performance.now() - t1;

  console.log(
    `[WeChat Parse Benchmark] small=${Buffer.byteLength(smallWxHtml)}B (${smallParseMs.toFixed(1)}ms) bodyLen=${parsedSmall.bodyText.length}, ` +
    `large=${Buffer.byteLength(largeWxHtml)}B (${largeParseMs.toFixed(1)}ms) bodyLen=${parsedLarge.bodyText.length}, ` +
    `dateEvidence=${parsedLarge.dateEvidence.length}`,
  );

  expect(largeParseMs).toBeLessThan(150);
  expect(parsedSmall.title).toBe('2026年计算机学院学术报告通知');
  expect(parsedSmall.bodyText).toContain('电信群楼3号楼200号报告厅');
  expect(parsedSmall.bodyText).not.toContain('hidden-child-text-should-stay-excluded');
  expect(parsedSmall.bodyText).not.toContain('微信扫一扫');
  expect(parsedSmall.bodyText).not.toContain('secret_uin_should_not_leak');

  expect(parsedLarge.title).toBe('转发：2026年CCF学术会议征文通知');
  expect(parsedLarge.bodyText).toContain('截稿日期为2026年11月30日');
  expect(parsedLarge.dateEvidence).toEqual([
    { source: 'detail:embedded_json', value: new Date(NOV_22_EPOCH * 1000).toISOString() },
  ]);

  // 2. Full TrackerEngine scan of an SJTU-CS-like site linking to mp.weixin.qq.com
  const listHtml = `<!doctype html><html><body><main><ul>
    <li><a href="https://mp.weixin.qq.com/s/small-article">2026年计算机学院学术报告通知</a><time>2026-11-22</time></li>
    <li><a href="https://mp.weixin.qq.com/s/large-article">转发：2026年CCF学术会议征文通知</a><time>2026-11-22</time></li>
    <li><a href="https://mp.weixin.qq.com/s/captcha-redirect">关于开展实验室安全检查的通知</a><time>2026-11-22</time></li>
    <li><a href="https://mp.weixin.qq.com/s/captcha-inline">关于2026年度奖学金评审的通知</a><time>2026-11-22</time></li>
    <li><a href="https://mp.weixin.qq.com/s/oversized-article">超限微信文章</a><time>2026-11-22</time></li>
  </ul></main></body></html>`;

  const transport: FetchTransport = async ({ url }) => {
    if (url.hostname === 'cs.sjtu.edu.cn') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: chunk(listHtml),
      };
    }
    if (url.pathname === '/s/small-article') {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: chunk(smallWxHtml) };
    }
    if (url.pathname === '/s/large-article') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(largeWxHtml)) },
        body: chunk(largeWxHtml),
      };
    }
    if (url.pathname === '/s/captcha-redirect') {
      return {
        status: 302,
        headers: { location: 'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=test' },
      };
    }
    if (url.pathname === '/s/captcha-inline') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: chunk(inlineCaptchaHtml),
      };
    }
    if (url.pathname === '/s/oversized-article') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(oversizedWxHtml)) },
        body: chunk(oversizedWxHtml),
      };
    }
    return { status: 404, headers: {} };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  const sub = beginSubscription(db, {
    entryUrl: 'https://cs.sjtu.edu.cn/notice.html',
    scanAnchorUtc: '2026-11-22T12:00:00Z',
    siteTimezone: 'Asia/Shanghai',
  });

  let llmInputBodies: Array<{ title: string; scope: string; bodyLen: number }> = [];
  const model: DigestModel = {
    id: 'test-wechat-model',
    async generate(input) {
      llmInputBodies = input.items.map((m) => ({
        title: m.title,
        scope: m.contentScope,
        bodyLen: m.bodyText.length,
      }));
      return {
        items: input.items.map((m) => ({
          id: m.id,
          decision: 'included' as const,
          focus: false,
          summary: `${m.title}（范围：${m.contentScope}）`,
        })),
        groups: [],
      };
    },
  };

  await runInitialScan(db, {
    subscriptionId: sub.subscriptionId,
    scanRunId: sub.scanRunId,
    fetcher,
    model,
  });

  const status = readTrackerStatus(db, sub.subscriptionId);
  const digest = readActiveDigest(db, sub.subscriptionId);
  const coverage = status?.scan?.coverage as { failedTasks?: Array<{ url: string; reason: string }> } | undefined;

  expect(coverage?.failedTasks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ url: 'https://mp.weixin.qq.com/s/captcha-redirect', reason: 'verification_required' }),
      expect.objectContaining({ url: 'https://mp.weixin.qq.com/s/captcha-inline', reason: 'verification_required' }),
      expect.objectContaining({ url: 'https://mp.weixin.qq.com/s/oversized-article', reason: 'response_too_large' }),
    ]),
  );
  expect(coverage?.failedTasks).toHaveLength(3);

  const byTitle = new Map(llmInputBodies.map((entry) => [entry.title, entry]));
  expect(byTitle.get('2026年计算机学院学术报告通知')).toMatchObject({ scope: 'full_body' });
  expect(byTitle.get('2026年计算机学院学术报告通知')!.bodyLen).toBeGreaterThan(40);
  expect(byTitle.get('转发：2026年CCF学术会议征文通知')).toMatchObject({ scope: 'full_body' });
  expect(byTitle.get('转发：2026年CCF学术会议征文通知')!.bodyLen).toBeGreaterThan(40);
  expect(byTitle.get('关于开展实验室安全检查的通知')).toMatchObject({ scope: 'title_only', bodyLen: 0 });
  expect(byTitle.get('关于2026年度奖学金评审的通知')).toMatchObject({ scope: 'title_only', bodyLen: 0 });
  expect(byTitle.get('超限微信文章')).toMatchObject({ scope: 'title_only', bodyLen: 0 });
  expect(digest?.brief.confirmedCount).toBe(2);
  expect(digest?.brief.wechatAuthCount).toBe(2);
});

test('stress: 10 concurrent sites with 80 WeChat links (60 x 3.85MB HTML + 20 captcha) extracts bodies and keeps event-loop P99 <= 50ms', async () => {
  const fillerUnit = '/* wx-inline-css-js-payload-0123456789abcdef */\n';
  const styleFiller = fillerUnit.repeat(Math.floor(3_850_000 / fillerUnit.length));
  const inlineCaptcha = buildRealisticWechatHtml({
    title: '',
    bodyParagraphs: [],
    createTimeUnix: NOV_22_EPOCH,
    padBytes: 0,
    captchaBody: true,
  });
  const captchaBuf = Buffer.from(inlineCaptcha, 'utf8');
  const headPrefixBuf = Buffer.from(
    `<!doctype html><html><head><meta charset="utf-8"><title></title><style>${styleFiller}</style></head><body>`,
    'utf8',
  );
  const articleTailBufs = Array.from({ length: 80 }, (_, idx) => {
    const tailHtml =
      `<h1 id="activity-name">学院公众号动态 #${idx}</h1>` +
      `<div id="js_content" style="visibility: hidden; opacity: 0;">` +
      `<p>第${idx}篇正文：这是用于验证3.85MB微信公众号HTML解析性能与内存占用的独立测试文章内容，包含上海交通大学计算机学院科研、学术报告与竞赛通知详情。</p>` +
      `<p>请相关同学与教师于2026年11月28日17:00前按通知要求完成在线报名并提交纸质材料至软件大楼办公室。</p></div>` +
      `<script>var create_time = "${NOV_22_EPOCH}";</script></body></html>`;
    return Buffer.from(tailHtml, 'utf8');
  });

  const siteCount = 10;
  const linksPerSite = 8; // 80 total WeChat detail tasks across 10 sites
  const listBufByHost = new Map<string, Buffer>();
  for (let s = 0; s < siteCount; s += 1) {
    const items = Array.from({ length: linksPerSite }, (_, k) => {
      const idx = s * linksPerSite + k;
      return `<li><a href="https://mp.weixin.qq.com/s/art-${idx}">学院公众号动态 #${idx}</a><time>2026-11-22</time></li>`;
    }).join('\n');
    listBufByHost.set(
      `dept-${s}.sjtu.edu.cn`,
      Buffer.from(`<!doctype html><html><body><main><ul>${items}</ul></main></body></html>`, 'utf8'),
    );
  }

  let wxRequests = 0;
  let captchaRejects = 0;
  const transport: FetchTransport = async ({ url }) => {
    const listBuf = listBufByHost.get(url.hostname);
    if (listBuf) {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: (async function* () { yield listBuf; })(),
      };
    }
    if (url.hostname === 'mp.weixin.qq.com') {
      wxRequests += 1;
      const num = Number(url.pathname.replace('/s/art-', ''));
      if (num % 4 === 3) {
        captchaRejects += 1;
        return num % 8 === 3
          ? { status: 302, headers: { location: 'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?t=' + num } }
          : {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: (async function* () { yield captchaBuf; })(),
            };
      }
      const tailBuf = articleTailBufs[num]!;
      return {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(headPrefixBuf.byteLength + tailBuf.byteLength),
        },
        body: (async function* () {
          yield headPrefixBuf;
          yield tailBuf;
        })(),
      };
    }
    return { status: 404, headers: {} };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });
  const pool = createParseWorkerPool({
    maxWorkers: 2,
    maxQueuedTasks: 64,
    taskTimeoutMs: 10_000,
    workerUrl: new URL('../src/parse/parse-worker.ts', import.meta.url),
  });
  await pool.parseList({
    finalUrl: 'https://warmup.example/',
    body: '<ul></ul>',
    contentType: 'text/html',
    siteTimezone: 'Asia/Shanghai',
  });
  const rateLimiter = createHostRateLimiter();
  let totalFullBodyItems = 0;
  const model: DigestModel = {
    id: 'test-wechat-stress-model',
    async generate({ items }) {
      totalFullBodyItems += items.filter((m) => m.contentScope === 'full_body' && m.bodyText.length > 100).length;
      return {
        items: items.map((m) => ({ id: m.id, decision: 'included' as const, focus: false, summary: m.title })),
        groups: [],
      };
    },
  };

  const subs = Array.from({ length: siteCount }, (_, s) =>
    beginSubscription(db, {
      entryUrl: `https://dept-${s}.sjtu.edu.cn/notice.html`,
      scanAnchorUtc: '2026-11-22T12:00:00Z',
      siteTimezone: 'Asia/Shanghai',
    }),
  );

  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const started = performance.now();

  try {
    await Promise.all(
      subs.map((sub) =>
        runInitialScan(db, {
          subscriptionId: sub.subscriptionId,
          scanRunId: sub.scanRunId,
          fetcher,
          model,
          parsePool: pool,
          hostRateLimiter: rateLimiter,
          rateLimit: { maxConcurrencyPerHost: 4, minIntervalMsPerHost: 0 },
        }),
      ),
    );
  } finally {
    histogram.disable();
    await pool.close();
  }

  const elapsedMs = performance.now() - started;
  const p99Ms = histogram.percentile(99) / 1e6;

  console.log(
    `[WeChat 10-Site Stress] sites=${siteCount}, wxRequests=${wxRequests}, fullBodyItems=${totalFullBodyItems}, ` +
    `captchaRejects=${captchaRejects}, elapsed=${elapsedMs.toFixed(0)}ms, eventLoopP99=${p99Ms.toFixed(2)}ms`,
  );

  expect(wxRequests).toBe(80);
  expect(captchaRejects).toBe(20);
  expect(totalFullBodyItems).toBe(60);
  expect(p99Ms).toBeLessThanOrEqual(50);
});
