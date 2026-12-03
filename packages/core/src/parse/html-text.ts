import { normalizeScopedHttpUrl } from '../scope/site-scope.ts';

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  copy: '©',
};

export const ATTACHMENT_EXT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|wps|zip|rar|7z|tar|gz|csv|txt|odt|ods)(?:$|\?)/i;
export const CHANNEL_PATH_RE = /(?:\/|^)(?:list\d*|index(?:_\d+)?|main|tzgg|tztg|xwtg|xwzx|xwsd)\.(?:htm|html|jsp|psp)(?:$|\?)/i;
export const TREE_LIST_QUERY_RE = /(?:list|ndList|dpzw|bdliebiao|sdliebiao)\.jsp\?urltype=tree\.TreeTempUrl/i;
export const AUTH_OR_ACTION_RE = /(?:^javascript:|^mailto:|^tel:|^#|login|logout|slogin|(?<!re)search|soso\.html|(?<![a-z])(?:print|close)(?![a-z])|_visitcount)/i;

export function cleanLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (full, dec, hex, named) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      const key = String(named).toLowerCase();
      return NAMED_ENTITIES[key] ?? full;
    });
}

export function cleanHtmlText(fragment: string): string {
  return decodeHtmlEntities(
    fragment
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(?:script|style|noscript)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript)>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[\u00a0\u2002\u2003\u3000\s]+/g, ' ')
    .trim();
}

export function stripScriptsAndComments(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:script|style|noscript)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript)>/gi, '');
}

export function getAttr(tagHtml: string, attrName: string): string | undefined {
  const re = new RegExp(`(?<=\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const match = re.exec(tagHtml);
  if (!match) return undefined;
  const raw = match[1] ?? match[2] ?? match[3] ?? '';
  return decodeHtmlEntities(raw).trim();
}

export function tryResolveScopedUrl(rawHref: string | undefined, baseUrl: string): string | undefined {
  if (!rawHref) return undefined;
  const trimmed = rawHref.trim();
  if (!trimmed || AUTH_OR_ACTION_RE.test(trimmed)) return undefined;
  try {
    return normalizeScopedHttpUrl(trimmed, baseUrl).href;
  } catch {
    return undefined;
  }
}

export function isAttachmentUrl(url: string): boolean {
  return ATTACHMENT_EXT_RE.test(url)
    || url.includes('/system/_content/download.jsp')
    || url.includes('/_upload/article/files/');
}

export function isLikelyChannelOnlyUrl(url: string): boolean {
  return CHANNEL_PATH_RE.test(url) || TREE_LIST_QUERY_RE.test(url);
}
