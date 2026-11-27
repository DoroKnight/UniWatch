import { FetchError, type AuthSessionResolver, type FetchTransportResponse } from '@uni-watch/core';
import type { DelaCampusRequestFn } from './types.ts';

export interface DelaCampusAuthOptions {
  readonly allowedDomains: readonly string[];
  readonly request: DelaCampusRequestFn;
  readonly serviceName?: string;
  readonly loginError?: string;
  readonly cachePartition?: string;
}

function normalizeDomain(domain: string): string {
  return domain.trim().replace(/^\.+/, '').toLowerCase();
}

function isCampusAuthError(err: unknown, expectedLoginError: string): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'CampusAuthError' ||
    err.constructor?.name === 'CampusAuthError' ||
    err.message === expectedLoginError
  );
}

/**
 * Bridges Dela v3's `campusRequest` to @uni-watch/core's AuthSessionResolver with strict domain allowlisting,
 * so isolated campus session cookies are never exposed to public external origins.
 */
export function createDelaCampusAuthResolver(options: DelaCampusAuthOptions): AuthSessionResolver {
  const domains = options.allowedDomains.map(normalizeDomain).filter(Boolean);
  const service = options.serviceName ?? '校园网站';
  const loginError = options.loginError ?? '校园登录会话已失效，请重新登录后再试';

  return {
    cachePartition: options.cachePartition ?? 'dela-campus',
    match(url: URL): boolean {
      const host = url.hostname.toLowerCase();
      return domains.some((domain) => host === domain || host.endsWith('.' + domain));
    },
    async fetchWithSession({ url, headers, signal }): Promise<FetchTransportResponse> {
      if (signal.aborted) {
        throw signal.reason ?? new Error('Aborted');
      }
      const cleanHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined) cleanHeaders[k] = v;
      }

      const body = await new Promise<string>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        options
          .request(url.href, { service, loginError, method: 'GET', headers: cleanHeaders })
          .then(
            (html) => {
              signal.removeEventListener('abort', onAbort);
              resolve(html);
            },
            (err) => {
              signal.removeEventListener('abort', onAbort);
              if (isCampusAuthError(err, loginError)) {
                reject(new FetchError('auth_required', err instanceof Error ? err.message : loginError, { url: url.href, cause: err }));
                return;
              }
              reject(err);
            },
          );
      });

      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: (async function* () {
          yield Buffer.from(body, 'utf8');
        })(),
      };
    },
  };
}
