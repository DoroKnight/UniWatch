# 更新日志（Changelog）

本文件记录 **UniWatch** 的重要版本变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.4.0] - 2026-12-05

### 新增

- **`@uni-watch/core`**：
  - 新增微信公众号文章（`mp.weixin.qq.com/s...`）正文采集与解析支持：针对 `mp.weixin.qq.com/s` 详情页在未显式指定更小上限时放宽至 6 MiB（其余站内与外域页面维持 2 MiB 默认上限），线性 $O(N)$ 预剥离 `<style>` 与 `<script>` 块并抽取 `#js_content` 正文（仅移除根容器 `visibility: hidden` 样式，保留内部隐藏子节点、二维码及互动区过滤）、脚本 `create_time`/`ct` 发布时间，以及跳转与 HTTP 200 内联风控页检测（导出 `isVerificationPage`、`isWeChatArticleUrl`、`isWeChatVerificationHtml`）。
  - 新增严格防泄露微信授权阅读会话模块（`createWeChatAuthSessionResolver`、`composeAuthSessionResolvers`、`isAllowedWeChatAuthTarget`、`sanitizeWeChatArticleUrl`、`WECHAT_TRACKING_QUERY_PARAMS`）：仅放行 `https://mp.weixin.qq.com/s` 只读文章端点、自动剥离 `pass_ticket`/`uin`/`key`/`chksm`/`poc_token`/`scene` 等会话追踪参数与请求/响应凭据头、强制单并发限流与滑动窗口配额，并纳入 `authenticated` 缓存分区与 D4 外部云端模型 `consent_required` 外发门禁。
- **`@uni-watch/core/electron`**：
  - 新增 `createElectronWeChatAuthBridge`，强制校验隔离分区前缀（`persist:uniwatch-wx-*` 或 `uniwatch-wx-*`），仅允许 `GET` 与 `redirect: 'manual'`，剥离响应 `Set-Cookie`，并支持 `revoke()` 一键清空隔离存储并立即阻断后续请求。
- **压测与多校盲测**：
  - 新增 `wechat-stress.test.ts`（10 站点并发 80 篇 3.85 MiB 微信文章压测）与 `wechat-auth.test.ts` 安全隔离测试，并新增多校微信盲测工具链 `scripts/replay/src/wechat-blind.ts`（`pnpm wechat:blind`），在 10 个真实高校站点、49 篇真实微信文章上验证正文/标题/日期/风控召回率均达 100% 且零泄露。

## [0.3.1] - 2026-12-03

### 修复与优化

- **`@uni-watch/core`**：
  - 修复 `packages/core/src/parse/list/types.ts` 中 `_elementProbe` 在干净 pnpm 商店结构下触发 TypeScript `TS2883`（声明文件引用私有 `.pnpm/domhandler` 路径）导致 GitHub Actions 构建与发版失败的问题，改为零运行时的纯类型别名推导 `DomElement`。
- **`@uni-watch/dela-adapter`**：
  - 对齐 Dela v3.2 生产宿主需求：透传 `parseWorkerMode`、支持动态 `resolveModel` 切换与零大模型确定性回退、`onScanStarted` 回调，并导出 `bindElectronPowerMonitor` 与轮询策略类型。

## [0.3.0] - 2026-12-03

### 新增

- **`@uni-watch/core`**：
  - 新增内置周期轮询调度器（`createPollingScheduler`），默认关闭、默认间隔 30 分钟、硬性最小下限 5 分钟、最大退避上限 6 小时并采用 Bounded Full Jitter 指数退避；支持 `maxConcurrentPolls` 并发门控、`auth_required` 与 `consent_required` 受阻自动暂停与恢复，以及系统休眠唤醒后的追赶重扫。
  - `TrackerEngine` 新增 `scan.completed`、`polling.paused`、`polling.resumed` 事件及 `getPollingStatus`、`configurePolling`、`pausePolling`、`resumePolling`、`notifyPowerSuspend`、`notifyPowerResume` 方法。
  - `@uni-watch/core/electron` 新增 `bindElectronPowerMonitor`，幂等绑定并在退出时解绑 Electron `powerMonitor` 的 `suspend` / `resume` 事件，并在引擎关闭后静默忽略迟到电源事件。
- **`@uni-watch/dela-adapter`**：
  - 透传 `polling` 轮询策略，自动绑定并在 `onAppBeforeQuit` 时解绑可选 `powerMonitor`，并暴露 `onScanCompleted`、`onPollingPaused`、`onPollingResumed` 回调与轮询/电源控制方法。
- **`@uni-watch/cli`**：
  - 新增 `uniwatch serve --stdio` JSON-RPC 2.0 按行 JSON 桥接模式（支持 `--poll`、`--poll-interval-ms`、`--no-auto-refresh`、`--replay`、`--mock-429`、`--live-model`），实时推送 `event/ready` 与 `event/*` 生命周期事件，便于桌面端与跨语言宿主集成。

### 重构与修复

- **`@uni-watch/core`**：
  - 将 `list-parser.ts` 拆分为 7 个职责清晰的子模块（`list/feed-parser`、`list/channel-discovery`、`list/dom-pruner`、`list/list-date`、`list/record-miner`、`list/section-balancer`、`list/types`），主入口精简至 89 行编排层，并补充子模块单元测试。
  - 修复详情页 `h3` 署名行与日期前缀署名提取及留出集摘要标题追踪校验；完成 `r16` 零重叠在线独立首盲验证（16 所全新高校、0 重叠，`passed = true`，静态召回 99.00%、动态召回 100.00%、误收 0.00%）。
- **`@uni-watch/cli`**：
  - 抽离独立模型选择模块 `model.ts` 与多站回放抓取器 `createServeReplayFetcher`，保持既有单次 CLI 命令完全兼容。

## [0.2.2] - 2026-12-03

### 修复

- **`@uni-watch/core`**：
  - `decodeHtmlEntities` 对十进制和十六进制数字字符实体补充 `0..0x10ffff` 码点范围校验，避免畸形网页实体触发 `RangeError`。
  - `createElectronPageRenderer`（`@uni-watch/core/electron`）修复超时或外部中止先于 `createEphemeralSession` / `createWindow` 完成时的资源泄漏，延迟兑现的会话与窗口会自动清理销毁。
  - `generateAndPublishDigest` 在大模型推理与事实卡抽取期间新增 `generation_attempts` 租约定时续期心跳（导出 `generationLeaseHeartbeatMs` 及 `leaseHeartbeatMs` 选项），防止超过 30 秒的长耗时生成任务被误判为中断。
  - 新增同步 `beginRefresh` 事务入口并重整 `TrackerEngine.requestRefresh` 与 `start()` 的 `reopen_catchup` 流程，消除 `scanRunId` 竞态并确保启动补查一致触发 `scan.started` 事件。
  - 修复 `retryTrackerDigest` 在使用 `updateTrackerPreference(..., { applyToCached: true })` 重生成已发布摘要时未更新 `preferenceVersionId` 的问题。

### 变更

- **`@uni-watch/cli`**：
  - 无 API 密钥且非 `--replay` 模式下默认回退至 `createDeterministicDigestModel` 零大模型确定性输出，并补齐 `list`、`remove <subscription-id>` 与 `consent <subscription-id> [--revoke]` 命令。
- **测试分层与 CI**：
  - 补全底层解析原语（`parsing-primitives.test.ts`）、Electron 渲染器、模型工厂、生命周期引擎、CLI 与适配器测试覆盖。
  - 基于 Vitest `projects` 将纯内存单元测试（`pnpm test:unit`）与需要绑定 `127.0.0.1` 的回环集成测试（`pnpm test:integration`）分层，并在 CI 矩阵加入 `macos-14`（Node 24）。

## [0.2.1] - 2026-11-30

### 新增

- **`@uni-watch/core`**：
  - `readActiveDigest` 返回结果新增透传已持久化的结构化渲染数据 `renderData`（含 `asOfUtc` 衰减计算后的 `renderData`），便于宿主端直接按单条公告渲染卡片、变更明细、附件与归档列表。
  - 从包入口导出 `StoredDigestRenderData`、`StoredDigestRenderMaterial`、`DraftItem` 与 `SummaryGroup` TypeScript 类型。

## [0.2.0] - 2026-11-30

### 新增

- **`@uni-watch/core`**：
  - 新增 `createDeterministicDigestModel` 零大模型回退实现：无需 API Key 即可完成采集、发布日核实、时间窗过滤、变更跟踪与可追溯摘要输出，且不会触发外部云端模型同意门禁。
  - 新增 `createTextCompletionDigestModel` 通用文本补全模型工厂：内置 JSON 围栏剥离、提示词拼装与长文事实卡归一化，降低宿主适配代码量。
  - `TrackerEngineOptions.model` 改为可选并支持函数式动态解析（`() => DigestModel | undefined`），未配置或返回空时自动回退至确定性模型。

## [0.1.0] - 2026-11-27

首个开源预览版本（Public Preview），提供完整的高校官网追踪 SDK、CLI 宿主、Dela v3 干净室适配包及离线录制回放工具链。

### 新增

- **`@uni-watch/core`**：
  - 站点边界推导与 SSRF 防护（DNS 固定 IP、重定向限制、列表外域单跳只读核实）。
  - 受控 HTTP 抓取、主机级并发/间隔限速与 WHATWG 编码嗅探解码（支持 GB2312/GBK/GB18030 与 UTF-8）。
  - 通用公告列表/详情/日期核实解析器，覆盖 Feed、JSON-LD、内嵌 JSON、WebPlus、VSB、JYSD 等常见高校模板家族；支持发布日期与活动/截止日期隔离。
  - `SiteParserPlugin` 纯函数插件注册表与内置 [`sjtuJwcParser`](packages/core/src/parse/examples/sjtu-jwc.ts) 专用解析器示例。
  - SQLite WAL 增量状态机：区分 3 日补查、7 日简报、14 天归档，支持内容实质变更重提、偏好版本冻结、超长正文 Map-Reduce 事实卡缓存与 Worker Pool 隔离。
  - 确定性引用闭环校验、`retryDigestGeneration` 零重抓重试，以及受限来源外发云模型前的知情同意门禁。
  - `createTrackerEngine` 统一生命周期总控门面（非阻塞扫描、启动补查、优雅中止与全表退订），并支持 `parseWorkerMode: 'worker' | 'inline'` 兼容 ASAR 打包宿主。
  - `@uni-watch/core/electron` 子路径导出宿主无关的沙箱临时分区渲染器 `createElectronPageRenderer`；`better-sqlite3` 作为 `peerDependencies` 供宿主复用单一原生二进制，并提供兼容 ESM 与 Node CJS `require` 的 `"default"` 导出。
- **`@uni-watch/cli`**：
  - 独立命令行宿主 `uniwatch`，支持 `add`、`refresh`、`pref`、`status`、`show`、`retry` 命令及本机离线回放模式。
- **`@uni-watch/dela-adapter`**：
  - 面向 Dela v3 的仓内干净室 Apache-2.0 参考适配包，桥接模型路由、白名单校园认证会话与通知中心数据格式。
- **`scripts/replay` & `fixtures/dev-replay`**：
  - 匿名页面录制器、可控故障注入本机 HTTP 回放服务器、8 站开发集核验与盲测评分脚本。
- **开源工程配套**：
  - Windows / Ubuntu × Node 22 / 24 GitHub Actions CI、基于 Tag 的 `@uni-watch/core` npm 发布工作流（`.github/workflows/release.yml`）、Dela 接入指南（`docs/DELA_INTEGRATION.md`）、Apache-2.0 许可证、安全策略、隐私说明与功能边界文档。
