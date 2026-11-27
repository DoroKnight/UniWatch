import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, validateHeaderValue, type RequestListener } from 'node:http';
import type { Socket } from 'node:net';
import { requestPath, replayHeaderNames, sourceUrl, type ReplayManifest } from './manifest.ts';

interface LoadedRoute {
  status: number;
  headers: Record<string, string>;
  body?: Buffer;
  delayMs: number;
  hang: boolean;
  conditional: boolean;
}

export interface ReplayServer {
  origin: string;
  entryPath: string;
  requestCount(): number;
  resetRequestCount(): void;
  close(): Promise<void>;
}

export async function createReplayHandler(manifestFile: URL, variant?: string) {
  const manifest: ReplayManifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  if (manifest.version !== 1 || !['public', 'synthetic'].includes(manifest.kind)
    || !Array.isArray(manifest.routes)) {
    throw new Error('Expected a version 1 replay manifest.');
  }
  if (variant && !manifest.routes.some((route) => Object.hasOwn(route.variants ?? {}, variant))) {
    throw new Error(`Unknown replay variant: ${variant}`);
  }

  const routes = new Map<string, LoadedRoute>();
  for (const route of manifest.routes) {
    const path = requestPath(route.path);
    const url = sourceUrl(route.sourceUrl);
    if (path !== url.pathname + url.search || routes.has(path)
      || !Number.isInteger(route.status) || route.status < 200 || route.status > 599) {
      throw new Error(`Invalid or duplicate route: ${route.path}`);
    }

    const headers: Record<string, string> = {};
    for (const name of replayHeaderNames) {
      const value = route.headers?.[name];
      if (value !== undefined) {
        validateHeaderValue(name, value);
        headers[name] = value;
      }
    }
    const location = route.headers?.location;
    if (location !== undefined && [301, 302, 303, 307, 308].includes(route.status)) {
      try {
        if (typeof location !== 'string' || !location.trim()) throw new Error('Missing Location.');
        validateHeaderValue('location', location);
        const target = new URL(location, url);
        if (target.origin !== url.origin || target.protocol !== 'https:' || target.username || target.password
          || target.hash || target.pathname.startsWith('//')) throw new Error('Target is outside replay scope.');
        // Keep both CLI and engine replay on their own origins.
        headers.location = target.pathname + target.search;
      } catch {
        throw new Error(`Invalid replay redirect: ${route.path}`);
      }
    }
    const file = variant && Object.hasOwn(route.variants ?? {}, variant)
      ? route.variants?.[variant]
      : route.body;
    if (file && !/^bodies\/[a-z0-9][a-z0-9._-]*$/i.test(file)) {
      throw new Error(`Invalid body path: ${file}`);
    }
    const delayMs = route.delayMs ?? 0;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
      throw new Error(`Invalid replay delay: ${delayMs}`);
    }
    const body = file ? await readFile(new URL(file, manifestFile)) : undefined;
    const conditional = manifest.kind === 'synthetic' && route.conditional === true && route.status === 200;
    if (conditional && body && !headers.etag) {
      headers.etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
    }
    routes.set(path, {
      status: route.status,
      headers,
      body,
      delayMs,
      hang: route.hang === true,
      conditional,
    });
  }
  const entryPath = requestPath(manifest.entryPath);
  if (!routes.has(entryPath)) throw new Error('The replay entry must have a route.');

  let count = 0;
  const handler: RequestListener = (req, res) => {
    count += 1;
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' }).end();
      return;
    }

    let path: string;
    try {
      path = requestPath(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const route = routes.get(path);
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    if (route.hang) return;

    const tags = req.headers['if-none-match'];
    const sentTags = Array.isArray(tags) ? tags.join(',') : tags;
    const notModified = route.conditional && route.body !== undefined && (sentTags !== undefined
      ? sentTags.split(',').some((tag) => tag.trim() === '*' ||
        tag.trim().replace(/^W\//, '') === route.headers.etag?.replace(/^W\//, ''))
      : Date.parse(route.headers['last-modified'] ?? '') <= Date.parse(req.headers['if-modified-since'] ?? ''));
    const send = () => notModified
      ? res.writeHead(304, route.headers).end()
      : res.writeHead(route.status, route.headers).end(route.body);
    if (route.delayMs > 0) {
      const timer = setTimeout(send, route.delayMs);
      res.once('close', () => clearTimeout(timer));
    } else {
      send();
    }
  };

  return {
    handler,
    entryPath,
    requestCount: () => count,
    resetRequestCount: () => { count = 0; },
  };
}

export async function startReplay(
  manifestFile: URL,
  { port = 0, variant }: { port?: number; variant?: string } = {},
): Promise<ReplayServer> {
  const { handler, ...replay } = await createReplayHandler(manifestFile, variant);
  const server = createServer(handler);

  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing replay server address.');

  let closing: Promise<void> | undefined;
  return {
    ...replay,
    origin: `http://127.0.0.1:${address.port}`,
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        for (const socket of sockets) socket.destroy();
      });
      return closing;
    },
  };
}
