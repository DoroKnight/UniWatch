import type { load } from 'cheerio';
import type { FetchResult } from '../../acquire/fetcher.ts';
import type { DiscoveredChannelLink, ScheduledTask } from '../../acquire/scheduler.ts';
import { tryResolveScopedUrl } from '../html-text.ts';

export type CheerioDoc = ReturnType<typeof load>;
export type CheerioSelection = ReturnType<CheerioDoc>;
export type CheerioNode = Parameters<CheerioDoc>[0];
const _elementProbe = (doc: CheerioDoc) => doc('a').toArray();
export type DomElement = ReturnType<typeof _elementProbe>[number];
export type LinkParent = NonNullable<DomElement['parent']>;

export interface ParsedListItem {
  readonly title: string;
  readonly url: string;
  readonly publishedAt: string | null;
  readonly publishedEvidence?: string;
  readonly listMonthDay?: string;
  readonly isPinned: boolean;
}

export interface ParsedListPage {
  readonly finalUrl: string;
  readonly channelLabel?: string;
  readonly rootHomeUrl?: string;
  readonly navigationLinks: readonly string[];
  readonly channelLinks: readonly DiscoveredChannelLink[];
  readonly nextPageUrl?: string;
  readonly items: readonly ParsedListItem[];
}

export interface ParseListPageInput {
  readonly finalUrl: string;
  readonly contentType: string;
  readonly body: string;
  readonly siteTimezone?: string;
}

export interface ListPageHandlerOptions {
  readonly cache?: Map<string, ParsedListPage>;
  readonly siteTimezone?: string;
  /** Optional 3-day window start (YYYY-MM-DD) for pinned-safe early stop and skipping confirmed old details. */
  readonly windowStart?: string;
  /** Optional 3-day window end (YYYY-MM-DD) for MM-DD short-date filtering without year guessing. */
  readonly windowEnd?: string;
  /** Whether external-origin details are authorized (default true). */
  readonly allowExternalDetails?: boolean;
  /** Optional per-channel discovery lower bounds (YYYY-MM-DD), clamped inside [D-2, D]. */
  readonly channelWindowStarts?: ReadonlyMap<string, string>;
  /** Consecutive non-pinned out-of-window items required to stop pagination early (default 5). */
  readonly earlyStopThreshold?: number;
  /** Max undated detail lookups per channel (default 15). */
  readonly maxUndatedDetailsPerChannel?: number;
  readonly onListParsed?: (finalUrl: string, parsed: ParsedListPage, task: ScheduledTask) => void;
  readonly onDetailFetched?: (task: ScheduledTask, result: FetchResult, signal?: AbortSignal) => Promise<void> | void;
  readonly parse?: (input: ParseListPageInput, signal: AbortSignal | undefined, stage: 'discover' | 'list') => Promise<ParsedListPage>;
}

export const DETAIL_URL_RE =
  /(?:\/info\/\d+\/\d+\.htm|\/c\d+a\d+\/page\.htm|\/detail\/|content(?:_\d+)?\.jsp\?[^"']*wbnewsid=|\/\d{8}\/\d+\.html?|\/\d{4}\/\d{1,2}\/\d{1,2}\/(?!index\.html?$)[a-z0-9_-]+\.html?|\/\d{6}\/t\d{8}_\d+\.html?|\/[a-f0-9]{24,}\.html?)/i;
export const NOTICE_CHANNEL_KEYWORD_RE =
  /通知|公告|通告|动态|新闻|快讯|要闻|学术|讲座|活动|交流|教务|招生|科研|学生|工作|党建|招聘|公示|简章|tzgg|tztg|xwtg|xw|news|notice|tg/i;
export const STRONG_NOTICE_CHANNEL_RE =
  /通知|公告|通告|新闻|动态|快讯|要闻|讲座|报告|活动|招生|公示|招聘|简章|党建风采|tzgg|tztg|xwtg|xw|news|notice|bulletin|announcement/i;
export const STATIC_NON_NOTICE_LABEL_RE =
  /(?:概况|简介|介绍|沿革|历程|领导|组织架构|行政机构|机构设置|工会组织|理论学习|师资队伍|教师名录|院士|学者|双聘教师|退休教师|国家级人才|人才(?:队伍|培养方案)|校友|基金|捐赠|培养方案|课程(?:信息|体系|设置)|专业(?:介绍|设置)|学籍管理|规章制度|管理制度|办事指南|服务指南|下载(?:专区|中心)|常用下载|投票(?:系统)?|学院视频|专题视频|画廊|图库|联系我们|关于我们|管理服务|产业界|教学成果|平台基地|研究机构|校园风光|网站地图|友情链接|^English$|^EN$)/i;
export const STATIC_NON_NOTICE_PATH_RE =
  /\/(?:xygk|xyjj|lsyg|xyld|zzjg|xzjg|ybgs|dwgk|ghzz|llxx|szdw|jsml|jiaoshiml|lyys|ysz|zmxy|xyfc|xytd|xyjji|kygk|yjjg|ptjd|pyfa|kcxx|zyjs|gzzd|bszn|xzzq|tpxy|xysp|ztsp|lxwm|gywm|about|faculty|people|alumni|contact|download|video)(?:[-_/]|$|\.)/i;
export const GENERIC_LINK_LABEL_RE = /^(?:详细信息|详情|查看详情|更多\s*>*|MORE\s*[+>]?|打印本页|关闭窗口)$/i;
export const PAGINATION_BLOCK_SELECTOR = '.pb_sys_common, .wp_paging, .pagination, .p_pages, .pages, .gp-page';

export function tryResolveUrl(rawHref: string | undefined, baseUrl: string): string | undefined {
  return tryResolveScopedUrl(rawHref, baseUrl);
}
