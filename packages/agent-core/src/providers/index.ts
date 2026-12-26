/**
 * Phase 5A: Provider-blind registry, runtime router, live ModelCatalog,
 * SSE parser, shared OpenAI-compatible base, and vendor adapters.
 */

export * from './types.js';
export * from './sse.js';
export * from './catalog.js';
export * from './openai-compat/helpers.js';
export * from './openai-compat/base.js';
export * from './openai-compat/pollinations.js';
export * from './openai/index.js';
export * from './nvidia/index.js';
export * from './anthropic/index.js';
export * from './gemini/index.js';

import type { LLMStreamParams, ProviderId, StreamChunk } from '../types/providers.js';
import { ModelCatalog } from './catalog.js';
import { parseModelTarget, type CatalogCapableProvider, type ModelInfo } from './types.js';

export interface ProviderRegistryOptions {
  readonly catalog?: ModelCatalog;
  readonly defaultProvider?: ProviderId;
}

export class ProviderRegistry {
  private readonly providers = new Map<ProviderId, CatalogCapableProvider>();
  public readonly catalog: ModelCatalog;
  private defaultProvider?: ProviderId;

  public constructor(options: ProviderRegistryOptions = {}) {
    this.catalog = options.catalog ?? new ModelCatalog();
    this.defaultProvider = options.defaultProvider;
  }

  public register(provider: CatalogCapableProvider): this {
    this.providers.set(provider.id, provider);
    this.catalog.registerProvider(provider);
    if (!this.defaultProvider) {
      this.defaultProvider = provider.id;
    }
    return this;
  }

  public get(providerId: ProviderId): CatalogCapableProvider | undefined {
    return this.providers.get(providerId);
  }

  public has(providerId: ProviderId): boolean {
    return this.providers.has(providerId);
  }

  public list(): CatalogCapableProvider[] {
    return Array.from(this.providers.values());
  }

  public resolveTarget(target: string): {
    readonly provider: CatalogCapableProvider;
    readonly providerId: ProviderId;
    readonly modelId: string;
    readonly modelInfo?: ModelInfo;
  } {
    const parsed = parseModelTarget(target, this.defaultProvider);
    const provider = this.providers.get(parsed.provider);
    if (!provider) {
      throw new Error(
        `No provider registered for "${parsed.provider}" (target: "${target}").`,
      );
    }
    return {
      provider,
      providerId: parsed.provider,
      modelId: parsed.model,
      modelInfo: this.catalog.getModel(parsed.provider, parsed.model),
    };
  }

  /**
   * Provider-blind streaming entrypoint. Accepts `"providerId/modelId"` or a
   * plain `modelId` when `defaultProvider` is configured, injecting cached
   * `ModelCatalog` capabilities automatically when present.
   */
  public stream(
    target: string,
    params: Omit<LLMStreamParams, 'config'> & {
      readonly config: Omit<LLMStreamParams['config'], 'provider' | 'model'> & {
        readonly provider?: ProviderId;
        readonly model?: string;
      };
    },
  ): AsyncIterable<StreamChunk> {
    const resolved = this.resolveTarget(target);
    const mergedCapabilities = resolved.modelInfo
      ? {
          ...resolved.modelInfo.capabilities,
          ...params.config.capabilities,
        }
      : params.config.capabilities;

    return resolved.provider.stream({
      ...params,
      config: {
        ...params.config,
        provider: resolved.providerId,
        model: resolved.modelId,
        capabilities: mergedCapabilities,
      },
    });
  }
}
