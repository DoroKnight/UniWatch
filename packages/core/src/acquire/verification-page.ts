/** A verification endpoint is an access barrier and cannot identify an article. */
export function isVerificationPage(value: string | URL): boolean {
  const url = typeof value === 'string' ? URL.parse(value) : value;
  return url?.hostname === 'mp.weixin.qq.com' && url.pathname === '/mp/wappoc_appmsgcaptcha';
}
