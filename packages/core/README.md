# `@uni-watch/core`

Headless university website tracking, date-verified notice parsing, SQLite WAL state machine, and source-grounded digest SDK for [UniWatch](https://github.com/DoroKnight/UniWatch).

- **License**: Apache-2.0
- **Node.js**: `>=22` (ESM and Node 22.12+/24 `require(esm)` compatible via `"default"` exports)

## Installation

`better-sqlite3` is declared as a peer dependency so host applications (such as Electron desktop apps) keep a single native SQLite addon instance and version.

```sh
pnpm add @uni-watch/core better-sqlite3
```

## Minimal Usage

```ts
import {
  createOpenAiCompatibleModel,
  createTrackerEngine,
} from '@uni-watch/core';

const engine = createTrackerEngine({
  dbPath: './uniwatch.sqlite',
  model: createOpenAiCompatibleModel({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: process.env.OPENAI_API_KEY!,
    model: 'deepseek-chat',
  }),
});

await engine.start();
const job = await engine.subscribe({
  entryUrl: 'https://www.sjtu.edu.cn/tg/index.html',
});
await engine.whenIdle();

const digest = await engine.getActiveDigest(job.subscriptionId);
console.log(digest?.fullMarkdown);

await engine.pauseAndShutdown();
```

## Electron Hosts (`@uni-watch/core/electron` & `parseWorkerMode`)

Use `@uni-watch/core/electron` to plug in an isolated, non-persistent sandboxed `BrowserWindow` renderer without coupling `@uni-watch/core` to Electron binaries:

```ts
import { BrowserWindow, powerMonitor, session } from 'electron';
import { createTrackerEngine } from '@uni-watch/core';
import { bindElectronPowerMonitor, createElectronPageRenderer } from '@uni-watch/core/electron';

const pageRenderer = createElectronPageRenderer({
  createEphemeralSession: async (partition) => session.fromPartition(partition),
  createWindow: async (options) => new BrowserWindow(options),
});

const engine = createTrackerEngine({
  dbPath,
  model,
  pageRenderer,
  // Optional built-in periodic polling (disabled by default; 30m default / 5m min / 6h backoff cap):
  polling: { enabled: true },
  // Recommended inside packaged app.asar unless worker files are unpacked:
  parseWorkerMode: 'inline',
});

const unbindPower = bindElectronPowerMonitor(powerMonitor, engine);
```

## Documentation

- [Project README](https://github.com/DoroKnight/UniWatch#readme)
- [Architecture](https://github.com/DoroKnight/UniWatch/blob/main/docs/ARCHITECTURE.md)
- [Privacy & Security Boundaries](https://github.com/DoroKnight/UniWatch/blob/main/docs/PRIVACY.md)
- [Dela Integration Guide](https://github.com/DoroKnight/UniWatch/blob/main/docs/DELA_INTEGRATION.md)
