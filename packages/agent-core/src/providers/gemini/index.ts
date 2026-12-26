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
  DEFAULT_GEMINI_API_VERSION,
  DEFAULT_GEMINI_BASE_URL,
  buildGeminiHeaders,
  classifyGeminiError,
} from './api.js';
import { parseGeminiModelEntry, type GeminiRawModel } from './models.js';
import {
  GeminiStreamAccumulator,
  buildGeminiRequestBody,
  translateMessagesToGemini,
} from './translation.js';

export interface GeminiProviderConfig extends ProviderConfig {
  readonly apiVersion?: string;
}

export class GeminiProvider implements CatalogCapableProvider {
  public readonly id = 'gemini' as const;
  public readonly displayName = 'Google Gemini';
  private readonly config: GeminiProviderConfig;

  public constructor(config: GeminiProviderConfig = {}) {
    this.config = config;
  }

  private getBaseUrl(override?: string): string {
    return validateHttpBaseUrl(override ?? this.config.baseUrl ?? DEFAULT_GEMINI_BASE_URL, this.displayName);
  }

  public async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const version = this.config.apiVersion ?? DEFAULT_GEMINI_API_VERSION;
    const url = `${this.getBaseUrl()}/${version}/models`;
    const response = await fetchWithRetry(
      url,
      {
        method: 'GET',
        headers: buildGeminiHeaders({
          apiKey: this.config.apiKey,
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
      const normalized = classifyGeminiError(response.status, text);
      throw Object.assign(new Error(normalized.message), { statusCode: response.status });
    }

    const json = (await response.json()) as { models?: GeminiRawModel[] };
    const entries = Array.isArray(json.models) ? json.models : [];
    const NON_CHAT_MODEL_RE = /-tts$|-embedding$|embedding-|imagen-|veo-|lyria-|^models\/aqa$|^aqa$|-image$|computer-use|robotics|native-audio/i;
    return entries
      .filter((entry) => {
        if (typeof entry?.name !== 'string' || entry.name.length === 0) return false;
        if (
          Array.isArray(entry.supportedGenerationMethods) &&
          !entry.supportedGenerationMethods.includes('generateContent')
        ) {
          return false;
        }
        return !NON_CHAT_MODEL_RE.test(entry.name);
      })
      .map(parseGeminiModelEntry);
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

    const version = this.config.apiVersion ?? DEFAULT_GEMINI_API_VERSION;
    const modelId = params.config.model.replace(/^models\//, '');
    const modelInfo = this.config.resolveModelInfo?.(this.id, modelId);
    const reasoningEnabled = resolveReasoningSupport(params.config, modelInfo);
    const visionEnabled = modelInfo?.capabilities.vision !== false;
    const body = buildGeminiRequestBody(params, reasoningEnabled, {
      visionEnabled,
      pdfEnabled: true,
      mediaEnabled: true,
    });
    const url = `${this.getBaseUrl(params.config.baseUrl)}/${version}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;

    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: buildGeminiHeaders({
            apiKey: this.config.apiKey,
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
      yield { type: 'error', error: classifyGeminiError(response.status, errorText) };
      return;
    }

    if (!response.body) {
      yield {
        type: 'error',
        error: normalizeProviderError(this.id, new Error('Gemini response body was empty.')),
      };
      return;
    }

    const accumulator = new GeminiStreamAccumulator();
    try {
      for await (const sse of parseSseStream(response.body, params.signal)) {
        if (sse.data === '[DONE]') break;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(sse.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (payload.error && typeof payload.error === 'object') {
          const errObj = payload.error as { message?: string };
          yield {
            type: 'error',
            error: normalizeProviderError(
              this.id,
              new Error(errObj.message ?? 'Gemini stream error'),
            ),
          };
          return;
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

export {
  DEFAULT_GEMINI_API_VERSION,
  DEFAULT_GEMINI_BASE_URL,
  buildGeminiRequestBody,
  translateMessagesToGemini,
  parseGeminiModelEntry,
};
