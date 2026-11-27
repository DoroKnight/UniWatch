import type { FetchedPage, PageFetcher } from '../acquire/fetcher.ts';
import { createCachedPageFetcher } from '../acquire/page-cache.ts';
import type { TrackerDatabase } from './sqlite-store.ts';

function decodeCachedPage(json: string): FetchedPage | undefined {
  try {
    const page = JSON.parse(json) as Partial<FetchedPage> | null;
    if (page?.status === 'ok' && page.httpStatus === 200 && page.scopeKind === 'in_scope' &&
      typeof page.requestUrl === 'string' && typeof page.finalUrl === 'string' &&
      typeof page.body === 'string' && typeof page.contentType === 'string' &&
      (page.etag === undefined || typeof page.etag === 'string') &&
      (page.lastModified === undefined || typeof page.lastModified === 'string')) {
      return page as FetchedPage;
    }
  } catch {
    // The page can be fetched again if a cache row cannot be decoded.
  }
}

export function stagePageCache(db: TrackerDatabase, subscriptionId: string, fetcher: PageFetcher) {
  const changes = new Map<string, FetchedPage | undefined>();
  const select = db.prepare<[string, string], { pageJson: string }>(`
    SELECT page_json AS pageJson FROM resource_cache WHERE subscription_id = ? AND cache_key = ?
  `);
  const cachedFetcher = createCachedPageFetcher(fetcher, {
    read(key) {
      const row = select.get(subscriptionId, key);
      return row && decodeCachedPage(row.pageJson);
    },
    write(key, page) {
      changes.set(key, page);
    },
  });

  return {
    fetcher: cachedFetcher,
    /** Called in the same write transaction as the parsed acquisition and checkpoints. */
    commit(failedUrls: ReadonlySet<string>): void {
      if (!changes.size) return;
      const store = db.prepare(`
        INSERT INTO resource_cache (subscription_id, cache_key, page_json) VALUES (?, ?, ?)
        ON CONFLICT (subscription_id, cache_key) DO UPDATE SET page_json = excluded.page_json
      `);
      const remove = db.prepare('DELETE FROM resource_cache WHERE subscription_id = ? AND cache_key = ?');
      for (const [key, page] of changes) {
        const [requestUrl] = JSON.parse(key) as [string];
        if (failedUrls.has(requestUrl)) continue;
        if (page) store.run(subscriptionId, key, JSON.stringify(page));
        else remove.run(subscriptionId, key);
      }
    },
  };
}
