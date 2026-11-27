import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { createPageFetcher } from '../src/acquire/fetcher.ts';
import { deriveSiteScope } from '../src/scope/site-scope.ts';
import { stagePageCache } from '../src/storage/page-caches.ts';

test('only revalidates a representation committed for this subscription and a successful page', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE resource_cache (subscription_id TEXT, cache_key TEXT, page_json TEXT,
      PRIMARY KEY (subscription_id, cache_key));`);
    const entry = 'https://campus.example/cs/';
    const bad = entry + 'failed';
    const requests: Array<[string, string | undefined]> = [];
    const base = createPageFetcher({
      cachePartition: 'storage-test',
      network: {
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
        async transport({ url, headers }) {
          const validator = headers['if-none-match'];
          requests.push([url.href, validator]);
          if (validator) return { status: 304, headers: { etag: '"v1"' } };
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8', etag: '"v1"' },
            body: (async function* () { yield Buffer.from('Shared fixture'); })(),
          };
        },
      },
    });
    const fetch = (stage: ReturnType<typeof stagePageCache>, url: string) =>
      stage.fetcher.fetchPage({ url, scope: deriveSiteScope(entry), purpose: 'list' });
    const initial = stagePageCache(db, 'site', base);
    await fetch(initial, entry);
    await fetch(initial, bad);
    await fetch(stagePageCache(db, 'site', base), entry);
    expect(requests.splice(0)).toEqual([[entry, undefined], [bad, undefined], [entry, undefined]]);

    const failedUrls = new Set([bad]);
    expect(() => db.transaction(() => {
      initial.commit(failedUrls);
      throw new Error('snapshot not committed');
    })()).toThrow('snapshot not committed');
    await fetch(stagePageCache(db, 'site', base), entry);
    initial.commit(failedUrls);
    const next = stagePageCache(db, 'site', base);
    await expect(fetch(next, entry)).resolves.toMatchObject({ body: 'Shared fixture' });
    await fetch(next, bad);
    await fetch(stagePageCache(db, 'other', base), entry);
    expect(requests).toEqual([[entry, undefined], [entry, '"v1"'], [bad, undefined], [entry, undefined]]);
  } finally {
    db.close();
  }
});
