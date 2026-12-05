import {
  composeAuthSessionResolvers,
  createTrackerEngine,
  findRelatedSubSites,
  sjtuJwcParser,
  type AcquisitionBudget,
  type AuthSessionResolver,
  type DigestGenerationResult,
  type FetcherNetworkSeam,
  type HostRateLimit,
  type PageFetcher,
  type ParseWorkerMode,
  type PollingPolicy,
  type ReadActiveDigestOptions,
  type SiteParserPlugin,
  type TrackerEngine,
  type TrackerEvents,
  type TrackerStatus,
} from '@uni-watch/core';
import { bindElectronPowerMonitor } from '@uni-watch/core/electron';
import { createDelaCampusAuthResolver } from './campus-auth.ts';
import { createElectronPageRenderer, createElectronWeChatAuthBridge } from './electron-renderer.ts';
import { createDelaLlmModelAdapter } from './llm-adapter.ts';
import type {
  DelaCampusRequestFn,
  DelaLlmProviderView,
  DelaLlmRouter,
  DelaNotificationItem,
  DelaWebsiteBoardCard,
  ElectronPowerMonitorLike,
  ElectronRendererDeps,
  ElectronWeChatAuthBridge,
  ElectronWeChatAuthBridgeDeps,
} from './types.ts';

export interface DelaWebsiteAdapterDeps {
  readonly dbPath: string;
  readonly router?: DelaLlmRouter;
  readonly defaultProvider?: DelaLlmProviderView;
  readonly defaultModelId?: string;
  readonly defaultModelIsExternalCloud?: boolean;
  readonly resolveModel?: () => {
    readonly provider?: DelaLlmProviderView;
    readonly modelId: string;
    readonly isExternalCloud?: boolean;
  } | undefined;
  readonly campusAuth?: {
    readonly allowedDomains: readonly string[];
    readonly request: DelaCampusRequestFn;
    readonly serviceName?: string;
    readonly loginError?: string;
    readonly cachePartition?: string;
  };
  readonly wechatAuth?: ElectronWeChatAuthBridgeDeps | ElectronWeChatAuthBridge | AuthSessionResolver;
  readonly electronRenderer?: ElectronRendererDeps;
  readonly fetcher?: PageFetcher;
  readonly network?: FetcherNetworkSeam;
  readonly budget?: AcquisitionBudget;
  readonly rateLimit?: HostRateLimit;
  readonly requestTimeoutMs?: number;
  readonly allowExternalDetails?: boolean;
  readonly parseWorkerMode?: ParseWorkerMode;
  readonly autoRefreshOnStart?: boolean;
  readonly polling?: PollingPolicy;
  readonly powerMonitor?: ElectronPowerMonitorLike;
  readonly registerBuiltinSjtuJwcParser?: boolean;
  readonly clock?: () => number;
  readonly onBoardChanged?: (subscriptionId: string) => void;
  readonly onAuthRequired?: (event: { readonly subscriptionId: string; readonly urls: readonly string[] }) => void;
  readonly onConsentRequired?: (event: { readonly subscriptionId: string; readonly scanRunId: string }) => void;
  readonly onScanStarted?: (event: TrackerEvents['scan.started']) => void;
  readonly onScanCompleted?: (event: TrackerEvents['scan.completed']) => void;
  readonly onPollingPaused?: (event: TrackerEvents['polling.paused']) => void;
  readonly onPollingResumed?: (event: TrackerEvents['polling.resumed']) => void;
  readonly onScanFailed?: (event: {
    readonly subscriptionId: string;
    readonly stage: 'acquire' | 'model';
    readonly errorCode: string;
    readonly message: string;
    readonly canRetryModelOnly: boolean;
  }) => void;
}

export interface AddDelaSiteInput {
  readonly entryUrl: string;
  readonly preference?: string;
  readonly siteTimezone?: string;
  readonly scanAnchorUtc?: string;
  readonly provider?: DelaLlmProviderView;
  readonly modelId?: string;
  readonly isExternalCloud?: boolean;
}

async function buildBoardCard(
  engine: TrackerEngine,
  status: TrackerStatus,
  opts?: ReadActiveDigestOptions,
): Promise<DelaWebsiteBoardCard> {
  const digest = await engine.getActiveDigest(status.subscriptionId, opts);
  const coverage = (status.scan?.coverage && typeof status.scan.coverage === 'object'
    ? status.scan.coverage
    : {}) as { errorCode?: unknown; authRequired?: unknown; outOfScopeLinkedSites?: unknown };
  const authRequired =
    coverage.errorCode === 'auth_required' || coverage.authRequired === true;
  const consentRequired =
    status.latestDigest?.status === 'model_failed' && status.latestDigest.errorCode === 'consent_required';
  const latestErrorCode = status.scan?.status === 'acquire_failed'
    ? (typeof coverage.errorCode === 'string' ? coverage.errorCode : 'acquire_failed')
    : status.latestDigest?.status === 'model_failed'
      ? (status.latestDigest.errorCode ?? 'model_failed')
      : null;
  const rawLinkedSites = Array.isArray(coverage.outOfScopeLinkedSites)
    ? coverage.outOfScopeLinkedSites.filter((item): item is string => typeof item === 'string')
    : [];
  const relatedSubSites = findRelatedSubSites(status.entryUrl, rawLinkedSites);

  return {
    subscriptionId: status.subscriptionId,
    entryUrl: status.entryUrl,
    siteTimezone: status.siteTimezone,
    preferenceVersionId: status.preferenceVersionId,
    activeDigestId: status.activeDigestId,
    externalLlmConsentAt: status.externalLlmConsentAt,
    scanStatus: status.scan?.status ?? null,
    authRequired,
    consentRequired,
    latestErrorCode,
    ...(relatedSubSites.length > 0 ? { relatedSubSites } : {}),
    digest: digest
      ? {
          id: digest.id,
          scanRunId: digest.scanRunId,
          modelId: digest.modelId,
          brief: digest.brief as Record<string, unknown>,
          fullMarkdown: digest.fullMarkdown,
          citedMessageIds: digest.citedMessageIds,
          createdAt: digest.createdAt,
          ...(digest.renderData ? { renderData: digest.renderData } : {}),
        }
      : null,
  };
}

/** Clean-room Dela v3 host adapter bridging notification board, user LLM router, campus session, and Electron renderer. */
export function createDelaWebsiteAdapter(deps: DelaWebsiteAdapterDeps) {
  const staticDefaultModel =
    deps.router && deps.defaultModelId
      ? createDelaLlmModelAdapter({
          provider: deps.defaultProvider,
          modelId: deps.defaultModelId,
          router: deps.router,
          isExternalCloud: deps.defaultModelIsExternalCloud,
        })
      : undefined;

  const campusResolver = deps.campusAuth ? createDelaCampusAuthResolver(deps.campusAuth) : undefined;
  let wechatBridge: ElectronWeChatAuthBridge | undefined;
  let wechatResolver: AuthSessionResolver | undefined;
  if (deps.wechatAuth) {
    if ('resolver' in deps.wechatAuth) {
      wechatBridge = deps.wechatAuth;
      wechatResolver = deps.wechatAuth.resolver;
    } else if ('partition' in deps.wechatAuth) {
      wechatBridge = createElectronWeChatAuthBridge(deps.wechatAuth);
      wechatResolver = wechatBridge.resolver;
    } else {
      wechatResolver = deps.wechatAuth;
    }
  }
  const authResolvers = [campusResolver, wechatResolver].filter(
    (resolver): resolver is AuthSessionResolver => resolver !== undefined,
  );
  const authSessionResolver = authResolvers.length > 1
    ? composeAuthSessionResolvers(authResolvers)
    : authResolvers[0];

  const engine = createTrackerEngine({
    dbPath: deps.dbPath,
    model: () => {
      if (deps.resolveModel) {
        if (!deps.router) return undefined;
        const resolved = deps.resolveModel();
        return resolved
          ? createDelaLlmModelAdapter({
              provider: resolved.provider,
              modelId: resolved.modelId,
              router: deps.router,
              isExternalCloud: resolved.isExternalCloud,
            })
          : undefined;
      }
      return staticDefaultModel;
    },
    fetcher: deps.fetcher,
    authSessionResolver,
    pageRenderer: deps.electronRenderer ? createElectronPageRenderer(deps.electronRenderer) : undefined,
    network: { allowFakeIpProxy: true, ...deps.network },
    budget: deps.budget,
    rateLimit: deps.rateLimit,
    requestTimeoutMs: deps.requestTimeoutMs,
    allowExternalDetails: deps.allowExternalDetails,
    parseWorkerMode: deps.parseWorkerMode,
    autoRefreshOnStart: deps.autoRefreshOnStart,
    polling: deps.polling,
    clock: deps.clock,
  });

  if (deps.registerBuiltinSjtuJwcParser !== false) {
    engine.registerSiteParser(sjtuJwcParser);
  }

  engine.on('digest.updated', ({ subscriptionId }) => deps.onBoardChanged?.(subscriptionId));
  engine.on('auth.expired', ({ subscriptionId, urls }) => deps.onAuthRequired?.({ subscriptionId, urls }));
  engine.on('consent.required', ({ subscriptionId, scanRunId }) =>
    deps.onConsentRequired?.({ subscriptionId, scanRunId }));
  engine.on('scan.started', (event) => deps.onScanStarted?.(event));
  engine.on('scan.completed', (event) => deps.onScanCompleted?.(event));
  engine.on('polling.paused', (event) => deps.onPollingPaused?.(event));
  engine.on('polling.resumed', (event) => deps.onPollingResumed?.(event));
  engine.on('scan.failed', (event) =>
    deps.onScanFailed?.({
      subscriptionId: event.subscriptionId,
      stage: event.stage,
      errorCode: event.errorCode,
      message: event.message,
      canRetryModelOnly: event.canRetryModelOnly,
    }));

  const unbindPowerMonitor = deps.powerMonitor
    ? bindElectronPowerMonitor(deps.powerMonitor, engine)
    : undefined;

  return {
    engine,
    onAppReady: () => engine.start(),
    onAppBeforeQuit: async () => {
      unbindPowerMonitor?.();
      await engine.pauseAndShutdown();
    },
    addSite: (input: AddDelaSiteInput) =>
      engine.subscribe({
        entryUrl: input.entryUrl,
        preference: input.preference,
        siteTimezone: input.siteTimezone,
        scanAnchorUtc: input.scanAnchorUtc,
        ...(input.modelId && deps.router
          ? {
              model: createDelaLlmModelAdapter({
                provider: input.provider ?? deps.defaultProvider,
                modelId: input.modelId,
                router: deps.router,
                isExternalCloud: input.isExternalCloud,
              }),
            }
          : {}),
      }),
    removeSite: (subscriptionId: string) => engine.unsubscribe(subscriptionId),
    updatePreference: (subscriptionId: string, rawText: string, opts?: { applyToCached?: boolean }) =>
      engine.updatePreference(subscriptionId, rawText, opts),
    setModel: (
      subscriptionId: string,
      input: { provider?: DelaLlmProviderView; modelId: string; isExternalCloud?: boolean },
    ) => {
      if (!deps.router) {
        throw new Error('A Dela LLM router is required to configure a custom model.');
      }
      return engine.setModelConfig(
        subscriptionId,
        createDelaLlmModelAdapter({
          provider: input.provider ?? deps.defaultProvider,
          modelId: input.modelId,
          router: deps.router,
          isExternalCloud: input.isExternalCloud,
        }),
      );
    },
    refreshSite: (subscriptionId: string, anchorUtc?: string) =>
      engine.requestRefresh(subscriptionId, { trigger: 'manual', scanAnchorUtc: anchorUtc }),
    retryModel: (subscriptionId: string): Promise<DigestGenerationResult> =>
      engine.retryDigestGeneration(subscriptionId),
    grantExternalLlmConsent: (subscriptionId: string) => engine.grantExternalLlmConsent(subscriptionId),
    revokeExternalLlmConsent: (subscriptionId: string) => engine.revokeExternalLlmConsent(subscriptionId),
    revokeWeChatAuth: async (): Promise<void> => {
      await wechatBridge?.revoke();
    },
    registerSiteParser: (parser: SiteParserPlugin) => engine.registerSiteParser(parser),
    getPollingStatus: () => engine.getPollingStatus(),
    configurePolling: (policy: PollingPolicy) => engine.configurePolling(policy),
    pausePolling: (subscriptionId?: string) => engine.pausePolling(subscriptionId),
    resumePolling: (subscriptionId?: string) => engine.resumePolling(subscriptionId),
    notifyPowerSuspend: () => engine.notifyPowerSuspend(),
    notifyPowerResume: () => engine.notifyPowerResume(),
    whenIdle: () => engine.whenIdle(),

    async getSiteCard(
      subscriptionId: string,
      opts?: ReadActiveDigestOptions,
    ): Promise<DelaWebsiteBoardCard | undefined> {
      const status = await engine.getSubscriptionStatus(subscriptionId);
      if (!status) return undefined;
      return buildBoardCard(engine, status, opts);
    },

    async listSiteCards(opts?: ReadActiveDigestOptions): Promise<readonly DelaWebsiteBoardCard[]> {
      const statuses = await engine.listSubscriptions();
      return Promise.all(statuses.map((status) => buildBoardCard(engine, status, opts)));
    },

    async toDelaNotificationItems(opts?: ReadActiveDigestOptions): Promise<readonly DelaNotificationItem[]> {
      const cards = await Promise.all(
        (await engine.listSubscriptions()).map((status) => buildBoardCard(engine, status, opts)),
      );
      return cards.flatMap((card): DelaNotificationItem[] => {
        if (!card.digest) return [];
        const brief = card.digest.brief as {
          confirmedCount?: unknown;
          titleOnlyCount?: unknown;
          discoveredCount?: unknown;
          text?: unknown;
          headline?: unknown;
        };
        const confirmed = typeof brief.confirmedCount === 'number' ? brief.confirmedCount : 0;
        const titleOnly = typeof brief.titleOnlyCount === 'number' ? brief.titleOnlyCount : 0;
        const count = typeof brief.discoveredCount === 'number'
          ? brief.discoveredCount
          : confirmed + titleOnly;
        const body = typeof brief.text === 'string' && brief.text.trim()
          ? brief.text.trim()
          : typeof brief.headline === 'string' && brief.headline.trim()
            ? brief.headline.trim()
            : `已同步 ${count} 条官网公告`;
        return [{
          id: `website:${card.subscriptionId}:${card.digest.id}`,
          source: 'website',
          category: 'message',
          count,
          title: new URL(card.entryUrl).hostname,
          body,
          createdAt: card.digest.createdAt,
          readAt: null,
          href: {
            kind: 'website',
            subscriptionId: card.subscriptionId,
            entryUrl: card.entryUrl,
            digestId: card.digest.id,
          },
        }];
      });
    },
  };
}
