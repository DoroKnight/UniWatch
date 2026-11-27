import { normalizeYmdDate } from './date-verifier.ts';

export const noticeFactKinds = [
  'deadline', 'event_time', 'location', 'eligibility', 'application_method', 'attachment',
] as const;

export type NoticeFactKind = (typeof noticeFactKinds)[number];
export type NoticeFacts = Readonly<Partial<Record<NoticeFactKind, string>>>;

export type NoticeChange = {
  readonly kind: NoticeFactKind;
  readonly before: string;
  readonly after: string;
};

const labels = new Map<Exclude<NoticeFactKind, 'deadline'>, RegExp>([
  ['event_time', /^(?:活动|讲座|会议|报告|举办)时间\s*:\s*(.+)$/],
  ['location', /^(?:活动|讲座|会议|报告|举办|线下)地点\s*:\s*(.+)$/],
  ['eligibility', /^(?:(?:活动|适用|申请|报名|申报|参加|参会)对象|申请条件|报名条件|资格要求|适用范围)\s*:\s*(.+)$/],
  ['application_method', /^(?:申请|报名|申报|提交|办理)方式\s*:\s*(.+)$/],
  ['attachment', /^附件(?:内容|要求|版本|材料要求|提交要求)\s*:\s*(.+)$/],
]);
const deadline = /(?:申请|报名|提交|申报)?截止(?:日期|日|时间)?\s*(?:[:：]|为|延至|调整至|改为|至)?\s*(\d{4})\s*[-./年]\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})(?!\d)/g;
const placeholder = /^(?:无|暂无|待定|未定|另行通知|待通知|以.*为准|详?见(?:相关)?(?:通知|公告|附件.*)|[-—]+)$/;
const numberPrefix = /^(?:[一二三四五六七八九十]+[、.]|\d{1,2}[.、)]|\([一二三四五六七八九十\d]+\))\s*/;
const applicantHeading = /^(?:全日制|非全日制|普通|在职|本校|外校|各年级|\d{4}级)?(?:本科生|研究生|硕士生|博士生|留学生|考生|新生|教职工|教师|学生|导师|校友)(?:组|类别)?\s*:$/;
const sectionHeadingText = /^[^:。;]{2,40}:?$/;

function linesOf(body: string): string[] {
  return body.normalize('NFKC').split(/\r?\n/).map((line) => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
}

function normalizedEventTime(text: string): string | undefined {
  const match = /^(\d{4})\s*[-./年]\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})(?!\d)\s*日?\s*(?:\((?:周|星期)[一二三四五六日天]\)\s*)?(.*)$/.exec(text);
  if (!match) return;
  const [, year, month, day, clock] = match;
  const date = normalizeYmdDate(year, month, day);
  if (!date || !clock) return date ?? undefined;
  const time = /^T?([01]?\d|2[0-3])\s*[:时]\s*([0-5]\d)分?(?:\s*[-~–—至]\s*([01]?\d|2[0-3])\s*[:时]\s*([0-5]\d)分?)?\s*(北京时间|Z|(?:UTC)?[+-](?:0\d|1[0-4]):?[0-5]\d)?$/i.exec(clock);
  if (!time) return;
  const [, hour, minute, endHour, endMinute, zone] = time;
  const range = endHour ? '–' + endHour.padStart(2, '0') + ':' + endMinute : '';
  let timezone = '';
  if (zone === '北京时间') timezone = ' UTC+08:00';
  else if (zone?.toUpperCase() === 'Z') timezone = ' UTC+00:00';
  else if (zone) timezone = ' UTC' + zone.toUpperCase().replace(/^UTC/, '').replace(/([+-]\d{2}):?(\d{2})$/, '$1:$2');
  return `${date} ${hour.padStart(2, '0')}:${minute}${range}${timezone}`;
}

/** Only uniquely supported values are emitted. Unknown facts cannot certify a revision. */
export function extractNoticeFacts(body: string): NoticeFacts {
  const observed = new Map<NoticeFactKind, Set<string>>();
  function add(kind: NoticeFactKind, value: string | null | undefined) {
    if (!value) return;
    const values = observed.get(kind) ?? new Set();
    values.add(value);
    observed.set(kind, values);
  }

  for (const [, year, month, day] of body.normalize('NFKC').matchAll(deadline)) {
    add('deadline', normalizeYmdDate(year, month, day));
  }
  let scoped = false;
  for (const line of linesOf(body)) {
    const content = line.replace(numberPrefix, '');
    if (content !== line && sectionHeadingText.test(content)) scoped = false;
    if (applicantHeading.test(content)) scoped = true;
    // Applicant-specific fields belong in contextual text evidence until they have their own fact slots.
    if (scoped) continue;
    for (const [kind, label] of labels) {
      const value = label.exec(content)?.[1].trim().replace(/[。;]+$/, '');
      if (!value || placeholder.test(value)) continue;
      if (kind === 'attachment' && /^(?:https?:\/\/\S+|[^/]+[.](?:pdf|docx?|xlsx?|zip|rar))$/i.test(value)) continue;
      add(kind, kind === 'event_time' ? normalizedEventTime(value) : value);
    }
  }

  const facts: Partial<Record<NoticeFactKind, string>> = {};
  for (const [kind, values] of observed) {
    if (values.size === 1) facts[kind] = values.values().next().value;
  }
  return facts;
}

function verifiedEventTimeChange(before: string, after: string): boolean {
  const [oldDate, oldClock, oldZone] = before.split(' ');
  const [newDate, newClock, newZone] = after.split(' ');
  if (!oldClock || !newClock) return oldDate !== newDate;
  const [oldStart, oldEnd] = oldClock.split('–');
  const [newStart, newEnd] = newClock.split('–');
  if (oldZone && newZone) {
    const original = Date.parse(`${oldDate}T${oldStart}${oldZone.slice(3)}`);
    const current = Date.parse(`${newDate}T${newStart}${newZone.slice(3)}`);
    if (original !== current) return true;
    if (!oldEnd || !newEnd) return false;
    // Compare durations to preserve equivalent times expressed in another timezone.
    return Date.parse(`${oldDate}T${oldEnd}Z`) - Date.parse(`${oldDate}T${oldStart}Z`) !==
      Date.parse(`${newDate}T${newEnd}Z`) - Date.parse(`${newDate}T${newStart}Z`);
  }
  return oldDate !== newDate || oldStart !== newStart || Boolean(oldEnd && newEnd && oldEnd !== newEnd);
}

export function findNoticeChanges(before: NoticeFacts, after: NoticeFacts): readonly NoticeChange[] {
  const changes: NoticeChange[] = [];
  for (const kind of noticeFactKinds) {
    const oldValue = before[kind];
    const newValue = after[kind];
    if (!oldValue || !newValue || oldValue === newValue) continue;
    if (kind === 'event_time' && !verifiedEventTimeChange(oldValue, newValue)) continue;
    changes.push({ kind, before: oldValue, after: newValue });
  }
  return changes;
}

function countScopedLines(body: string): Map<string, number> {
  const counts = new Map<string, number>();
  let section = '';
  let applicant = '';
  for (const line of linesOf(body)) {
    if (/^(?:点击(?:数|量|次数)?|浏览(?:数|量|次数)?|访问量)\s*:?\s*\d+\s*(?:次)?$/.test(line)) continue;
    const content = line.replace(numberPrefix, '');
    if (content !== line && sectionHeadingText.test(content)) {
      section = content;
      applicant = '';
    }
    if (applicantHeading.test(content)) applicant = content;
    const key = JSON.stringify([section, applicant, content]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Compares normalized text with multiplicity within explicit headings. Differences are evidence for review. */
export function hasNoticeTextChanges(before: string, after: string): boolean {
  if (before === after) return false;
  const original = countScopedLines(before);
  const current = countScopedLines(after);
  return original.size !== current.size || [...original].some(([line, count]) => current.get(line) !== count);
}
