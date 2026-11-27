import { expect, test } from 'vitest';
import {
  classifySiteLink, deriveSiteScope, findRelatedSubSites, normalizeScopedHttpUrl,
} from '../src/scope/site-scope.ts';

test('keeps a shared-host subscription within its own first path segment', () => {
  const scope = deriveSiteScope('https://www.swpu.edu.cn/scs/index.jsp#notice', [
    '/scs/index/tzgg.htm',
    '/scs/xsgz/tzgg.htm',
    '/scs/yjsjy/ssyjsds.htm',
    '/dean/',
  ]);

  expect(scope.entryUrl).toBe('https://www.swpu.edu.cn/scs/index.jsp');
  expect(classifySiteLink(scope, '/scs/info/1055/12682.htm', 'navigation')).toBe('in_scope');
  expect(classifySiteLink(scope, '/scs', 'navigation')).toBe('in_scope');
  expect(classifySiteLink(scope, '/scs-admissions/', 'navigation')).toBe('out_of_scope');
  expect(classifySiteLink(scope, '/dean/tzgg.htm', 'notice')).toBe('out_of_scope');
});

test('keeps a university homepage within its origin and reads other hosts only for linked notices', () => {
  const scope = deriveSiteScope('https://www.sjtu.edu.cn/');

  expect(scope.kind).toBe('same_origin');
  expect(classifySiteLink(scope, '/tg/index.html', 'navigation')).toBe('in_scope');
  expect(classifySiteLink(scope, 'https://jwc.sjtu.edu.cn/', 'navigation')).toBe('out_of_scope');
  expect(classifySiteLink(scope, 'https://jwc.sjtu.edu.cn/info/1257/129661.htm', 'notice'))
    .toBe('external_detail');
  expect(classifySiteLink(scope, 'https://www.sjtu.edu.cn:8443/tg/', 'notice')).toBe('out_of_scope');
});

test('uses the current document URL when classifying a relative notice link', () => {
  const scope = deriveSiteScope('https://www.swpu.edu.cn/scs/index.jsp', [
    '/scs/index/tzgg.htm',
    '/scs/xsgz/tzgg.htm',
  ]);
  const base = 'https://www.swpu.edu.cn/scs/index/tzgg.htm';

  expect(classifySiteLink(scope, '../info/1055/12682.htm', 'notice', base)).toBe('in_scope');
  expect(classifySiteLink(scope, '../../dean/tzgg.htm', 'navigation', base)).toBe('out_of_scope');
});

test('uses distinct navigation paths for shared-host scope evidence', () => {
  const scope = deriveSiteScope('https://cs.sjtu.edu.cn/news', [
    '/news/latest',
    '/news/latest#top',
    '/news/latest?from=nav',
    '/admissions/',
    '/research/',
  ]);

  expect(scope.kind).toBe('same_origin');
  expect(classifySiteLink(scope, '/admissions/', 'navigation')).toBe('in_scope');
  expect(classifySiteLink(scope, 'https://bkjw.cs.sjtu.edu.cn/', 'navigation')).toBe('out_of_scope');
});

test('discards URL forms whose path could resolve outside the classified segment', () => {
  const scope = deriveSiteScope('https://www.swpu.edu.cn/%73cs/index.jsp', [
    '/scs/index/tzgg.htm',
    '/scs/xsgz/tzgg.htm',
  ]);

  expect(scope.entryUrl).toBe('https://www.swpu.edu.cn/scs/index.jsp');
  expect(classifySiteLink(scope, '/scs/a%2Fb.htm', 'notice')).toBe('out_of_scope');
  expect(classifySiteLink(scope, '/scs/a%252Fb.htm', 'notice')).toBe('out_of_scope');
  expect(classifySiteLink(scope, 'mailto:office@example.edu', 'notice')).toBe('out_of_scope');
  expect(() => deriveSiteScope('https://user@example.edu/')).toThrow(TypeError);
});

test('upgrades same-host http links on an https base page without downgrading or touching custom ports', () => {
  const httpsBase = 'https://news.example.edu.cn/yw.htm';
  const scope = deriveSiteScope(httpsBase);

  expect(normalizeScopedHttpUrl('http://news.example.edu.cn/info/1002/123.htm', httpsBase).href)
    .toBe('https://news.example.edu.cn/info/1002/123.htm');
  expect(normalizeScopedHttpUrl('http://news.example.edu.cn:80/info/1002/124.htm', httpsBase).href)
    .toBe('https://news.example.edu.cn/info/1002/124.htm');
  expect(classifySiteLink(scope, 'http://news.example.edu.cn/info/1002/123.htm', 'notice', httpsBase))
    .toBe('in_scope');

  expect(classifySiteLink(scope, 'http://news.example.edu.cn:8080/info/1002/123.htm', 'notice', httpsBase))
    .toBe('out_of_scope');
  expect(classifySiteLink(scope, 'https://news.example.edu.cn:8443/info/1002/123.htm', 'notice', httpsBase))
    .toBe('out_of_scope');
  expect(classifySiteLink(scope, 'http://other.example.edu.cn/info/1.htm', 'notice', httpsBase))
    .toBe('external_detail');
  expect(classifySiteLink(scope, 'http://other.example.edu.cn/channel/', 'navigation', httpsBase))
    .toBe('out_of_scope');

  const httpBase = 'http://legacy.example.edu.cn/yw.htm';
  expect(normalizeScopedHttpUrl('https://legacy.example.edu.cn/info/1002/125.htm', httpBase).href)
    .toBe('https://legacy.example.edu.cn/info/1002/125.htm');
});

test('keeps same_origin scope when entry navigation shares a channel segment but entry items live outside it', () => {
  const dlmuLike = deriveSiteScope(
    'https://news.example.edu.cn/wzsy/zyxw.htm',
    ['/wzsy/zxdt.htm', '/wzsy/zhxw.htm', '/wzsy/xsky.htm'],
    ['/info/1476/836427.htm', '/info/1476/836367.htm'],
  );
  expect(dlmuLike.kind).toBe('same_origin');
  expect(dlmuLike.pathPrefix).toBe('/');

  const bfsuLike = deriveSiteScope(
    'https://news.example.edu.cn/list/4',
    ['/list/5', '/list/6', '/list/11'],
    ['/article/322015/cate/4', '/article/322013/cate/4'],
  );
  expect(bfsuLike.kind).toBe('same_origin');
  expect(bfsuLike.pathPrefix).toBe('/');

  const swpuLike = deriveSiteScope(
    'https://www.swpu.edu.cn/scs/index.jsp',
    ['/scs/index/tzgg.htm', '/scs/xsgz/tzgg.htm'],
    ['/scs/info/1055/12682.htm'],
  );
  expect(swpuLike.kind).toBe('path_prefix');
  expect(swpuLike.pathPrefix).toBe('/scs/');
});

test('findRelatedSubSites keeps same-institution sub-sites and filters auth or third-party hosts', () => {
  expect(findRelatedSubSites('https://www.cs.sjtu.edu.cn/news.html', [
    'https://www.cs.sjtu.edu.cn/',
    'https://jwc.sjtu.edu.cn/',
    'https://news.sjtu.edu.cn/',
    'https://jaccount.sjtu.edu.cn/',
    'https://vpn.sjtu.edu.cn/',
    'https://beian.miit.gov.cn/',
    'https://mp.weixin.qq.com/',
  ])).toEqual([
    { url: 'https://jwc.sjtu.edu.cn/', hostname: 'jwc.sjtu.edu.cn' },
    { url: 'https://news.sjtu.edu.cn/', hostname: 'news.sjtu.edu.cn' },
  ]);
});
