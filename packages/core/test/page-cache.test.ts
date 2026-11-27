import { expect, test } from 'vitest';
import { createPageFetcher, type FetchedPage, type FetchTransport } from '../src/acquire/fetcher.ts';
import { createCachedPageFetcher, type PageCache } from '../src/acquire/page-cache.ts';
import { deriveSiteScope } from '../src/scope/site-scope.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

const entry = 'https://campus.example/cs/';
const scope = deriveSiteScope(entry);
const html = { 'content-type': 'text/html; charset=utf-8' };
const address = [{ address: '93.184.216.34', family: 4 as const }];

function memoryCache(): PageCache {
  const pages = new Map<string, FetchedPage>();
  return {
    read: (key) => pages.get(key),
    write(key, value) {
      if (value) pages.set(key, value);
      else pages.delete(key);
    },
  };
}

async function* body(text: string) {
  yield Buffer.from(text);
}

test('reuses a confirmed 304 for the listing and fetches a changed detail independently', async () => {
  const cache = memoryCache();
  const origin = await createSyntheticReplayFixture();
  const updated = await createSyntheticReplayFixture({ variant: 'updated' });
  const replies: number[] = [];
  function wrap(network: typeof origin.network) {
    const transport = network.transport;
    if (!transport) throw new Error('Replay transport is required.');
    return createCachedPageFetcher(createPageFetcher({
      cachePartition: 'synthetic',
      network: {
        ...network,
        async transport(request) {
          const result = await transport(request);
          replies.push(result.status);
          return result;
        },
      },
    }), cache);
  }

  const list = { url: entry, scope, purpose: 'discover' as const };
  const detail = { url: new URL('detail/scholarship', entry).href, scope, purpose: 'detail' as const };
  const first = wrap(origin.network);
  const initialList = await first.fetchPage(list);
  await expect(first.fetchPage(detail)).resolves.toMatchObject({ body: expect.stringContaining('24 日') });

  const second = wrap(updated.network);
  if (initialList.status !== 'ok') throw new Error('A parsed listing is required.');
  await expect(second.fetchPage(list)).resolves.toMatchObject({ status: 'ok', body: initialList.body });
  await expect(second.fetchPage(detail)).resolves.toMatchObject({ body: expect.stringContaining('28 日') });
  expect(replies).toEqual([200, 200, 304, 200]);
});

test('sends a persisted validator only to the same-origin, exact previous final URL', async () => {
  const requests: Array<[string, string | undefined]> = [];
  let target = '/cs/a';
  const transport: FetchTransport = async ({ url, headers }) => {
    requests.push([url.href, headers['if-none-match']]);
    if (url.href === entry) return { status: 302, headers: { location: target } };
    if (headers['if-none-match']) return { status: 304, headers: { etag: '"shared"' } };
    return { status: 200, headers: { ...html, etag: '"shared"' }, body: body(url.href) };
  };
  const fetcher = createCachedPageFetcher(createPageFetcher({
    cachePartition: 'redirect-test',
    network: { resolveHost: async () => address, transport },
  }), memoryCache());
  const detail = { url: entry, scope, purpose: 'detail' as const, externalDetail: { allow: true } };
  await fetcher.fetchPage(detail);
  await expect(fetcher.fetchPage(detail)).resolves.toMatchObject({ body: entry + 'a' });
  expect(requests.splice(0)).toEqual([[entry, undefined], [entry + 'a', undefined],
    [entry, undefined], [entry + 'a', '"shared"']]);

  target = '/cs/b';
  await expect(fetcher.fetchPage(detail)).resolves.toMatchObject({ body: entry + 'b' });
  expect(requests.splice(0)).toEqual([[entry, undefined], [entry + 'b', undefined]]);

  target = 'https://external.example/notice';
  await expect(fetcher.fetchPage(detail)).resolves.toMatchObject({ body: target, allowDiscovery: false });
  await fetcher.fetchPage(detail);
  expect(requests).toEqual([[entry, undefined], [target, undefined], [entry, undefined], [target, undefined]]);
});

test('retries one unexpected 304 without validators and reports failure if there is still no response body', async () => {
  const sent: Array<string | undefined> = [];
  const fetcher = createCachedPageFetcher(createPageFetcher({
    cachePartition: 'missing-representation',
    network: {
      resolveHost: async () => address,
      async transport({ headers }) {
        sent.push(headers['if-none-match']);
        return { status: 304, headers: {} };
      },
    },
  }), memoryCache());
  await expect(fetcher.fetchPage({ url: entry, scope, purpose: 'discover' }))
    .rejects.toMatchObject({ code: 'http_error', httpStatus: 304 });
  expect(sent).toEqual([undefined, undefined]);
});

test('retries an incompatible 304 and keeps distinct request configurations apart', async () => {
  const cache = memoryCache();
  const sent: Array<string | undefined> = [];
  let varyOn304 = false;
  const transport: FetchTransport = async ({ headers }) => {
    sent.push(headers['if-none-match']);
    if (headers['if-none-match']) {
      return { status: 304, headers: varyOn304 ? { vary: 'Accept-Language' } : {} };
    }
    return { status: 200, headers: { ...html, etag: '"one"' }, body: body(headers['user-agent']) };
  };
  function wrap(userAgent: string) {
    return createCachedPageFetcher(createPageFetcher({
      userAgent, cachePartition: 'config-test', network: { resolveHost: async () => address, transport },
    }), cache);
  }
  const request = { url: entry, scope, purpose: 'discover' as const };
  await wrap('First').fetchPage(request);
  await expect(wrap('Second').fetchPage(request)).resolves.toMatchObject({ body: 'Second' });
  varyOn304 = true;
  await expect(wrap('First').fetchPage(request)).resolves.toMatchObject({ body: 'First' });
  expect(sent).toEqual([undefined, undefined, '"one"', undefined]);
});

test('takes the body of a new 200 even when the server reuses an ETag, and discards no-store representations', async () => {
  const sent: Array<string | undefined> = [];
  let text = 'Original';
  const responseHeaders: Record<string, string> = { ...html, etag: '"one"' };
  const fetcher = createCachedPageFetcher(createPageFetcher({
    cachePartition: 'changed-200',
    network: {
      resolveHost: async () => address,
      async transport({ headers }) {
        sent.push(headers['if-none-match']);
        return { status: 200, headers: responseHeaders, body: body(text) };
      },
    },
  }), memoryCache());
  const request = { url: entry, scope, purpose: 'discover' as const };
  await expect(fetcher.fetchPage(request)).resolves.toMatchObject({ body: 'Original' });
  text = 'New body';
  responseHeaders['cache-control'] = 'private, no-store';
  await expect(fetcher.fetchPage(request)).resolves.toMatchObject({ body: 'New body' });
  await expect(fetcher.fetchPage(request)).resolves.toMatchObject({ body: 'New body' });
  expect(sent).toEqual([undefined, '"one"', undefined]);
});
