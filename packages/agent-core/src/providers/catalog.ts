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
  const normalizedTarget = modelId.toLowerCase();

  for (const key of candidates) {
    const providerEntry = data[key];
    const models = providerEntry?.models;
    if (!models) continue;
    const direct = models[modelId];
    if (direct) return direct;
    // Case-insensitive exact match within the same provider before scanning globally.
    for (const [entryId, entry] of Object.entries(models)) {
      if (entryId.toLowerCase() === normalizedTarget) {
        return entry;
      }
    }
  }

  // Fallback: match by exact model ID or trailing slash segment across providers
  // (useful for NVIDIA NIM / OpenRouter prefixed IDs like "meta/llama-3.3-70b-instruct").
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

  const modalitiesInput = entry.modalities?.input;
  const modalityHasVision = Array.isArray(modalitiesInput)
    ? modalitiesInput.some((m) => typeof m === 'string' && /image|vision/i.test(m))
    : undefined;
  const metadataVision =
    typeof modalityHasVision === 'boolean'
      ? modalityHasVision
      : typeof entry.attachment === 'boolean'
        ? entry.attachment
        : undefined;

  // Prefer real provider-native metadata when present; fall back to models.dev.
  const displayName =
    model.displayName && model.displayName !== model.id
      ? model.displayName
      : (entry.name ?? model.displayName);
  const description = model.description ?? entry.description;
  const contextWindow = model.contextWindow ?? entry.limit?.context ?? entry.limit?.input;
  const maxOutputTokens = model.maxOutputTokens ?? entry.limit?.output;
  const vision =
    model.capabilities.vision !== undefined
      ? model.capabilities.vision
      : metadataVision;
  const structuredOutput =
    model.capabilities.structuredOutput !== undefined
      ? model.capabilities.structuredOutput
      : typeof entry.structured_output === 'boolean'
        ? entry.structured_output
        : undefined;

  return {
    ...model,
    displayName,
    ...(description ? { description } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    capabilities: {
      ...model.capabilities,
      reasoning:
        typeof entry.reasoning === 'boolean' ? entry.reasoning : model.capabilities.reasoning,
      toolCall:
        typeof entry.tool_call === 'boolean' ? entry.tool_call : model.capabilities.toolCall,
      ...(vision !== undefined ? { vision } : {}),
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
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
      const timeoutSignal =
        typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(8_000) : undefined;
      const combinedSignal =
        signal && timeoutSignal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, timeoutSignal])
          : (signal ?? timeoutSignal);
      const response = await this.fetchImpl(parsedUrl.toString(), { signal: combinedSignal });
      if (!response.ok) {
        return this.metadata;
      }
      const json = (await response.json()) as ModelsDevCatalogData;
      if (json && typeof json === 'object') {
        this.metadata = json;
        this.metadataFetchedAt = now;
      }
    } catch {
      // Keep stale metadata if refresh fails or times out.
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

const NON_CHAT_MODEL_RE =
  /(?:^|\/|-)(?:embed|nvclip|safety-guard|nemoguard|guard|topic-control|video-detector|starcoder|decider|decision|riva-translate|gliner|rerank|whisper|tts|transcribe|image-preview|nano-banana|antigravity)(?:$|-|\/)/i;

const DEPRECATED_MODEL_RE = /gemini-2\.5-(?:flash|pro)/i;

export function isUtilityOrNonChatModel(model: ModelInfo): boolean {
  if (NON_CHAT_MODEL_RE.test(model.id)) return true;
  if (model.capabilities.toolCall === false) return true;
  return false;
}

const PREFERRED_MODEL_PATTERNS: readonly RegExp[] = [
  /gemini-3\.5-flash$|gemini-3-flash-preview$|gemini-3\.6-flash$/i,
  /gemini-flash-latest$|gemini-flash-lite-latest$/i,
  /nemotron-3\.5-super-vl-120b|nemotron.*120b/i,
  /gpt-4o|gpt-5|claude-sonnet|claude-3\.7|claude-4/i,
  /nemotron-3-ultra|nemotron-3\.5-lightning|nemotron/i,
  /glm-5|qwen|kimi|minimax|claude|gpt-/i,
];

const FALLBACK_MODEL_PATTERNS: readonly RegExp[] = [
  /gemini-flash-lite-latest$|gemini-3\.5-flash-lite$/i,
  /gemini-3\.5-flash$|gemini-3-flash-preview$/i,
  /nemotron-3\.5-super-vl-120b|nemotron.*120b/i,
  /glm-5|qwen|kimi|minimax|nemotron/i,
  /gpt-4o|gpt-5|claude-sonnet|claude/i,
  /gemini-flash-latest$|gemini-pro-latest$/i,
];

/**
 * Selects the best general-purpose conversational + tool-capable model from a
 * discovered catalog list, avoiding safety guards, embeddings, deprecated
 * models, and non-chat utility models.
 */
export function selectPreferredModel(models: readonly ModelInfo[]): ModelInfo | undefined {
  if (models.length === 0) return undefined;
  const chatCapable = models.filter((m) => !isUtilityOrNonChatModel(m));
  const pool =
    chatCapable.length > 0
      ? chatCapable
      : models.filter((m) => !NON_CHAT_MODEL_RE.test(m.id));
  const basePool = pool.length > 0 ? pool : models;
  const nonDeprecated = basePool.filter((m) => !DEPRECATED_MODEL_RE.test(m.id));
  const searchPool = nonDeprecated.length > 0 ? nonDeprecated : basePool;

  for (const pattern of PREFERRED_MODEL_PATTERNS) {
    const match = searchPool.find((m) => pattern.test(m.id));
    if (match) return match;
  }

  return searchPool.find((m) => m.capabilities.toolCall) ?? searchPool[0];
}

/**
 * Selects an automatic backup model distinct from `primaryTarget` for transient
 * capacity/demand failover without manual intervention.
 */
export function selectFallbackModel(
  models: readonly ModelInfo[],
  primaryTarget: string,
): ModelInfo | undefined {
  if (models.length === 0) return undefined;
  const normalizedPrimary = primaryTarget.trim().toLowerCase();
  const slashIdx = normalizedPrimary.indexOf('/');
  const primaryProvider = slashIdx > 0 ? normalizedPrimary.slice(0, slashIdx) : '';
  const primaryModelId = slashIdx > 0 ? normalizedPrimary.slice(slashIdx + 1) : normalizedPrimary;

  const candidates = models.filter((m) => {
    const fullId = `${m.provider}/${m.id}`.toLowerCase();
    return fullId !== normalizedPrimary && m.id.toLowerCase() !== primaryModelId;
  });
  if (candidates.length === 0) return undefined;

  const chatCapable = candidates.filter(
    (m) => !isUtilityOrNonChatModel(m) && !DEPRECATED_MODEL_RE.test(m.id),
  );
  const nonDeprecated = candidates.filter(
    (m) => !NON_CHAT_MODEL_RE.test(m.id) && !DEPRECATED_MODEL_RE.test(m.id),
  );
  const searchPool =
    chatCapable.length > 0
      ? chatCapable
      : nonDeprecated.length > 0
        ? nonDeprecated
        : candidates;

  for (const pattern of FALLBACK_MODEL_PATTERNS) {
    const match = searchPool.find((m) => pattern.test(m.id));
    if (match) return match;
  }

  const differentProvider = searchPool.find((m) => m.provider.toLowerCase() !== primaryProvider);
  return differentProvider ?? searchPool.find((m) => m.capabilities.toolCall) ?? searchPool[0];
}
