import { randomUUID } from 'node:crypto';
import type { PageRenderer } from '@uni-watch/core';
import type { ElectronRendererDeps, ElectronSessionLike, ElectronWindowLike } from './types.ts';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_SETTLE_DELAY_MS = 250;

/**
 * Isolated Electron BrowserWindow renderer: always uses a fresh non-persistent partition
 * (never `persist:dela-campus`), enforces sandbox/contextIsolation/nodeIntegration=false,
 * and tears down window + ephemeral storage unconditionally.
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
      let settled = false;
      let abortReject: ((reason?: unknown) => void) | undefined;

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort(signal.reason);
      signal.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => {
        controller.abort(new DOMException(`Render timed out after ${effectiveTimeoutMs}ms`, 'TimeoutError'));
      }, effectiveTimeoutMs);

      const abortPromise = new Promise<never>((_resolve, reject) => {
        abortReject = reject;
        const onAbort = () => reject(controller.signal.reason ?? new Error('Render aborted'));
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
      });

      try {
        session = await Promise.race([deps.createEphemeralSession(partition), abortPromise]);
        controller.signal.throwIfAborted();

        win = await Promise.race([
          deps.createWindow({
            show: false,
            webPreferences: {
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              javascript: true,
              session,
            },
          }),
          abortPromise,
        ]);
        controller.signal.throwIfAborted();

        await Promise.race([win.loadURL(url), abortPromise]);
        if (settleDelayMs > 0) {
          await Promise.race([
            new Promise<void>((resolve) => setTimeout(resolve, settleDelayMs)),
            abortPromise,
          ]);
        }
        controller.signal.throwIfAborted();

        const rawHtml = await Promise.race([
          win.webContents.executeJavaScript('document.documentElement.outerHTML'),
          abortPromise,
        ]);
        if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
          throw new Error('Rendered page did not return HTML content.');
        }
        if (Buffer.byteLength(rawHtml, 'utf8') > maxBytes) {
          throw new Error(`Rendered HTML exceeded ${maxBytes} byte limit.`);
        }
        settled = true;
        return rawHtml;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onExternalAbort);
        if (!settled && abortReject) {
          // Ensure no dangling rejection remains unobserved.
        }
        try {
          win?.destroy();
        } finally {
          if (session) {
            await session.clearStorageData().catch(() => {});
          }
        }
      }
    },
  };
}
