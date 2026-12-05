import { expect, test } from 'vitest';
import {
  bindElectronPowerMonitor,
  createElectronPageRenderer,
  createElectronWeChatAuthBridge,
  type ElectronPowerMonitorLike,
} from '@uni-watch/core/electron';

test('createElectronPageRenderer allocates isolated ephemeral partition, enforces sandbox, and cleans up on success', async () => {
  const createdPartitions: string[] = [];
  let cleared = 0;
  let destroyed = 0;
  let capturedWebPrefs: Record<string, unknown> | undefined;

  const renderer = createElectronPageRenderer({
    settleDelayMs: 0,
    async createEphemeralSession(partition) {
      createdPartitions.push(partition);
      return {
        async clearStorageData() {
          cleared += 1;
        },
      };
    },
    async createWindow(options) {
      capturedWebPrefs = options.webPreferences as unknown as Record<string, unknown>;
      return {
        async loadURL() {},
        webContents: {
          async executeJavaScript() {
            return '<html><body><div>动态公告列表</div></body></html>';
          },
        },
        destroy() {
          destroyed += 1;
        },
      };
    },
  });

  const html = await renderer.render({
    url: 'https://news.example.edu.cn/',
    stage: 'discover',
    html: '<html></html>',
    signal: new AbortController().signal,
  });

  expect(html).toContain('动态公告列表');
  expect(createdPartitions[0]).toMatch(/^uniwatch-render-/);
  expect(capturedWebPrefs?.sandbox).toBe(true);
  expect(capturedWebPrefs?.contextIsolation).toBe(true);
  expect(capturedWebPrefs?.nodeIntegration).toBe(false);
  expect(capturedWebPrefs?.javascript).toBe(true);
  expect(destroyed).toBe(1);
  expect(cleared).toBe(1);
});

test('createElectronPageRenderer enforces maxBytes and cleans up on timeout or abort', async () => {
  let cleared = 0;
  let destroyed = 0;

  const oversizedRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    maxBytes: 32,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      return {
        async loadURL() {},
        webContents: {
          async executeJavaScript() {
            return '<html><body>' + 'x'.repeat(100) + '</body></html>';
          },
        },
        destroy() { destroyed += 1; },
      };
    },
  });

  await expect(oversizedRenderer.render({
    url: 'https://large.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow(/byte limit/);
  expect(destroyed).toBe(1);
  expect(cleared).toBe(1);

  const timeoutRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    timeoutMs: 25,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      return {
        async loadURL() { await new Promise(() => {}); },
        webContents: { async executeJavaScript() { return '<html></html>'; } },
        destroy() { destroyed += 1; },
      };
    },
  });

  await expect(timeoutRenderer.render({
    url: 'https://slow.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow();
  expect(destroyed).toBe(2);
  expect(cleared).toBe(2);

  const abortController = new AbortController();
  const abortRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      return {
        async loadURL() {
          abortController.abort(new Error('user cancelled'));
          await new Promise(() => {});
        },
        webContents: { async executeJavaScript() { return '<html></html>'; } },
        destroy() { destroyed += 1; },
      };
    },
  });

  await expect(abortRenderer.render({
    url: 'https://cancel.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: abortController.signal,
  })).rejects.toThrow(/user cancelled/);
  expect(destroyed).toBe(3);
  expect(cleared).toBe(3);
});

test('createElectronPageRenderer cleans up pre-aborted signals, setup failures, empty results, settle aborts, and late-resolving resources', async () => {
  let sessionsCreated = 0;
  let windowsCreated = 0;
  let cleared = 0;
  let destroyed = 0;

  const preAborted = new AbortController();
  preAborted.abort(new Error('already cancelled'));
  const preAbortRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    async createEphemeralSession() {
      sessionsCreated += 1;
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      windowsCreated += 1;
      return {
        async loadURL() {},
        webContents: { async executeJavaScript() { return '<html></html>'; } },
        destroy() { destroyed += 1; },
      };
    },
  });
  await expect(preAbortRenderer.render({
    url: 'https://preaborted.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: preAborted.signal,
  })).rejects.toThrow(/already cancelled/);
  expect(sessionsCreated).toBe(0);
  expect(windowsCreated).toBe(0);

  const sessionFailRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    async createEphemeralSession() {
      throw new Error('session unavailable');
    },
    async createWindow() {
      windowsCreated += 1;
      return {
        async loadURL() {},
        webContents: { async executeJavaScript() { return '<html></html>'; } },
        destroy() { destroyed += 1; },
      };
    },
  });
  await expect(sessionFailRenderer.render({
    url: 'https://session-fail.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow(/session unavailable/);
  expect(windowsCreated).toBe(0);

  const windowFailRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      throw new Error('window creation failed');
    },
  });
  await expect(windowFailRenderer.render({
    url: 'https://win-fail.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow(/window creation failed/);
  expect(cleared).toBe(1);

  const blankOutputRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      return {
        async loadURL() {},
        webContents: { async executeJavaScript() { return '   '; } },
        destroy() { destroyed += 1; },
      };
    },
  });
  await expect(blankOutputRenderer.render({
    url: 'https://blank.example.edu.cn/',
    stage: 'detail',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow(/did not return HTML content/);
  expect(destroyed).toBe(1);
  expect(cleared).toBe(2);

  const settleAbort = new AbortController();
  const settleAbortRenderer = createElectronPageRenderer({
    settleDelayMs: 100,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    async createWindow() {
      return {
        async loadURL() {
          setTimeout(() => settleAbort.abort(new Error('aborted during settle')), 10);
        },
        webContents: { async executeJavaScript() { return '<html><body>ok</body></html>'; } },
        destroy() { destroyed += 1; },
      };
    },
  });
  await expect(settleAbortRenderer.render({
    url: 'https://settle.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: settleAbort.signal,
  })).rejects.toThrow(/aborted during settle/);
  expect(destroyed).toBe(2);
  expect(cleared).toBe(3);

  // Late-resolving session and window after timeout must still be cleaned up without leaks.
  let resolveLateSession!: (value: { clearStorageData(): Promise<void> }) => void;
  let resolveLateWindow!: (value: {
    webContents: { executeJavaScript(code: string): Promise<unknown> };
    loadURL(url: string): Promise<void>;
    destroy(): void;
  }) => void;

  const lateSessionRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    timeoutMs: 15,
    createEphemeralSession: () => new Promise((resolve) => { resolveLateSession = resolve; }),
    createWindow: async () => {
      throw new Error('should not reach createWindow');
    },
  });
  await expect(lateSessionRenderer.render({
    url: 'https://late-session.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow(/timed out/i);
  resolveLateSession({ async clearStorageData() { cleared += 1; } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(cleared).toBe(4);

  const lateWindowRenderer = createElectronPageRenderer({
    settleDelayMs: 0,
    timeoutMs: 15,
    async createEphemeralSession() {
      return { async clearStorageData() { cleared += 1; } };
    },
    createWindow: () => new Promise((resolve) => { resolveLateWindow = resolve; }),
  });
  await expect(lateWindowRenderer.render({
    url: 'https://late-window.example.edu.cn/',
    stage: 'list',
    html: '<html></html>',
    signal: new AbortController().signal,
  })).rejects.toThrow(/timed out/i);
  resolveLateWindow({
    async loadURL() {},
    webContents: { async executeJavaScript() { return '<html></html>'; } },
    destroy() { destroyed += 1; },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(destroyed).toBe(3);
  expect(cleared).toBe(5);
});

test('bindElectronPowerMonitor forwards suspend/resume and unbinds cleanly', () => {
  const createEmitter = (withOff: boolean) => {
    const listeners: Record<'suspend' | 'resume', Array<() => void>> = {
      suspend: [],
      resume: [],
    };
    const monitor: ElectronPowerMonitorLike = {
      on(event, fn) {
        listeners[event].push(fn);
      },
      ...(withOff
        ? {
            off(event, fn) {
              listeners[event] = listeners[event].filter((item) => item !== fn);
            },
          }
        : {
            removeListener(event, fn) {
              listeners[event] = listeners[event].filter((item) => item !== fn);
            },
          }),
    };
    return { listeners, monitor };
  };

  for (const withOff of [true, false]) {
    const { listeners, monitor } = createEmitter(withOff);
    let suspends = 0;
    let resumes = 0;
    const unbind = bindElectronPowerMonitor(monitor, {
      notifyPowerSuspend() {
        suspends += 1;
      },
      notifyPowerResume() {
        resumes += 1;
      },
    });

    expect(listeners.suspend).toHaveLength(1);
    expect(listeners.resume).toHaveLength(1);
    listeners.suspend[0]?.();
    listeners.resume[0]?.();
    expect(suspends).toBe(1);
    expect(resumes).toBe(1);

    unbind();
    unbind();
    expect(listeners.suspend).toHaveLength(0);
    expect(listeners.resume).toHaveLength(0);
  }
});

test('createElectronWeChatAuthBridge enforces isolated wx partition, strips Set-Cookie, and wipes storage on revoke', async () => {
  expect(() =>
    createElectronWeChatAuthBridge({
      partition: 'default',
      async getSession() {
        throw new Error('should not be called');
      },
    }),
  ).toThrow(/uniwatch-wx-/);

  expect(() =>
    createElectronWeChatAuthBridge({
      partition: 'persist:campus-auth',
      async getSession() {
        throw new Error('should not be called');
      },
    }),
  ).toThrow(/uniwatch-wx-/);

  let cleared = 0;
  const fetchedCalls: Array<{ url: string; method: string; redirect: string }> = [];
  const bridge = createElectronWeChatAuthBridge({
    partition: 'persist:uniwatch-wx-reader',
    minIntervalMs: 0,
    async getSession() {
      return {
        async fetch(url, init) {
          fetchedCalls.push({ url, method: init.method, redirect: init.redirect });
          return {
            status: 200,
            headers: new Headers({
              'content-type': 'text/html; charset=utf-8',
              'set-cookie': 'wap_sid2=hidden',
            }),
            async arrayBuffer() {
              return Buffer.from('<div id="js_content"><p>wx</p></div>', 'utf8').buffer;
            },
          };
        },
        async clearStorageData() {
          cleared += 1;
        },
      };
    },
  });

  expect(bridge.resolver.cachePartition).toBe('persist:uniwatch-wx-reader');
  const res = await bridge.resolver.fetchWithSession({
    url: new URL('https://mp.weixin.qq.com/s/testArticle123?pass_ticket=leaked'),
    headers: { cookie: 'bad=1', accept: 'text/html' },
    signal: new AbortController().signal,
  });

  expect(fetchedCalls).toEqual([
    { url: 'https://mp.weixin.qq.com/s/testArticle123', method: 'GET', redirect: 'manual' },
  ]);
  expect(res.headers['set-cookie']).toBeUndefined();

  await bridge.revoke();
  expect(cleared).toBe(1);

  await expect(
    bridge.resolver.fetchWithSession({
      url: new URL('https://mp.weixin.qq.com/s/testArticle123'),
      headers: {},
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'auth_required' });
});
