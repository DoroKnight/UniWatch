# UniWatch 架构设计

UniWatch 采用**五层解耦、核心零宿主依赖**的 pnpm Monorepo 架构，将高校官网的边界推导、受控采集、通用/专用解析、SQLite 持久化状态机与摘要可信校验全部沉淀在 `@uni-watch/core`，宿主应用（CLI 或桌面端）只注入模型客户端、渲染器与隔离认证会话。

## 整体分层与数据流

```mermaid
flowchart LR
  Host["宿主应用 (@uni-watch/cli / @uni-watch/dela-adapter)"] --> Engine["TrackerEngine (engine.ts / tracker.ts)"]
  Engine --> Scope["1. 边界与规范化 (scope/site-scope.ts)"]
  Engine --> Acquire["2. 受控采集、限速与周期轮询 (acquire/fetcher.ts, scheduler.ts, polling-scheduler.ts)"]
  Acquire --> Parse["3. 解析与日期核实 (parse/list-parser.ts, parse/list/*, detail-parser.ts, worker-pool)"]
  Parse --> Storage["4. SQLite WAL 状态机 (storage/sqlite-store.ts, messages.ts)"]
  Storage --> Digest["5. 摘要生成与闭环校验 (digest/prompt-pack.ts, generate-digest.ts, validator.ts)"]
  Acquire -. "空壳升级" .-> Renderer["宿主隔离 PageRenderer"]
  Acquire -. "白名单域按跳匹配" .-> Auth["宿主 AuthSessionResolver"]
  Digest -. "受限正文外发门禁" .-> Consent["D4 external_llm_consent_at"]
```

## 包与模块职责

| 包 / 模块 | 路径 | 职责说明 |
| :--- | :--- | :--- |
| **`@uni-watch/core`** | `packages/core/src/` | 核心引擎（唯一对外 npm 发布包）。对外入口由 `index.ts`（`createTrackerEngine` 与轮询策略工具）及 `electron.ts`（`@uni-watch/core/electron`：`createElectronPageRenderer` 与 `bindElectronPowerMonitor`）暴露，`better-sqlite3` 作为 `peerDependencies` 由宿主提供，内部按 `scope/`、`acquire/`、`parse/`、`storage/`、`digest/` 分层。 |
| **`@uni-watch/cli`** | `packages/cli/src/` | 命令行宿主（`add` / `list` / `status` / `refresh` / `pref` / `consent` / `retry` / `show` / `remove` / `serve --stdio`），支持前台取消、后台扫描、本地回放及 JSON-RPC 2.0 按行 JSON 长驻桥接。 |
| **`@uni-watch/dela-adapter`** | `packages/dela-adapter/src/` | 仓内私有参考适配层（干净室 Apache-2.0），演示如何以纯 TypeScript 结构契约对接 Dela 用户模型路由、校园会话与通知中心；生产环境按 [Dela 接入指南](DELA_INTEGRATION.md) 由 Dela 直接依赖 `@uni-watch/core` 接入。 |
| **`scripts/replay`** | `scripts/replay/src/` | 网页录制器、本机离线 HTTP 回放服务（支持慢响应/超时/更新版本注入）、开发集核验与跨校留出集评分器（`seal` / `predict` / `score`）。 |

## 安全、隐私与可靠性边界

1. **SSRF 与站内边界（`scope/site-scope.ts`、`acquire/fetcher.ts`）**：
   - 仅允许 HTTP(S)，逐跳解析 DNS 并固定连接 IP，默认拒绝回环与私网地址；手动处理最多 5 跳重定向，常规页面采用 2 MiB 流式上限，针对 `mp.weixin.qq.com/s` 详情文章在未显式指定更小上限时放宽至 6 MiB，并检测跳转及 HTTP 200 内联风控页（`verification_required`）。
   - **D1 外链规则**：列表直指外域（如微信公众号）时，仅允许最多 1 跳只读正文/日期核实，绝不以该外域继续发现新栏目；`detail-parser.ts` 对微信文章先线性剥离 `<style>`/`<script>` 再抽取 `#js_content`、标题及 `create_time`/`ct` 发布时间。
2. **受限来源会话隔离与 D4 知情同意（`acquire/fetcher.ts`、`acquire/wechat-auth.ts`、`digest/generate-digest.ts`）**：
   - `AuthSessionResolver.match(url)` 按白名单逐跳匹配（支持通过 `composeAuthSessionResolvers` 组合校园会话与 `createWeChatAuthSessionResolver`），公开站点与重定向至非授权域的请求不会触及受限会话；HTTP 缓存键与 `fact_card_cache` 均按 `authenticated` / `public` 分区隔离。
   - 微信授权会话通过 `isAllowedWeChatAuthTarget` 仅放行 `https://mp.weixin.qq.com/s...` 只读文章端点，执行 URL 追踪参数剥离（`sanitizeWeChatArticleUrl`）、请求/响应凭据头清洗、单并发间隔限流与窗口配额保护，并通过 `createElectronWeChatAuthBridge` 支持一键 `revoke()` 清空隔离存储。
   - `401`/`403`、SSO/jAccount 登录重定向或 `CampusAuthError` 统一转化为 `auth_required`，失败时保留已发布的 `activeDigestId` 与历史消息。
   - 当包含 `authenticated` 正文并选用外部云端模型（`isExternalCloud !== false`）且 `external_llm_consent_at` 为空时，直接以 `consent_required` 阻断（`0` 次模型请求）；本机回环端点（`isLoopbackBaseUrl`）可直接生成。
3. **隔离页面渲染（`packages/core/src/electron.ts`，子路径 `@uni-watch/core/electron`）**：
   - 每次动态渲染创建全新非持久临时分区 `uniwatch-render-<uuid>`（绝不复用宿主持久化认证分区），强制开启 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，并在超时、取消或完成后强制销毁窗口并清空临时存储。
4. **三层可追溯与原子发布（`digest/validator.ts`、`storage/sqlite-store.ts`）**：
   - 模型只输出材料短 ID（`M1`、`M2`...）与裁定；框架校验引用闭环并由确定性代码渲染统计数字、原文链接与 8–14 天历史归档，单事务提交并切换 `active_digest_id`。
5. **内置周期轮询与安全边界（`acquire/polling-scheduler.ts`、`electron.ts`）**：
   - 默认关闭（`enabled: false`），默认间隔 30 分钟、硬性最小下限 5 分钟、最大退避上限 6 小时（采用 Bounded Full Jitter 指数退避）并受 `maxConcurrentPolls` 并发门控约束。
   - 当扫描遇到 `auth_required` 或 `consent_required` 时自动暂停对应订阅并推送 `polling.paused`，待手动刷新成功或授予外部模型知情同意后自动恢复；支持通过 `bindElectronPowerMonitor` 接入系统休眠中止与唤醒追赶重扫。
