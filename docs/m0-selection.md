# M0 GitHub 复用记录

## 工作区与存储

| 候选 | 许可证 | 决定 |
| --- | --- | --- |
| [pnpm](https://github.com/pnpm/pnpm) | MIT | 直接采用 10.33.0。原生 workspace 和单锁文件满足 core 与 CLI 的包边界，本地 store 配置在工作区内。 |
| [TypeScript 6.0.3](https://github.com/microsoft/TypeScript/releases/tag/v6.0.3) | Apache-2.0 | 直接采用。用 NodeNext 构建 ESM 并生成类型声明。 |
| [Vitest 5.1.1](https://github.com/vitest-dev/vitest/releases/tag/v5.1.1) | MIT | 直接采用为开发依赖。Node 环境运行 SQLite 测试，Node 22 的开发下限为 22.12.0。 |
| [better-sqlite3 13.2.0](https://github.com/WiseLibs/better-sqlite3/releases/tag/v13.2.0) | MIT | 直接采用。v13 随包分发 Node-API 预编译模块。早期 Windows 干净安装触发 node-gyp 有[公开记录](https://github.com/WiseLibs/better-sqlite3/issues/1516)，因此 Windows 的 Node 22/24 都需要实际加载原生模块。 |
| [Kysely](https://github.com/kysely-org/kysely) | MIT | 放弃引入。仍维护的 Migrator 功能完整，M0 只需要顺序 SQL 迁移。直接复用 better-sqlite3 原生事务和 SQLite [user_version](https://www.sqlite.org/pragma.html#pragma_user_version)。 |

## 录制与回放

| 候选 | 许可证 | 决定 |
| --- | --- | --- |
| [Node.js](https://github.com/nodejs/node) | 自有代码 MIT，附带第三方许可声明 | 直接复用 `node:http`、`fetch`、标准库流和计时器。回放只需要真实 HTTP、确定性路由与故障注入。 |
| [Mockttp](https://github.com/httptoolkit/mockttp) | Apache-2.0 | 放弃引入。提供真实 HTTP，但代理、TLS 与管理 API 增加当前测试服务的依赖。 |
| [Nock](https://github.com/nock/nock) | MIT | 放弃引入。近期有版本发布，主要提供进程内拦截，独立 CLI 回放需要本机 HTTP 地址。 |
| [warcio.js](https://github.com/webrecorder/warcio.js) | MIT | 借鉴记录原始 URL、响应元数据和正文的做法。当前语料要求直接审阅页面、单独标注真值，以逐页文件配合 JSON 清单。 |
| [Ajv](https://github.com/ajv-validator/ajv) | MIT | 仍在维护，适合公开 JSON Schema 的结构校验。M0 的样本验收主要检查清单与真值的对应关系、站点当地三日窗口和真实 HTTP 回放。继续复用 Node 标准库和已有回放服务，暂不引入 Ajv。 |

## GitHub Actions

直接使用 [checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1)、[setup-node v7.1.0](https://github.com/actions/setup-node/releases/tag/v7.1.0) 与 [pnpm/action-setup v6.1.1](https://github.com/pnpm/action-setup/releases/tag/v6.1.1)。这三项均为 MIT 且有近期版本，复用其检出和工具链安装功能，避免为 Windows 与 Linux 各维护一套安装脚本。Actions 的运行时与核心分发分离。
