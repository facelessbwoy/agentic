/**
 * Shared OpenAI-compatible streaming engine and base class.
 *
 * Subclasses (`OpenAIProvider`, `NvidiaNimProvider`) only override vendor
 * hooks (`customizeRequestBody`, `parseModelEntry`, `classifyError`). You can
 * also instantiate `GenericOpenAICompatProvider` directly for any compatible
 * endpoint (OpenRouter, Z.ai, Ollama, vLLM).
 */

import type {
  LLMStreamParams,
  NormalizedProviderError,
  ProviderId,
  StreamChunk,
} from '../../types/providers.js';
import { parseSseStream } from '../sse.js';
import {
  fetchWithRetry,
  normalizeHttpErrorResponse,
  normalizeProviderError,
  resolveReasoningSupport,
  validateHttpBaseUrl,
  type CatalogCapableProvider,
  type ModelInfo,
  type ProviderConfig,
} from '../types.js';
import {
  OpenAIStreamAccumulator,
  buildBaseOpenAIRequestBody,
  type OpenAIChatRequestBody,
  type OpenAIStreamChunkPayload,
} from './helpers.js';

export interface OpenAICompatRawModel {
  readonly id: string;
  readonly owned_by?: string;
  readonly name?: string;
  readonly display_name?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly context_window?: number;
  readonly context_length?: number;
  readonly max_context_length?: number;
  readonly max_model_len?: number;
  readonly max_output_tokens?: number;
  readonly max_completion_tokens?: number;
  readonly input_modalities?: readonly string[];
  readonly modalities?: { readonly input?: readonly string[]; readonly output?: readonly string[] };
  readonly architecture?: {
    readonly input_modalities?: readonly string[];
    readonly output_modalities?: readonly string[];
    readonly modality?: string;
  };
  readonly supported_parameters?: readonly string[];
  readonly capabilities?: {
    readonly reasoning?: boolean;
    readonly thinking?: boolean;
    readonly tool_call?: boolean;
    readonly toolCall?: boolean;
    readonly function_calling?: boolean;
    readonly vision?: boolean;
    readonly image?: boolean;
    readonly structured_output?: boolean;
    readonly structuredOutput?: boolean;
  };
  readonly top_provider?: {
    readonly context_length?: number;
    readonly max_completion_tokens?: number;
  };
  readonly [key: string]: unknown;
}

function asPositiveInt(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
}

function hasImageModality(entry: OpenAICompatRawModel): boolean | undefined {
  const lists = [
    entry.input_modalities,
    entry.modalities?.input,
    entry.architecture?.input_modalities,
  ];
  for (const list of lists) {
    if (Array.isArray(list) && list.length > 0) {
      return list.some((m) => typeof m === 'string' && /image|vision|multimodal/i.test(m));
    }
  }
  if (typeof entry.architecture?.modality === 'string' && entry.architecture.modality.includes('->')) {
    const inputSide = entry.architecture.modality.split('->')[0] ?? '';
    return /image|vision/i.test(inputSide);
  }
  return undefined;
}

/**
 * Extracts real provider-reported metadata fields from OpenAI-compatible
 * `GET /models` entries (NVIDIA NIM, OpenAI, OpenRouter, vLLM, Groq, Ollama).
 */
export function extractOpenAICompatModelMetadata(
  entry: OpenAICompatRawModel,
  defaults: { readonly reasoning: boolean; readonly toolCall: boolean },
): Omit<ModelInfo, 'provider'> {
  const displayName =
    (typeof entry.display_name === 'string' && entry.display_name.trim()) ||
    (typeof entry.displayName === 'string' && entry.displayName.trim()) ||
    (typeof entry.name === 'string' && entry.name.trim()) ||
    entry.id;

  const description =
    typeof entry.description === 'string' && entry.description.trim()
      ? entry.description.trim()
      : undefined;

  const contextWindow =
    asPositiveInt(entry.context_window) ??
    asPositiveInt(entry.context_length) ??
    asPositiveInt(entry.max_context_length) ??
    asPositiveInt(entry.max_model_len) ??
    asPositiveInt(entry.top_provider?.context_length);

  const maxOutputTokens =
    asPositiveInt(entry.max_output_tokens) ??
    asPositiveInt(entry.max_completion_tokens) ??
    asPositiveInt(entry.top_provider?.max_completion_tokens);

  const caps = entry.capabilities;
  const supportedParams = Array.isArray(entry.supported_parameters)
    ? entry.supported_parameters.filter((p): p is string => typeof p === 'string')
    : undefined;

  const reasoning =
    typeof caps?.reasoning === 'boolean'
      ? caps.reasoning
      : typeof caps?.thinking === 'boolean'
        ? caps.thinking
        : supportedParams
          ? supportedParams.some((p) => p === 'reasoning' || p === 'include_reasoning')
          : defaults.reasoning;

  const toolCall =
    typeof caps?.tool_call === 'boolean'
      ? caps.tool_call
      : typeof caps?.toolCall === 'boolean'
        ? caps.toolCall
        : typeof caps?.function_calling === 'boolean'
          ? caps.function_calling
          : supportedParams
            ? supportedParams.includes('tools') || supportedParams.includes('tool_choice')
            : defaults.toolCall;

  const vision =
    typeof caps?.vision === 'boolean'
      ? caps.vision
      : typeof caps?.image === 'boolean'
        ? caps.image
        : hasImageModality(entry);

  const structuredOutput =
    typeof caps?.structured_output === 'boolean'
      ? caps.structured_output
      : typeof caps?.structuredOutput === 'boolean'
        ? caps.structuredOutput
        : supportedParams?.includes('structured_outputs')
          ? true
          : undefined;

  return {
    id: entry.id,
    displayName,
    ...(description ? { description } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    capabilities: {
      reasoning,
      toolCall,
      ...(vision !== undefined ? { vision } : {}),
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    },
    raw: entry,
  };
}

export abstract class OpenAICompatBase implements CatalogCapableProvider {
  public abstract readonly id: ProviderId;
  public abstract readonly displayName: string;
  protected abstract readonly defaultBaseUrl: string;
  protected readonly config: ProviderConfig;

  protected constructor(config: ProviderConfig = {}) {
    this.config = config;
  }

  protected getBaseUrl(override?: string, _params?: LLMStreamParams): string {
    return validateHttpBaseUrl(override ?? this.config.baseUrl ?? this.defaultBaseUrl, this.displayName);
  }

  protected buildHeaders(_params?: LLMStreamParams): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...this.config.defaultHeaders,
    };
    if (this.config.apiKey) {
      headers.authorization = `Bearer ${this.config.apiKey}`;
    }
    return headers;
  }

  protected resolveReasoningEnabled(params: LLMStreamParams): boolean {
    const info = this.config.resolveModelInfo?.(this.id, params.config.model);
    return resolveReasoningSupport(params.config, info);
  }

  /** Hook overridden by vendors to inject `reasoning_effort`, `chat_template_kwargs`, etc. */
  protected customizeRequestBody(
    body: OpenAIChatRequestBody,
    _params: LLMStreamParams,
    _reasoningEnabled: boolean,
  ): OpenAIChatRequestBody {
    return body;
  }

  /** Hook overridden by vendors to normalize entries returned by `GET /models`. */
  protected parseModelEntry(entry: OpenAICompatRawModel): ModelInfo {
    return {
      ...extractOpenAICompatModelMetadata(entry, { reasoning: false, toolCall: true }),
      provider: this.id,
    };
  }

  /** Hook overridden by vendors to customize HTTP error classification. */
  protected classifyError(statusCode: number, bodyText: string): NormalizedProviderError {
    return normalizeHttpErrorResponse(this.id, statusCode, bodyText);
  }

  public buildRequestBody(params: LLMStreamParams): OpenAIChatRequestBody {
    const info = this.config.resolveModelInfo?.(this.id, params.config.model);
    const visionEnabled = info?.capabilities.vision !== false;
    const base = buildBaseOpenAIRequestBody(params, { visionEnabled });
    const reasoningEnabled = this.resolveReasoningEnabled(params);
    return this.customizeRequestBody(base, params, reasoningEnabled);
  }

  public async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const baseUrl = this.getBaseUrl();
    const url = `${baseUrl}/models`;
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...this.config.defaultHeaders,
    };
    if (this.config.apiKey) {
      headers.authorization = `Bearer ${this.config.apiKey}`;
    }

    const response = await fetchWithRetry(
      url,
      { method: 'GET', headers },
      {
        provider: this.id,
        fetchImpl: this.config.fetchImpl,
        maxRetries: this.config.maxRetries,
        baseRetryDelayMs: this.config.baseRetryDelayMs,
        timeoutMs: this.config.timeoutMs,
        signal,
      },
    );

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const normalized = this.classifyError(response.status, text);
      throw Object.assign(new Error(normalized.message), { statusCode: response.status });
    }

    const json = (await response.json()) as { data?: OpenAICompatRawModel[] };
    const entries = Array.isArray(json.data) ? json.data : [];
    return entries
      .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
      .map((entry) => this.parseModelEntry(entry));
  }

  public async *stream(params: LLMStreamParams): AsyncIterable<StreamChunk> {
    if (params.signal?.aborted) {
      yield {
        type: 'error',
        error: normalizeProviderError(
          this.id,
          Object.assign(new Error('Stream aborted before start'), { name: 'AbortError' }),
        ),
      };
      return;
    }

    const url = `${this.getBaseUrl(params.config.baseUrl, params)}/chat/completions`;
    const body = this.buildRequestBody(params);

    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: this.buildHeaders(params),
          body: JSON.stringify(body),
        },
        {
          provider: this.id,
          fetchImpl: this.config.fetchImpl,
          maxRetries: this.config.maxRetries,
          baseRetryDelayMs: this.config.baseRetryDelayMs,
          timeoutMs: this.config.timeoutMs,
          signal: params.signal,
        },
      );
    } catch (err) {
      yield { type: 'error', error: normalizeProviderError(this.id, err) };
      return;
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      yield { type: 'error', error: this.classifyError(response.status, errorText) };
      return;
    }

    if (!response.body) {
      yield {
        type: 'error',
        error: normalizeProviderError(
          this.id,
          new Error(`${this.displayName} response body was empty.`),
        ),
      };
      return;
    }

    const accumulator = new OpenAIStreamAccumulator();
    try {
      for await (const sse of parseSseStream(response.body, params.signal)) {
        if (sse.data === '[DONE]') {
          break;
        }
        let payload: OpenAIStreamChunkPayload;
        try {
          payload = JSON.parse(sse.data) as OpenAIStreamChunkPayload;
        } catch {
          continue;
        }
        for (const chunk of accumulator.ingest(payload)) {
          yield chunk;
        }
      }
      yield accumulator.finalize();
    } catch (err) {
      yield { type: 'error', error: normalizeProviderError(this.id, err) };
    }
  }
}

export interface GenericOpenAICompatOptions extends ProviderConfig {
  readonly id?: ProviderId;
  readonly displayName?: string;
  readonly baseUrl: string;
}

export class GenericOpenAICompatProvider extends OpenAICompatBase {
  public readonly id: ProviderId;
  public readonly displayName: string;
  protected readonly defaultBaseUrl: string;

  public constructor(options: GenericOpenAICompatOptions) {
    super(options);
    this.id = options.id ?? 'openai-compat';
    this.displayName = options.displayName ?? 'OpenAI-Compatible';
    this.defaultBaseUrl = validateHttpBaseUrl(options.baseUrl, this.displayName);
  }
}
