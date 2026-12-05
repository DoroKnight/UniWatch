export {
  grantExternalLlmConsent,
  openTrackerDatabase,
  commitAcquisition,
  readAcquisitionSnapshot,
  publishDigest,
  readActiveDigest,
  revokeExternalLlmConsent,
  type AcquisitionSnapshot,
  type DigestPublication,
  type ReadActiveDigestOptions,
  type TrackerDatabase,
} from './storage/sqlite-store.ts';
export { commitParsedAcquisition } from './storage/parsed-snapshot.ts';
export {
  ConsentRequiredError,
  generateAndPublishDigest,
  type DigestGenerationOptions,
  type DigestGenerationResult,
  type DigestModel,
  type DigestUpdatedEvent,
} from './digest/generate-digest.ts';
export {
  createDeterministicDigestModel,
  createGeminiModel,
  createModelFromEnv,
  createOpenAiCompatibleModel,
  createTextCompletionDigestModel,
  isLoopbackBaseUrl,
  type DeterministicDigestModelOptions,
  type EnvModelConfig,
  type GeminiNativeModelOptions,
  type OpenAiCompatibleModelOptions,
  type TextCompletionDigestModelOptions,
  type TextCompletionRequest,
} from './digest/llm-model.ts';
export type { DigestPrompt } from './digest/prompt-pack.ts';
export type {
  DraftItem,
  StoredDigestRenderData,
  StoredDigestRenderMaterial,
  SummaryGroup,
} from './digest/validator.ts';
export {
  beginRefresh, beginSubscription, failInitialScan, listTrackerSubscriptions, readTrackerStatus,
  recoverPendingGeneration, refreshTracker, retryTrackerDigest, runInitialScan,
  unsubscribeTracker, updateTrackerPreference,
  type BeginSubscriptionOptions, type InitialScanJob, type PreferenceVersionResult, type RefreshTrackerOptions,
  type RetryDigestOptions, type RunInitialScanOptions, type TrackerStatus, type UpdatePreferenceOptions,
} from './tracker.ts';
export {
  createTrackerEngine,
  type SubscribeInput,
  type TrackerEngine,
  type TrackerEngineOptions,
  type TrackerEvents,
} from './engine.ts';
export {
  createPageFetcher, FetchError,
  type AuthSessionResolver, type FetchErrorCode, type FetcherNetworkSeam,
  type FetchTransport, type FetchTransportRequest, type FetchTransportResponse, type PageFetcher,
} from './acquire/fetcher.ts';
export {
  isVerificationPage,
  isWeChatArticleUrl,
  isWeChatVerificationHtml,
} from './acquire/verification-page.ts';
export {
  composeAuthSessionResolvers,
  createWeChatAuthSessionResolver,
  isAllowedWeChatAuthTarget,
  sanitizeWeChatArticleUrl,
  WECHAT_TRACKING_QUERY_PARAMS,
  type WeChatAuthAuditEvent,
  type WeChatAuthAuditOutcome,
  type WeChatAuthSessionOptions,
} from './acquire/wechat-auth.ts';
export {
  createHostRateLimiter,
  type AcquisitionBudget,
  type HostRateLimit,
  type HostRateLimiter,
} from './acquire/scheduler.ts';
export {
  computePollingBackoffDelayMs,
  DEFAULT_POLLING_ENABLED,
  DEFAULT_POLLING_INTERVAL_MS,
  DEFAULT_POLLING_MAX_CONCURRENT_POLLS,
  MAX_POLLING_BACKOFF_MS,
  MIN_POLLING_INTERVAL_MS,
  normalizePollingPolicy,
  type PollingOutcome,
  type PollingPauseReason,
  type PollingPolicy,
  type PollingSchedulerStatus,
  type SubscriptionPollingState,
} from './acquire/polling-scheduler.ts';
export {
  createParseWorkerPool, ParseQueueFullError, type ParseWorkerPool, type ParseWorkerPoolOptions,
} from './parse/parse-worker-pool.ts';
export {
  createSiteParserRegistry, type SiteParserPage, type SiteParserPlugin, type SiteParserRegistry,
  type SiteParserResult, type SiteParserScope, type SiteParserStage,
} from './parse/site-parser.ts';
export { sjtuJwcParser } from './parse/examples/sjtu-jwc.ts';
export { findRelatedSubSites, type RelatedSubSite } from './scope/site-scope.ts';
export type { PageRenderer, PageRendererInput, PageRenderingOptions } from './parse/page-renderer.ts';
export type { ParseWorkerMode } from './parse/parsed-acquisition.ts';
