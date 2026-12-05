/** A verification endpoint is an access barrier and cannot identify an article. */
export function isVerificationPage(value: string | URL): boolean {
  const url = typeof value === 'string' ? URL.parse(value) : value;
  return url?.hostname === 'mp.weixin.qq.com' && url.pathname === '/mp/wappoc_appmsgcaptcha';
}

/** Matches WeChat Official Account article URLs (`mp.weixin.qq.com/s...`). */
export function isWeChatArticleUrl(value: string | URL): boolean {
  const url = typeof value === 'string' ? URL.parse(value) : value;
  if (!url) return false;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.hostname.toLowerCase() !== 'mp.weixin.qq.com') return false;
  return url.pathname === '/s' || url.pathname.startsWith('/s/');
}

/** Detects HTTP 200 inline WeChat anti-bot/verification pages without false-positiving on real articles. */
export function isWeChatVerificationHtml(url: string | URL, html: string): boolean {
  const parsed = typeof url === 'string' ? URL.parse(url) : url;
  if (parsed?.hostname.toLowerCase() !== 'mp.weixin.qq.com') return false;
  if (html.includes('id="js_content"') || html.includes("id='js_content'") || /\bid\s*=\s*["']js_content["']/i.test(html)) {
    return false;
  }
  if (/wappoc_appmsgcaptcha|secitptpage/i.test(html)) return true;
  if (html.includes('环境异常') && /(?:安全验证|去验证|weui-msg)/i.test(html)) return true;
  if (html.includes('访问过于频繁') && /验证/.test(html)) return true;
  return false;
}
