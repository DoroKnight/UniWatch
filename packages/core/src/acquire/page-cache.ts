import { normalizeHttpUrl } from '../scope/site-scope.ts';
import { FetchError, type FetchedPage, type FetchResult, type PageFetcher } from './fetcher.ts';

export interface PageCache {
  read(key: string): FetchedPage | undefined;
  /** Stage changes for the same transaction as parsed acquisition. */
  write(key: string, page: FetchedPage | undefined): void;
}

function canStore(page: FetchResult): boolean {
  // A negotiated representation needs its own request-header signature.
  return page.scopeKind === 'in_scope' && !page.vary &&
    !/(?:^|,)\s*no-store\s*(?:$|[,=])/i.test(page.cacheControl ?? '');
}

function weakEtag(etag: string | undefined): string | undefined {
  return etag?.replace(/^W\//, '');
}

export function createCachedPageFetcher(fetcher: PageFetcher, cache: PageCache): PageFetcher {
  return {
    ...(fetcher.representationKey ? { representationKey: fetcher.representationKey } : {}),
    async fetchPage(request) {
      if (request.ifNoneMatch || request.ifModifiedSince) return fetcher.fetchPage(request);
      let url: URL;
      try {
        url = normalizeHttpUrl(request.url, request.baseUrl ?? request.scope.entryUrl);
      } catch {
        return fetcher.fetchPage(request);
      }
      const key = fetcher.representationKey && JSON.stringify([
        url.href, request.purpose, fetcher.representationKey, request.maxBytes ?? null,
      ]);
      const stored = key ? cache.read(key) : undefined;
      const valid = stored && stored.requestUrl === url.href && canStore(stored) &&
        stored.finalUrl.startsWith(url.origin + '/') && (stored.etag || stored.lastModified) ? stored : undefined;
      let page = await fetcher.fetchPage(valid ? {
        ...request, validatorUrl: valid.finalUrl, ifNoneMatch: valid.etag, ifModifiedSince: valid.lastModified,
      } : request);
      if (page.status === 'not_modified') {
        if (valid && page.finalUrl === valid.finalUrl && canStore(page) &&
          (!page.etag || weakEtag(page.etag) === weakEtag(valid.etag)) &&
          (!page.lastModified || page.lastModified === valid.lastModified)) {
          page = {
            ...valid,
            fetchedAt: page.fetchedAt, redirects: page.redirects, allowDiscovery: page.allowDiscovery,
            accessLevel: page.accessLevel ?? valid.accessLevel,
            etag: page.etag ?? valid.etag,
            lastModified: page.lastModified ?? valid.lastModified,
            cacheControl: page.cacheControl ?? valid.cacheControl,
          };
        } else {
          page = await fetcher.fetchPage(request);
          if (page.status === 'not_modified') {
            throw new FetchError('http_error', `HTTP 304 without a matching representation: ${page.finalUrl}`, {
              url: page.finalUrl, httpStatus: 304,
            });
          }
        }
      }
      if (key) {
        if (page.httpStatus === 200 && page.finalUrl.startsWith(url.origin + '/') && canStore(page) &&
          (page.etag || page.lastModified)) cache.write(key, page);
        else if (stored) cache.write(key, undefined);
      }
      return page;
    },
  };
}
