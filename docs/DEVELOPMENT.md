# UniWatch 开发文档

产品契约见[产品目标设计](PRODUCT_DESIGN.md)，功能边界见[功能边界](WHAT_WE_NOT_DO.md)，代码和样本贡献流程见[贡献指南](../CONTRIBUTING.md)。

## 仓库组织

| 路径 | 职责 |
| --- | --- |
| [`packages/core/`](../packages/core) | TypeScript SDK。包含 `scope`、`acquire`、`parse`、`storage`、`digest` 与 `createTrackerEngine` 门面，对外入口为 `@uni-watch/core`。 |
| [`packages/cli/`](../packages/cli) | SDK 的命令行宿主，提供 `uniwatch` 单次命令、`serve --stdio` JSON-RPC 2.0 桥接及本机回放接入。 |
| [`packages/dela-adapter/`](../packages/dela-adapter) | 面向 Dela v3 的干净室 Apache-2.0 薄适配包（`@uni-watch/dela-adapter`），零 Electron/GPL 硬依赖。 |
| [`scripts/replay/`](../scripts/replay) | 开发工具。包括录制、可控 HTTP 回放、进程内回放和封存评分。 |
| [`fixtures/dev-replay/`](../fixtures/dev-replay) | 回放数据。`synthetic/` 可从 Git 检出，`sites/` 保存开发集清单和本地响应。 |
| [`docs/`](.) | [架构设计](ARCHITECTURE.md)、[产品目标设计](PRODUCT_DESIGN.md)、[隐私说明](PRIVACY.md)、[功能边界](WHAT_WE_NOT_DO.md)、开发指南以及[依赖选型记录](m0-selection.md)。 |
| [`.github/`](../.github) | Issue 和 PR 模板，以及 Windows / Ubuntu × Node 22/24 与 macOS × Node 24 的持续集成。 |

新增采集与解析行为时，从现有 SDK 接口和 SDK 测试进入。CLI 通过 `@uni-watch/core` 调用其公开接口。回放工具只在开发与验收时运行，生产 SDK 可注入自己的抓取、模型和渲染实现。

## 工具链与验证

本地开发使用 [`.node-version`](../.node-version) 指定的 Node.js 基线（22.12+ 或 24）和 `pnpm 10.33.0`。依赖按根目录的锁文件安装。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm test:cli
```

如需在本地用 CLI 接入真实云端或本地模型测试，可复制 [`.env.example`](../.env.example) 为 `.env` 并填入对应模型配置（`.env` 已被 Git 忽略）。

| 命令 | 检查范围 |
| --- | --- |
| `pnpm build` | 编译 SDK、CLI 与适配包，检查回放工具的类型。 |
| `pnpm test` | 依次运行 `test:unit` 与 `test:integration`（全部单元测试、夹具、回环 HTTP 与 CLI 集成检查）。 |
| `pnpm test:unit` | 运行 Vitest `unit` 项目与 `test:fixtures`（纯内存、零回环端口，适合受限沙箱环境）。 |
| `pnpm test:integration` | 运行 Vitest `integration` 项目、本地 HTTP 回放与独立进程 CLI 集成测试（需绑定 `127.0.0.1` 端口）。 |
| `pnpm test:cli` | 使用已经构建的 CLI 和本机 HTTP 合成回放，核验后台扫描、重试与刷新。 |
| `pnpm verify:dev-set` | 严格核验本地真实开发集的站点数量、三日真值、HTTP 状态和正文原始字节。 |

在干净检出中，Vitest 会把需要真实网页正文的用例标为跳过。准备完整开发集以后，用 `pnpm test` 和 `pnpm verify:dev-set` 共同覆盖真实样本的解析行为及录制完整性。回放和 CLI 集成测试需要绑定本机回环端口。

GitHub Actions 在 Windows 与 Ubuntu（Node 22/24）以及 macOS（Node 24）上验证构建与分层测试，并检查 SDK 包入口、适配器导出与 CLI 帮助。[CI 工作流](../.github/workflows/ci.yml)

## 回放资料与盲测

- 合成回放的启动方式、录制计划格式和真值字段见[回放说明](../fixtures/dev-replay/README.md)。
- 开发集原始网页放在各站本地 `bodies/`。在已取得录制件使用授权的环境运行开发集核验。
- 独立留出集的 `captures/`、`truth/`、预测和评分在本地 `work-notes/m3-holdout/`。先冻结引擎并封存录制，再运行 `pnpm holdout predict` 和 `pnpm holdout score`。
