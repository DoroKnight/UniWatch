import { expect, test } from 'vitest';
import { isVerificationPage } from '../src/acquire/verification-page.ts';
import {
  createPublicationWindow,
  labelledPublicationValue,
  normalizeYmdDate,
  parseDateStringToYmd,
  parseStandaloneDate,
  verifyPublicationDate,
} from '../src/parse/date-verifier.ts';
import {
  cleanHtmlText,
  cleanLine,
  decodeHtmlEntities,
  getAttr,
  isAttachmentUrl,
  isLikelyChannelOnlyUrl,
  stripScriptsAndComments,
  tryResolveScopedUrl,
} from '../src/parse/html-text.ts';

test('date-verifier normalizes calendar dates, timezones, RFC-2822 dates, and standalone dates', () => {
  expect(normalizeYmdDate('2024', '2', '29')).toBe('2024-02-29');
  expect(normalizeYmdDate('2026', '2', '29')).toBeNull();
  expect(normalizeYmdDate('1989', '12', '31')).toBeNull();
  expect(normalizeYmdDate('1990', '1', '1')).toBe('1990-01-01');
  expect(normalizeYmdDate('2100', '12', '31')).toBe('2100-12-31');
  expect(normalizeYmdDate('2101', '1', '1')).toBeNull();

  // ISO timestamp with UTC offset crosses calendar midnight in Asia/Shanghai.
  expect(parseDateStringToYmd('2026-11-22T20:30:00Z', 'Asia/Shanghai')).toBe('2026-11-23');
  expect(parseDateStringToYmd('2026-11-22T20:30:00Z', 'UTC')).toBe('2026-11-22');
  expect(parseDateStringToYmd('Mon, 23 Nov 2026 01:15:00 +0800', 'UTC')).toBe('2026-11-22');
  expect(parseDateStringToYmd('31 Feb 2026 12:00:00 +0000', 'UTC')).toBeNull();

  expect(parseStandaloneDate('【2026-11-24】', 'Asia/Shanghai')).toBe('2026-11-24');
  expect(parseStandaloneDate('（2026年11月24日）', 'Asia/Shanghai')).toBe('2026-11-24');
  expect(parseStandaloneDate('发布于 2026-11-24', 'Asia/Shanghai')).toBeNull();
});

test('date-verifier extracts labelled publication values, publication windows, and resolves evidence conflicts', () => {
  expect(labelledPublicationValue('添加时间：2026-11-24 10:00')).toBe('2026-11-24 10:00');
  expect(labelledPublicationValue('Published on 2026-11-24')).toBe('2026-11-24');
  expect(labelledPublicationValue('2026-11-24 发布')?.trim()).toBe('2026-11-24');
  expect(labelledPublicationValue('2026-11-24 09:30 published')).toBe('2026-11-24 09:30');
  expect(labelledPublicationValue('活动时间：2026-11-28')).toBeUndefined();

  expect(createPublicationWindow('2026-11-22T20:00:00Z', 'Asia/Shanghai')).toEqual({
    start: '2026-11-21',
    end: '2026-11-23',
  });
  expect(() => createPublicationWindow('2026-11-22', 'Asia/Shanghai')).toThrow(TypeError);

  expect(verifyPublicationDate([
    { source: 'unknown:source', value: '2026-11-20' },
    { source: 'list:item_text', value: '2026-11-21' },
    { source: 'detail:meta', value: '2026-11-24' },
  ], 'Asia/Shanghai')).toEqual({
    publishedAt: '2026-11-24',
    publishedEvidence: 'detail:meta',
  });

  // Conflicting dates at the same highest priority fail closed.
  expect(verifyPublicationDate([
    { source: 'detail:meta', value: '2026-11-24' },
    { source: 'detail:jsonld', value: '2026-11-25' },
  ], 'Asia/Shanghai')).toEqual({ publishedAt: null });
});

test('html-text decodes entities safely, parses attributes cleanly, and classifies URLs', () => {
  expect(decodeHtmlEntities('<![CDATA[A &amp; B &#65; &#x42; &#99999999; &#x110000;]]>'))
    .toBe('A & B A B &#99999999; &#x110000;');
  expect(cleanHtmlText('<script>alert(1)</script><!-- hide --><p>第一行&nbsp;第二行</p>'))
    .toBe('第一行 第二行');
  expect(cleanLine('  hello \n\t world  ')).toBe('hello world');
  expect(stripScriptsAndComments('<div>a</div><style>.x{}</style><!-- c --><span>b</span>'))
    .toBe('<div>a</div><span>b</span>');

  expect(getAttr('<a :href="dynamicUrl" v-bind:href="x" href="/info/1.htm?a=1&amp;b=2">', 'href'))
    .toBe('/info/1.htm?a=1&b=2');

  expect(tryResolveScopedUrl('/info/101.htm', 'https://news.example.edu.cn/list.htm'))
    .toBe('https://news.example.edu.cn/info/101.htm');
  expect(tryResolveScopedUrl('javascript:void(0)', 'https://news.example.edu.cn/')).toBeUndefined();
  expect(tryResolveScopedUrl('/user/login.jsp', 'https://news.example.edu.cn/')).toBeUndefined();
  expect(tryResolveScopedUrl('/system/_visitcount?id=1', 'https://news.example.edu.cn/')).toBeUndefined();

  expect(isAttachmentUrl('https://campus.example/files/form.docx?v=1')).toBe(true);
  expect(isAttachmentUrl('https://campus.example/system/_content/download.jsp?id=1')).toBe(true);
  expect(isAttachmentUrl('https://campus.example/_upload/article/files/guide.pdf')).toBe(true);
  expect(isAttachmentUrl('https://campus.example/info/101.htm')).toBe(false);

  expect(isLikelyChannelOnlyUrl('https://campus.example/tzgg.htm')).toBe(true);
  expect(isLikelyChannelOnlyUrl('https://campus.example/list.jsp?urltype=tree.TreeTempUrl&wbtreeid=10')).toBe(true);
  expect(isLikelyChannelOnlyUrl('https://campus.example/info/101.htm')).toBe(false);
});

test('isVerificationPage identifies WeChat captcha URLs and ignores articles or malformed input', () => {
  expect(isVerificationPage('https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=abc')).toBe(true);
  expect(isVerificationPage(new URL('https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha'))).toBe(true);
  expect(isVerificationPage('https://mp.weixin.qq.com/s/valid-article-id')).toBe(false);
  expect(isVerificationPage('not a valid url')).toBe(false);
});
