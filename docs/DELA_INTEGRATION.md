# Dela v3 依赖包接入指南（方案 A）

本文档说明如何按照**方案 A**将 `@uni-watch/core` 作为独立 npm 依赖包接入 [Chang-Yo/Dela](https://github.com/Chang-Yo/Dela)（`dev` 分支，v3.1.2+），并在 Dela 安装包（`app.asar`）环境下完成验证。

## 1. 架构边界

- **UniWatch 侧（Apache-2.0，npm 发布）**：仅发布通用无头包 `@uni-watch/core`（含子路径 `@uni-watch/core/electron`），零 Electron/GPL 硬依赖。`better-sqlite3` 声明为 `peerDependencies: { "better-sqlite3": "^13.0.0" }`，直接复用 Dela 现有锁定的单一原生二进制（`13.0.3`）。
- **Dela 侧（GPL-3.0-or-later，仓内薄胶水）**：在 Dela 仓内模块（例如 `src/sjtu/website-tracker/`）用约 200–350 行胶水代码连接 `defineModule`、`registerNoticeSource`、`hostPorts().paths.userData()`、`campusRequest` 与 `completeWithProvider`。仓库内的 [`@uni-watch/dela-adapter`](../packages/dela-adapter) 保留作为干净室接口参考，不作为 npm 依赖引入。

## 2. Dela 侧配置清单

### 2.1 `package.json`

在 `dependencies` 中加入 `@uni-watch/core`（Dela 开启了 `save-exact=true`）：

```json
{
  "dependencies": {
    "@uni-watch/core": "0.3.1"
  }
}
```

### 2.2 `pnpm-workspace.yaml`

Dela 使用 pnpm 12 并启用了包冷却期校验，需将已发布的版本加入 `minimumReleaseAgeExclude`：

```yaml
minimumReleaseAgeExclude:
  - '@uni-watch/core@0.3.1'
```

### 2.3 `vite.main.config.ts`

主进程构建将输出 `out/main/index.cjs`，需把 `@uni-watch/core`（含 `./electron` 子路径）与 `cheerio` 保留为 `external`，避免 Vite 把原生依赖或 Worker 路径打坏：

```ts
rolldownOptions: {
  external: [
    'electron',
    'electron-updater',
    /^@earendil-works\//,
    /^@uni-watch\//,
    'cheerio',
    'better-sqlite3',
    // ...原有 external
  ],
}
```

> 说明：`@uni-watch/core` 的 `exports` 同时提供了 `"types"` 与 `"default"`，Node 24（Electron 44+）的 `out/main/index.cjs` 可直接通过 `require('@uni-watch/core')`、`require('@uni-watch/core/electron')` 或动态 `import()` 加载。

### 2.4 `electron-builder.yml` 与 `parseWorkerMode`

- **原生二进制零重复**：`@uni-watch/core` 通过 `peerDependencies` 复用 Dela 顶层的 `node_modules/better-sqlite3`，无需新增任何 prebuild 过滤或 `npmRebuild`。
- **SQLite 数据库隔离**：建议独立存储于 `join(hostPorts().paths.userData(), 'uniwatch.sqlite')`，不侵入 Dela 主库迁移版本。
- **ASAR Worker 线程兼容**：打包进 `app.asar` 时，Node `worker_threads` 在 asar 内加载外部模块容易出现路径或子依赖解析问题。接入初期建议显式设置 `parseWorkerMode: 'inline'`：

```ts
import { app, BrowserWindow, powerMonitor, session } from 'electron';
import { join } from 'node:path';
import { createTrackerEngine } from '@uni-watch/core';
import { bindElectronPowerMonitor, createElectronPageRenderer } from '@uni-watch/core/electron';

const pageRenderer = createElectronPageRenderer({
  createEphemeralSession: async (partition) => session.fromPartition(partition),
  createWindow: async (options) => new BrowserWindow(options),
});

const engine = createTrackerEngine({
  dbPath: join(app.getPath('userData'), 'uniwatch.sqlite'),
  model,
  pageRenderer,
  parseWorkerMode: 'inline',
  network: { allowFakeIpProxy: true },
  // 可选开启内置周期轮询（默认关闭、默认 30 分钟、最小 5 分钟、最大退避 6 小时）：
  // polling: { enabled: true },
});

const unbindPowerMonitor = bindElectronPowerMonitor(powerMonitor, engine);
// 建议同时订阅 scan.completed，保证无实质变更或部分成功刷新后卡片状态从 scanning 复位：
// engine.on('scan.completed', () => void broadcastList());
// app.on('before-quit', async () => { unbindPowerMonitor(); await engine.pauseAndShutdown(); });
```

若后续希望在安装版中启用后台解析线程池，需在 `electron-builder.yml` 的 `asarUnpack` 中解包 `@uni-watch/core` 与 `cheerio` 后再实测切换为 `'worker'`。

## 3. 阶段 2 安装版验收清单（Windows x64 & macOS arm64）

在 Dela `dev` 分支完成接线后，按以下顺序执行安装态验证（`pnpm package:dir`）：

1. **构建与依赖树检查**：
   - `pnpm install` 无未满足的 `peerDependencies` 警告，锁文件中仅存在一份 `better-sqlite3`（`13.0.3`）。
   - `pnpm typecheck && pnpm build && pnpm test` 全通过。
2. **安装包目录验证（`pnpm package:dir`）**：
   - 启动打包产物，确认独立 SQLite WAL 数据库创建成功，无 `better-sqlite3` ABI 报错。
   - 验证 `parseWorkerMode: 'inline'` 在 `app.asar` 下抓取与解析正常。
   - 验证 `createElectronPageRenderer` 无头沙箱窗口（`uniwatch-render-<uuid>` 临时分区）可完成 CSR 页面渲染并正常销毁清理。
   - 验证受限源 `D4` 云端模型知情同意拦截、授权后 `retryDigestGeneration` 零重抓补生成、`auth_required` 提醒与退出 `pauseAndShutdown()` 优雅收口。
   - 在 **Windows x64** 与 **macOS arm64**（可由 Dela 维护者协助运行）均完成上述 `package:dir` 冒烟。
