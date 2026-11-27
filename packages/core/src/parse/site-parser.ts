import { normalizeHttpUrl } from '../scope/site-scope.ts';
import { verifyPublicationDate, type PublicationDateEvidence } from './date-verifier.ts';
import type { ParsedDetailPage } from './detail-parser.ts';
import { stripScriptsAndComments, type ParsedListItem, type ParsedListPage } from './list-parser.ts';

export type SiteParserStage = 'discover' | 'list' | 'detail';

export interface SiteParserScope {
  readonly origin: string;
  readonly pathPrefix?: string;
}

export interface SiteParserPage {
  readonly stage: SiteParserStage;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly body: string;
  readonly siteTimezone: string;
}

export type SiteParserResult =
  | { readonly stage: 'discover' | 'list'; readonly page: Omit<ParsedListPage, 'finalUrl'> }
  | { readonly stage: 'detail'; readonly page: ParsedDetailPage };

/** Trusted, local parser code. The input contains a page already fetched by the core. */
export interface SiteParserPlugin {
  readonly id: string;
  readonly scopes: readonly SiteParserScope[];
  readonly handles?: readonly SiteParserStage[];
  parse(page: SiteParserPage): SiteParserResult | null;
}

export interface SiteParserRegistry {
  registerSiteParser(plugin: SiteParserPlugin): void;
  parse(page: SiteParserPage & { stage: 'discover' | 'list' }): ParsedListPage | undefined;
  parse(page: SiteParserPage & { stage: 'detail' }): ParsedDetailPage | undefined;
}

function normalizeScope(scope: SiteParserScope): Required<SiteParserScope> {
  const origin = normalizeHttpUrl(scope.origin);
  if (origin.pathname !== '/' || origin.search || scope.origin.includes('#')) {
    throw new TypeError('A parser scope origin cannot include a path, query, or fragment.');
  }
  const raw = scope.pathPrefix ?? '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || /[?#\\]/.test(raw)) {
    throw new TypeError('A parser scope path prefix must be an absolute path.');
  }
  const pathPrefix = normalizeHttpUrl(raw, origin.href).pathname.replace(/\/+$/, '') || '/';
  return { origin: origin.origin, pathPrefix };
}

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected an object in the parser output.');
  }
  return value as Record<string, unknown>;
}

function readText(value: unknown, optional = false): string {
  if (typeof value !== 'string' || (!optional && !value.trim())) {
    throw new TypeError('Expected text in the parser output.');
  }
  return value.trim();
}

function readArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected an array in the parser output.');
  return value;
}

function readLink(value: unknown, baseUrl: string): string {
  return normalizeHttpUrl(readText(value), baseUrl).href;
}

function readDate(source: unknown, value: unknown, siteTimezone: string): PublicationDateEvidence {
  const evidence = { source: readText(source), value: readText(value) };
  if (!verifyPublicationDate([evidence], siteTimezone).publishedAt) {
    throw new TypeError('Unsupported or invalid publication evidence in the parser output.');
  }
  return evidence;
}

function readListPage(value: unknown, input: SiteParserPage): ParsedListPage {
  const page = readObject(value);
  const link = (url: unknown) => readLink(url, input.finalUrl);
  const items = readArray(page.items).map((value): ParsedListItem => {
    const item = readObject(value);
    if (typeof item.isPinned !== 'boolean') throw new TypeError('Expected a pinned flag in the parser output.');
    const date = item.publishedAt === null ? { publishedAt: null } : verifyPublicationDate([
      readDate(item.publishedEvidence, item.publishedAt, input.siteTimezone),
    ], input.siteTimezone);
    return { title: readText(item.title), url: link(item.url), isPinned: item.isPinned, ...date };
  });
  const channelLinks = readArray(page.channelLinks).map((value) => {
    const { url, label, priority } = readObject(value);
    if (priority !== undefined && (typeof priority !== 'number' || !Number.isFinite(priority))) {
      throw new TypeError('Expected a finite channel priority in the parser output.');
    }
    return { url: link(url), label: label === undefined ? undefined : readText(label), priority };
  });
  return {
    finalUrl: input.finalUrl,
    channelLabel: page.channelLabel === undefined ? undefined : readText(page.channelLabel),
    navigationLinks: readArray(page.navigationLinks).map(link),
    channelLinks,
    nextPageUrl: page.nextPageUrl === undefined ? undefined : link(page.nextPageUrl),
    items,
  };
}

function readDetailPage(value: unknown, input: SiteParserPage): ParsedDetailPage {
  const page = readObject(value);
  return {
    title: readText(page.title),
    bodyText: readText(page.bodyText, true),
    attachmentUrls: readArray(page.attachmentUrls).map((url) => readLink(url, input.finalUrl)),
    dateEvidence: readArray(page.dateEvidence).map((value) => {
      const { source, value: date } = readObject(value);
      return readDate(source, date, input.siteTimezone);
    }),
  };
}

/** Selects the most specific stage-compatible path; equal paths use registration order. */
export function createSiteParserRegistry(): SiteParserRegistry {
  const plugins = new Map<string, {
    scopes: readonly Required<SiteParserScope>[];
    handles?: ReadonlySet<SiteParserStage>;
    parse: SiteParserPlugin['parse'];
  }>();

  function registerSiteParser(plugin: SiteParserPlugin): void {
    const id = plugin.id.trim();
    if (!id || plugins.has(id)) throw new TypeError('A site parser ID must be unique and nonempty.');
    if (!plugin.scopes.length) throw new TypeError('A site parser requires at least one scope.');
    plugins.set(id, {
      scopes: plugin.scopes.map(normalizeScope),
      handles: plugin.handles && new Set(plugin.handles),
      parse: plugin.parse.bind(plugin),
    });
  }

  function parse(input: SiteParserPage & { stage: 'list' | 'discover' }): ParsedListPage | undefined;
  function parse(input: SiteParserPage & { stage: 'detail' }): ParsedDetailPage | undefined;
  function parse(input: SiteParserPage): ParsedListPage | ParsedDetailPage | undefined {
    const url = normalizeHttpUrl(input.finalUrl);
    let selected: SiteParserPlugin['parse'] | undefined;
    let bestLength = 0;
    for (const plugin of plugins.values()) {
      if (plugin.handles && !plugin.handles.has(input.stage)) continue;
      for (const { origin, pathPrefix } of plugin.scopes) {
        if (origin !== url.origin || pathPrefix.length <= bestLength) continue;
        if (pathPrefix !== '/' && url.pathname !== pathPrefix && !url.pathname.startsWith(pathPrefix + '/')) continue;
        selected = plugin.parse;
        bestLength = pathPrefix.length;
      }
    }
    if (!selected) return;

    try {
      const mime = input.contentType.split(';', 1)[0].trim().toLowerCase();
      const body = mime === 'text/html' || mime === 'application/xhtml+xml'
        ? stripScriptsAndComments(input.body) : input.body;
      const page = Object.freeze({ ...input, finalUrl: url.href, body });
      const output: unknown = selected(page);
      if (output instanceof Promise) {
        // JavaScript callers may accidentally implement this synchronous contract as async.
        void output.catch(() => {});
        return;
      }
      if (output === null) return;
      const result = readObject(output);
      if (result.stage !== input.stage) return;
      return result.stage === 'detail' ? readDetailPage(result.page, page) : readListPage(result.page, page);
    } catch {
      // A plugin can decline, fail, or return invalid data while the built-in parser remains available.
      return undefined;
    }
  }

  return { registerSiteParser, parse };
}
