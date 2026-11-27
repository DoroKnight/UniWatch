export interface PublicationDateEvidence {
  readonly source: string;
  readonly value: string;
}

export interface PublicationDate {
  readonly publishedAt: string | null;
  readonly publishedEvidence?: string;
}

export interface PublicationWindow {
  readonly start: string;
  readonly end: string;
}

const evidencePriority = new Map<string, number>([
  ['feed:pubDate', 0],
  ['feed:published', 0],
  ['detail:meta', 1],
  ['detail:jsonld', 1],
  ['detail:embedded_json', 1],
  ['detail:label', 2],
  ['list:time', 2],
  ['list:date_block', 2],
  ['list:date_element', 2],
  ['embedded:json', 2],
  ['detail:metadata', 3],
  ['list:item_text', 3],
]);
const rfcMonths = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function normalizeYmdDate(yearStr: string, monthStr: string, dayStr: string): string | null {
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const iso = [String(year), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
  const parsed = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
}

function formatEpochInTimezone(epochMs: number, timeZone: string): string | null {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(epochMs);
  return normalizeYmdDate(
    parts.find((part) => part.type === 'year')?.value ?? '',
    parts.find((part) => part.type === 'month')?.value ?? '',
    parts.find((part) => part.type === 'day')?.value ?? '',
  );
}

export function parseDateStringToYmd(raw: string, siteTimezone = 'Asia/Shanghai'): string | null {
  const text = raw.trim();
  const ymd = /(?:^|[^\d])((?:19|20)\d{2}|2100)\s*[-./年]\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})(?:\s*日|(?=[^\d]|$))/.exec(text);
  if (ymd) {
    const calendarDate = normalizeYmdDate(ymd[1], ymd[2], ymd[3]);
    if (!calendarDate) return null;
    if (/T\d{2}:\d{2}/i.test(text) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
      const timestamp = Date.parse(text);
      return Number.isFinite(timestamp) ? formatEpochInTimezone(timestamp, siteTimezone) : null;
    }
    return calendarDate;
  }
  const rfc = /^(?:[a-z]{3},\s+)?(\d{1,2})\s+([a-z]{3})\s+(\d{4})\s+\d{2}:\d{2}(?::\d{2})?\s+(?:[+-]\d{4}|[a-z]{1,5})$/i.exec(text);
  if (rfc) {
    const month = rfcMonths.indexOf(rfc[2].toLowerCase()) + 1;
    if (!normalizeYmdDate(rfc[3], String(month), rfc[1])) return null;
    const timestamp = Date.parse(text);
    if (Number.isFinite(timestamp)) return formatEpochInTimezone(timestamp, siteTimezone);
  }
  return null;
}

/** Date elements without a publication label must contain only the date. */
export function parseStandaloneDate(text: string, siteTimezone: string): string | null {
  const value = text.trim().replace(/^[（(【\[]\s*|\s*[）)】\]]$/g, '');
  if (!/^\d{4}\s*[-./年]\s*\d{1,2}\s*[-./月]\s*\d{1,2}\s*日?$/.test(value)) return null;
  return parseDateStringToYmd(value, siteTimezone);
}

export function labelledPublicationValue(text: string): string | undefined {
  const trimmed = text.trim();
  return /^(?:发布时间|发布日期|发表时间|发表日期|添加时间|添加日期|录入时间|录入日期|发表于|发布于|posted\s+on|published(?:\s+(?:on|at))?)\s*[：:|｜]?\s*(\d.+)$/i.exec(trimmed)?.[1]
    ?? /^(\d{4}\s*[-./年]\s*\d{1,2}\s*[-./月]\s*\d{1,2}\s*日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)\s*(?:发布|发表|published)$/i.exec(trimmed)?.[1];
}

export function createPublicationWindow(scanAnchorUtc: string, siteTimezone: string): PublicationWindow {
  const timestamp = Date.parse(scanAnchorUtc);
  const calendar = /^(\d{4})-(\d{2})-(\d{2})T.*(?:Z|[+-]\d{2}:?\d{2})$/i.exec(scanAnchorUtc);
  if (!calendar || !normalizeYmdDate(calendar[1], calendar[2], calendar[3]) || !Number.isFinite(timestamp)) {
    throw new TypeError('The scan anchor must include a time and an explicit UTC offset.');
  }
  const end = formatEpochInTimezone(timestamp, siteTimezone);
  if (!end) throw new TypeError('The scan anchor is outside the supported calendar.');
  const start = new Date(Date.parse(end) - 2 * 86_400_000).toISOString().slice(0, 10);
  return { start, end };
}

export function verifyPublicationDate(
  candidates: Iterable<PublicationDateEvidence>,
  siteTimezone: string,
): PublicationDate {
  let bestPriority = Infinity;
  const bestDates = new Map<string, string>();
  for (const { source, value } of candidates) {
    const priority = evidencePriority.get(source);
    if (priority === undefined || priority > bestPriority) continue;
    const date = parseDateStringToYmd(value, siteTimezone);
    if (!date) continue;
    if (priority < bestPriority) {
      bestPriority = priority;
      bestDates.clear();
    }
    if (!bestDates.has(date)) bestDates.set(date, source);
  }
  const match = bestDates.size === 1 ? bestDates.entries().next().value : undefined;
  return match ? { publishedAt: match[0], publishedEvidence: match[1] } : { publishedAt: null };
}
