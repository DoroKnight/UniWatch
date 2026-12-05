<div align="center">

<picture>
  <img src="assets/uniwatch-logo.svg" alt="UniWatch" width="128">
</picture>

</div>

---

<div align="center">

**An Open-Source University Website Tracking & Trusted Digest Framework**

</div>

<div align="center">

_One URL in. Verifiable, source-grounded campus updates out._

</div>

---

> [!IMPORTANT]
> **UniWatch (`v0.4.0`)** 是一个面向开发者的**无头高校官网追踪引擎（SDK + CLI + 宿主适配层）**，而非独立桌面 GUI 软件。
>
> 框架采用**本地优先**架构：所有数据默认保存在本机 SQLite，零遥测上报；联网请求仅流向你订阅的官网域名与你指定的模型端点。完整数据边界见 [隐私说明](docs/PRIVACY.md) 与 [安全策略](SECURITY.md)。

UniWatch 让用户只需输入一个高校官网入口 URL，即可自动推导站内边界、发现公告栏目并核实最近三个自然日的发布时间，结合 SQLite WAL 增量状态机与偏好版本冻结，输出**简报 → 全文 → 官方原文**三层确定性可追溯的摘要结果。核心保持零宿主与零浏览器硬依赖，接入应用按需注入模型、隔离认证会话或沙箱页面渲染器。

## 功能概览

### 通用信息采集与解析

- **零硬编码跨校解析**：结合原生 RSS/Atom、JSON-LD、页面内嵌 JSON、重复 DOM 列表聚类、Readability 正文提取与 WHATWG 编码嗅探（支持 UTF-8 与 GB2312/GBK/GB18030），覆盖多校 WebPlus、VSB、JYSD 等常见高校模板族。
- **发布日与活动日严格隔离**：列表缺日期时自动下探详情页与页面元信息核实发布时间，区分发布日期、报名截止日与活动举办日，避免把未来宣讲或超期置顶旧文误报为当日新通知。
- **按需动态渲染升级**：默认轻量 HTTP 抓取；当页面为纯客户端空壳或未水合前端模板时，按需触发宿主注入的沙箱 `PageRenderer`。

### 增量状态机与可信摘要

- **3 / 7 / 14 天时间窗口**：严格区分**3 个当地自然日首次收录与重开补查**、**7 天网站栏简报概览**与**14 天完整摘要展示归档**。
- **重要事实变更跟踪**：仅在新增公告或截止日期、地点等关键事实发生变更时重新提醒；纯置顶调整、列表重排与点击数变化零误报。
- **三层可追溯闭环与零重抓重试**：模型只引用框架分配的材料短 ID（`M1`、`M2`...）输出裁定，统计计数、原文链接与历史简列由确定性代码校验拼装；超长正文自动分段抽取事实卡并缓存；模型超时或触发限流时，可通过 `retryDigestGeneration` 基于本地快照**零网页重抓**恢复生成。

### 安全边界与隐私隔离

- **SSRF 防护与站内边界**：仅允许 HTTP(S)，逐跳解析 DNS 并固定连接 IP，默认拦截回环与私网地址；列表直指外域（如微信公众号）时最多执行 1 跳只读核实，绝不从外域继续扩爬。
- **校园认证会话隔离**：通过 `AuthSessionResolver` 域名白名单按跳匹配，公开站点与重定向至非授权域的请求不会触及校园会话；HTTP 缓存与分段事实卡缓存按 `public` / `authenticated` 物理分区。
- **受限内容外发门禁**：当需要登录获取的正文拟发往外部云端模型时，默认以 `consent_required` 阻断（`0` 次模型请求），待宿主显式授权或切换至本机回环模型（如 Ollama）后放行。

### 扩展架构：宿主适配器 vs 站点解析器

UniWatch 的扩展能力沿两条正交轴设计，互不耦合：

- **宿主应用适配器（Host Adapter）**：负责将 `@uni-watch/core` 接入具体的桌面端或阅读器。[`@uni-watch/dela-adapter`](packages/dela-adapter) 为面向 [Dela](https://github.com/Chang-Yo/Dela) 的仓内干净室 Apache-2.0 参考实现，通用 Electron 沙箱渲染器则已收口至 `@uni-watch/core/electron`；生产环境按 [Dela 接入指南](docs/DELA_INTEGRATION.md) 直接依赖 `@uni-watch/core` 接入，**适配器本身不负责网页结构解析**。
- **站点专用解析器（`SiteParserPlugin`）**：针对结构稳定的特定高校栏目（例如内置示例 [`sjtuJwcParser`](packages/core/src/parse/examples/sjtu-jwc.ts)），按域名与路径段注册无状态纯函数解析器，仅消费框架抓回的页面内容并返回统一结构（`@uni-watch/dela-adapter` 默认自动注册该示例）。

## 实机运行效果

以下截图均在真实公网高校站点与 DeepSeek 模型（`deepseek-flash`）下实机采集，展示框架在**多站点宿主桌面集成**与**独立 CLI** 两种形态下的完整闭环输出。

### 1. 宿主应用实机集成（Dela v3 桌面端 · 上海交通大学多站点实测）

> 注：本仓库定位为无头信息追踪框架，不包含内置桌面 GUI；下图为在隔离测试目录通过 [`@uni-watch/dela-adapter`](packages/dela-adapter) 将框架接入 [Dela](https://github.com/Chang-Yo/Dela) v3「通知 → 官网追踪」面板后，使用内置通用解析器同时订阅上海交通大学多个学院与校级站点的实机运行效果（实测站点：`me.sjtu.edu.cn`、`life.sjtu.edu.cn`、`www.sjtu.edu.cn/tg/index.html`、`law.sjtu.edu.cn`）。

**多学院并发追踪看板**（展示各站点同步状态、7 天简报概览、已确认条数与外链微信文章受限提示）：

<div align="center">
  <img src="assets/screenshots/dela-v3-live-demo.png" alt="UniWatch 在 Dela v3 桌面端追踪上海交通大学多学院官网的实机看板截图" width="900">
</div>

**单站展开完整 Markdown 摘要与官方原文溯源**（以 `life.sjtu.edu.cn` 为例，包含摘要要点、官方原文链接、未覆盖范围提示及偏好修改入口）：

<div align="center">
  <img src="assets/screenshots/dela-v3-digest-detail.png" alt="UniWatch 在 Dela v3 桌面端展开上海交通大学生命科学技术学院完整摘要的截图" width="900">
</div>

### 2. 独立 CLI 实机运行（`@uni-watch/cli`）

直接运行 `uniwatch add` / `status` / `show` 完成 `https://www.sjtu.edu.cn/tg/index.html` 的公网抓取、三日发布时间核实与可追溯 Markdown 摘要输出（包含官方原文与 12 个附件直链）：

<div align="center">
  <img src="assets/screenshots/cli-live-demo.png" alt="UniWatch CLI 实机运行截图" width="900">
</div>

## 技术栈

![TypeScript](https://img.shields.io/badge/TypeScript-v6-3178C6?style=for-the-badge&logo=typescript&logoColor=white&labelColor=1F2328)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933?style=for-the-badge&logo=nodedotjs&logoColor=white&labelColor=1F2328)
![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?style=for-the-badge&logo=sqlite&logoColor=white&labelColor=1F2328)
![Cheerio](https://img.shields.io/badge/Cheerio-v1.2-E88C1F?style=for-the-badge&logoColor=white&labelColor=1F2328)
![Vitest](https://img.shields.io/badge/Vitest-v5-6E9F18?style=for-the-badge&logo=vitest&logoColor=white&labelColor=1F2328)
![pnpm](https://img.shields.io/badge/pnpm-v10-F69220?style=for-the-badge&logo=pnpm&logoColor=white&labelColor=1F2328)
![License](https://img.shields.io/badge/License-Apache--2.0-2563EB?style=for-the-badge&labelColor=1F2328)

## 仓库结构

```text
.
├── packages/
│   ├── core/            # @uni-watch/core — 采集、解析、SQLite 状态机、摘要与 createTrackerEngine
│   ├── cli/             # @uni-watch/cli  — 命令行宿主 (uniwatch add / status / refresh / retry / show)
│   └── dela-adapter/    # @uni-watch/dela-adapter — 面向 Dela v3 的干净室 Apache-2.0 薄适配包
├── scripts/replay/      # 离线录制、可控 HTTP 回放服务与盲测评分工具
├── fixtures/dev-replay/ # 合成对抗语料与本地开发集清单
├── assets/              # 项目徽标与演示截图资源
├── docs/                # 产品设计、架构边界、隐私与开发文档
└── .github/workflows/   # Windows / Ubuntu × Node 22 / 24 持续集成
```

| 包 / 模块 | 职责说明 |
| :--- | :--- |
| [`packages/core`](packages/core) | 核心 SDK（`@uni-watch/core`，含 `@uni-watch/core/electron` 子路径，`better-sqlite3` 为 `peerDependencies`），对外暴露 `createTrackerEngine`、解析插件契约与底层原语。 |
| [`packages/cli`](packages/cli) | 命令行宿主（`uniwatch`），支持前后台扫描、真实模型调用、本机回放演示与结构化输出。 |
| [`packages/dela-adapter`](packages/dela-adapter) | 对接 Dela v3 的仓内私有参考适配层（模型路由、白名单校园会话与通知转换）。 |
| [`scripts/replay`](scripts/replay) | 离线录制、慢响应/超时/更新版本注入与留出集评分流程。 |

## 快速开始

### 1. 安装与验证

推荐使用 [`.node-version`](.node-version) 指定的 **Node.js 22.12+（或 24）** 与 **`pnpm 10.33.0`**：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm test:cli
```

| 命令 | 用途 |
| :--- | :--- |
| `pnpm build` | 编译 `@uni-watch/core`、`@uni-watch/cli`、`@uni-watch/dela-adapter` 与回放工具 |
| `pnpm test` | 依次运行 `pnpm test:unit` 与 `pnpm test:integration` |
| `pnpm test:unit` | 运行 Vitest `unit` 单元测试与离线夹具检查（无需绑定回环端口） |
| `pnpm test:integration` | 运行 Dela 适配集成测试、本地 HTTP 回放与已构建 CLI 进程（含 `serve --stdio`）测试 |
| `pnpm verify:dev-set` | 严格核验本地 8 站开发集的栏目清单、三日真值、HTTP 状态与原始字节 |

### 2. CLI 体验（真实模型或离线回放）

若需接入真实大模型（OpenAI 兼容接口、DeepSeek、通义千问、硅基流动、OpenRouter、Google Gemini 或本地 Ollama），先复制 [`.env.example`](.env.example) 为 `.env` 并填写配置：

```sh
node packages/cli/dist/index.js add https://news.example.edu.cn/ --pref "重点关注奖学金与选课通知" --foreground --live-model
node packages/cli/dist/index.js show <subscription-id>
# 长驻 JSON-RPC 2.0 按行 JSON 桥接模式（支持非 Node 宿主集成）：
node packages/cli/dist/index.js serve --stdio --poll --db .local/uniwatch.sqlite
```

无需外部网络与 API Key，也可用仓库内置合成对抗站点在两个终端完整体验首扫、429 零重抓重试与截止日变更检测：

```powershell
# 终端 1：启动离线回放服务
pnpm replay fixtures/dev-replay/synthetic/manifest.json --port 4100
```

```powershell
# 终端 2：订阅、查状态、零重抓重试、查看摘要
$cli = 'packages/cli/dist/index.js'
$db = '.local/uniwatch-demo.sqlite'
$job = node $cli add 'https://campus.example/cs/' --db $db --replay 'http://127.0.0.1:4100' --timezone 'Asia/Shanghai' --anchor '2026-11-22T06:30:00Z' --mock-429 | ConvertFrom-Json
node $cli status $job.subscriptionId --db $db
node $cli retry $job.subscriptionId --db $db
node $cli show $job.subscriptionId --db $db --json
```

### 3. SDK 用法（`@uni-watch/core`）

```ts
import {
  createOpenAiCompatibleModel,
  createTrackerEngine,
  sjtuJwcParser,
} from '@uni-watch/core';

const engine = createTrackerEngine({
  dbPath: '.local/uniwatch.sqlite',
  model: createOpenAiCompatibleModel({
    apiKey: process.env.UNIWATCH_LLM_API_KEY ?? 'local',
    baseUrl: 'http://127.0.0.1:11434/v1', // 本机回环端点自动识别为非外部云端
    model: 'qwen2.5:7b',
  }),
});

// 可选：启用内置周期轮询（默认关闭、默认 30 分钟、最小 5 分钟、最大退避 6 小时）与 Electron 电源绑定：
// engine.configurePolling({ enabled: true });
// bindElectronPowerMonitor(powerMonitor, engine);

// 可选：为特定稳定站点注册纯函数专用解析器（默认使用内置通用解析器）
engine.registerSiteParser(sjtuJwcParser);

engine.on('digest.updated', async ({ subscriptionId }) => {
  const digest = await engine.getActiveDigest(subscriptionId);
  console.log(digest?.fullMarkdown);
});

await engine.start();
await engine.subscribe({
  entryUrl: 'https://news.example.edu.cn/',
  preference: '重点关注奖学金与本科生选课通知',
});
```

### 4. Dela 桌面端适配（`@uni-watch/dela-adapter` 与 [Dela 接入指南](docs/DELA_INTEGRATION.md)）

仓内私有包 `@uni-watch/dela-adapter` 演示了如何通过纯结构化 TypeScript 契约对接 Dela v3；生产环境下推荐 Dela 直接依赖 `@uni-watch/core`（含 `@uni-watch/core/electron`），详见 [Dela 接入指南](docs/DELA_INTEGRATION.md)：

```ts
import { createDelaWebsiteAdapter } from '@uni-watch/dela-adapter';

const adapter = createDelaWebsiteAdapter({
  dbPath: 'dela-websites.sqlite',
  defaultProvider,
  defaultModelId: 'deepseek-chat',
  router: delaLlmRouter,
  campusAuth: {
    allowedDomains: ['my.sjtu.edu.cn', 'i.sjtu.edu.cn', 'oc.sjtu.edu.cn'],
    request: campusRequestWithSession,
  },
  electronRenderer: isolatedElectronRendererDeps,
  onBoardChanged: (subscriptionId) => refreshWebsiteCard(subscriptionId),
  onAuthRequired: ({ subscriptionId }) => promptCampusRelogin(subscriptionId),
  onConsentRequired: ({ subscriptionId }) => promptCloudLlmConsent(subscriptionId),
});
```

## 当前状态与能力边界

- **当前验证覆盖**：仓库内置 35 个 Vitest 单元测试文件（275 项用例）、1 个 Vitest 集成测试文件、11 条夹具测试、3 条回放集成测试、3 条 CLI 进程测试与 8 站本地开发集核验；在完成解析器模块化拆分后，最新一轮 16 站零重叠在线独立首盲验证（`r16`，覆盖 16 所全新高校与 7 套模板族）正式通过（`passed = true`，静态召回 99.00%、动态召回 100.00%、误收 0.00%）。
- **边界说明**：UniWatch 不做验证码破解、反爬绕过或中心化爬虫托管；遇到需验证码下载的附件（如部分教务处附件）或不支持的复杂页面时，统一保留官方原文与附件入口链接。更多说明见 [功能边界与非目标](docs/WHAT_WE_NOT_DO.md)。

## 文档

| 文档 | 内容 | 读者 |
| :--- | :--- | :--- |
| [架构设计](docs/ARCHITECTURE.md) | 五层解耦架构图、模块职责与安全/隔离边界 | 集成者、贡献者 |
| [Dela 接入指南](docs/DELA_INTEGRATION.md) | Dela v3 依赖包接入配置、ASAR 兼容与安装版验收清单 | Dela 集成者 |
| [开发文档](docs/DEVELOPMENT.md) | 目录组织、工具链、验证命令与离线回放说明 | 贡献者（先读） |
| [产品目标设计](docs/PRODUCT_DESIGN.md) | 订阅单位、三层摘要模板与核心行为基线 | 贡献者、产品设计 |
| [隐私说明](docs/PRIVACY.md) | 本地存储、联网去向、缓存分区与云模型同意门禁 | 使用者、集成者 |
| [功能边界](docs/WHAT_WE_NOT_DO.md) | 明确不做与需要通过插件扩展的事项 | 使用者、贡献者 |
| [安全策略](SECURITY.md) | 漏洞报告流程与已实现的 SSRF / 会话 / 渲染隔离 | 使用者、安全审计 |
| [更新日志](CHANGELOG.md) | 按版本分节的变更记录 | 使用者、贡献者 |
| [贡献指南](CONTRIBUTING.md) | 两条扩展轴说明、干净室规范与 PR 提交要求 | 贡献者 |
| [依赖选型记录](docs/m0-selection.md) | 核心依赖与 GitHub Actions 选型依据 | 贡献者 |
| [回放语料说明](fixtures/dev-replay/README.md) | 合成站点、匿名录制计划与真值格式 | 贡献者 |

## 许可

本仓库全部源码遵循干净室独立实现原则，采用 [Apache-2.0](LICENSE) 许可证发布。
