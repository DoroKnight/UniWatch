import { randomUUID } from 'node:crypto';
import {
  finishGenerationAttempt, generationLeaseHeartbeatMs, renewGenerationAttempt, startGenerationAttempt,
} from '../storage/generation-attempts.ts';
import {
  publishDigest, readAcquisitionSnapshot, readDigestContext, readPreferenceText, recordDigestFailure,
  type TrackerDatabase,
} from '../storage/sqlite-store.ts';
import {
  buildOrLoadFactCard, type ChunkFactCard, type FactCardChunkInput,
} from './fact-cards.ts';
import {
  buildDigestPrompt, DIGEST_DECISION_POLICY_VERSION, packDigestPrompt,
  type DigestMaterial, type DigestPrompt, type ModelDigestItem,
} from './prompt-pack.ts';
import {
  InvalidDigestDraftError, renderDigest, validateDigestDraftWithGroups,
  type DraftItem, type SummaryGroup,
} from './validator.ts';

export interface DigestModel {
  readonly id: string;
  /** Defaults to true (external cloud endpoint); local loopback models set false to bypass external consent gates. */
  readonly isExternalCloud?: boolean;
  generate(request: DigestPrompt, signal?: AbortSignal): Promise<unknown>;
  extractFactCard?(input: FactCardChunkInput, signal?: AbortSignal): Promise<ChunkFactCard>;
}

export interface DigestUpdatedEvent {
  readonly type: 'digest.updated';
  readonly subscriptionId: string;
  readonly scanRunId: string;
  readonly digestId: string;
  readonly preferenceVersionId: string;
  readonly createdAt: string;
}

export interface DigestGenerationOptions {
  readonly subscriptionId: string;
  readonly scanRunId: string;
  readonly preferenceVersionId: string;
  readonly model: DigestModel;
  readonly signal?: AbortSignal;
  readonly clock?: () => number;
  readonly leaseHeartbeatMs?: number;
  readonly onDigestUpdated?: (event: DigestUpdatedEvent) => void;
}

const failureMessages = {
  rate_limited: 'The model rate limit or quota prevented generation.',
  invalid_model_output: 'The model output did not match the snapshot digest format.',
  consent_required: 'External cloud LLM consent is required before sending authenticated notices.',
  model_error: 'The model could not produce a digest.',
} as const;

export class ConsentRequiredError extends Error {
  constructor() {
    super(failureMessages.consent_required);
    this.name = 'ConsentRequiredError';
  }
}

export type DigestGenerationResult =
  | { readonly status: 'ready'; readonly id: string }
  | { readonly status: 'model_failed'; readonly id: string; readonly errorCode: keyof typeof failureMessages };

function failureCode(error: unknown): keyof typeof failureMessages {
  if (error instanceof ConsentRequiredError) return 'consent_required';
  if (error instanceof InvalidDigestDraftError) return 'invalid_model_output';
  if (typeof error === 'object' && error !== null &&
    (('status' in error && error.status === 429) || ('statusCode' in error && error.statusCode === 429))) {
    return 'rate_limited';
  }
  return 'model_error';
}

/** Generates and publishes from a completed snapshot. Repeating the call reuses that snapshot. */
export async function generateAndPublishDigest(
  db: TrackerDatabase,
  options: DigestGenerationOptions,
): Promise<DigestGenerationResult> {
  const { subscriptionId, scanRunId, preferenceVersionId, model, signal, onDigestUpdated } = options;
  const clock = options.clock ?? Date.now;
  signal?.throwIfAborted();
  const snapshot = readAcquisitionSnapshot(db, scanRunId, subscriptionId);
  if (!snapshot) throw new Error('A completed acquisition for this subscription is required.');
  const context = readDigestContext(db, subscriptionId, preferenceVersionId);
  if (!context) throw new Error('A preference version for this subscription is required.');
  const { prompt, materials } = packDigestPrompt(snapshot, context.preference);
  const id = randomUUID();
  const attempt = { id, scanRunId, subscriptionId, preferenceVersionId, modelId: model.id };
  const trackedAttempt = startGenerationAttempt(db, { subscriptionId, scanRunId, preferenceVersionId }, clock());
  const heartbeat = setInterval(() => {
    try {
      renewGenerationAttempt(db, trackedAttempt, clock());
    } catch {
      // Ignore transient renewal errors; lease expiry handles stalled attempts.
    }
  }, options.leaseHeartbeatMs ?? generationLeaseHeartbeatMs);
  heartbeat.unref();

  const decisions = new Map<string, DraftItem>();
  const groups: SummaryGroup[] = [];
  try {
    try {
      const expanded = materials.filter(({ archiveOnly }) => !archiveOnly);
      const pendingByPref = new Map<string, DigestMaterial[]>();
      for (const material of expanded) {
        if (material.frozenDecision && material.changes.length === 0) {
          decisions.set(material.id, material.frozenDecision);
          continue;
        }
        const prefId = material.preferenceVersionId ?? preferenceVersionId;
        const group = pendingByPref.get(prefId) ?? [];
        group.push(material);
        pendingByPref.set(prefId, group);
      }

      const hasAuthenticatedExpanded = expanded.some((material) => material.accessLevel === 'authenticated');
      if (
        hasAuthenticatedExpanded &&
        pendingByPref.size > 0 &&
        model.isExternalCloud !== false &&
        !context.externalLlmConsentAt
      ) {
        throw new ConsentRequiredError();
      }

      for (const [prefId, groupItems] of pendingByPref) {
        signal?.throwIfAborted();
        const prefText = prefId === preferenceVersionId
          ? context.preference
          : (readPreferenceText(db, subscriptionId, prefId) ?? context.preference);
        const modelItems: ModelDigestItem[] = [];
        for (const item of groupItems) {
          const factCard = await buildOrLoadFactCard(db, {
            messageId: item.messageId,
            title: item.title,
            publishedAt: item.publishedAt,
            bodyText: item.bodyText,
            model,
            accessPartition: item.accessLevel === 'authenticated' ? 'authenticated' : 'public',
            signal,
          });
          modelItems.push({
            id: item.id,
            title: item.title,
            publishedAt: item.publishedAt,
            bodyText: factCard ? factCard.renderedText : item.bodyText,
            contentScope: item.contentScope,
            ...(item.textChangePendingReview ? { textChangePendingReview: true } : {}),
          });
        }
        const groupPrompt = buildDigestPrompt(prompt.window, prefText, modelItems);
        let validated: ReturnType<typeof validateDigestDraftWithGroups>;
        try {
          const draft = await model.generate(groupPrompt, signal);
          signal?.throwIfAborted();
          validated = validateDigestDraftWithGroups(draft, groupItems);
        } catch (firstError) {
          if (!(firstError instanceof InvalidDigestDraftError)) throw firstError;
          signal?.throwIfAborted();
          // §7: Perform at most one controlled format-correction retry; a second mismatch fails and keeps old digest.
          const repairPrompt: DigestPrompt = {
            ...groupPrompt,
            instructions: groupPrompt.instructions +
              '\n上一次输出不符合格式要求（' + firstError.message + '）。请严格只返回合法的 JSON 对象 { "items": [...] }，不要附加其它字段、链接或标记。',
          };
          const repairedDraft = await model.generate(repairPrompt, signal);
          signal?.throwIfAborted();
          validated = validateDigestDraftWithGroups(repairedDraft, groupItems);
        }
        const hasPreference = prefText.trim().length > 0;
        const itemsById = new Map(groupItems.map((item) => [item.id, item]));
        for (const [itemId, decision] of validated.decisions) {
          const material = itemsById.get(itemId);
          const isEmptyTitleOnly = material?.contentScope === 'title_only' && material.bodyText.trim() === '';
          if (!hasPreference && isEmptyTitleOnly && (decision.decision === 'uncertain' || decision.decision === 'included')) {
            decisions.set(itemId, {
              decision: 'included',
              summary: '',
              focus: false,
              policyVersion: DIGEST_DECISION_POLICY_VERSION,
            });
          } else if (hasPreference && isEmptyTitleOnly && decision.decision === 'included') {
            const redundant = Boolean(
              material && (decision.summary.includes(material.title) || /仅取得标题|无法确认.*资格|标题称/.test(decision.summary)),
            );
            decisions.set(itemId, {
              ...decision,
              summary: redundant ? '' : decision.summary,
              policyVersion: DIGEST_DECISION_POLICY_VERSION,
            });
          } else {
            decisions.set(itemId, {
              ...decision,
              policyVersion: DIGEST_DECISION_POLICY_VERSION,
            });
          }
        }
        groups.push(...validated.groups);
      }
    } catch (error) {
      if (signal?.aborted) {
        finishGenerationAttempt(db, trackedAttempt, 'interrupted', clock());
        signal.throwIfAborted();
      }
      const errorCode = failureCode(error);
      recordDigestFailure(db, {
        ...attempt, createdAt: new Date(clock()).toISOString(), errorCode, errorMessage: failureMessages[errorCode],
      });
      finishGenerationAttempt(db, trackedAttempt, 'failed', clock());
      return { status: 'model_failed', id, errorCode };
    }

    const createdAt = new Date(clock()).toISOString();
    const rendered = renderDigest(context.entryUrl, snapshot, materials, decisions, groups);
    const admissions = materials.flatMap(({ id: itemId, messageId }) => {
      const decision = decisions.get(itemId);
      return messageId && decision ? [{ id: messageId, status: decision.decision, frozenDecision: decision }] : [];
    });
    try {
      publishDigest(db, {
        ...attempt, ...rendered, createdAt, expectedActiveDigestId: context.activeDigestId,
      }, admissions);
      finishGenerationAttempt(db, trackedAttempt, 'completed', clock());
    } catch (error) {
      finishGenerationAttempt(db, trackedAttempt, 'interrupted', clock());
      throw error;
    }

    // Strictly post-commit notification after active_digest_id has committed in SQLite.
    onDigestUpdated?.({
      type: 'digest.updated',
      subscriptionId,
      scanRunId,
      digestId: id,
      preferenceVersionId,
      createdAt,
    });
    return { status: 'ready', id };
  } finally {
    clearInterval(heartbeat);
  }
}
