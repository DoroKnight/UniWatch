import { EventEmitter } from 'node:events';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { FetcherNetworkSeam, FetchTransportResponse } from '../../../packages/core/src/acquire/fetcher.ts';
import { syntheticManifestUrl } from './paths.ts';
import { createReplayHandler } from './server.ts';

async function* singleChunk(buffer?: Buffer): AsyncGenerator<Uint8Array> {
  if (buffer && buffer.byteLength > 0) yield buffer;
}

export interface ReplayTestFixture {
  readonly entryUrl: string;
  readonly network: FetcherNetworkSeam;
  readonly requestedPaths: readonly string[];
  requestCount(): number;
  reset(): void;
}

export async function createSyntheticReplayFixture(options: {
  manifestUrl?: URL;
  variant?: string;
  hostname?: string;
  resolvedIp?: string;
} = {}): Promise<ReplayTestFixture> {
  const manifestUrl = options.manifestUrl ?? syntheticManifestUrl;
  const hostname = options.hostname ?? 'campus.example';
  const resolvedIp = options.resolvedIp ?? '93.184.216.34';
  const replay = await createReplayHandler(manifestUrl, options.variant);
  const requestedPaths: string[] = [];

  const transport = (
    handler: RequestListener,
  ): NonNullable<FetcherNetworkSeam['transport']> => (req) => new Promise<FetchTransportResponse>((resolve, reject) => {
    if (req.signal.aborted) {
      reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }

    const path = req.url.pathname + req.url.search;
    requestedPaths.push(path);

    let status = 0;
    let headers: Record<string, string> = {};
    let settled = false;

    const res = Object.assign(new EventEmitter(), {
      writeHead(nextStatus: number, nextHeaders: Record<string, string> = {}) {
        status = nextStatus;
        headers = { ...nextHeaders };
        return res;
      },
      end(body?: Buffer) {
        if (settled) return;
        settled = true;
        req.signal.removeEventListener('abort', onAbort);
        resolve({
          status,
          headers,
          body: singleChunk(body),
          abort: () => {
            res.emit('close');
          },
        });
      },
    });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      res.emit('close');
      reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    req.signal.addEventListener('abort', onAbort, { once: true });

    handler(
      { method: 'GET', url: path, headers: req.headers } as IncomingMessage,
      res as unknown as ServerResponse,
    );
  });

  return {
    entryUrl: `https://${hostname}${replay.entryPath}`,
    requestedPaths,
    requestCount: () => replay.requestCount(),
    reset() {
      requestedPaths.length = 0;
      replay.resetRequestCount();
    },
    network: {
      resolveHost: async (host) => {
        if (host !== hostname) throw new Error(`Unexpected host in replay test: ${host}`);
        return [{ address: resolvedIp, family: 4 }];
      },
      transport: transport(replay.handler),
    },
  };
}
