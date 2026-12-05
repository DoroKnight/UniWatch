import { FetchError, type AuthSessionResolver, type FetchTransportResponse } from './fetcher.ts';
import { isVerificationPage, isWeChatArticleUrl } from './verification-page.ts';

export const WECHAT_TRACKING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'chksm',
  'scene',
  'poc_token',
  'pass_ticket',
  'wx_header',
  'uin',
  'key',
  'exportkey',
  'devicetype',
  'version',
  'lang',
  'ascene',
  'fasttmpl_type',
  'fasttmpl_fullversion',
  'fasttmpl_flag',
  'from',
  'isappinstalled',
  'subscene',
  'sessionid',
  'clicktime',
  'enterid',
  'mpshare',
  'srcid',
  'sharer_sharetime',
  'sharer_shareid',
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-wechat-key',
  'x-wechat-uin',
]);

const STRIPPED_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2']);

const SHORT_ARTICLE_PATH_RE = /^\/s\/[A-Za-z0-9_-]{6,128}$/;

export type WeChatAuthAuditOutcome =
  | 'ok'
  | 'http_error'
  | 'auth_required'
  | 'verification_required'
  | 'session_inactive'
  | 'budget_exhausted';

export interface WeChatAuthAuditEvent {
  readonly timestamp: string;
  readonly sanitizedUrl: string;
  readonly outcome: WeChatAuthAuditOutcome;
  readonly httpStatus?: number;
}

export interface WeChatAuthSessionOptions {
  readonly fetchWithWeChatSession: (request: {
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  }) => Promise<FetchTransportResponse>;
  readonly isSessionActive?: () => boolean;
  readonly cachePartition?: string;
  readonly minIntervalMs?: number;
  readonly maxRequestsPerWindow?: number;
  readonly windowMs?: number;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly onAuditLog?: (event: WeChatAuthAuditEvent) => void;
}

/** Removes tracking and session query tokens from WeChat article URLs before network requests or storage. */
export function sanitizeWeChatArticleUrl(value: string | URL): string {
  const parsed = typeof value === 'string' ? URL.parse(value) : new URL(value.href);
  if (!parsed || !isWeChatArticleUrl(parsed)) {
    return typeof value === 'string' ? value : value.href;
  }
  const sanitized = new URL(parsed.href);
  for (const key of [...sanitized.searchParams.keys()]) {
    if (WECHAT_TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
      sanitized.searchParams.delete(key);
    }
  }
  sanitized.hash = '';
  return sanitized.href;
}

/**
 * Allows strictly HTTPS WeChat Official Account article endpoints (`mp.weixin.qq.com/s/...` or
 * `/s?__biz=...&mid=...&sn=...`). Rejects profile feeds, admin CGIs, payment, and personal chat domains.
 */
export function isAllowedWeChatAuthTarget(url: URL): boolean {
  if (url.protocol !== 'https:') return false;
  if (url.hostname.toLowerCase() !== 'mp.weixin.qq.com') return false;
  if (SHORT_ARTICLE_PATH_RE.test(url.pathname)) return true;
  if (url.pathname === '/s') {
    return (
      url.searchParams.has('__biz')
      && url.searchParams.has('mid')
      && url.searchParams.has('sn')
    );
  }
  return false;
}

function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function stripRequestHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function stripResponseHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): Record<string, string | readonly string[] | undefined> {
  const clean: Record<string, string | readonly string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function readLocationHeader(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'location') continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

/**
 * Creates a strictly scoped, rate-limited, single-concurrency `AuthSessionResolver` for user-authorized
 * WeChat Official Account article reading, preventing credential leakage and cross-endpoint access.
 */
export function createWeChatAuthSessionResolver(options: WeChatAuthSessionOptions): AuthSessionResolver {
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? 3500);
  const maxRequestsPerWindow = Math.max(1, options.maxRequestsPerWindow ?? 20);
  const windowMs = Math.max(1000, options.windowMs ?? 3_600_000);
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleep = options.sleep ?? defaultAbortableSleep;
  const timestamps: number[] = [];
  let nextAllowedAt = 0;
  let mutexTail: Promise<void> = Promise.resolve();

  const emitAudit = (event: WeChatAuthAuditEvent) => {
    options.onAuditLog?.(event);
  };

  const runSerialized = async <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
    if (signal.aborted) {
      throw signal.reason ?? new Error('Aborted');
    }
    const previous = mutexTail;
    let release!: () => void;
    mutexTail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error('Aborted'));
        return;
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(signal.reason ?? new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      previous.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            resolve();
          }
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            resolve();
          }
        },
      );
    }).catch((err) => {
      // Wait for previous before releasing so mutex ordering never breaks on caller abort.
      previous.finally(() => release());
      throw err;
    });

    try {
      return await work();
    } finally {
      release();
    }
  };

  return {
    cachePartition: options.cachePartition ?? 'wechat-auth',
    match(url: URL): boolean {
      return isAllowedWeChatAuthTarget(url);
    },
    async fetchWithSession({ url, headers, signal }): Promise<FetchTransportResponse> {
      if (!isAllowedWeChatAuthTarget(url)) {
        throw new FetchError(
          'unauthorized_external_detail',
          `Target URL is not an allowed WeChat article endpoint: ${url.href}`,
          { url: url.href },
        );
      }

      const sanitizedUrl = sanitizeWeChatArticleUrl(url);
      if (options.isSessionActive && !options.isSessionActive()) {
        emitAudit({
          timestamp: new Date(nowMs()).toISOString(),
          sanitizedUrl,
          outcome: 'session_inactive',
        });
        throw new FetchError('auth_required', 'WeChat authorized reading session is inactive or revoked.', {
          url: sanitizedUrl,
        });
      }

      return runSerialized(signal, async () => {
        if (options.isSessionActive && !options.isSessionActive()) {
          emitAudit({
            timestamp: new Date(nowMs()).toISOString(),
            sanitizedUrl,
            outcome: 'session_inactive',
          });
          throw new FetchError('auth_required', 'WeChat authorized reading session is inactive or revoked.', {
            url: sanitizedUrl,
          });
        }

        const currentNow = nowMs();
        const cutoff = currentNow - windowMs;
        while (timestamps.length > 0 && timestamps[0]! <= cutoff) {
          timestamps.shift();
        }
        if (timestamps.length >= maxRequestsPerWindow) {
          emitAudit({
            timestamp: new Date(currentNow).toISOString(),
            sanitizedUrl,
            outcome: 'budget_exhausted',
          });
          throw new FetchError(
            'verification_required',
            'WeChat authorized session request budget exhausted for current window.',
            { url: sanitizedUrl },
          );
        }

        const waitMs = nextAllowedAt - currentNow;
        if (waitMs > 0) {
          await sleep(waitMs, signal);
        }

        const requestStartedAt = nowMs();
        timestamps.push(requestStartedAt);
        nextAllowedAt = requestStartedAt + minIntervalMs;

        const targetUrl = new URL(sanitizedUrl);
        const cleanHeaders = stripRequestHeaders(headers);
        let response: FetchTransportResponse;
        try {
          response = await options.fetchWithWeChatSession({
            url: targetUrl,
            headers: cleanHeaders,
            signal,
          });
        } catch (error) {
          if (
            error instanceof FetchError &&
            (error.code === 'auth_required' || error.code === 'verification_required')
          ) {
            emitAudit({
              timestamp: new Date(nowMs()).toISOString(),
              sanitizedUrl,
              outcome: error.code,
              ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
            });
          }
          throw error;
        }

        const location = readLocationHeader(response.headers);
        let outcome: WeChatAuthAuditOutcome = 'http_error';
        if (response.status >= 300 && response.status < 400 && location) {
          const redirectTarget = URL.parse(location, targetUrl.href);
          if (redirectTarget && isVerificationPage(redirectTarget)) {
            outcome = 'verification_required';
          }
        } else if ((response.status >= 200 && response.status < 300) || response.status === 304) {
          outcome = 'ok';
        } else if (response.status === 401 || response.status === 403) {
          outcome = 'auth_required';
        }

        emitAudit({
          timestamp: new Date(nowMs()).toISOString(),
          sanitizedUrl,
          outcome,
          httpStatus: response.status,
        });

        return {
          ...response,
          headers: stripResponseHeaders(response.headers),
        };
      });
    },
  };
}

/** Composes multiple domain-scoped `AuthSessionResolver` instances into one strict dispatcher. */
export function composeAuthSessionResolvers(resolvers: readonly AuthSessionResolver[]): AuthSessionResolver {
  const activeResolvers = [...resolvers];
  const cachePartition = activeResolvers
    .map((resolver) => resolver.cachePartition ?? 'authenticated')
    .join('+');

  return {
    ...(cachePartition ? { cachePartition } : {}),
    match(url: URL): boolean {
      return activeResolvers.some((resolver) => resolver.match(url));
    },
    async fetchWithSession(request): Promise<FetchTransportResponse> {
      const target = activeResolvers.find((resolver) => resolver.match(request.url));
      if (!target) {
        throw new FetchError(
          'unauthorized_external_detail',
          `No AuthSessionResolver matched ${request.url.href}`,
          { url: request.url.href },
        );
      }
      return target.fetchWithSession(request);
    },
  };
}
