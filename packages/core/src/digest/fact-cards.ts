import { createHash } from 'node:crypto';
import { extractNoticeFacts, noticeFactKinds, type NoticeFactKind, type NoticeFacts } from '../parse/notice-changes.ts';
import type { TrackerDatabase } from '../storage/sqlite-store.ts';

export const FACT_CARD_EXTRACTOR_VERSION = 'v1';
export const LONG_BODY_CHUNK_THRESHOLD = 650;
export const MAX_CHUNK_CHARS = 400;

export interface FactCardChunkInput {
  readonly title: string;
  readonly publishedAt: string;
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly chunkText: string;
}

export interface ChunkFactCard {
  readonly facts?: NoticeFacts;
  readonly keyPoints: readonly string[];
}

export interface FactCardExtractor {
  readonly id: string;
  extractFactCard?(input: FactCardChunkInput, signal?: AbortSignal): Promise<ChunkFactCard>;
}

export interface MergedFactCard {
  readonly chunkCount: number;
  readonly facts: Partial<Record<NoticeFactKind, string>>;
  readonly conflicts: readonly { readonly kind: NoticeFactKind; readonly values: readonly string[] }[];
  readonly keyPoints: readonly string[];
  readonly renderedText: string;
}

/** Splits notice text along paragraph and clause boundaries without breaking mid-clause when avoidable. */
export function chunkNoticeBody(
  body: string,
  maxChunkChars = MAX_CHUNK_CHARS,
  threshold = LONG_BODY_CHUNK_THRESHOLD,
): string[] {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length <= threshold) return trimmed ? [trimmed] : [];

  const rawClauses = trimmed
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const units: string[] = [];
  for (const clause of rawClauses) {
    if (clause.length <= maxChunkChars) {
      units.push(clause);
      continue;
    }
    // Split oversized single paragraphs at sentence boundaries.
    const sentences = clause.match(/[^。！？；.!?;]+[。！？；.!?;]?/g) ?? [clause];
    for (const sentence of sentences) {
      const s = sentence.trim();
      if (!s) continue;
      if (s.length <= maxChunkChars) {
        units.push(s);
      } else {
        for (let i = 0; i < s.length; i += maxChunkChars) {
          units.push(s.slice(i, i + maxChunkChars));
        }
      }
    }
  }

  const chunks: string[] = [];
  let current = '';
  for (const unit of units) {
    if (!current) {
      current = unit;
    } else if (current.length + 1 + unit.length <= maxChunkChars) {
      current = current + '\n' + unit;
    } else {
      chunks.push(current);
      current = unit;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function defaultExtractChunkCard(chunkText: string): ChunkFactCard {
  const facts = extractNoticeFacts(chunkText);
  const lines = chunkText
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const keyPoints = lines.slice(0, 6);
  return { facts, keyPoints };
}

function buildCacheKey(
  contentHash: string,
  chunkIndex: number,
  extractorVersion: string,
  modelId: string,
  accessPartition: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([contentHash, chunkIndex, extractorVersion, modelId, accessPartition]))
    .digest('hex');
}

export async function buildOrLoadFactCard(
  db: TrackerDatabase,
  options: {
    readonly messageId?: string;
    readonly title: string;
    readonly publishedAt: string;
    readonly bodyText: string;
    readonly model: FactCardExtractor;
    readonly accessPartition?: string;
    readonly signal?: AbortSignal;
  },
): Promise<MergedFactCard | undefined> {
  const chunks = chunkNoticeBody(options.bodyText);
  if (chunks.length <= 1) return undefined;

  const contentHash = createHash('sha256')
    .update(options.bodyText.replace(/\s+/g, ' ').trim())
    .digest('hex');
  const accessPartition = options.accessPartition ?? 'public';
  const modelId = options.model.extractFactCard ? options.model.id : 'local-clause-extractor';

  const readCache = db.prepare<[string], { cardJson: string }>(
    'SELECT card_json AS cardJson FROM fact_card_cache WHERE cache_key = ?',
  );
  const writeCache = db.prepare(`
    INSERT INTO fact_card_cache (
      cache_key, content_hash, chunk_index, extractor_version, model_id, access_partition, card_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (cache_key) DO NOTHING
  `);

  const chunkCards: ChunkFactCard[] = [];
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    options.signal?.throwIfAborted();
    const key = buildCacheKey(contentHash, chunkIndex, FACT_CARD_EXTRACTOR_VERSION, modelId, accessPartition);
    const cached = readCache.get(key);
    if (cached) {
      chunkCards.push(JSON.parse(cached.cardJson) as ChunkFactCard);
      continue;
    }
    const card = options.model.extractFactCard
      ? await options.model.extractFactCard({
          title: options.title,
          publishedAt: options.publishedAt,
          chunkIndex,
          totalChunks: chunks.length,
          chunkText: chunks[chunkIndex],
        }, options.signal)
      : defaultExtractChunkCard(chunks[chunkIndex]);
    writeCache.run(
      key,
      contentHash,
      chunkIndex,
      FACT_CARD_EXTRACTOR_VERSION,
      modelId,
      accessPartition,
      JSON.stringify(card),
      new Date().toISOString(),
    );
    chunkCards.push(card);
  }

  const factBuckets = new Map<NoticeFactKind, Set<string>>();
  const keyPoints: string[] = [];
  const seenPoints = new Set<string>();
  for (const card of chunkCards) {
    if (card.facts) {
      for (const kind of noticeFactKinds) {
        const val = card.facts[kind];
        if (!val) continue;
        const set = factBuckets.get(kind) ?? new Set<string>();
        set.add(val);
        factBuckets.set(kind, set);
      }
    }
    for (const point of card.keyPoints) {
      const clean = point.trim();
      if (!clean || seenPoints.has(clean)) continue;
      seenPoints.add(clean);
      keyPoints.push(clean);
    }
  }

  const facts: Partial<Record<NoticeFactKind, string>> = {};
  const conflicts: Array<{ kind: NoticeFactKind; values: string[] }> = [];
  for (const kind of noticeFactKinds) {
    const values = [...(factBuckets.get(kind) ?? [])];
    if (values.length === 1) {
      facts[kind] = values[0];
    } else if (values.length > 1) {
      conflicts.push({ kind, values });
    }
  }

  const lines: string[] = [`[分块事实卡，共 ${chunks.length} 段]`];
  for (const kind of noticeFactKinds) {
    if (facts[kind]) lines.push(`- ${kind}: ${facts[kind]}`);
  }
  for (const conflict of conflicts) {
    lines.push(`- 冲突待核实(${conflict.kind}): ${conflict.values.join(' / ')}`);
  }
  for (const point of keyPoints) {
    lines.push(`- ${point}`);
  }
  const merged: MergedFactCard = {
    chunkCount: chunks.length,
    facts,
    conflicts,
    keyPoints,
    renderedText: lines.join('\n'),
  };

  if (options.messageId) {
    db.prepare('UPDATE messages SET fact_card_json = ? WHERE id = ?')
      .run(JSON.stringify(merged), options.messageId);
  }
  return merged;
}
