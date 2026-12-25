/**
 * Live `ModelCatalog` merging dynamic provider `listModels()` discovery with
 * external open metadata (such as `models.dev`) and configurable TTL caching.
 *
 * Zero hardcoded model lists exist in this module.
 */

import type { ProviderId } from '../types/providers.js';
import type {
  CatalogCapableProvider,
  ModelInfo,
  ModelsDevCatalogData,
  ModelsDevModelEntry,
} from './types.js';

export const DEFAULT_CATALOG_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_MODELS_DEV_URL = 'https://models.dev/api.json';

export interface ModelCatalogOptions {
  readonly ttlMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** Optional preloaded `models.dev`-compatible JSON object. */
  readonly metadata?: ModelsDevCatalogData;
  /** Optional URL to fetch `models.dev`-compatible JSON metadata lazily. */
  readonly metadataUrl?: string;
  /** Optional provider ID aliases (e.g. `{ 'gemini': 'google' }`) for metadata lookup. */
  readonly providerMetadataAliases?: Readonly<Record<string, string>>;
}

const DEFAULT_METADATA_ALIASES: Readonly<Record<string, string>> = {
  gemini: 'google',
  'openai-compat': 'openai',
};

function findModelsDevEntry(
  data: ModelsDevCatalogData,
  providerId: ProviderId,
  modelId: string,
  aliases: Readonly<Record<string, string>>,
): ModelsDevModelEntry | undefined {
  const candidates = [providerId, aliases[providerId]].filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );

  for (const key of candidates) {
    const providerEntry = data[key];
    const direct = providerEntry?.models?.[modelId];
    if (direct) return direct;
  }

  // Fallback: match by exact model ID or trailing slash segment across providers
  // (useful for NVIDIA NIM / OpenRouter prefixed IDs like "meta/llama-3.3-70b-instruct").
  const normalizedTarget = modelId.toLowerCase();
  const suffix = normalizedTarget.includes('/')
    ? normalizedTarget.slice(normalizedTarget.lastIndexOf('/') + 1)
    : normalizedTarget;

  for (const providerEntry of Object.values(data)) {
    const models = providerEntry?.models;
    if (!models) continue;
    for (const [entryId, entry] of Object.entries(models)) {
      const lower = entryId.toLowerCase();
      if (lower === normalizedTarget || lower === suffix) {
        return entry;
      }
    }
  }

  return undefined;
}

export function enrichModelWithMetadata(
  model: ModelInfo,
  metadata: ModelsDevCatalogData,
  aliases: Readonly<Record<string, string>> = DEFAULT_METADATA_ALIASES,
): ModelInfo {
  const entry = findModelsDevEntry(metadata, model.provider, model.id, aliases);
  if (!entry) return model;

  return {
    ...model,
    displayName: entry.name ?? model.displayName,
    contextWindow: entry.limit?.context ?? model.contextWindow,
    maxOutputTokens: entry.limit?.output ?? model.maxOutputTokens,
    capabilities: {
      ...model.capabilities,
      reasoning:
        typeof entry.reasoning === 'boolean' ? entry.reasoning : model.capabilities.reasoning,
      toolCall:
        typeof entry.tool_call === 'boolean' ? entry.tool_call : model.capabilities.toolCall,
      vision:
        typeof entry.attachment === 'boolean' ? entry.attachment : model.capabilities.vision,
    },
  };
}

export class ModelCatalog {
  private readonly ttlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly metadataUrl?: string;
  private readonly aliases: Readonly<Record<string, string>>;
  private readonly providers = new Map<ProviderId, CatalogCapableProvider>();
  private metadata?: ModelsDevCatalogData;
  private metadataFetchedAt = 0;
  private readonly cacheByProvider = new Map<
    ProviderId,
    { readonly fetchedAt: number; readonly models: readonly ModelInfo[] }
  >();

  public constructor(options: ModelCatalogOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.metadata = options.metadata;
    this.metadataUrl = options.metadataUrl;
    this.aliases = {
      ...DEFAULT_METADATA_ALIASES,
      ...options.providerMetadataAliases,
    };
  }

  public registerProvider(provider: CatalogCapableProvider): this {
    this.providers.set(provider.id, provider);
    this.cacheByProvider.delete(provider.id);
    return this;
  }

  public setMetadata(data: ModelsDevCatalogData, now = Date.now()): this {
    this.metadata = data;
    this.metadataFetchedAt = now;
    this.cacheByProvider.clear();
    return this;
  }

  public clearCache(): void {
    this.cacheByProvider.clear();
  }

  public seedModels(providerId: ProviderId, models: readonly ModelInfo[], now = Date.now()): void {
    const enriched = this.metadata
      ? models.map((m) => enrichModelWithMetadata(m, this.metadata!, this.aliases))
      : [...models];
    this.cacheByProvider.set(providerId, { fetchedAt: now, models: enriched });
  }

  private async ensureMetadata(now: number, force = false, signal?: AbortSignal): Promise<ModelsDevCatalogData | undefined> {
    if (!this.metadataUrl) {
      return this.metadata;
    }
    if (!force && this.metadata && now - this.metadataFetchedAt < this.ttlMs) {
      return this.metadata;
    }
    try {
      const parsedUrl = new URL(this.metadataUrl);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return this.metadata;
      }
      const response = await this.fetchImpl(parsedUrl.toString(), { signal });
      if (!response.ok) {
        return this.metadata;
      }
      const json = (await response.json()) as ModelsDevCatalogData;
      if (json && typeof json === 'object') {
        this.metadata = json;
        this.metadataFetchedAt = now;
      }
    } catch {
      // Keep stale metadata if refresh fails.
    }
    return this.metadata;
  }

  public async listProviderModels(
    providerId: ProviderId,
    options: { readonly forceRefresh?: boolean; readonly now?: number; readonly signal?: AbortSignal } = {},
  ): Promise<ModelInfo[]> {
    const now = options.now ?? Date.now();
    const cached = this.cacheByProvider.get(providerId);
    if (!options.forceRefresh && cached && now - cached.fetchedAt < this.ttlMs) {
      return [...cached.models];
    }

    const provider = this.providers.get(providerId);
    if (!provider || typeof provider.listModels !== 'function') {
      return cached ? [...cached.models] : [];
    }

    const [liveModels, metadata] = await Promise.all([
      provider.listModels(options.signal),
      this.ensureMetadata(now, options.forceRefresh, options.signal),
    ]);

    const enriched = metadata
      ? liveModels.map((m) => enrichModelWithMetadata(m, metadata, this.aliases))
      : liveModels;

    this.cacheByProvider.set(providerId, { fetchedAt: now, models: enriched });
    return [...enriched];
  }

  public async listAllModels(
    options: { readonly forceRefresh?: boolean; readonly now?: number; readonly signal?: AbortSignal } = {},
  ): Promise<ModelInfo[]> {
    const ids = Array.from(this.providers.keys());
    const results = await Promise.all(
      ids.map((id) => this.listProviderModels(id, options).catch(() => [])),
    );
    return results.flat();
  }

  /**
   * Synchronous lookup against the warm cache (used by providers before building
   * a wire request without forcing an extra network round-trip).
   */
  public getModel(providerId: ProviderId, modelId: string): ModelInfo | undefined {
    const cached = this.cacheByProvider.get(providerId);
    if (cached) {
      const exact = cached.models.find((m) => m.id === modelId);
      if (exact) return exact;
    }

    if (this.metadata) {
      const fallback: ModelInfo = {
        id: modelId,
        provider: providerId,
        displayName: modelId,
        capabilities: { reasoning: false, toolCall: true },
      };
      const enriched = enrichModelWithMetadata(fallback, this.metadata, this.aliases);
      if (
        enriched.contextWindow !== undefined ||
        enriched.maxOutputTokens !== undefined ||
        enriched.displayName !== modelId
      ) {
        return enriched;
      }
    }

    return undefined;
  }

  public async resolveModel(
    providerId: ProviderId,
    modelId: string,
    options: { readonly forceRefresh?: boolean; readonly now?: number; readonly signal?: AbortSignal } = {},
  ): Promise<ModelInfo | undefined> {
    const warm = !options.forceRefresh ? this.getModel(providerId, modelId) : undefined;
    if (warm) return warm;

    await this.listProviderModels(providerId, options);
    return this.getModel(providerId, modelId);
  }
}
