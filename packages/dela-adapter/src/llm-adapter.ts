import {
  createTextCompletionDigestModel,
  isLoopbackBaseUrl,
  type DigestModel,
} from '@uni-watch/core';
import type { DelaLlmProviderView, DelaLlmRouter } from './types.ts';

export interface DelaLlmModelAdapterOptions {
  readonly provider?: DelaLlmProviderView;
  readonly modelId: string;
  readonly router: DelaLlmRouter;
  readonly isExternalCloud?: boolean;
}

/** Wraps Dela v3's user-selected LLM router as a @uni-watch/core DigestModel with external-cloud detection. */
export function createDelaLlmModelAdapter(options: DelaLlmModelAdapterOptions): DigestModel {
  const { provider, modelId, router } = options;
  const isExternalCloud = options.isExternalCloud ?? (
    provider?.baseUrl ? !isLoopbackBaseUrl(provider.baseUrl) : true
  );

  return createTextCompletionDigestModel({
    id: provider ? `${provider.id}:${modelId}` : modelId,
    isExternalCloud,
    complete: ({ system, user, jsonMode, signal }) =>
      router.complete({
        providerId: provider?.id,
        modelId,
        system,
        user,
        jsonMode,
        signal,
      }),
  });
}
