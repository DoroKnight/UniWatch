export const replayHeaderNames = [
  'content-type', 'content-language', 'cache-control', 'etag', 'last-modified',
] as const;

export interface ReplayRoute {
  path: string;
  sourceUrl: string;
  status: number;
  headers?: Record<string, string>;
  body?: string;
  variants?: Record<string, string>;
  delayMs?: number;
  hang?: true;
  conditional?: true;
}

export interface ReplayManifest {
  version: 1;
  kind: 'public' | 'synthetic';
  siteId: string;
  entryPath: string;
  routes: ReplayRoute[];
}

export function requestPath(target: string): string {
  const local = 'http://replay.invalid';
  const url = new URL(target, local);
  if (!target.startsWith('/') || url.origin !== local || url.hash) {
    throw new Error('Expected a local HTTP path without a fragment.');
  }
  return url.pathname + url.search;
}

export function sourceUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Expected a public HTTPS URL without credentials or a fragment.');
  }
  return url;
}
