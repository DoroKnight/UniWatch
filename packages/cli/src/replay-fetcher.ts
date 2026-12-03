import { request } from 'node:http';
import { createPageFetcher, type FetchTransportRequest, type PageFetcher } from '@uni-watch/core';

export function normalizeReplayOrigin(value: string): string {
  const error = new Error('Replay requires an IPv4 loopback HTTP origin with an explicit port.');
  let url: URL;
  try { url = new URL(value); } catch { throw error; }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw error;
  }
  return url.origin;
}

function forwardReplayRequest(localOrigin: string, input: FetchTransportRequest) {
  const target = new URL(localOrigin);
  target.pathname = input.url.pathname;
  target.search = input.url.search;
  return new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: AsyncIterable<Uint8Array>;
    abort(): void;
  }>((resolve, reject) => {
    const outgoing = request(target, {
      method: 'GET', headers: input.headers, signal: input.signal, agent: false,
    }, (incoming) => {
      resolve({
        status: incoming.statusCode ?? 502,
        headers: incoming.headers,
        body: incoming,
        abort() { incoming.destroy(); },
      });
    });
    outgoing.once('error', reject);
    outgoing.end();
  });
}

/** Replay is opt-in, with every request pinned to the one configured local server. */
export function createReplayFetcher(logicalEntry: string, replayOrigin: string): PageFetcher {
  const logical = new URL(logicalEntry);
  const localOrigin = normalizeReplayOrigin(replayOrigin);
  return createPageFetcher({
    timeoutMs: 350,
    cachePartition: 'cli-replay',
    network: {
      allowLoopback: true,
      async resolveHost(hostname) {
        if (hostname !== logical.hostname) throw new Error('Host is outside the replay site.');
        return [{ address: '127.0.0.1', family: 4 }];
      },
      transport(input) {
        if (input.url.origin !== logical.origin) throw new Error('URL is outside the replay origin.');
        return forwardReplayRequest(localOrigin, input);
      },
    },
  });
}

/** Long-lived serve --stdio replay fetcher routing all subscribed sites to the configured local replay server. */
export function createServeReplayFetcher(replayOrigin: string): PageFetcher {
  const localOrigin = normalizeReplayOrigin(replayOrigin);
  return createPageFetcher({
    timeoutMs: 350,
    cachePartition: 'cli-replay',
    network: {
      allowLoopback: true,
      async resolveHost() {
        return [{ address: '127.0.0.1', family: 4 }];
      },
      transport(input) {
        return forwardReplayRequest(localOrigin, input);
      },
    },
  });
}
