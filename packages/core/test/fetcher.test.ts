import { expect, test } from 'vitest';
import {
  createPageFetcher,
  FetchError,
  type FetchTransport,
  type ResolvedAddress,
} from '../src/acquire/fetcher.ts';
import { classifySiteLink, deriveSiteScope } from '../src/scope/site-scope.ts';
import { createSyntheticReplayFixture } from '../../../scripts/replay/src/replay-network.ts';

async function* chunksOf(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield part;
}

function makeFixedResolver(map: Record<string, readonly ResolvedAddress[]>) {
  const calls: string[] = [];
  const resolveHost = async (hostname: string) => {
    calls.push(hostname);
    const entry = map[hostname];
    if (!entry) throw new Error(`No DNS entry for ${hostname}`);
    return entry;
  };
  return { resolveHost, calls };
}

test('fetches the synthetic site entry page and preserves URLs, content type and fetch timestamp', async () => {
  const replay = await createSyntheticReplayFixture();
  const scope = deriveSiteScope(replay.entryUrl);
  const fetcher = createPageFetcher({
    now: () => new Date('2026-11-22T06:30:00.000Z'),
    network: replay.network,
  });

  const page = await fetcher.fetchPage({
    url: `${replay.entryUrl}#top`,
    scope,
    purpose: 'discover',
  });

  expect(page.status).toBe('ok');
  if (page.status !== 'ok') throw new Error('Expected ok response.');
  expect(page.requestUrl).toBe('https://campus.example/cs/');
  expect(page.finalUrl).toBe('https://campus.example/cs/');
  expect(page.contentType).toBe('text/html; charset=utf-8');
  expect(page.fetchedAt).toBe('2026-11-22T06:30:00.000Z');
  expect(page.body).toContain('示例大学计算机学院');
  expect(page.body).toContain('/cs/detail/scholarship');
  expect(page.scopeKind).toBe('in_scope');
  expect(page.allowDiscovery).toBe(true);
  expect(replay.requestedPaths).toEqual(['/cs/']);
});

test('follows manual in-scope redirects up to the cap and blocks out-of-scope or excessive redirects', async () => {
  const scope = deriveSiteScope('https://campus.example/cs/', [
    '/cs/slow',
    '/cs/gateway-timeout',
    '/cs/hang',
    '/engineering/',
  ]);
  expect(scope.kind).toBe('path_prefix');
  const requested: string[] = [];
  const resolver = makeFixedResolver({
    'campus.example': [{ address: '93.184.216.34', family: 4 }],
    'other.example': [{ address: '93.184.216.35', family: 4 }],
  });

  const transport: FetchTransport = async ({ url }) => {
    requested.push(url.href);
    switch (url.pathname) {
      case '/cs/old':
        return { status: 301, headers: { location: '/cs/mid' } };
      case '/cs/mid':
        return { status: 302, headers: { location: 'final?tab=1#sec' } };
      case '/cs/final':
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: chunksOf(Buffer.from('<p>ok</p>')),
        };
      case '/cs/to-sibling':
        return { status: 302, headers: { location: '/engineering/' } };
      case '/cs/to-external':
        return { status: 302, headers: { location: 'https://other.example/notice' } };
      case '/cs/loop':
        return { status: 302, headers: { location: '/cs/loop' } };
      case '/cs/bad-scheme':
        return { status: 302, headers: { location: 'file:///etc/passwd' } };
      default:
        return { status: 404, headers: {} };
    }
  };

  const fetcher = createPageFetcher({
    now: () => new Date('2026-11-22T06:30:00.000Z'),
    network: { resolveHost: resolver.resolveHost, transport },
  });

  const ok = await fetcher.fetchPage({ url: 'https://campus.example/cs/old', scope, purpose: 'list' });
  expect(ok.status).toBe('ok');
  if (ok.status !== 'ok') throw new Error('Expected ok.');
  expect(ok.requestUrl).toBe('https://campus.example/cs/old');
  expect(ok.finalUrl).toBe('https://campus.example/cs/final?tab=1');
  expect(ok.redirects).toBe(2);

  requested.length = 0;
  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/to-sibling', scope, purpose: 'list' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'out_of_scope' });
  expect(requested).toEqual(['https://campus.example/cs/to-sibling']);

  requested.length = 0;
  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/to-external', scope, purpose: 'list' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'out_of_scope' });
  expect(requested).toEqual(['https://campus.example/cs/to-external']);

  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/loop', scope, purpose: 'list' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'too_many_redirects' });

  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/bad-scheme', scope, purpose: 'list' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'invalid_url' });
});

test('validates resolved addresses on every hop and pins the validated IP to prevent DNS rebinding', async () => {
  const scope = deriveSiteScope('https://campus.example/cs/');
  let lookupCount = 0;
  const connectedAddresses: ResolvedAddress[] = [];

  const transport: FetchTransport = async ({ url, address }) => {
    connectedAddresses.push(address);
    if (url.pathname === '/cs/rebind-redirect') {
      return { status: 302, headers: { location: 'https://rebind-target.example/notice' } };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: chunksOf(Buffer.from('<p>pinned</p>')),
    };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async (hostname) => {
        lookupCount += 1;
        if (hostname === 'campus.example') {
          // A second lookup would rebind to loopback, proving only the first validated result is used.
          return lookupCount === 1
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '127.0.0.1', family: 4 }];
        }
        if (hostname === 'rebind-target.example') {
          return [{ address: '169.254.169.254', family: 4 }];
        }
        if (hostname === 'mixed.example') {
          return [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ];
        }
        if (hostname === 'v6-public.example') {
          return [{ address: '2001:da8:8000::1', family: 6 }];
        }
        if (hostname === 'v6-mapped-loopback.example') {
          return [{ address: '::ffff:127.0.0.1', family: 6 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
      transport,
    },
  });

  const ok = await fetcher.fetchPage({ url: 'https://campus.example/cs/', scope, purpose: 'discover' });
  expect(ok.status).toBe('ok');
  expect(lookupCount).toBe(1);
  expect(connectedAddresses).toEqual([{ address: '93.184.216.34', family: 4 }]);

  // Second request triggers lookupCount === 2 -> loopback -> blocked before transport.
  connectedAddresses.length = 0;
  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/', scope, purpose: 'discover' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });
  expect(connectedAddresses).toEqual([]);

  // Literal private/loopback/link-local IPs are blocked immediately.
  for (const blockedUrl of [
    'http://127.0.0.1/cs/',
    'http://10.0.0.1/cs/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/cs/',
    'http://[fc00::1]/cs/',
  ]) {
    const blockedScope = deriveSiteScope(blockedUrl);
    await expect(
      fetcher.fetchPage({ url: blockedUrl, scope: blockedScope, purpose: 'discover' }),
    ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });
  }

  // Mixed public + private DNS answer is rejected.
  const mixedScope = deriveSiteScope('https://mixed.example/');
  await expect(
    fetcher.fetchPage({ url: 'https://mixed.example/', scope: mixedScope, purpose: 'discover' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });

  // IPv4-mapped loopback IPv6 is rejected, while CERNET2 global IPv6 is allowed.
  const mappedScope = deriveSiteScope('https://v6-mapped-loopback.example/');
  await expect(
    fetcher.fetchPage({ url: 'https://v6-mapped-loopback.example/', scope: mappedScope, purpose: 'discover' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });

  const v6Scope = deriveSiteScope('https://v6-public.example/');
  const v6Ok = await fetcher.fetchPage({ url: 'https://v6-public.example/', scope: v6Scope, purpose: 'discover' });
  expect(v6Ok.status).toBe('ok');

  // Redirect target resolving to link-local IP is blocked before transport connects to it.
  lookupCount = 0;
  connectedAddresses.length = 0;
  await expect(
    fetcher.fetchPage({
      url: 'https://campus.example/cs/rebind-redirect',
      scope,
      purpose: 'detail',
      externalDetail: { allow: true },
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });
  expect(connectedAddresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
});

test('enforces the 2 MiB streaming cap and rejects unsupported binary content types', async () => {
  const scope = deriveSiteScope('https://campus.example/cs/');
  let aborted = false;
  let chunksPulled = 0;
  const oneMiB = Buffer.alloc(1024 * 1024, 0x61);

  const transport: FetchTransport = async ({ url }) => {
    aborted = false;
    chunksPulled = 0;
    if (url.pathname === '/cs/exact-2mib') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: chunksOf(oneMiB, oneMiB),
      };
    }
    if (url.pathname === '/cs/over-2mib') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: (async function* () {
          for (let i = 0; i < 5; i += 1) {
            chunksPulled += 1;
            yield oneMiB;
          }
        })(),
        abort: () => { aborted = true; },
      };
    }
    return {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
      body: (async function* () {
        chunksPulled += 1;
        yield Buffer.from('%PDF-1.7');
      })(),
      abort: () => { aborted = true; },
    };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  const exact = await fetcher.fetchPage({ url: 'https://campus.example/cs/exact-2mib', scope, purpose: 'detail' });
  expect(exact.status).toBe('ok');
  if (exact.status === 'ok') expect(exact.body.length).toBe(2 * 1024 * 1024);

  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/over-2mib', scope, purpose: 'detail' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'response_too_large' });
  expect(aborted).toBe(true);
  expect(chunksPulled).toBe(3);

  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/files/apply.pdf', scope, purpose: 'detail' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'unsupported_content_type' });
  expect(aborted).toBe(true);
  expect(chunksPulled).toBe(0);
});

test('handles timeouts, external cancellation, and HTTP error status codes against the synthetic fixture', async () => {
  const replay = await createSyntheticReplayFixture();
  const scope = deriveSiteScope(replay.entryUrl);
  const fetcher = createPageFetcher({
    timeoutMs: 80,
    network: replay.network,
  });

  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/hang', scope, purpose: 'list' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'timeout' });

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 15);
  await expect(
    fetcher.fetchPage({
      url: 'https://campus.example/cs/slow',
      scope,
      purpose: 'list',
      timeoutMs: 1_000,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'aborted' });

  await expect(
    fetcher.fetchPage({ url: 'https://campus.example/cs/gateway-timeout', scope, purpose: 'list' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'http_error', httpStatus: 504 });
});

test('sends conditional headers and handles 304 Not Modified responses', async () => {
  const scope = deriveSiteScope('https://campus.example/cs/');
  let capturedHeaders: Readonly<Record<string, string>> = {};

  const transport: FetchTransport = async ({ headers }) => {
    capturedHeaders = headers;
    if (headers['if-none-match'] === '"v1"') {
      return {
        status: 304,
        headers: { etag: '"v1"', 'last-modified': 'Sun, 22 Nov 2026 06:00:00 GMT' },
      };
    }
    return {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        etag: '"v1"',
        'last-modified': 'Sun, 22 Nov 2026 06:00:00 GMT',
      },
      body: chunksOf(Buffer.from('<p>fresh</p>')),
    };
  };

  const fetcher = createPageFetcher({
    now: () => new Date('2026-11-22T06:30:00.000Z'),
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  const first = await fetcher.fetchPage({ url: 'https://campus.example/cs/detail/scholarship', scope, purpose: 'detail' });
  expect(first.status).toBe('ok');
  expect(first.etag).toBe('"v1"');
  expect(first.lastModified).toBe('Sun, 22 Nov 2026 06:00:00 GMT');

  const second = await fetcher.fetchPage({
    url: 'https://campus.example/cs/detail/scholarship',
    scope,
    purpose: 'detail',
    ifNoneMatch: first.etag,
    ifModifiedSince: first.lastModified,
  });
  expect(capturedHeaders['if-none-match']).toBe('"v1"');
  expect(capturedHeaders['if-modified-since']).toBe('Sun, 22 Nov 2026 06:00:00 GMT');
  expect(second).toEqual({
    status: 'not_modified',
    httpStatus: 304,
    requestUrl: 'https://campus.example/cs/detail/scholarship',
    finalUrl: 'https://campus.example/cs/detail/scholarship',
    fetchedAt: '2026-11-22T06:30:00.000Z',
    etag: '"v1"',
    lastModified: 'Sun, 22 Nov 2026 06:00:00 GMT',
    scopeKind: 'in_scope',
    allowDiscovery: true,
    redirects: 0,
  });
});

test('does not treat metadata classification as authorization and enforces D1 single-hop external detail budget', async () => {
  const scope = deriveSiteScope('https://campus.example/cs/', [
    '/cs/slow',
    '/cs/gateway-timeout',
    '/cs/hang',
    '/engineering/',
  ]);
  expect(scope.kind).toBe('path_prefix');
  const externalUrl = 'https://jwc.example/info/123.htm';
  expect(classifySiteLink(scope, externalUrl, 'notice')).toBe('external_detail');

  const requested: string[] = [];
  const transport: FetchTransport = async ({ url }) => {
    requested.push(url.href);
    if (url.href === 'http://jwc.example/info/123.htm') {
      return { status: 301, headers: { location: 'https://jwc.example/info/123.htm' } };
    }
    if (url.href === 'https://jwc.example/chain') {
      return { status: 302, headers: { location: 'https://third.example/notice' } };
    }
    if (url.href === 'https://jwc.example/bounce-sibling') {
      return { status: 302, headers: { location: 'https://campus.example/engineering/' } };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: chunksOf(Buffer.from('<h1>外链通知</h1>')),
    };
  };

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport,
    },
  });

  // Metadata classification alone does not authorize fetching an external detail.
  await expect(
    fetcher.fetchPage({ url: externalUrl, scope, purpose: 'detail' }),
  ).rejects.toSatisfy((err: unknown) => err instanceof FetchError && err.code === 'unauthorized_external_detail');
  expect(requested).toEqual([]);

  // Discovery/list requests can never use D1 external detail authorization.
  await expect(
    fetcher.fetchPage({
      url: externalUrl,
      scope,
      purpose: 'list',
      externalDetail: { allow: true },
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'out_of_scope' });
  expect(requested).toEqual([]);

  // Zero remaining hop budget is rejected.
  await expect(
    fetcher.fetchPage({
      url: externalUrl,
      scope,
      purpose: 'detail',
      externalDetail: { allow: true, maxHops: 0 },
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'external_hop_exceeded' });

  // Explicit D1 authorization succeeds for a single external host (including same-host HTTPS upgrade)
  // and disables discovery on the returned page.
  const fetched = await fetcher.fetchPage({
    url: 'http://jwc.example/info/123.htm',
    scope,
    purpose: 'detail',
    externalDetail: { allow: true },
  });
  expect(fetched.status).toBe('ok');
  expect(fetched.finalUrl).toBe('https://jwc.example/info/123.htm');
  expect(fetched.scopeKind).toBe('external_detail');
  expect(fetched.allowDiscovery).toBe(false);

  // Redirecting from the external host to a second external host exceeds the D1 single-hop budget.
  requested.length = 0;
  await expect(
    fetcher.fetchPage({
      url: 'https://jwc.example/chain',
      scope,
      purpose: 'detail',
      externalDetail: { allow: true },
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'external_hop_exceeded' });
  expect(requested).toEqual(['https://jwc.example/chain']);

  // Redirecting from an external host to an out-of-scope sibling path on the subscribed host is blocked.
  requested.length = 0;
  await expect(
    fetcher.fetchPage({
      url: 'https://jwc.example/bounce-sibling',
      scope,
      purpose: 'detail',
      externalDetail: { allow: true },
    }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'out_of_scope' });
  expect(requested).toEqual(['https://jwc.example/bounce-sibling']);
});

test('sniffs HTML meta charset for gb2312/gb18030 bodies when HTTP Content-Type omits charset and respects explicit HTTP charset', async () => {
  const scope = deriveSiteScope('https://legacy.campus.example/');
  const gbBytes = Buffer.from([0xB2, 0xE2, 0xCA, 0xD4, 0xB7, 0xA2, 0xB2, 0xBC]); // "测试发布" in GB2312/GB18030
  const gbPayload = Buffer.concat([
    Buffer.from('<!doctype html><html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312" /></head><body><h1>'),
    gbBytes,
    Buffer.from('</h1></body></html>'),
  ]);
  const utf8WithStaleMeta = Buffer.from(
    '<!doctype html><html><head><meta charset="gb2312"></head><body><h1>测试UTF8优先</h1></body></html>',
    'utf8',
  );

  const fetcher = createPageFetcher({
    network: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async ({ url }) => ({
        status: 200,
        headers: url.pathname === '/utf8.html'
          ? { 'content-type': 'text/html; charset=utf-8' }
          : { 'content-type': 'text/html' },
        body: chunksOf(url.pathname === '/utf8.html' ? utf8WithStaleMeta : gbPayload),
      }),
    },
  });

  const gbPage = await fetcher.fetchPage({ url: 'https://legacy.campus.example/list.html', scope, purpose: 'discover' });
  expect(gbPage.status).toBe('ok');
  if (gbPage.status === 'ok') expect(gbPage.body).toContain('<h1>测试发布</h1>');

  const utf8Page = await fetcher.fetchPage({ url: 'https://legacy.campus.example/utf8.html', scope, purpose: 'discover' });
  expect(utf8Page.status).toBe('ok');
  if (utf8Page.status === 'ok') expect(utf8Page.body).toContain('<h1>测试UTF8优先</h1>');
});

test('allowFakeIpProxy opts DNS-resolved TUN proxy fake-IPs in while keeping literal IPs and private/loopback/metadata blocked', async () => {
  const resolveHost = async (hostname: string) => {
    if (hostname === 'mihomo.example') {
      return [
        { address: '28.0.0.135', family: 4 as const },
        { address: '2001:2::81', family: 6 as const },
      ];
    }
    if (hostname === 'clash198.example') {
      return [{ address: '198.18.0.12', family: 4 as const }];
    }
    if (hostname === 'mixed-private.example') {
      return [
        { address: '198.18.0.12', family: 4 as const },
        { address: '10.0.0.5', family: 4 as const },
      ];
    }
    if (hostname === 'metadata-mix.example') {
      return [
        { address: '198.18.0.12', family: 4 as const },
        { address: '169.254.169.254', family: 4 as const },
      ];
    }
    return [{ address: '127.0.0.1', family: 4 as const }];
  };
  const okTransport: FetchTransport = async () => ({
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: chunksOf(Buffer.from('<html><body>ok</body></html>')),
  });

  // Strict default rejects 2001:2::81 and 198.18.0.12.
  const strictFetcher = createPageFetcher({
    network: { resolveHost, transport: okTransport },
  });
  await expect(
    strictFetcher.fetchPage({ url: 'https://mihomo.example/', scope: deriveSiteScope('https://mihomo.example/'), purpose: 'discover' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });
  await expect(
    strictFetcher.fetchPage({ url: 'https://clash198.example/', scope: deriveSiteScope('https://clash198.example/'), purpose: 'discover' }),
  ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });

  // Desktop TUN opt-in allows DNS-resolved Fake-IPs only.
  const proxyFetcher = createPageFetcher({
    network: { allowFakeIpProxy: true, resolveHost, transport: okTransport },
  });
  const mihomoRes = await proxyFetcher.fetchPage({
    url: 'https://mihomo.example/',
    scope: deriveSiteScope('https://mihomo.example/'),
    purpose: 'discover',
  });
  expect(mihomoRes.status).toBe('ok');
  const clashRes = await proxyFetcher.fetchPage({
    url: 'https://clash198.example/',
    scope: deriveSiteScope('https://clash198.example/'),
    purpose: 'discover',
  });
  expect(clashRes.status).toBe('ok');

  // Literal Fake-IP URLs and private/loopback/metadata DNS mixes remain blocked.
  for (const blockedUrl of ['http://198.18.0.1/', 'http://[2001:2::1]/', 'https://mixed-private.example/', 'https://metadata-mix.example/', 'https://loopback.example/']) {
    await expect(
      proxyFetcher.fetchPage({ url: blockedUrl, scope: deriveSiteScope(blockedUrl), purpose: 'discover' }),
    ).rejects.toMatchObject({ name: 'FetchError', code: 'blocked_address' });
  }
});
