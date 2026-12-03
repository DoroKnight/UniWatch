import { randomUUID } from 'node:crypto';
import type { PageRenderer } from './parse/page-renderer.ts';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_SETTLE_DELAY_MS = 250;

export interface ElectronSessionLike {
  clearStorageData(): Promise<void>;
}

export interface ElectronWebContentsLike {
  executeJavaScript(code: string): Promise<unknown>;
}

export interface ElectronWindowLike {
  readonly webContents: ElectronWebContentsLike;
  loadURL(url: string): Promise<void>;
  destroy(): void;
}

export interface ElectronRendererDeps {
  createEphemeralSession(partition: string): Promise<ElectronSessionLike>;
  createWindow(options: {
    readonly show: false;
    readonly webPreferences: {
      readonly sandbox: true;
      readonly contextIsolation: true;
      readonly nodeIntegration: false;
      readonly javascript: true;
      readonly session: ElectronSessionLike;
    };
  }): Promise<ElectronWindowLike>;
  readonly settleDelayMs?: number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export interface ElectronPowerMonitorLike {
  on(event: 'suspend' | 'resume', listener: () => void): unknown;
  off?(event: 'suspend' | 'resume', listener: () => void): unknown;
  removeListener?(event: 'suspend' | 'resume', listener: () => void): unknown;
}

/** Binds Electron powerMonitor suspend/resume events to TrackerEngine polling hooks and returns a cleanup callback. */
export function bindElectronPowerMonitor(
  powerMonitor: ElectronPowerMonitorLike,
  engine: { notifyPowerSuspend(): void; notifyPowerResume(): void },
): () => void {
  const onSuspend = () => engine.notifyPowerSuspend();
  const onResume = () => engine.notifyPowerResume();
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('resume', onResume);
  let unbound = false;
  return () => {
    if (unbound) return;
    unbound = true;
    const detach = powerMonitor.off ?? powerMonitor.removeListener;
    if (detach) {
      detach.call(powerMonitor, 'suspend', onSuspend);
      detach.call(powerMonitor, 'resume', onResume);
    }
  };
}

/**
 * Isolated Electron BrowserWindow renderer: always allocates a fresh non-persistent
 * `uniwatch-render-<uuid>` partition (never reuses persistent host auth partitions),
 * enforces sandbox/contextIsolation/nodeIntegration=false, and destroys the window
 * plus ephemeral storage unconditionally.
 */
export function createElectronPageRenderer(deps: ElectronRendererDeps): PageRenderer {
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
  const defaultTimeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const settleDelayMs = deps.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;

  return {
    async render({ url, signal }): Promise<string> {
      signal.throwIfAborted();
      const partition = `uniwatch-render-${randomUUID()}`;
      const effectiveTimeoutMs = defaultTimeoutMs;
      let session: ElectronSessionLike | undefined;
      let win: ElectronWindowLike | undefined;
      let finalized = false;

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort(signal.reason);
      signal.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => {
        controller.abort(new DOMException(`Render timed out after ${effectiveTimeoutMs}ms`, 'TimeoutError'));
      }, effectiveTimeoutMs);

      const abortPromise = new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(controller.signal.reason ?? new Error('Render aborted'));
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
      });

      try {
        const sessionPromise = deps.createEphemeralSession(partition).then((createdSession) => {
          if (finalized) {
            void createdSession.clearStorageData().catch(() => {});
          } else {
            session = createdSession;
          }
          return createdSession;
        });
        sessionPromise.catch(() => {});
        await Promise.race([sessionPromise, abortPromise]);
        controller.signal.throwIfAborted();

        const winPromise = deps.createWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            javascript: true,
            session: session!,
          },
        }).then((createdWindow) => {
          if (finalized) {
            try {
              createdWindow.destroy();
            } catch {
              // Ignore window destruction errors on late teardown.
            }
          } else {
            win = createdWindow;
          }
          return createdWindow;
        });
        winPromise.catch(() => {});
        await Promise.race([winPromise, abortPromise]);
        controller.signal.throwIfAborted();

        await Promise.race([win!.loadURL(url), abortPromise]);
        if (settleDelayMs > 0) {
          await Promise.race([
            new Promise<void>((resolve) => setTimeout(resolve, settleDelayMs)),
            abortPromise,
          ]);
        }
        controller.signal.throwIfAborted();

        const rawHtml = await Promise.race([
          win!.webContents.executeJavaScript('document.documentElement.outerHTML'),
          abortPromise,
        ]);
        if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
          throw new Error('Rendered page did not return HTML content.');
        }
        if (Buffer.byteLength(rawHtml, 'utf8') > maxBytes) {
          throw new Error(`Rendered HTML exceeded ${maxBytes} byte limit.`);
        }
        return rawHtml;
      } finally {
        finalized = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onExternalAbort);
        try {
          win?.destroy();
        } catch {
          // Ignore window destruction errors during cleanup.
        } finally {
          if (session) {
            await session.clearStorageData().catch(() => {});
          }
        }
      }
    },
  };
}
