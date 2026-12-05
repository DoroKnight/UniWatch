import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { classifySiteLink, normalizeHttpUrl, type SiteScope } from '../scope/site-scope.ts';

import { isVerificationPage, isWeChatArticleUrl, isWeChatVerificationHtml } from './verification-page.ts';

export type FetchPurpose = 'discover' | 'list' | 'detail';

export type FetchErrorCode =
  | 'invalid_url'
  | 'out_of_scope'
  | 'unauthorized_external_detail'
  | 'verification_required'
  | 'external_hop_exceeded'
  | 'dns_failed'
  | 'blocked_address'
  | 'too_many_redirects'
  | 'invalid_redirect'
  | 'http_error'
  | 'auth_required'
  | 'unsupported_content_type'
  | 'response_too_large'
  | 'requires_js_rendering'
  | 'render_timeout'
  | 'render_error'
  | 'timeout'
  | 'aborted'
  | 'network_error';

export class FetchError extends Error {
  readonly code: FetchErrorCode;
  readonly url: string;
  readonly httpStatus?: number;

  constructor(
    code: FetchErrorCode,
    message: string,
    details: { url: string; httpStatus?: number; cause?: unknown },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'FetchError';
    this.code = code;
    this.url = details.url;
    this.httpStatus = details.httpStatus;
  }
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface FetchTransportRequest {
  readonly url: URL;
  readonly address: ResolvedAddress;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface FetchTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: AsyncIterable<Uint8Array>;
  abort?(): void;
}

export type FetchTransport = (request: FetchTransportRequest) => Promise<FetchTransportResponse>;
export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface FetcherNetworkSeam {
  readonly resolveHost?: HostResolver;
  readonly transport?: FetchTransport;
  /** Test/replay seam only. Production defaults reject loopback and private addresses. */
  readonly allowLoopback?: boolean;
  /** Desktop TUN proxy opt-in: allow RFC 2544 / RFC 5180 Fake-IP DNS records while still blocking literal IPs and private/loopback/metadata ranges. */
  readonly allowFakeIpProxy?: boolean;
}

export interface AuthSessionResolver {
  match(url: URL): boolean;
  readonly cachePartition?: string;
  fetchWithSession(request: {
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  }): Promise<FetchTransportResponse>;
}

export interface PageFetcherOptions {
  readonly userAgent?: string;
  /** Separate a custom transport's HTTP representations from live and other custom sources. */
  readonly cachePartition?: string;
  readonly authSessionResolver?: AuthSessionResolver;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly now?: () => Date;
  readonly network?: FetcherNetworkSeam;
}

export interface ExternalDetailAuthorization {
  /** Must be explicitly true to authorize a D1 single-hop external notice detail fetch. */
  readonly allow: boolean;
  /** Remaining external hop budget; D1 permits at most 1 cross-host hop and no discovery. */
  readonly maxHops?: number;
  /** Optional policy hook to explicitly approve each external target URL. */
  readonly authorizeTarget?: (url: URL, hopIndex: number) => boolean;
}

export interface FetchPageRequest {
  readonly url: string;
  readonly scope: SiteScope;
  readonly purpose: FetchPurpose;
  readonly baseUrl?: string;
  readonly ifNoneMatch?: string;
  readonly ifModifiedSince?: string;
  /** For persistent revalidation, only send validators to this exact same-origin URL. */
  readonly validatorUrl?: string;
  readonly externalDetail?: ExternalDetailAuthorization;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
}

export interface FetchedPage {
  readonly status: 'ok';
  readonly httpStatus: number;
  readonly requestUrl: string;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly body: string;
  readonly fetchedAt: string;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly vary?: string;
  readonly cacheControl?: string;
  readonly scopeKind: 'in_scope' | 'external_detail';
  readonly allowDiscovery: boolean;
  readonly redirects: number;
  readonly accessLevel?: 'public' | 'authenticated';
}

export interface NotModifiedPage {
  readonly status: 'not_modified';
  readonly httpStatus: 304;
  readonly requestUrl: string;
  readonly finalUrl: string;
  readonly fetchedAt: string;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly vary?: string;
  readonly cacheControl?: string;
  readonly scopeKind: 'in_scope' | 'external_detail';
  readonly allowDiscovery: boolean;
  readonly redirects: number;
  readonly accessLevel?: 'public' | 'authenticated';
}

export type FetchResult = FetchedPage | NotModifiedPage;

export interface PageFetcher {
  readonly representationKey?: string;
  fetchPage(request: FetchPageRequest): Promise<FetchResult>;
}

const DEFAULT_USER_AGENT = 'UniWatch/0.1';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const WECHAT_ARTICLE_MAX_BYTES = 6 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const AUTH_LOGIN_REDIRECT_RE = /(?:jaccount|cas\/login|\/oauth|\/sso\b|\/login\b|signin|auth\/login)/i;
const ALLOWED_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/json',
  'text/plain',
]);

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function getHeader(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      if (value === undefined) return undefined;
      return typeof value === 'string' ? value : value.join(', ');
    }
  }
  return undefined;
}

function parseIpv4(address: string): [number, number, number, number] | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isLoopbackIpv4(octets: readonly [number, number, number, number]): boolean {
  return octets[0] === 127;
}

function isPublicIpv4(octets: readonly [number, number, number, number], allowFakeIpProxy = false): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT RFC 6598
  if (a === 169 && b === 254) return false; // Link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return false; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return allowFakeIpProxy; // Benchmarking / desktop Fake-IP pool
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // Multicast & reserved/broadcast
  return true;
}

function parseIpv6(address: string): number[] | undefined {
  if (address.includes('%')) return undefined; // Zone IDs are always local-scope.
  const lower = address.toLowerCase();
  const doubleColonParts = lower.split('::');
  if (doubleColonParts.length > 2) return undefined;

  const parseSegment = (segment: string): number[] | undefined => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const result: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return undefined;
        const ipv4 = parseIpv4(token);
        if (!ipv4) return undefined;
        result.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        result.push(Number.parseInt(token, 16));
      }
    }
    return result;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0]);
    return groups?.length === 8 ? groups : undefined;
  }

  const left = parseSegment(doubleColonParts[0]);
  const right = parseSegment(doubleColonParts[1]);
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isLoopbackIpv6(groups: readonly number[]): boolean {
  return groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
    && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1;
}

function isAllowedIpAddress(address: string, allowLoopback: boolean, allowFakeIpProxy = false): boolean {
  const family = isIP(address);
  if (family === 4) {
    const octets = parseIpv4(address);
    if (!octets) return false;
    return isPublicIpv4(octets, allowFakeIpProxy) || (allowLoopback && isLoopbackIpv4(octets));
  }
  if (family === 6) {
    const groups = parseIpv6(address);
    if (!groups) return false;
    if (isLoopbackIpv6(groups)) return allowLoopback;

    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
      && groups[4] === 0 && groups[5] === 0xffff
    ) {
      const mapped: [number, number, number, number] = [
        groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff,
      ];
      return isPublicIpv4(mapped, allowFakeIpProxy) || (allowLoopback && isLoopbackIpv4(mapped));
    }

    // Only allow global unicast 2000::/3, excluding special-purpose sub-blocks.
    if ((groups[0] & 0xe000) !== 0x2000) return false;
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false; // Documentation
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return false; // Teredo
    if (groups[0] === 0x2001 && groups[1] === 0x0002 && groups[2] === 0x0000) return allowFakeIpProxy; // Benchmarking / Fake-IP
    if (groups[0] === 0x2001 && (groups[1] & 0xfff0) === 0x0010) return false; // ORCHID
    if (groups[0] === 0x2002) {
      // 6to4 embeds an IPv4 address in groups[1..2]
      const embedded: [number, number, number, number] = [
        groups[1] >> 8, groups[1] & 0xff, groups[2] >> 8, groups[2] & 0xff,
      ];
      return isPublicIpv4(embedded, allowFakeIpProxy);
    }
    return true;
  }
  return false;
}

function parseMimeAndCharset(contentType: string): { mime: string; charset?: string } {
  const [rawMime, ...params] = contentType.split(';');
  const mime = rawMime.trim().toLowerCase();
  let charset: string | undefined;
  for (const param of params) {
    const match = /^\s*charset\s*=\s*"?([^"\s;]+)"?\s*$/i.exec(param);
    if (match) {
      charset = match[1].trim().toLowerCase();
      break;
    }
  }
  return { mime, charset };
}

const LEGACY_CHINESE_CHARSET_ALIASES = new Set([
  'gb2312',
  'gb_2312',
  'gb_2312-80',
  'gbk',
  'x-gbk',
  'csgb2312',
  'chinese',
]);

function normalizeCharsetLabel(label: string): string {
  const normalized = label.trim().toLowerCase();
  return LEGACY_CHINESE_CHARSET_ALIASES.has(normalized) ? 'gb18030' : normalized;
}

/** Implements core WHATWG HTML/XML encoding sniffing when HTTP Content-Type omits charset. */
function sniffBodyCharset(buffer: Buffer): string | undefined {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return 'utf-8';
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return 'utf-16le';
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return 'utf-16be';
  }
  const head = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1');
  const metaCharset =
    /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(head)?.[1]
    ?? /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?content-type["']?[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9._-]+)/i.exec(head)?.[1]
    ?? /<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9._-]+)[^>]*\bhttp-equiv\s*=\s*["']?content-type["']?/i.exec(head)?.[1]
    ?? /^\s*<\?xml\b[^>]*\bencoding\s*=\s*["']([a-z0-9._-]+)["']/i.exec(head)?.[1];
  return metaCharset ? normalizeCharsetLabel(metaCharset) : undefined;
}

function decodeBody(buffer: Buffer, charset?: string): string {
  const effective = charset ? normalizeCharsetLabel(charset) : sniffBodyCharset(buffer);
  if (!effective || effective === 'utf-8' || effective === 'utf8') {
    return buffer.toString('utf8');
  }
  try {
    return new TextDecoder(effective).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

function createNodeTransport(): FetchTransport {
  return (req) => new Promise<FetchTransportResponse>((resolve, reject) => {
    if (req.signal.aborted) {
      reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }

    const isHttps = req.url.protocol === 'https:';
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const hostLiteral = stripIpv6Brackets(req.url.hostname);
    let settled = false;
    let activeResponse: IncomingMessage | undefined;

    const clientReq = requestFn(
      req.url,
      {
        method: 'GET',
        headers: req.headers,
        lookup: (_hostname, options, callback) => {
          if (options?.all) {
            callback(null, [{ address: req.address.address, family: req.address.family }]);
          } else {
            callback(null, req.address.address, req.address.family);
          }
        },
        ...(isHttps && isIP(hostLiteral) === 0 ? { servername: req.url.hostname } : {}),
      },
      (res) => {
        activeResponse = res;
        res.once('close', () => req.signal.removeEventListener('abort', onAbort));
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res,
          abort: () => {
            res.destroy();
            clientReq.destroy();
          },
        });
      },
    );

    const onAbort = () => {
      const reason = req.signal.reason ?? new DOMException('Aborted', 'AbortError');
      const err = reason instanceof Error ? reason : new Error(String(reason));
      activeResponse?.destroy(err);
      clientReq.destroy(err);
      if (!settled) {
        settled = true;
        reject(reason);
      }
    };
    req.signal.addEventListener('abort', onAbort, { once: true });

    clientReq.on('error', (err) => {
      req.signal.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    clientReq.end();
  });
}

async function defaultResolveHost(hostname: string): Promise<readonly ResolvedAddress[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

export function createPageFetcher(options: PageFetcherOptions = {}): PageFetcher {
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultMaxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const hasExplicitDefaultMaxBytes = options.maxBytes !== undefined;
  const defaultMaxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const now = options.now ?? (() => new Date());
  const resolveHost = options.network?.resolveHost ?? defaultResolveHost;
  const transport = options.network?.transport ?? createNodeTransport();
  const allowLoopback = options.network?.allowLoopback === true;
  const allowFakeIpProxy = options.network?.allowFakeIpProxy === true;
  const usesCustomNetwork = Boolean(
    options.network?.resolveHost || options.network?.transport || options.network?.allowLoopback,
  );
  const authSessionResolver = options.authSessionResolver;
  const basePartition = usesCustomNetwork ? options.cachePartition : 'public';
  const partition = basePartition && authSessionResolver
    ? `${basePartition}|auth:${authSessionResolver.cachePartition ?? 'authenticated'}`
    : basePartition;

  return {
    ...(partition ? {
      representationKey: JSON.stringify([1, usesCustomNetwork ? 'custom' : 'live', partition, userAgent, defaultMaxBytes]),
    } : {}),
    async fetchPage(request: FetchPageRequest): Promise<FetchResult> {
      const baseUrl = request.baseUrl ?? request.scope.entryUrl;
      let currentUrl: URL;
      try {
        currentUrl = normalizeHttpUrl(request.url, baseUrl);
      } catch (cause) {
        throw new FetchError('invalid_url', `Invalid target URL: ${request.url}`, {
          url: request.url,
          cause,
        });
      }

      const initialUrl = currentUrl;
      const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
      const maxRedirects = request.maxRedirects ?? defaultMaxRedirects;
      const classificationKind = request.purpose === 'detail' ? 'notice' : 'navigation';
      const maxExternalHops = Math.min(Math.max(request.externalDetail?.maxHops ?? 1, 0), 1);

      const timeoutSentinel = Symbol('timeout');
      const abortSentinel = Symbol('abort');
      const controller = new AbortController();
      let abortKind: 'timeout' | 'aborted' | null = null;

      if (request.signal?.aborted) {
        throw new FetchError('aborted', `Request aborted before start: ${initialUrl.href}`, {
          url: initialUrl.href,
          cause: request.signal.reason,
        });
      }

      const onExternalAbort = () => {
        abortKind = 'aborted';
        controller.abort(abortSentinel);
      };
      request.signal?.addEventListener('abort', onExternalAbort, { once: true });

      const timer = setTimeout(() => {
        abortKind = 'timeout';
        controller.abort(timeoutSentinel);
      }, timeoutMs);

      const toAbortOrNetworkError = (urlHref: string, cause?: unknown): FetchError => {
        if (abortKind === 'timeout') {
          return new FetchError('timeout', `Request timed out after ${timeoutMs}ms: ${urlHref}`, {
            url: urlHref,
            cause,
          });
        }
        if (abortKind === 'aborted' || request.signal?.aborted) {
          return new FetchError('aborted', `Request aborted: ${urlHref}`, {
            url: urlHref,
            cause: request.signal?.reason ?? cause,
          });
        }
        if (cause instanceof FetchError) return cause;
        return new FetchError('network_error', `Network error fetching ${urlHref}`, {
          url: urlHref,
          cause,
        });
      };

      let scopeKind: 'in_scope' | 'external_detail' = 'in_scope';
      let allowDiscovery = true;
      let externalHost: string | null = null;
      let externalHopsUsed = 0;
      let authenticatedHop = false;

      try {
        for (let redirects = 0; ; redirects += 1) {
          if (controller.signal.aborted) {
            throw toAbortOrNetworkError(currentUrl.href);
          }

          // 1. Validate scope & explicit authorization for this hop.
          const classification = classifySiteLink(
            request.scope,
            currentUrl.href,
            classificationKind,
            baseUrl,
          );
          if (classification === 'in_scope') {
            // Once a request crosses to an external host, it never regains discovery privileges.
            if (externalHost !== null) {
              allowDiscovery = false;
            }
          } else if (classification === 'external_detail') {
            if (!request.externalDetail?.allow) {
              throw new FetchError(
                'unauthorized_external_detail',
                `External detail request requires explicit D1 authorization: ${currentUrl.href}`,
                { url: currentUrl.href },
              );
            }
            if (externalHost === null) {
              if (externalHopsUsed + 1 > maxExternalHops) {
                throw new FetchError(
                  'external_hop_exceeded',
                  `External detail hop budget exhausted: ${currentUrl.href}`,
                  { url: currentUrl.href },
                );
              }
              externalHopsUsed = 1;
              externalHost = currentUrl.hostname;
              scopeKind = 'external_detail';
              allowDiscovery = false;
            } else if (currentUrl.hostname !== externalHost) {
              throw new FetchError(
                'external_hop_exceeded',
                `D1 single-hop external detail cannot redirect to another external host: ${currentUrl.href}`,
                { url: currentUrl.href },
              );
            }
            if (
              request.externalDetail.authorizeTarget
              && !request.externalDetail.authorizeTarget(currentUrl, redirects)
            ) {
              throw new FetchError(
                'unauthorized_external_detail',
                `External detail target rejected by policy: ${currentUrl.href}`,
                { url: currentUrl.href },
              );
            }
          } else {
            throw new FetchError(
              'out_of_scope',
              `Target URL is outside site scope: ${currentUrl.href}`,
              { url: currentUrl.href },
            );
          }

          if (isVerificationPage(currentUrl)) {
            throw new FetchError('verification_required', 'The page requires human verification.', {
              url: initialUrl.href,
            });
          }

          // 2. Resolve and validate actual connection address once per hop, then pin it.
          const rawHost = stripIpv6Brackets(currentUrl.hostname);
          const literalFamily = isIP(rawHost);
          let addresses: readonly ResolvedAddress[];
          if (literalFamily === 4 || literalFamily === 6) {
            addresses = [{ address: rawHost, family: literalFamily }];
          } else {
            try {
              addresses = await resolveHost(rawHost);
            } catch (cause) {
              if (controller.signal.aborted) throw toAbortOrNetworkError(currentUrl.href, cause);
              throw new FetchError('dns_failed', `Failed to resolve host ${rawHost}`, {
                url: currentUrl.href,
                cause,
              });
            }
            if (addresses.length === 0) {
              throw new FetchError('dns_failed', `No DNS addresses returned for ${rawHost}`, {
                url: currentUrl.href,
              });
            }
          }

          for (const candidate of addresses) {
            if (!isAllowedIpAddress(candidate.address, allowLoopback, literalFamily === 0 && allowFakeIpProxy)) {
              throw new FetchError(
                'blocked_address',
                `Connection target ${candidate.address} is not allowed for ${currentUrl.href}`,
                { url: currentUrl.href },
              );
            }
          }

          if (controller.signal.aborted) {
            throw toAbortOrNetworkError(currentUrl.href);
          }

          const headers: Record<string, string> = {
            'user-agent': userAgent,
            accept: 'text/html, application/xhtml+xml, application/xml, text/xml, application/json;q=0.9',
            'accept-encoding': 'identity',
          };
          if (currentUrl.origin === initialUrl.origin &&
            (request.validatorUrl === undefined || request.validatorUrl === currentUrl.href)) {
            if (request.ifNoneMatch) headers['if-none-match'] = request.ifNoneMatch;
            if (request.ifModifiedSince) headers['if-modified-since'] = request.ifModifiedSince;
          }

          const useAuth = Boolean(authSessionResolver?.match(currentUrl));
          if (useAuth) authenticatedHop = true;
          let response: FetchTransportResponse;
          try {
            response = useAuth
              ? await authSessionResolver!.fetchWithSession({
                  url: currentUrl,
                  headers,
                  signal: controller.signal,
                })
              : await transport({
                  url: currentUrl,
                  address: addresses[0],
                  headers,
                  signal: controller.signal,
                });
          } catch (cause) {
            if (
              cause instanceof Error &&
              (cause.name === 'CampusAuthError' || (cause as { code?: unknown }).code === 'auth_required')
            ) {
              throw new FetchError('auth_required', cause.message, { url: currentUrl.href, cause });
            }
            throw toAbortOrNetworkError(currentUrl.href, cause);
          }

          // 3. Handle manual redirects.
          if (REDIRECT_STATUSES.has(response.status)) {
            response.abort?.();
            if (redirects >= maxRedirects) {
              throw new FetchError(
                'too_many_redirects',
                `Exceeded maximum redirect count (${maxRedirects}) from ${initialUrl.href}`,
                { url: currentUrl.href, httpStatus: response.status },
              );
            }
            const location = getHeader(response.headers, 'location')?.trim();
            if (!location) {
              throw new FetchError(
                'invalid_redirect',
                `Redirect HTTP ${response.status} missing Location header: ${currentUrl.href}`,
                { url: currentUrl.href, httpStatus: response.status },
              );
            }
            let nextUrl: URL;
            try {
              nextUrl = normalizeHttpUrl(location, currentUrl.href);
            } catch (cause) {
              throw new FetchError(
                'invalid_url',
                `Invalid redirect target "${location}" from ${currentUrl.href}`,
                { url: location, httpStatus: response.status, cause },
              );
            }
            if (useAuth && AUTH_LOGIN_REDIRECT_RE.test(nextUrl.href)) {
              throw new FetchError(
                'auth_required',
                `Authentication required (redirected to ${nextUrl.href})`,
                { url: nextUrl.href, httpStatus: response.status },
              );
            }
            currentUrl = nextUrl;
            continue;
          }

          const etag = getHeader(response.headers, 'etag')?.trim();
          const lastModified = getHeader(response.headers, 'last-modified')?.trim();
          const vary = getHeader(response.headers, 'vary')?.trim();
          const cacheControl = getHeader(response.headers, 'cache-control')?.trim();

          // 4. Handle 304 Not Modified.
          if (response.status === 304) {
            response.abort?.();
            return {
              status: 'not_modified',
              httpStatus: 304,
              requestUrl: initialUrl.href,
              finalUrl: currentUrl.href,
              fetchedAt: now().toISOString(),
              ...(etag ? { etag } : {}),
              ...(lastModified ? { lastModified } : {}),
              ...(vary ? { vary } : {}),
              ...(cacheControl ? { cacheControl } : {}),
              scopeKind,
              allowDiscovery,
              redirects,
              ...(authenticatedHop ? { accessLevel: 'authenticated' as const } : {}),
            };
          }

          // 5. Reject non-2xx statuses (surface 401/403 on authenticated routes as auth_required).
          if (response.status < 200 || response.status >= 300) {
            response.abort?.();
            if (useAuth && (response.status === 401 || response.status === 403)) {
              throw new FetchError(
                'auth_required',
                `HTTP ${response.status} authentication required fetching ${currentUrl.href}`,
                { url: currentUrl.href, httpStatus: response.status },
              );
            }
            throw new FetchError(
              'http_error',
              `HTTP ${response.status} fetching ${currentUrl.href}`,
              { url: currentUrl.href, httpStatus: response.status },
            );
          }

          // 6. Validate content type before reading body.
          const contentType = getHeader(response.headers, 'content-type')?.trim() ?? '';
          const { mime, charset } = parseMimeAndCharset(contentType);
          if (!mime || !ALLOWED_MIME_TYPES.has(mime)) {
            response.abort?.();
            throw new FetchError(
              'unsupported_content_type',
              `Unsupported content-type "${contentType || '(missing)'}" for ${currentUrl.href}`,
              { url: currentUrl.href, httpStatus: response.status },
            );
          }

          // 7. Reject upfront if Content-Length exceeds effectiveMaxBytes (6 MiB for WeChat articles unless capped).
          const effectiveMaxBytes = request.maxBytes ?? (
            hasExplicitDefaultMaxBytes
              ? defaultMaxBytes
              : (isWeChatArticleUrl(currentUrl) ? WECHAT_ARTICLE_MAX_BYTES : defaultMaxBytes)
          );
          const rawLength = getHeader(response.headers, 'content-length');
          if (rawLength !== undefined) {
            const declaredLength = Number(rawLength);
            if (Number.isFinite(declaredLength) && declaredLength > effectiveMaxBytes) {
              response.abort?.();
              throw new FetchError(
                'response_too_large',
                `Response Content-Length (${declaredLength}) exceeds ${effectiveMaxBytes} bytes: ${currentUrl.href}`,
                { url: currentUrl.href, httpStatus: response.status },
              );
            }
          }

          // 8. Stream body with strict byte cap and abort/timeout awareness.
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          try {
            if (response.body) {
              for await (const chunk of response.body) {
                if (controller.signal.aborted) {
                  response.abort?.();
                  throw toAbortOrNetworkError(currentUrl.href);
                }
                totalBytes += chunk.byteLength;
                if (totalBytes > effectiveMaxBytes) {
                  response.abort?.();
                  throw new FetchError(
                    'response_too_large',
                    `Response body exceeded ${effectiveMaxBytes} byte streaming limit: ${currentUrl.href}`,
                    { url: currentUrl.href, httpStatus: response.status },
                  );
                }
                chunks.push(chunk);
              }
            }
          } catch (cause) {
            if (cause instanceof FetchError) throw cause;
            throw toAbortOrNetworkError(currentUrl.href, cause);
          }

          const body = decodeBody(Buffer.concat(chunks, totalBytes), charset);
          if (isWeChatVerificationHtml(currentUrl, body)) {
            throw new FetchError('verification_required', 'The WeChat page requires human verification.', {
              url: initialUrl.href,
              httpStatus: response.status,
            });
          }
          return {
            status: 'ok',
            httpStatus: response.status,
            requestUrl: initialUrl.href,
            finalUrl: currentUrl.href,
            contentType,
            body,
            fetchedAt: now().toISOString(),
            ...(etag ? { etag } : {}),
            ...(lastModified ? { lastModified } : {}),
            ...(vary ? { vary } : {}),
            ...(cacheControl ? { cacheControl } : {}),
            scopeKind,
            allowDiscovery,
            redirects,
            ...(authenticatedHop ? { accessLevel: 'authenticated' as const } : {}),
          };
        }
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}
