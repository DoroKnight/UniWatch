export interface SiteScope {
  readonly kind: 'same_origin' | 'path_prefix';
  readonly entryUrl: string;
  readonly origin: string;
  readonly pathPrefix: string;
}

export function normalizeHttpUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new TypeError('Expected an HTTP(S) URL without credentials.');
  }
  if (/%(?:2f|5c|25)/i.test(url.pathname)) {
    throw new TypeError('The URL path contains an ambiguous escape.');
  }
  url.pathname = url.pathname.replace(/%[0-9a-f]{2}/gi, (escape) => {
    const character = String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    return /^[A-Za-z0-9._~-]$/.test(character) ? character : escape.toUpperCase();
  });
  url.hostname = url.hostname.replace(/\.$/, '');
  url.hash = '';
  return url;
}

export function normalizeScopedHttpUrl(value: string, base: string): URL {
  const baseUrl = normalizeHttpUrl(base);
  const url = normalizeHttpUrl(value, baseUrl.href);
  if (
    baseUrl.protocol === 'https:'
    && baseUrl.port === ''
    && url.protocol === 'http:'
    && url.port === ''
    && url.hostname === baseUrl.hostname
  ) {
    url.protocol = 'https:';
  }
  return url;
}

function tryHttpUrl(value: string, base: string): URL | undefined {
  try {
    return normalizeScopedHttpUrl(value, base);
  } catch {
    return undefined;
  }
}

function isUnderPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix.slice(0, -1) || pathname.startsWith(prefix);
}

/** Navigation evidence is extracted from the entry page before discovery begins. */
export function deriveSiteScope(
  entryUrl: string,
  navigationLinks: Iterable<string> = [],
  contentLinks: Iterable<string> = [],
): SiteScope {
  const entry = normalizeHttpUrl(entryUrl);
  const firstSegment = entry.pathname.split('/')[1];
  let pathPrefix = '/';
  if (firstSegment) {
    const candidate = `/${firstSegment}/`;
    const paths = new Set<string>();
    for (const link of navigationLinks) {
      const url = tryHttpUrl(link, entry.href);
      if (url?.origin === entry.origin && url.pathname !== entry.pathname) paths.add(url.pathname);
    }
    const matchingCount = [...paths].filter((path) => isUnderPrefix(path, candidate)).length;
    if (paths.size > 0 && matchingCount / paths.size >= 0.7) {
      const contentPaths = new Set<string>();
      for (const link of contentLinks) {
        const url = tryHttpUrl(link, entry.href);
        if (url?.origin === entry.origin && url.pathname !== entry.pathname) contentPaths.add(url.pathname);
      }
      const matchingContent = [...contentPaths].filter((path) => isUnderPrefix(path, candidate)).length;
      if (contentPaths.size === 0 || matchingContent / contentPaths.size >= 0.5) {
        pathPrefix = candidate;
      }
    }
  }
  return {
    kind: pathPrefix === '/' ? 'same_origin' : 'path_prefix',
    entryUrl: entry.href,
    origin: entry.origin,
    pathPrefix,
  };
}

export function classifySiteLink(
  scope: SiteScope,
  target: string,
  kind: 'navigation' | 'notice',
  baseUrl = scope.entryUrl,
): 'in_scope' | 'external_detail' | 'out_of_scope' {
  const url = tryHttpUrl(target, baseUrl);
  if (!url) return 'out_of_scope';
  if (url.origin === scope.origin) {
    return isUnderPrefix(url.pathname, scope.pathPrefix) ? 'in_scope' : 'out_of_scope';
  }

  // The acquisition layer still has to authorize and bound this detail request.
  return kind === 'notice' && url.hostname !== new URL(scope.origin).hostname
    ? 'external_detail'
    : 'out_of_scope';
}

export interface RelatedSubSite {
  readonly url: string;
  readonly hostname: string;
}

const MULTI_LABEL_PUBLIC_SUFFIX_RE =
  /\.(?:edu\.cn|ac\.cn|org\.cn|gov\.cn|com\.cn|ac\.uk|edu\.au|edu\.hk|edu\.tw)$/i;
const INFRA_SUBDOMAIN_LABEL_RE =
  /^(?:jaccount|ids|cas|sso|auth|login|pass|oauth|mail|vpn|webvpn|my)$/i;

function institutionalRootDomain(hostname: string): string | undefined {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  const parts = lower.split('.').filter(Boolean);
  if (parts.length < 2 || /^\d+(?:\.\d+){3}$/.test(lower) || lower.includes(':')) {
    return undefined;
  }
  const keepLabels = MULTI_LABEL_PUBLIC_SUFFIX_RE.test(lower) ? 3 : 2;
  if (parts.length < keepLabels) return undefined;
  return parts.slice(-keepLabels).join('.');
}

/** Filters out-of-scope linked sites down to distinct same-institution subdomains suitable for subscription suggestions. */
export function findRelatedSubSites(
  entryUrl: string,
  linkedSites: readonly string[],
  limit = 12,
): readonly RelatedSubSite[] {
  let entry: URL;
  try {
    entry = normalizeHttpUrl(entryUrl);
  } catch {
    return [];
  }
  const entryHost = entry.hostname.toLowerCase();
  const rootDomain = institutionalRootDomain(entryHost);
  if (!rootDomain) return [];

  const byHost = new Map<string, RelatedSubSite>();
  for (const raw of linkedSites) {
    let parsed: URL;
    try {
      parsed = normalizeHttpUrl(raw);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === entryHost) continue;
    if (host !== rootDomain && !host.endsWith(`.${rootDomain}`)) continue;
    const leftLabel = host.split('.')[0] ?? '';
    if (INFRA_SUBDOMAIN_LABEL_RE.test(leftLabel)) continue;
    if (!byHost.has(host)) {
      byHost.set(host, { url: `${parsed.origin}/`, hostname: host });
    }
  }
  return [...byHost.values()]
    .sort((left, right) => left.hostname.localeCompare(right.hostname))
    .slice(0, limit);
}
