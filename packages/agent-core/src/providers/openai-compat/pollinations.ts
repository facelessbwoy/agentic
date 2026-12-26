/**
 * Pollinations.ai OpenAI-compatible provider adapter.
 *
 * Supports both official Pollinations text endpoints:
 * - Free keyless OpenAI-compatible endpoint: `https://text.pollinations.ai/openai`
 *   (enriched with `https://text.pollinations.ai/models`, no Authorization header)
 * - API-key-required unified endpoint: `https://gen.pollinations.ai/v1`
 *   (Bearer auth via `POLLINATIONS_API_KEY`, curated chat models filtered by
 *   `category === 'text'`, `supported_endpoints`, and `output_modalities`)
 */

import type {
  LLMStreamParams,
  NormalizedProviderError,
  ProviderId,
} from '../../types/providers.js';
import {
  createNormalizedError,
  fetchWithRetry,
  normalizeHttpErrorResponse,
  validateHttpBaseUrl,
  type ModelInfo,
  type ProviderConfig,
} from '../types.js';
import {
  OpenAICompatBase,
  extractOpenAICompatModelMetadata,
  type OpenAICompatRawModel,
} from './base.js';
import type { OpenAIChatRequestBody } from './helpers.js';

export const DEFAULT_POLLINATIONS_KEYLESS_BASE_URL = 'https://text.pollinations.ai/openai';
export const DEFAULT_POLLINATIONS_KEYLESS_MODELS_URL = 'https://text.pollinations.ai/models';
export const DEFAULT_POLLINATIONS_API_BASE_URL = 'https://gen.pollinations.ai/v1';

export type PollinationsEndpointMode = 'auto' | 'keyless' | 'api';

export interface PollinationsProviderConfig extends ProviderConfig {
  readonly id?: ProviderId;
  readonly displayName?: string;
  /**
   * Controls which Pollinations endpoint to target:
   * - `'auto'` (default): uses `gen.pollinations.ai/v1` when an API key is provided,
   *   otherwise uses the free keyless `text.pollinations.ai/openai` endpoint.
   * - `'keyless'`: always targets `text.pollinations.ai/openai` without an Authorization header.
   * - `'api'`: always targets `gen.pollinations.ai/v1` with Bearer auth.
   */
  readonly mode?: PollinationsEndpointMode;
  readonly keylessBaseUrl?: string;
  readonly keylessModelsUrl?: string;
  readonly apiBaseUrl?: string;
  /**
   * When false (default), community-submitted models (`community: true`) are filtered
   * out of `listModels()` discovery on `gen.pollinations.ai/v1/models` to keep the
   * model list clean; explicit community model IDs still work at runtime.
   */
  readonly includeCommunityModels?: boolean;
}

export interface PollinationsRawModel extends Omit<OpenAICompatRawModel, 'id' | 'capabilities'> {
  readonly id?: string;
  readonly name?: string;
  readonly title?: string;
  readonly category?: string;
  readonly community?: boolean;
  readonly paid_only?: boolean;
  readonly tier?: string;
  readonly aliases?: readonly string[];
  readonly tools?: boolean;
  readonly reasoning?: boolean;
  readonly vision?: boolean;
  readonly audio?: boolean;
  readonly output_modalities?: readonly string[];
  readonly supported_endpoints?: readonly string[];
  readonly capabilities?:
    | readonly string[]
    | OpenAICompatRawModel['capabilities'];
}

export interface PollinationsModelFilterOptions {
  readonly includeCommunityModels?: boolean;
}

function getPollinationsModelId(entry: PollinationsRawModel): string {
  if (typeof entry.id === 'string' && entry.id.trim().length > 0) {
    return entry.id.trim();
  }
  if (typeof entry.name === 'string' && entry.name.trim().length > 0) {
    return entry.name.trim();
  }
  return '';
}

function isKeylessHostname(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.toLowerCase() === 'text.pollinations.ai';
  } catch {
    return false;
  }
}

export function isPollinationsChatModel(
  entry: PollinationsRawModel,
  options: PollinationsModelFilterOptions = {},
): boolean {
  const modelId = getPollinationsModelId(entry);
  if (!modelId) return false;

  if (!options.includeCommunityModels && entry.community === true) {
    return false;
  }

  if (typeof entry.category === 'string' && entry.category.trim().toLowerCase() !== 'text') {
    return false;
  }

  if (Array.isArray(entry.supported_endpoints) && entry.supported_endpoints.length > 0) {
    const supportsChat = entry.supported_endpoints.some(
      (ep) => typeof ep === 'string' && /chat\/completions/i.test(ep),
    );
    if (!supportsChat) return false;
  }

  if (Array.isArray(entry.output_modalities) && entry.output_modalities.length > 0) {
    const outputsText = entry.output_modalities.some(
      (mod) => typeof mod === 'string' && mod.trim().toLowerCase() === 'text',
    );
    if (!outputsText) return false;
  }

  return true;
}

export function parsePollinationsModelEntry(
  entry: PollinationsRawModel,
  providerId: ProviderId = 'pollinations',
): ModelInfo {
  const modelId = getPollinationsModelId(entry) || 'unknown';
  const objectCaps: OpenAICompatRawModel['capabilities'] | undefined =
    entry.capabilities && typeof entry.capabilities === 'object' && !Array.isArray(entry.capabilities)
      ? (entry.capabilities as OpenAICompatRawModel['capabilities'])
      : undefined;
  const capTags = new Set(
    Array.isArray(entry.capabilities)
      ? entry.capabilities
          .filter((c): c is string => typeof c === 'string')
          .map((c) => c.trim().toLowerCase())
      : [],
  );

  const normalizedForBase: OpenAICompatRawModel = {
    ...(entry as Record<string, unknown>),
    id: modelId,
    ...(typeof entry.title === 'string' && entry.title.trim()
      ? { display_name: entry.title.trim() }
      : {}),
    capabilities: objectCaps,
  };

  const base = extractOpenAICompatModelMetadata(normalizedForBase, {
    reasoning: false,
    toolCall: true,
  });

  const reasoning =
    typeof entry.reasoning === 'boolean'
      ? entry.reasoning
      : capTags.has('reasoning') || capTags.has('thinking')
        ? true
        : base.capabilities.reasoning;

  const toolCall =
    typeof entry.tools === 'boolean'
      ? entry.tools
      : capTags.has('tool_calling') || capTags.has('tool_call') || capTags.has('tools')
        ? true
        : base.capabilities.toolCall;

  const vision =
    typeof entry.vision === 'boolean'
      ? entry.vision
      : capTags.has('vision') || capTags.has('image')
        ? true
        : base.capabilities.vision;

  const displayName =
    (typeof entry.title === 'string' && entry.title.trim()) ||
    (typeof entry.display_name === 'string' && entry.display_name.trim()) ||
    (typeof entry.displayName === 'string' && entry.displayName.trim()) ||
    (base.displayName && base.displayName !== modelId ? base.displayName : undefined) ||
    modelId;

  return {
    ...base,
    id: modelId,
    provider: providerId,
    displayName,
    capabilities: {
      ...base.capabilities,
      reasoning,
      toolCall,
      ...(vision !== undefined ? { vision } : {}),
    },
    raw: entry as Record<string, unknown>,
  };
}

export function applyPollinationsRequestHooks(
  body: OpenAIChatRequestBody,
  params: LLMStreamParams,
  reasoningEnabled: boolean,
): OpenAIChatRequestBody {
  const next: OpenAIChatRequestBody = { ...body };
  delete next.pollinationsEndpoint;

  if (!reasoningEnabled) {
    delete next.reasoning_effort;
    return next;
  }

  const effort = params.config.reasoningEffort;
  if (effort && effort !== 'auto' && effort !== 'none') {
    next.reasoning_effort = effort;
  }

  return next;
}

export function classifyPollinationsError(
  statusCode: number,
  bodyText: string,
  providerId: ProviderId = 'pollinations',
): NormalizedProviderError {
  if (statusCode === 402) {
    let detail = '';
    try {
      const parsed = JSON.parse(bodyText) as {
        error?: { message?: string } | string;
        message?: string;
      };
      if (typeof parsed.error === 'string') {
        detail = parsed.error;
      } else if (parsed.error?.message) {
        detail = parsed.error.message;
      } else if (parsed.message) {
        detail = parsed.message;
      }
    } catch {
      detail = bodyText.trim();
    }
    return createNormalizedError(
      providerId,
      'authentication',
      detail ||
        'Pollinations API key pollen balance exhausted or model requires a funded key at enter.pollinations.ai.',
      { statusCode: 402, retryable: false },
    );
  }
  return normalizeHttpErrorResponse(providerId, statusCode, bodyText);
}

export class PollinationsProvider extends OpenAICompatBase {
  public readonly id: ProviderId;
  public readonly displayName: string;
  protected readonly defaultBaseUrl: string;
  public readonly mode: PollinationsEndpointMode;
  private readonly keylessBaseUrl: string;
  private readonly keylessModelsUrl: string;
  private readonly hasExplicitKeylessModelsUrl: boolean;
  private readonly apiBaseUrl: string;
  private readonly includeCommunityModels: boolean;

  public constructor(config: PollinationsProviderConfig = {}) {
    super(config);
    this.id = config.id ?? 'pollinations';
    this.mode = config.mode ?? 'auto';
    this.keylessBaseUrl = validateHttpBaseUrl(
      config.keylessBaseUrl ?? DEFAULT_POLLINATIONS_KEYLESS_BASE_URL,
      'Pollinations keyless',
    );
    this.hasExplicitKeylessModelsUrl = Boolean(config.keylessModelsUrl?.trim());
    this.keylessModelsUrl = validateHttpBaseUrl(
      config.keylessModelsUrl ?? DEFAULT_POLLINATIONS_KEYLESS_MODELS_URL,
      'Pollinations keyless catalog',
    );
    this.apiBaseUrl = validateHttpBaseUrl(
      config.apiBaseUrl ?? DEFAULT_POLLINATIONS_API_BASE_URL,
      'Pollinations API',
    );
    this.includeCommunityModels = config.includeCommunityModels ?? false;

    const resolvedMode = this.resolveEndpointMode();
    this.displayName =
      config.displayName ??
      (resolvedMode === 'keyless' ? 'Pollinations (Free Keyless)' : 'Pollinations');
    this.defaultBaseUrl =
      resolvedMode === 'api' ? this.apiBaseUrl : this.keylessBaseUrl;
  }

  private getEffectiveApiKey(params?: LLMStreamParams): string | undefined {
    const perRequestKey = params?.config.providerOptions?.apiKey;
    if (typeof perRequestKey === 'string' && perRequestKey.trim().length > 0) {
      return perRequestKey.trim();
    }
    if (typeof this.config.apiKey === 'string' && this.config.apiKey.trim().length > 0) {
      return this.config.apiKey.trim();
    }
    return undefined;
  }

  public resolveEndpointMode(params?: LLMStreamParams): 'keyless' | 'api' {
    const requestedEndpoint =
      params?.config.providerOptions?.pollinationsEndpoint ??
      params?.config.providerOptions?.endpoint;
    if (typeof requestedEndpoint === 'string') {
      const normalized = requestedEndpoint.trim().toLowerCase();
      if (normalized === 'keyless' || normalized === 'free') return 'keyless';
      if (normalized === 'api' || normalized === 'keyed') return 'api';
    }

    const explicitUrl = params?.config.baseUrl ?? this.config.baseUrl;
    if (explicitUrl && isKeylessHostname(explicitUrl)) {
      return 'keyless';
    }

    if (this.mode === 'keyless') return 'keyless';
    if (this.mode === 'api') return 'api';
    return this.getEffectiveApiKey(params) ? 'api' : 'keyless';
  }

  protected override getBaseUrl(override?: string, params?: LLMStreamParams): string {
    if (override) {
      return validateHttpBaseUrl(override, this.displayName);
    }
    const mode = this.resolveEndpointMode(params);
    if (params?.config.providerOptions?.pollinationsEndpoint || params?.config.providerOptions?.endpoint) {
      return mode === 'api' ? this.apiBaseUrl : this.keylessBaseUrl;
    }
    if (this.config.baseUrl) {
      return validateHttpBaseUrl(this.config.baseUrl, this.displayName);
    }
    return mode === 'api' ? this.apiBaseUrl : this.keylessBaseUrl;
  }

  protected override buildHeaders(params?: LLMStreamParams): Record<string, string> {
    const mode = this.resolveEndpointMode(params);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...this.config.defaultHeaders,
    };
    const apiKey = this.getEffectiveApiKey(params);
    if (mode === 'api' && apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  protected override customizeRequestBody(
    body: OpenAIChatRequestBody,
    params: LLMStreamParams,
    reasoningEnabled: boolean,
  ): OpenAIChatRequestBody {
    return applyPollinationsRequestHooks(body, params, reasoningEnabled);
  }

  protected override parseModelEntry(entry: OpenAICompatRawModel): ModelInfo {
    return parsePollinationsModelEntry(entry as PollinationsRawModel, this.id);
  }

  protected override classifyError(statusCode: number, bodyText: string): NormalizedProviderError {
    return classifyPollinationsError(statusCode, bodyText, this.id);
  }

  private async fetchKeylessCatalogMetadata(
    signal?: AbortSignal,
  ): Promise<Map<string, PollinationsRawModel>> {
    const byNameOrAlias = new Map<string, PollinationsRawModel>();
    try {
      const response = await fetchWithRetry(
        this.keylessModelsUrl,
        {
          method: 'GET',
          headers: { accept: 'application/json', ...this.config.defaultHeaders },
        },
        {
          provider: this.id,
          fetchImpl: this.config.fetchImpl,
          maxRetries: 0,
          baseRetryDelayMs: this.config.baseRetryDelayMs,
          timeoutMs: this.config.timeoutMs ?? 8_000,
          signal,
        },
      );
      if (!response.ok) return byNameOrAlias;
      const json = (await response.json()) as unknown;
      const items: PollinationsRawModel[] = Array.isArray(json)
        ? (json as PollinationsRawModel[])
        : Array.isArray((json as { data?: unknown })?.data)
          ? ((json as { data: PollinationsRawModel[] }).data)
          : [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const primary = getPollinationsModelId(item);
        if (primary) {
          byNameOrAlias.set(primary.toLowerCase(), item);
        }
        if (Array.isArray(item.aliases)) {
          for (const alias of item.aliases) {
            if (typeof alias === 'string' && alias.trim()) {
              byNameOrAlias.set(alias.trim().toLowerCase(), item);
            }
          }
        }
      }
    } catch {
      // Best-effort metadata enrichment; /openai/models stays authoritative.
    }
    return byNameOrAlias;
  }

  public override async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const mode = this.resolveEndpointMode();
    const baseUrl = this.getBaseUrl();
    const url = `${baseUrl}/models`;
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...this.config.defaultHeaders,
    };
    const apiKey = this.getEffectiveApiKey();
    if (mode === 'api' && apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const shouldFetchRichKeylessCatalog =
      mode === 'keyless' &&
      (Boolean(this.config.fetchImpl) ||
        this.hasExplicitKeylessModelsUrl ||
        isKeylessHostname(baseUrl));
    const richKeylessPromise = shouldFetchRichKeylessCatalog
      ? this.fetchKeylessCatalogMetadata(signal)
      : Promise.resolve(new Map<string, PollinationsRawModel>());

    const response = await fetchWithRetry(
      url,
      { method: 'GET', headers },
      {
        provider: this.id,
        fetchImpl: this.config.fetchImpl,
        maxRetries: this.config.maxRetries ?? 1,
        baseRetryDelayMs: this.config.baseRetryDelayMs,
        timeoutMs: this.config.timeoutMs ?? 10_000,
        signal,
      },
    );

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const normalized = this.classifyError(response.status, text);
      throw Object.assign(new Error(normalized.message), { statusCode: response.status });
    }

    const json = (await response.json()) as { data?: PollinationsRawModel[] } | PollinationsRawModel[];
    const entries = Array.isArray(json)
      ? json
      : Array.isArray(json?.data)
        ? json.data
        : [];
    const richKeylessMap = await richKeylessPromise;

    const mergedEntries = entries.map((entry): PollinationsRawModel => {
      const modelId = getPollinationsModelId(entry);
      if (!modelId || richKeylessMap.size === 0) return entry;
      const rich = richKeylessMap.get(modelId.toLowerCase());
      if (!rich) return entry;
      return {
        ...rich,
        ...entry,
        id: modelId,
        description: entry.description ?? rich.description,
        capabilities: entry.capabilities ?? rich.capabilities,
        input_modalities: entry.input_modalities ?? rich.input_modalities,
        output_modalities: entry.output_modalities ?? rich.output_modalities,
        tools: entry.tools ?? rich.tools,
        reasoning: entry.reasoning ?? rich.reasoning,
        vision: entry.vision ?? rich.vision,
      };
    });

    return mergedEntries
      .filter((entry) =>
        isPollinationsChatModel(entry, { includeCommunityModels: this.includeCommunityModels }),
      )
      .map((entry) => parsePollinationsModelEntry(entry, this.id));
  }
}
