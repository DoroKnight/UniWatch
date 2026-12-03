import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import {
  createTrackerEngine,
  sjtuJwcParser,
  type DigestModel,
  type FetcherNetworkSeam,
  type HostRateLimit,
  type PageFetcher,
  type ParseWorkerMode,
  type PollingPolicy,
  type TrackerEvents,
} from '@uni-watch/core';

export const STDIO_PROTOCOL_VERSION = 1;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

export interface ServeStdioOptions {
  readonly dbPath: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly errorOutput?: NodeJS.WritableStream;
  readonly model?: DigestModel | (() => DigestModel | undefined);
  readonly fetcher?: PageFetcher;
  readonly network?: FetcherNetworkSeam;
  readonly polling?: PollingPolicy;
  readonly autoRefreshOnStart?: boolean;
  readonly allowExternalDetails?: boolean;
  readonly rateLimit?: HostRateLimit;
  readonly requestTimeoutMs?: number;
  readonly parseWorkerMode?: ParseWorkerMode;
  readonly clock?: () => number;
  readonly random?: () => number;
  readonly installSignalHandlers?: boolean;
}

class RpcParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RpcParamsError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function requireString(params: Record<string, unknown>, key: string): string {
  const val = params[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new RpcParamsError(`Parameter "${key}" must be a non-empty string.`);
  }
  return val;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const val = params[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') {
    throw new RpcParamsError(`Parameter "${key}" must be a string.`);
  }
  return val;
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const val = params[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') {
    throw new RpcParamsError(`Parameter "${key}" must be a boolean.`);
  }
  return val;
}

function optionalFiniteNumber(params: Record<string, unknown>, key: string): number | undefined {
  const val = params[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new RpcParamsError(`Parameter "${key}" must be a finite number.`);
  }
  return val;
}

function parsePollingPolicyParams(params: Record<string, unknown>): PollingPolicy {
  const enabled = optionalBoolean(params, 'enabled');
  const intervalMs = optionalFiniteNumber(params, 'intervalMs');
  const minIntervalMs = optionalFiniteNumber(params, 'minIntervalMs');
  const maxBackoffMs = optionalFiniteNumber(params, 'maxBackoffMs');
  const maxConcurrentPolls = optionalFiniteNumber(params, 'maxConcurrentPolls');
  const catchupOnPowerResume = optionalBoolean(params, 'catchupOnPowerResume');
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
    ...(maxBackoffMs !== undefined ? { maxBackoffMs } : {}),
    ...(maxConcurrentPolls !== undefined ? { maxConcurrentPolls } : {}),
    ...(catchupOnPowerResume !== undefined ? { catchupOnPowerResume } : {}),
  };
}

const FORWARDED_EVENTS: ReadonlyArray<keyof TrackerEvents> = [
  'scan.started',
  'scan.completed',
  'scan.failed',
  'digest.updated',
  'auth.expired',
  'consent.required',
  'polling.paused',
  'polling.resumed',
];

/**
 * Runs a long-lived JSON-RPC 2.0 NDJSON bridge over stdin/stdout backed by TrackerEngine.
 * Emits `event/*` notifications for scan, digest, auth, consent, and polling lifecycle transitions.
 */
export async function runStdioBridge(options: ServeStdioOptions): Promise<number> {
  mkdirSync(dirname(options.dbPath), { recursive: true });
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const clock = options.clock ?? Date.now;

  const engine = createTrackerEngine({
    dbPath: options.dbPath,
    model: options.model,
    fetcher: options.fetcher,
    network: options.network,
    polling: options.polling,
    autoRefreshOnStart: options.autoRefreshOnStart ?? true,
    allowExternalDetails: options.allowExternalDetails,
    rateLimit: options.rateLimit,
    requestTimeoutMs: options.requestTimeoutMs,
    parseWorkerMode: options.parseWorkerMode,
    clock: options.clock,
    random: options.random,
  });
  engine.registerSiteParser(sjtuJwcParser);

  let outputBroken = false;
  const writeMessage = (payload: JsonRpcResponse | JsonRpcNotification) => {
    if (outputBroken) return;
    try {
      output.write(JSON.stringify(payload) + '\n');
    } catch {
      outputBroken = true;
    }
  };

  const unsubscribers = FORWARDED_EVENTS.map((eventName) =>
    engine.on(eventName, (params) => {
      writeMessage({
        jsonrpc: '2.0',
        method: `event/${eventName}`,
        params,
      });
    }),
  );

  let shutdownPromise: Promise<void> | null = null;
  let shuttingDown = false;
  const shutdownEngineOnce = () => {
    shuttingDown = true;
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        for (const unsubscribe of unsubscribers) {
          unsubscribe();
        }
        await engine.pauseAndShutdown();
      })();
    }
    return shutdownPromise;
  };

  let rl: ReturnType<typeof createInterface> | null = null;
  const inFlight = new Set<Promise<void>>();

  const dispatchMethod = async (
    method: string,
    params: Record<string, unknown>,
    selfTask: Promise<void>,
  ): Promise<unknown> => {
    switch (method) {
      case 'system.ping':
        return {
          ok: true,
          protocolVersion: STDIO_PROTOCOL_VERSION,
          timestamp: new Date(clock()).toISOString(),
        };

      case 'system.shutdown': {
        shuttingDown = true;
        const others = [...inFlight].filter((task) => task !== selfTask);
        if (others.length > 0) {
          await Promise.allSettled(others);
        }
        await shutdownEngineOnce();
        return { ok: true };
      }

      case 'subscriptions.add': {
        const entryUrl = requireString(params, 'entryUrl');
        const preference = optionalString(params, 'preference');
        const siteTimezone = optionalString(params, 'siteTimezone');
        const scanAnchorUtc = optionalString(params, 'scanAnchorUtc');
        return engine.subscribe({
          entryUrl,
          ...(preference !== undefined ? { preference } : {}),
          ...(siteTimezone !== undefined ? { siteTimezone } : {}),
          ...(scanAnchorUtc !== undefined ? { scanAnchorUtc } : {}),
        });
      }

      case 'subscriptions.list':
        return engine.listSubscriptions();

      case 'subscriptions.status': {
        const subscriptionId = requireString(params, 'subscriptionId');
        return (await engine.getSubscriptionStatus(subscriptionId)) ?? null;
      }

      case 'subscriptions.refresh': {
        const subscriptionId = requireString(params, 'subscriptionId');
        const triggerRaw = optionalString(params, 'trigger');
        if (
          triggerRaw !== undefined &&
          triggerRaw !== 'manual' &&
          triggerRaw !== 'periodic' &&
          triggerRaw !== 'reopen_catchup'
        ) {
          throw new RpcParamsError('Parameter "trigger" must be manual, periodic, or reopen_catchup.');
        }
        const scanAnchorUtc = optionalString(params, 'scanAnchorUtc');
        return engine.requestRefresh(subscriptionId, {
          ...(triggerRaw ? { trigger: triggerRaw } : {}),
          ...(scanAnchorUtc !== undefined ? { scanAnchorUtc } : {}),
        });
      }

      case 'subscriptions.remove': {
        const subscriptionId = requireString(params, 'subscriptionId');
        await engine.unsubscribe(subscriptionId);
        return { subscriptionId, removed: true };
      }

      case 'subscriptions.updatePreference': {
        const subscriptionId = requireString(params, 'subscriptionId');
        const rawText = optionalString(params, 'rawText');
        if (rawText === undefined) {
          throw new RpcParamsError('Parameter "rawText" must be a string.');
        }
        const applyToCached = optionalBoolean(params, 'applyToCached');
        return engine.updatePreference(
          subscriptionId,
          rawText,
          applyToCached !== undefined ? { applyToCached } : undefined,
        );
      }

      case 'subscriptions.grantConsent': {
        const subscriptionId = requireString(params, 'subscriptionId');
        await engine.grantExternalLlmConsent(subscriptionId);
        return { subscriptionId, externalLlmConsent: true };
      }

      case 'subscriptions.revokeConsent': {
        const subscriptionId = requireString(params, 'subscriptionId');
        await engine.revokeExternalLlmConsent(subscriptionId);
        return { subscriptionId, externalLlmConsent: false };
      }

      case 'digests.show': {
        const subscriptionId = requireString(params, 'subscriptionId');
        const asOfUtc = optionalString(params, 'asOfUtc');
        return (
          (await engine.getActiveDigest(
            subscriptionId,
            asOfUtc !== undefined ? { asOfUtc } : undefined,
          )) ?? null
        );
      }

      case 'digests.retry': {
        const subscriptionId = requireString(params, 'subscriptionId');
        return engine.retryDigestGeneration(subscriptionId);
      }

      case 'polling.status':
        return engine.getPollingStatus();

      case 'polling.configure':
        return engine.configurePolling(parsePollingPolicyParams(params));

      case 'polling.pause': {
        const subscriptionId = optionalString(params, 'subscriptionId');
        engine.pausePolling(subscriptionId);
        return engine.getPollingStatus();
      }

      case 'polling.resume': {
        const subscriptionId = optionalString(params, 'subscriptionId');
        engine.resumePolling(subscriptionId);
        return engine.getPollingStatus();
      }

      case 'power.suspend':
        engine.notifyPowerSuspend();
        return { ok: true, powerSuspended: engine.getPollingStatus().powerSuspended };

      case 'power.resume':
        engine.notifyPowerResume();
        return { ok: true, powerSuspended: engine.getPollingStatus().powerSuspended };

      default:
        return Symbol.for('method_not_found');
    }
  };

  const handleLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const hasId = isPlainRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined;
    const rawId = isPlainRecord(parsed) ? parsed.id : undefined;
    const replyId: JsonRpcId | undefined = hasId
      ? (isValidRpcId(rawId) ? rawId : null)
      : undefined;

    if (
      !isPlainRecord(parsed) ||
      parsed.jsonrpc !== '2.0' ||
      typeof parsed.method !== 'string' ||
      parsed.method.length === 0 ||
      (hasId && !isValidRpcId(rawId))
    ) {
      writeMessage({
        jsonrpc: '2.0',
        id: replyId ?? null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const method = parsed.method;
    let params: Record<string, unknown> = {};
    if (parsed.params !== undefined) {
      if (!isPlainRecord(parsed.params)) {
        if (replyId !== undefined) {
          writeMessage({
            jsonrpc: '2.0',
            id: replyId,
            error: { code: -32602, message: 'Invalid params: expected an object.' },
          });
        }
        return;
      }
      params = parsed.params;
    }

    if (shuttingDown) {
      if (replyId !== undefined) {
        writeMessage({
          jsonrpc: '2.0',
          id: replyId,
          error: { code: -32000, message: 'Server is shutting down.' },
        });
      }
      return;
    }

    let taskRef!: Promise<void>;
    const task = (async () => {
      try {
        const result = await dispatchMethod(method, params, taskRef);
        if (result === Symbol.for('method_not_found')) {
          if (replyId !== undefined) {
            writeMessage({
              jsonrpc: '2.0',
              id: replyId,
              error: { code: -32601, message: `Method not found: ${method}` },
            });
          }
          return;
        }
        if (replyId !== undefined) {
          writeMessage({ jsonrpc: '2.0', id: replyId, result });
        }
        if (method === 'system.shutdown') {
          rl?.close();
        }
      } catch (error) {
        if (replyId !== undefined) {
          const code = error instanceof RpcParamsError ? -32602 : -32000;
          const rawMsg = error instanceof Error ? error.message : 'Server error';
          const message = error instanceof RpcParamsError ? `Invalid params: ${rawMsg}` : rawMsg;
          writeMessage({ jsonrpc: '2.0', id: replyId, error: { code, message } });
        }
      }
    })();
    taskRef = task;
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  };

  const onSignal = () => {
    shuttingDown = true;
    rl?.close();
    void shutdownEngineOnce();
  };

  const installSignals = options.installSignalHandlers ?? true;
  if (installSignals) {
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }

  try {
    await engine.start();
    writeMessage({
      jsonrpc: '2.0',
      method: 'event/ready',
      params: {
        protocolVersion: STDIO_PROTOCOL_VERSION,
        dbPath: options.dbPath,
        polling: engine.getPollingStatus(),
      },
    });

    await new Promise<void>((resolveLoop) => {
      rl = createInterface({ input, crlfDelay: Infinity });
      rl.on('line', handleLine);
      rl.once('close', () => {
        resolveLoop();
      });
    });

    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    await shutdownEngineOnce();
    return 0;
  } catch (error) {
    try {
      await shutdownEngineOnce();
    } catch {
      // Best-effort cleanup after startup failure.
    }
    const errOut = options.errorOutput ?? process.stderr;
    errOut.write((error instanceof Error ? error.message : 'Failed to start stdio bridge.') + '\n');
    return 1;
  } finally {
    if (installSignals) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  }
}
