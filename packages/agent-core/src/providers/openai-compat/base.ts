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
  readonly [key: string]: unknown;
}

export abstract class OpenAICompatBase implements CatalogCapableProvider {
  public abstract readonly id: ProviderId;
  public abstract readonly displayName: string;
  protected abstract readonly defaultBaseUrl: string;
  protected readonly config: ProviderConfig;

  protected constructor(config: ProviderConfig = {}) {
    this.config = config;
  }

  protected getBaseUrl(override?: string): string {
    return validateHttpBaseUrl(override ?? this.config.baseUrl ?? this.defaultBaseUrl, this.displayName);
  }

  protected buildHeaders(): Record<string, string> {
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
      id: entry.id,
      provider: this.id,
      displayName: entry.id,
      capabilities: {
        reasoning: false,
        toolCall: true,
      },
      raw: entry,
    };
  }

  /** Hook overridden by vendors to customize HTTP error classification. */
  protected classifyError(statusCode: number, bodyText: string): NormalizedProviderError {
    return normalizeHttpErrorResponse(this.id, statusCode, bodyText);
  }

  public buildRequestBody(params: LLMStreamParams): OpenAIChatRequestBody {
    const base = buildBaseOpenAIRequestBody(params);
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

    const url = `${this.getBaseUrl(params.config.baseUrl)}/chat/completions`;
    const body = this.buildRequestBody(params);

    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: this.buildHeaders(),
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
