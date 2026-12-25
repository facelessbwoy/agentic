import type { LLMStreamParams, StreamChunk } from '../../types/providers.js';
import { parseSseStream } from '../sse.js';
import {
  fetchWithRetry,
  normalizeProviderError,
  resolveReasoningSupport,
  validateHttpBaseUrl,
  type CatalogCapableProvider,
  type ModelInfo,
  type ProviderConfig,
} from '../types.js';
import {
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_VERSION,
  buildAnthropicHeaders,
  classifyAnthropicError,
} from './api.js';
import { parseAnthropicModelEntry, type AnthropicRawModel } from './models.js';
import {
  AnthropicStreamAccumulator,
  buildAnthropicRequestBody,
  translateMessagesToAnthropic,
} from './translation.js';

export interface AnthropicProviderConfig extends ProviderConfig {
  readonly apiVersion?: string;
}

export class AnthropicProvider implements CatalogCapableProvider {
  public readonly id = 'anthropic' as const;
  public readonly displayName = 'Anthropic Messages';
  private readonly config: AnthropicProviderConfig;

  public constructor(config: AnthropicProviderConfig = {}) {
    this.config = config;
  }

  private getBaseUrl(override?: string): string {
    return validateHttpBaseUrl(override ?? this.config.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL, this.displayName);
  }

  public async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const url = `${this.getBaseUrl()}/v1/models`;
    const response = await fetchWithRetry(
      url,
      {
        method: 'GET',
        headers: buildAnthropicHeaders({
          apiKey: this.config.apiKey,
          apiVersion: this.config.apiVersion ?? DEFAULT_ANTHROPIC_VERSION,
          defaultHeaders: this.config.defaultHeaders,
          accept: 'application/json',
        }),
      },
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
      const normalized = classifyAnthropicError(response.status, text);
      throw Object.assign(new Error(normalized.message), { statusCode: response.status });
    }

    const json = (await response.json()) as { data?: AnthropicRawModel[] };
    const entries = Array.isArray(json.data) ? json.data : [];
    return entries
      .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
      .map(parseAnthropicModelEntry);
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

    const modelInfo = this.config.resolveModelInfo?.(this.id, params.config.model);
    const reasoningEnabled = resolveReasoningSupport(params.config, modelInfo);
    const visionEnabled = modelInfo?.capabilities.vision !== false;
    const body = buildAnthropicRequestBody(params, reasoningEnabled, {
      visionEnabled,
      pdfEnabled: true,
    });
    const url = `${this.getBaseUrl(params.config.baseUrl)}/v1/messages`;

    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: buildAnthropicHeaders({
            apiKey: this.config.apiKey,
            apiVersion: this.config.apiVersion ?? DEFAULT_ANTHROPIC_VERSION,
            defaultHeaders: this.config.defaultHeaders,
          }),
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
      yield { type: 'error', error: classifyAnthropicError(response.status, errorText) };
      return;
    }

    if (!response.body) {
      yield {
        type: 'error',
        error: normalizeProviderError(this.id, new Error('Anthropic response body was empty.')),
      };
      return;
    }

    const accumulator = new AnthropicStreamAccumulator();
    try {
      for await (const sse of parseSseStream(response.body, params.signal)) {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(sse.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (sse.event === 'error' || payload.type === 'error') {
          const errObj = payload.error as { message?: string } | undefined;
          yield {
            type: 'error',
            error: normalizeProviderError(
              this.id,
              new Error(errObj?.message ?? 'Anthropic stream error'),
            ),
          };
          return;
        }
        for (const chunk of accumulator.ingest(sse.event, payload)) {
          yield chunk;
        }
      }
      yield accumulator.finalize();
    } catch (err) {
      yield { type: 'error', error: normalizeProviderError(this.id, err) };
    }
  }
}

export {
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_VERSION,
  buildAnthropicRequestBody,
  translateMessagesToAnthropic,
  parseAnthropicModelEntry,
};
