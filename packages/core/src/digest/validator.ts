import { normalizeHttpUrl } from '../scope/site-scope.ts';
import type { AcquisitionSnapshot } from '../storage/sqlite-store.ts';
import { DIGEST_DECISION_POLICY_VERSION, type DigestMaterial } from './prompt-pack.ts';

const changeLabels = {
  deadline: '申请截止日', event_time: '活动时间', location: '地点', eligibility: '适用对象',
  application_method: '办理方式', attachment: '附件要求',
} as const;

type Decision = 'included' | 'excluded' | 'uncertain';

export interface DraftItem {
  readonly decision: Decision;
  readonly summary: string;
  readonly focus: boolean;
  readonly policyVersion?: number;
}

export interface SummaryGroup {
  readonly title: string;
  readonly summary: string;
  readonly itemIds: readonly string[];
}

export interface StoredDigestRenderMaterial {
  readonly id: string;
  readonly title: string;
  readonly publishedAt: string;
  readonly effectiveAt: string;
  readonly originalUrl: string;
  readonly attachmentUrls: readonly string[];
  readonly contentScope: 'full_body' | 'partial_body' | 'title_only';
  readonly isNew: boolean;
  readonly changes: readonly { readonly kind: keyof typeof changeLabels; readonly before: string; readonly after: string }[];
  readonly textChangePendingReview?: boolean;
  readonly archiveOnly: boolean;
  readonly decision?: DraftItem;
}

export interface StoredDigestRenderData {
  readonly entryUrl: string;
  readonly window?: { readonly start: string; readonly end: string };
  readonly coverage: AcquisitionSnapshot['coverage'];
  readonly materials: readonly StoredDigestRenderMaterial[];
  readonly groups: readonly SummaryGroup[];
}

export class InvalidDigestDraftError extends Error {}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

const linkOrHtml = /(?:https?:|file:|mailto:|javascript:|data:|ftp:|www\.|\/\/[\w.-]+\.[a-z]+|\[[^\]]*\]\s*[\[(]|<[^>]*>)/i;
const draftItemKeys = new Set(['id', 'decision', 'summary', 'focus']);
const draftGroupKeys = new Set(['title', 'summary', 'itemIds']);
const draftRootKeys = new Set(['items', 'groups']);

export function validateDigestDraftWithGroups(value: unknown, materials: readonly DigestMaterial[]): {
  decisions: Map<string, DraftItem>;
  groups: SummaryGroup[];
} {
  const draft = asRecord(value);
  if (!draft || !Array.isArray(draft.items) || Object.keys(draft).some((k) => !draftRootKeys.has(k))) {
    throw new InvalidDigestDraftError('The draft must contain an items array and optional groups.');
  }
  const materialsById = new Map(materials.map((material) => [material.id, material]));
  const allowedIds = new Set(materialsById.keys());
  const decisions = new Map<string, DraftItem>();
  for (const value of draft.items) {
    const item = asRecord(value);
    if (!item || Object.keys(item).some((key) => !draftItemKeys.has(key))) {
      throw new InvalidDigestDraftError('Unknown draft item fields.');
    }
    const { id, decision, summary, focus } = item;
    if (typeof id !== 'string' || !allowedIds.has(id) || decisions.has(id)) {
      throw new InvalidDigestDraftError('Every input ID must appear exactly once.');
    }
    if (decision !== 'included' && decision !== 'excluded' && decision !== 'uncertain') {
      throw new InvalidDigestDraftError('The draft contains an unknown decision.');
    }
    if ((focus !== undefined && typeof focus !== 'boolean') || (focus === true && decision !== 'included')) {
      throw new InvalidDigestDraftError('Only included entries can be in focus.');
    }
    const material = materialsById.get(id)!;
    const allowEmptySummary = decision === 'excluded' || (decision === 'included' && material.contentScope === 'title_only');
    const text = typeof summary === 'string' ? summary.trim() : '';
    if ((summary !== undefined && typeof summary !== 'string') ||
      (!allowEmptySummary && !text) || linkOrHtml.test(text)) {
      throw new InvalidDigestDraftError('The summary must be plain text without links.');
    }
    decisions.set(id, {
      decision,
      summary: text,
      focus: focus === true,
      policyVersion: DIGEST_DECISION_POLICY_VERSION,
    });
  }
  if (decisions.size !== allowedIds.size) throw new InvalidDigestDraftError('The draft omits input IDs.');

  const groups: SummaryGroup[] = [];
  if (draft.groups !== undefined) {
    if (!Array.isArray(draft.groups)) {
      throw new InvalidDigestDraftError('Draft groups must be an array.');
    }
    for (const rawGroup of draft.groups) {
      const group = asRecord(rawGroup);
      if (!group || Object.keys(group).some((k) => !draftGroupKeys.has(k))) {
        throw new InvalidDigestDraftError('Unknown draft group fields.');
      }
      const { title, summary, itemIds } = group;
      if (typeof title !== 'string' || !title.trim() || linkOrHtml.test(title) ||
        typeof summary !== 'string' || !summary.trim() || linkOrHtml.test(summary) ||
        !Array.isArray(itemIds) || itemIds.length < 2 ||
        !itemIds.every((id): id is string => typeof id === 'string' && decisions.get(id)?.decision === 'included')) {
        throw new InvalidDigestDraftError('Invalid draft summary group.');
      }
      groups.push({ title: title.trim(), summary: summary.trim(), itemIds: [...new Set(itemIds)] });
    }
  }
  return { decisions, groups };
}

export function validateDigestDraft(value: unknown, materials: readonly DigestMaterial[]) {
  return validateDigestDraftWithGroups(value, materials).decisions;
}

function inlineText(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/([\\*_\[\]()<>#~|!&:.\x60])/g, '\\$1').trim();
}

function link(label: string, url: string): string {
  return '[' + label + '](<' + url.replace(/[<>\s]/g, encodeURIComponent) + '>)';
}

const coverageReasons = new Map([
  ['timeout', '连接超时'],
  ['requires_js_rendering', '该栏目需要浏览器渲染，未取得可用内容'],
  ['render_timeout', '浏览器渲染超时'],
  ['render_error', '浏览器渲染失败'],
]);

function collectVerificationRequiredUrls(coverage: AcquisitionSnapshot['coverage']): Set<string> {
  const urls = new Set<string>();
  for (const key of ['failedChannels', 'failedTasks']) {
    const tasks = coverage[key];
    if (!Array.isArray(tasks)) continue;
    for (const value of tasks) {
      const task = asRecord(value);
      if (!task || typeof task.url !== 'string' || task.reason !== 'verification_required') continue;
      try {
        urls.add(normalizeHttpUrl(task.url).href);
      } catch {
        // Ignore invalid URLs in coverage metadata.
      }
    }
  }
  return urls;
}

const DIGEST_RELEVANT_COVERAGE_RE = /通知|公告|通告|新闻|动态|快讯|要闻|学术|讲座|报告|活动|教务|招生|党建|招聘|公示|简章|竞赛|奖学金|tzgg|tztg|xwtg|xw|news|notice|lecture|event/i;
const NON_DIGEST_COVERAGE_LABEL_RE = /(?:届(?:本科|硕士|博士|本硕|硕博)?校友|校友|院士|概况|简介|介绍|沿革|历程|学院领导|组织架构|行政机构|机构设置|党委概况|工会组织|理论学习|师资队伍|教师名录|国家级人才|双聘教师|退休教师|科研概况|研究机构|平台基地|专业介绍|培养方案|课程信息|学籍管理|规章制度|办事指南|下载专区|投票系统|学院视频|专题视频|管理服务|产业界|联系我们|关于我们|知名校友|校友风采|校友天地|校友基金)/i;
const NON_DIGEST_COVERAGE_PATH_RE = /\/(?:zmxy|xyfc|xytd|xyjj|xyjji|xygk|lsyg|xyld|zzjg|xzjg|ybgs|dwgk|ghzz|llxx|szdw|jsml|jiaoshiml|lyys|ysz|kygk|yjjg|ptjd|pyfa|kcxx|zyjs|gzzd|bszn|xzzq|tpxy|xysp|ztsp|lxwm|gywm|about|faculty|people|alumni|contact|download|video)(?:[-_/]|$|\.)/i;

function isDigestRelevantCoverageTask(
  key: string,
  task: Record<string, unknown>,
  url: string,
  label: string,
): boolean {
  let pathname = '';
  try { pathname = new URL(url).pathname; } catch { pathname = ''; }
  if ((NON_DIGEST_COVERAGE_LABEL_RE.test(label) || NON_DIGEST_COVERAGE_PATH_RE.test(pathname))
    && !DIGEST_RELEVANT_COVERAGE_RE.test(label)) {
    return false;
  }
  if (key === 'skippedTasks') {
    const kind = typeof task.kind === 'string' ? task.kind : '';
    if (kind === 'pagination' || kind === 'detail' || kind === 'external_detail') return true;
    return kind === 'channel' && DIGEST_RELEVANT_COVERAGE_RE.test(label + ' ' + pathname);
  }
  return true;
}

function compactCoverageLabel(label: string, maxLen = 60): string {
  const normalized = label.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLen ? normalized.slice(0, maxLen - 1) + '…' : normalized;
}

function coverageLines(coverage: AcquisitionSnapshot['coverage']): string[] {
  const deduped = new Map<string, { url: string; label: string; reason: string }>();
  const hadSkippedTasksInput = Array.isArray(coverage.skippedTasks) && coverage.skippedTasks.length > 0;
  for (const key of ['failedChannels', 'failedTasks', 'skippedTasks']) {
    const tasks = coverage[key];
    if (!Array.isArray(tasks)) continue;
    for (const value of tasks) {
      const task = asRecord(value);
      if (!task || typeof task.url !== 'string' || typeof task.reason !== 'string') continue;
      if (key !== 'skippedTasks' && task.reason === 'verification_required') continue;
      let url: string;
      try { url = normalizeHttpUrl(task.url).href; } catch { continue; }
      const rawLabel = typeof task.label === 'string' && task.label.trim() ? task.label : url;
      if (!isDigestRelevantCoverageTask(key, task, url, rawLabel)) continue;
      const label = compactCoverageLabel(rawLabel);
      const reason = key === 'skippedTasks' ? '本轮抓取预算已用完' :
        (coverageReasons.get(task.reason) ?? (typeof task.httpStatus === 'number' ? 'HTTP ' + task.httpStatus : task.reason));
      deduped.set(url + '\n' + reason, { url, label, reason });
    }
  }
  const byReason = new Map<string, { url: string; label: string }[]>();
  for (const { url, label, reason } of deduped.values()) {
    const bucket = byReason.get(reason) ?? [];
    bucket.push({ url, label });
    byReason.set(reason, bucket);
  }
  const lines: string[] = [];
  for (const [reason, entries] of byReason) {
    if (entries.length === 1) {
      const [{ url, label }] = entries;
      lines.push('- ' + link(inlineText(label), url) + '：' + inlineText(reason));
    } else {
      lines.push('- ' + inlineText(reason) + '（' + entries.length + ' 条）：');
      const displayLimit = 5;
      for (const { url, label } of entries.slice(0, displayLimit)) {
        lines.push('  - ' + link(inlineText(label), url));
      }
      if (entries.length > displayLimit) {
        lines.push('  - ……其余 ' + (entries.length - displayLimit) + ' 条已省略');
      }
    }
  }
  if (coverage.truncatedByBudget === true && lines.length === 0 && !hadSkippedTasksInput) {
    return ['- 本轮抓取预算已用完，仍有范围待检查。'];
  }
  return lines;
}

function shiftYmd(date: string, days: number): string {
  const calendar = new Date(date + 'T00:00:00Z');
  calendar.setUTCDate(calendar.getUTCDate() + days);
  return calendar.toISOString().slice(0, 10);
}

export function renderDigest(
  entryUrl: string,
  snapshot: Pick<AcquisitionSnapshot, 'window' | 'coverage'>,
  materials: readonly Pick<
    DigestMaterial,
    'id' | 'title' | 'publishedAt' | 'effectiveAt' | 'originalUrl' | 'attachmentUrls' | 'contentScope' | 'isNew' | 'changes' | 'archiveOnly' | 'textChangePendingReview'
  >[],
  decisions: ReadonlyMap<string, DraftItem>,
  groups: readonly SummaryGroup[] = [],
) {
  const focus: typeof materials[number][] = [];
  const included: typeof materials[number][] = [];
  const uncertain: typeof materials[number][] = [];
  for (const material of materials) {
    if (material.archiveOnly) continue;
    const item = decisions.get(material.id);
    if (item?.decision === 'included') (item.focus ? focus : included).push(material);
    if (item?.decision === 'uncertain') uncertain.push(material);
  }
  const confirmed = [...focus, ...included];
  const expandedIncludedIds = new Set(confirmed.map(({ id }) => id));
  const validGroups = groups.filter((group) =>
    group.itemIds.length >= 2 && group.itemIds.every((id) => expandedIncludedIds.has(id)),
  );
  const verificationUrls = collectVerificationRequiredUrls(snapshot.coverage);
  const isWechatAuthRequired = (material: typeof materials[number]) =>
    material.contentScope === 'title_only' && verificationUrls.has(material.originalUrl);
  const confirmedCount = confirmed.filter(({ contentScope }) => contentScope !== 'title_only').length;
  const titleOnlyCount = confirmed.length - confirmedCount;
  const wechatAuthCount = confirmed.filter((material) => isWechatAuthRequired(material)).length;
  const plainTitleOnlyCount = titleOnlyCount - wechatAuthCount;
  const discoveredCount = confirmed.length;
  const uncertainCount = uncertain.length;
  const newCount = confirmed.filter(({ isNew }) => isNew).length;
  const updatedCount = confirmed.filter(({ changes }) => changes.length > 0).length;
  const days = snapshot.coverage.displayStart ? 7 : 3;
  const uncertainTail = uncertainCount ? '，另有 ' + uncertainCount + ' 条待核实。' : '。';
  const titleOnlyDetailParts = [
    ...(wechatAuthCount > 0 ? [wechatAuthCount + ' 条微信公众号文章需授权查看正文'] : []),
    ...(plainTitleOnlyCount > 0 ? [plainTitleOnlyCount + ' 条仅取得标题和发布日期'] : []),
  ];
  const text = discoveredCount === 0
    ? (uncertainCount > 0 ? '暂未确认符合条件的消息，另有 ' + uncertainCount + ' 条待核实。' : '暂无可展示的消息。')
    : confirmedCount === 0
      ? (wechatAuthCount === titleOnlyCount
          ? '发现 ' + wechatAuthCount + ' 条官网动态，均跳转至微信公众号文章，正文需授权后查看（当前仅取得标题和发布日期）' + uncertainTail
          : wechatAuthCount === 0
            ? '发现 ' + titleOnlyCount + ' 条官网动态，均仅取得标题和发布日期' + uncertainTail
            : '发现 ' + titleOnlyCount + ' 条官网动态（' + titleOnlyDetailParts.join('，') + '）' + uncertainTail)
      : titleOnlyCount === 0
        ? '近 ' + days + ' 天共 ' + confirmedCount + ' 条已确认消息' + uncertainTail
        : '近 ' + days + ' 天共 ' + discoveredCount + ' 条近期更新（' +
          [confirmedCount + ' 条已取得正文', ...titleOnlyDetailParts].join('，') + '）' + uncertainTail;
  const officialEntry = normalizeHttpUrl(entryUrl);
  const siteName = officialEntry.hostname;
  const brief = {
    siteName,
    entryUrl: officialEntry.href,
    confirmedCount,
    titleOnlyCount,
    wechatAuthCount,
    discoveredCount,
    uncertainCount,
    newCount,
    updatedCount,
    text,
    items: confirmed.map(({ id, title, contentScope }) => ({
      id, title, summary: decisions.get(id)?.summary ?? '', contentScope, fullReference: '#' + id.toLowerCase(),
    })),
    ...(validGroups.length > 0 ? {
      groups: validGroups.map(({ title, summary, itemIds }) => ({ title, summary, itemIds })),
    } : {}),
  };
  const standardIncluded = included.filter((material) => !isWechatAuthRequired(material));
  const wechatAuthIncluded = included.filter((material) => isWechatAuthRequired(material));
  const sections: Array<{
    heading: string;
    intro?: string;
    omitWechatItemNote?: boolean;
    items: typeof materials[number][];
  }> = [
    { heading: '关注主题', items: focus },
    {
      heading: focus.length ? '其他更新' : (confirmedCount === 0 && plainTitleOnlyCount > 0 ? '近期官网动态' : '近期更新'),
      items: standardIncluded,
    },
    {
      heading: '微信公众号文章（需授权查看正文）',
      intro: '以下条目由官网跳转至微信公众号，正文需微信授权后查看，当前已保留官网标题、发布日期与原文入口。',
      omitWechatItemNote: true,
      items: wechatAuthIncluded,
    },
    { heading: '待核实', items: uncertain },
  ];
  const lines = [
    '# ' + inlineText(siteName) + ' · 近期摘要', '',
    link('订阅入口', officialEntry.href),
    ...(snapshot.window ? ['（' + (snapshot.coverage.displayStart ?? snapshot.window.start) + ' 至 ' + snapshot.window.end + '）'] : []),
    '', text,
  ];
  if (validGroups.length > 0) {
    lines.push('', '## 主题汇总');
    for (const group of validGroups) {
      lines.push('', '### ' + inlineText(group.title), '', '- ' + inlineText(group.summary) + '（关联：' + group.itemIds.join('、') + '）');
    }
  }
  const allDisplayedPlainTitleOnly = confirmedCount === 0 && plainTitleOnlyCount > 0 && wechatAuthCount === 0 &&
    uncertain.every((material) => material.contentScope === 'title_only');
  for (const { heading, intro, omitWechatItemNote, items } of sections) {
    if (items.length === 0) continue;
    lines.push('', '## ' + heading);
    if (intro) {
      lines.push('', intro);
    }
    for (const material of items) {
      const { id, title, publishedAt, originalUrl, attachmentUrls, contentScope } = material;
      lines.push('', '### ' + inlineText(title) + '（' + publishedAt + '）');
      const summary = (decisions.get(id)?.summary ?? '').trim();
      if (summary) {
        lines.push('- ' + inlineText(summary));
      }
      for (const change of material.changes) {
        lines.push('- 已更新：' + changeLabels[change.kind] + ' ' + inlineText(change.before) + ' → ' + inlineText(change.after));
      }
      if (material.textChangePendingReview && material.changes.length === 0) {
        lines.push('- 原文补充变动（待复核）：正文文本有变动，未触发关键事实修订。');
      }
      if (isWechatAuthRequired(material)) {
        if (!omitWechatItemNote) {
          lines.push('- 正文说明：该条跳转至微信公众号文章，正文需授权后查看。');
        }
      } else if (contentScope === 'partial_body') {
        lines.push('- 信息范围：取得部分正文。');
      } else if (contentScope === 'title_only' && !allDisplayedPlainTitleOnly && !summary.includes('仅取得标题')) {
        lines.push('- 信息范围：仅取得标题和发布日期。');
      }
      lines.push('- ' + link('查看原文', originalUrl));
      if (attachmentUrls.length > 0) {
        lines.push('- 附件：' + attachmentUrls.map((url, index) => link('附件 ' + (index + 1), url)).join('、'));
      }
    }
  }
  const archive = materials.filter(({ archiveOnly }) => archiveOnly);
  if (archive.length > 0) {
    lines.push('', '## 近第 8 至 14 天公告', '');
    for (const material of archive) {
      lines.push('- ' + material.publishedAt + ' ' + link(inlineText(material.title), material.originalUrl));
    }
  }
  const gaps = coverageLines(snapshot.coverage);
  const interval = asRecord(snapshot.coverage.unscannedInterval);
  if (typeof interval?.start === 'string' && typeof interval.end === 'string') {
    gaps.push('- ' + inlineText(interval.start) + ' 至 ' + inlineText(interval.end) + ' 未回溯。');
  }
  const channelIntervals = snapshot.coverage.channelUnscannedIntervals;
  if (Array.isArray(channelIntervals)) {
    for (const entry of channelIntervals) {
      const rec = asRecord(entry);
      if (typeof rec?.channelUrl !== 'string' || typeof rec.start !== 'string' || typeof rec.end !== 'string') continue;
      let url: string;
      try { url = normalizeHttpUrl(rec.channelUrl).href; } catch { continue; }
      gaps.push('- ' + link(inlineText(url), url) + '：' + inlineText(rec.start) + ' 至 ' + inlineText(rec.end) + ' 未回溯。');
    }
  }
  const incompleteRechecks = snapshot.coverage.incompleteRechecks;
  if (Array.isArray(incompleteRechecks)) {
    for (const entry of incompleteRechecks) {
      const rec = asRecord(entry);
      if (typeof rec?.url !== 'string' || typeof rec.reason !== 'string' || rec.reason === 'verification_required') continue;
      let url: string;
      try { url = normalizeHttpUrl(rec.url).href; } catch { continue; }
      const label = rec.reason === 'missing_body' ? '活跃复核正文缺失' :
        typeof rec.httpStatus === 'number' ? '活跃复核失败（HTTP ' + rec.httpStatus + '）' :
        '活跃复核失败（' + rec.reason + '）';
      gaps.push('- ' + link(inlineText(url), url) + '：' + inlineText(label));
    }
  }
  if (typeof snapshot.coverage.deferredRecheckCount === 'number' && snapshot.coverage.deferredRecheckCount > 0) {
    gaps.push('- 另有 ' + snapshot.coverage.deferredRecheckCount + ' 条活跃公告留待下轮轮询复核。');
  }
  const divergences = snapshot.coverage.mirrorDivergences;
  if (Array.isArray(divergences)) {
    for (const entry of divergences) {
      const rec = asRecord(entry);
      if (typeof rec?.primaryUrl !== 'string' || typeof rec.aliasUrl !== 'string') continue;
      let primary: string;
      let alias: string;
      try {
        primary = normalizeHttpUrl(rec.primaryUrl).href;
        alias = normalizeHttpUrl(rec.aliasUrl).href;
      } catch { continue; }
      gaps.push('- 镜像链接 ' + link(inlineText(alias), alias) + ' 与主链接 ' + link(inlineText(primary), primary) + ' 正文出现分歧，已保留主链接记录。');
    }
  }
  if (gaps.length > 0) lines.push('', '## 本次未覆盖的范围', '', ...gaps);

  const renderData: StoredDigestRenderData = {
    entryUrl: officialEntry.href,
    window: snapshot.window,
    coverage: snapshot.coverage,
    materials: materials.map((m) => ({
      id: m.id,
      title: m.title,
      publishedAt: m.publishedAt,
      effectiveAt: m.effectiveAt,
      originalUrl: m.originalUrl,
      attachmentUrls: [...m.attachmentUrls],
      contentScope: m.contentScope,
      isNew: m.isNew,
      changes: [...m.changes],
      ...(m.textChangePendingReview ? { textChangePendingReview: true } : {}),
      archiveOnly: m.archiveOnly,
      ...(decisions.get(m.id) ? { decision: decisions.get(m.id) } : {}),
    })),
    groups: validGroups,
  };

  return {
    brief,
    fullMarkdown: lines.join('\n') + '\n',
    citedMessageIds: [...confirmed, ...uncertain].map(({ id }) => id),
    renderData,
  };
}

/** Applies pure local-calendar-day decay to a stored digest without mutating persisted rows or emitting events. */
export function renderDecayedDigest(data: StoredDigestRenderData, asOfLocalDate: string) {
  const expandedStart = shiftYmd(asOfLocalDate, -6);
  const archiveStart = shiftYmd(asOfLocalDate, -13);
  const decisions = new Map<string, DraftItem>();
  const activeMaterials: StoredDigestRenderMaterial[] = [];

  for (const m of data.materials) {
    if (m.effectiveAt < archiveStart || m.effectiveAt > asOfLocalDate) continue;
    const isArchive = m.effectiveAt < expandedStart;
    if (isArchive) {
      // Only previously included items (or items already in archive) appear in 8-14 day archive.
      if (!m.archiveOnly && m.decision?.decision !== 'included') continue;
      activeMaterials.push({ ...m, archiveOnly: true, attachmentUrls: [] });
    } else {
      if (m.decision) decisions.set(m.id, m.decision);
      activeMaterials.push({ ...m, archiveOnly: false });
    }
  }

  return renderDigest(
    data.entryUrl,
    {
      window: { start: shiftYmd(asOfLocalDate, -2), end: asOfLocalDate },
      coverage: { ...data.coverage, displayStart: expandedStart },
    },
    activeMaterials,
    decisions,
    data.groups,
  );
}
