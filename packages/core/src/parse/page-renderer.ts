import { load } from 'cheerio';
import { FetchError } from '../acquire/fetcher.ts';
import { cleanHtmlText, getAttr, stripScriptsAndComments, type ParsedListPage } from './list-parser.ts';

export interface PageRendererInput {
  readonly url: string;
  readonly stage: 'discover' | 'list';
  readonly html: string;
  readonly signal: AbortSignal;
}

/**
 * Trusted host hook for an already fetched HTML document. The host isolates its renderer from
 * ambient credentials and network access, cancels work on `signal`, and returns DOM HTML for the same URL.
 */
export interface PageRenderer {
  render(page: PageRendererInput): Promise<string>;
}

export interface PageRenderingOptions {
  readonly pageRenderer?: PageRenderer;
  readonly maxRenderedPages?: number;
  readonly renderTimeoutMs?: number;
}

const maxHtmlBytes = 2 * 1024 * 1024;

export function hasUsableListing(page: ParsedListPage, stage: PageRendererInput['stage']): boolean {
  return page.items.length > 0 || Boolean(page.nextPageUrl) || (stage === 'discover' && page.channelLinks.length > 0);
}

type PageRenderingTarget =
  | { kind: 'framework' }
  | { kind: 'async_listing'; id: string; ids?: readonly string[] }
  | { kind: 'client_template' };

/** Detect a content mount and the bootstrap or request which populates it. */
export function detectPageRendering(contentType: string, html: string): PageRenderingTarget | undefined {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  if (mime !== 'text/html' && mime !== 'application/xhtml+xml') return;
  const staticHtml = stripScriptsAndComments(html);
  const emptyMount = /<(div|main|section)\b[^>]*\sid\s*=\s*(?:"(?:app|root|__next|__nuxt)"|'(?:app|root|__next|__nuxt)'|(?:app|root|__next|__nuxt)(?=[\s>]))[^>]*>\s*<\/\1\s*>/i;

  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(staticHtml)?.[1] ?? '';
  if (/^(?:统一身份认证|登录|sign\s*in|log\s*in|single sign-on)(?:$|\s*[-|：:])/i.test(cleanHtmlText(title)) ||
    /<input\b[^>]*\stype\s*=\s*(?:"password"|'password'|password(?=[\s>]))/i.test(staticHtml)) {
    return;
  }
  const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const frameworkMount = emptyMount.test(staticHtml) &&
    !/暂无(?:通知|公告|消息|记录|数据)|(?:no (?:notices?|announcements?|results?) (?:found|available))/i.test(cleanHtmlText(staticHtml));
  const templates = new Map<string, string>();
  const scripts: string[] = [];
  for (const [, tag, source] of htmlWithoutComments.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/gi)) {
    const id = getAttr(tag, 'id');
    const src = getAttr(tag, 'src');
    const type = getAttr(tag, 'type') ?? '';
    if (frameworkMount && (id === '__NEXT_DATA__' || id === '__NUXT_DATA__')) return { kind: 'framework' };
    if (frameworkMount && src && (/^module$/i.test(type) ||
      /(?:\/(?:_next|_nuxt)\/|(?:^|\/)(?:app|main|bundle)[.-][^/]*\.m?js(?:[?#]|$))/i.test(src) ||
      /(?:^|\/)(?:app|main|bundle)\.m?js(?:[?#]|$)/i.test(src))) return { kind: 'framework' };
    if (id && /^(?:text\/(?:html|x-template|x-handlebars-template))$/i.test(type)) templates.set(id, source);
    if (!src && /^(?:|module|(?:text|application)\/javascript)$/i.test(type)) scripts.push(source);
  }

  const allEmptyTargets = new Set([...staticHtml.matchAll(
    /<(div|main|section|tbody)\b[^>]*\sid\s*=\s*(["'])([a-z][\w-]*)\2[^>]*>\s*<\/\1\s*>/gi,
  )].map(([, , , id]) => id).filter((id) =>
    !/related|recommend|sidebar|suggest|footer|header|menu|nav|hot|banner|login|crumb|bread/i.test(id)
    && !/^(?:head|sec)(?:place)?$/i.test(id)));
  const namedEmptyTargets = new Set([...allEmptyTargets].filter((id) =>
    /list|result|records|notices|items|vacancies/i.test(id)));
  if (allEmptyTargets.size > 0) {
    const namedMatches = new Set<string>();
    const templateMatches = new Set<string>();
    for (const script of scripts) {
      if (!/(?:\bfetch\s*\(|(?:\$|\bjQuery)\s*\.\s*(?:ajax|getJSON|get|post)\s*\()/i.test(script)) continue;
      for (const [, , target] of script.matchAll(
        /\bgetElementById\s*\(\s*(["'])([\w-]+)\1\s*\)\s*\.\s*innerHTML\s*=(?!=)/g,
      )) {
        if (namedEmptyTargets.has(target)) namedMatches.add(target);
      }
      for (const match of script.matchAll(/\btplt\s*\.\s*draw\s*\(\s*(["'])([\w-]+)\1\s*,/g)) {
        const template = match[2];
        const id = template + 'Place';
        const tplSource = templates.get(template);
        if (tplSource === undefined) continue;
        if (namedEmptyTargets.has(id)) {
          namedMatches.add(id);
          continue;
        }
        if (!allEmptyTargets.has(id)) continue;
        const hasLinkMarkup = /<a\b[^>]*\bhref\s*=\s*["'](?![\s"'#]|javascript:)/i.test(tplSource);
        const argStart = (match.index ?? 0) + match[0].length;
        const argSlice = script.slice(argStart, argStart + 240);
        const hasListPayload = /\b(?:\w*list|records|rows|items|notices|news|articles|dataList|pageList|vacancies)\b/i.test(argSlice);
        if (hasLinkMarkup && hasListPayload) templateMatches.add(id);
      }
    }
    const candidateIds = [...new Set([...namedMatches, ...templateMatches])];
    if (candidateIds.length > 0) {
      return { kind: 'async_listing', id: candidateIds[0]!, ids: candidateIds };
    }
  }

  const hasLoopDirective = /\s(?:v-for|ng-repeat|\*ngFor|x-for)\s*=\s*(?:"[^"]+"|'[^']+')/i.test(staticHtml);
  if (
    hasLoopDirective
    && (/\{\{[^}]{1,120}\}\}/.test(staticHtml) || /\s(?::|v-bind:|ng-|\[)href\s*=/i.test(staticHtml))
  ) {
    return { kind: 'client_template' };
  }
}

export function requiresPageRendering(contentType: string, html: string): boolean {
  return detectPageRendering(contentType, html) !== undefined;
}

export function readRenderedListing(html: string, targetId: string): { body: string; empty: boolean } | undefined {
  const $ = load(stripScriptsAndComments(html));
  const target = $('[id]').filter((_, element) => $(element).attr('id') === targetId);
  if (target.length !== 1 || target.closest('[hidden], [aria-hidden="true"], nav, header, footer, aside').length) return;
  const text = target.text().replace(/\s+/g, ' ').trim();
  const empty = /^(?:暂无(?:相关)?(?:通知|公告|消息|记录|数据|招聘信息)|no (?:notices?|announcements?|results?) (?:found|available))[。.!]?$/i.test(text);
  if (!target.is('tbody')) return { body: target.toString(), empty };
  // Keep the publication headers attached to the target rows.
  const table = target.closest('table').clone();
  table.children('tbody, tfoot').filter((_, element) => $(element).attr('id') !== targetId).remove();
  return { body: table.toString(), empty };
}

/** One render budget per scan. Its abort signal also bounds an adapter that stalls. */
export function createPageRenderBudget(options: PageRenderingOptions) {
  const { pageRenderer, maxRenderedPages = 2, renderTimeoutMs = 5_000 } = options;
  if (!Number.isSafeInteger(maxRenderedPages) || maxRenderedPages < 0) {
    throw new RangeError('maxRenderedPages must be a nonnegative integer.');
  }
  if (!Number.isSafeInteger(renderTimeoutMs) || renderTimeoutMs < 1 || renderTimeoutMs > 2_147_483_647) {
    throw new RangeError('renderTimeoutMs must be a positive timer duration.');
  }
  let used = 0;

  return async (page: Omit<PageRendererInput, 'signal'>, scanSignal?: AbortSignal): Promise<string> => {
    const { url } = page;
    scanSignal?.throwIfAborted();
    if (!pageRenderer || used >= maxRenderedPages) {
      throw new FetchError('requires_js_rendering', 'The listing requires an available renderer.', { url });
    }
    used += 1;
    const deadlineController = new AbortController();
    const signal = scanSignal ? AbortSignal.any([scanSignal, deadlineController.signal]) : deadlineController.signal;
    const timer = setTimeout(() => {
      deadlineController.abort(new FetchError('render_timeout', 'The renderer exceeded its time budget.', { url }));
    }, renderTimeoutMs);
    let onAbort: (() => void) | undefined;
    try {
      const html = await new Promise<string>((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        void Promise.resolve().then(() => {
          signal.throwIfAborted();
          return pageRenderer.render(Object.freeze({ ...page, signal }));
        }).then(resolve, reject);
      });
      signal.throwIfAborted();
      if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html, 'utf8') > maxHtmlBytes) {
        throw new TypeError('The renderer must return nonempty HTML within the byte budget.');
      }
      return html;
    } catch (cause) {
      signal.throwIfAborted();
      throw new FetchError('render_error', 'The renderer could not produce a valid listing document.', { url, cause });
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  };
}
