export interface DelaLlmProviderView {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly models: readonly string[];
  readonly piProvider?: string | null;
  readonly enabled: boolean;
}

export interface DelaLlmRouterRequest {
  readonly providerId?: string;
  readonly modelId: string;
  readonly system: string;
  readonly user: string;
  readonly jsonMode?: boolean;
  readonly signal?: AbortSignal;
}

export interface DelaLlmRouter {
  complete(request: DelaLlmRouterRequest): Promise<string>;
}

export interface DelaNotificationItem {
  readonly id: string;
  readonly source: 'website';
  readonly category: 'message';
  readonly count: number;
  readonly title: string;
  readonly body: string;
  readonly createdAt: string;
  readonly readAt: null;
  readonly href: {
    readonly kind: 'website';
    readonly subscriptionId: string;
    readonly entryUrl: string;
    readonly digestId: string;
  };
}

export interface DelaWebsiteBoardCard {
  readonly subscriptionId: string;
  readonly entryUrl: string;
  readonly siteTimezone: string;
  readonly preferenceVersionId: string;
  readonly activeDigestId: string | null;
  readonly externalLlmConsentAt: string | null;
  readonly scanStatus: string | null;
  readonly authRequired: boolean;
  readonly consentRequired: boolean;
  readonly latestErrorCode: string | null;
  readonly relatedSubSites?: readonly {
    readonly url: string;
    readonly hostname: string;
  }[];
  readonly digest: {
    readonly id: string;
    readonly scanRunId: string;
    readonly modelId: string;
    readonly brief: Record<string, unknown>;
    readonly fullMarkdown: string;
    readonly citedMessageIds: readonly string[];
    readonly createdAt: string;
  } | null;
}

export type DelaCampusRequestFn = (
  url: string,
  options: {
    readonly service: string;
    readonly loginError: string;
    readonly method?: 'GET';
    readonly headers?: Record<string, string>;
  },
) => Promise<string>;

export interface ElectronSessionLike {
  clearStorageData(): Promise<void>;
}

export interface ElectronWebContentsLike {
  executeJavaScript(code: string): Promise<unknown>;
}

export interface ElectronWindowLike {
  readonly webContents: ElectronWebContentsLike;
  loadURL(url: string): Promise<void>;
  destroy(): void;
}

export interface ElectronRendererDeps {
  createEphemeralSession(partition: string): Promise<ElectronSessionLike>;
  createWindow(options: {
    readonly show: false;
    readonly webPreferences: {
      readonly sandbox: true;
      readonly contextIsolation: true;
      readonly nodeIntegration: false;
      readonly javascript: true;
      readonly session: ElectronSessionLike;
    };
  }): Promise<ElectronWindowLike>;
  readonly settleDelayMs?: number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}
