/**
 * Shared provider configuration, live model metadata, error normalization,
 * retry helpers, and dynamic reasoning capability gating.
 */

import type {
  LLMProvider,
  ModelConfig,
  NormalizedProviderError,
  ProviderErrorCode,
  ProviderId,
  ReasoningEffort,
  UsageMetrics,
} from '../types/providers.js';

export type { ReasoningEffort };

export interface ModelCapabilities {
  readonly reasoning: boolean;
  readonly toolCall: boolean;
  readonly vision?: boolean;
  readonly promptCaching?: boolean;
  readonly structuredOutput?: boolean;
}

export interface ModelInfo {
  readonly id: string;
  readonly provider: ProviderId;
  readonly displayName: string;
  readonly description?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly capabilities: ModelCapabilities;
  readonly raw?: Readonly<Record<string, unknown>>;
}

export interface ProviderConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseRetryDelayMs?: number;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  /** Optional custom fetch implementation (useful for tests or proxies). */
  readonly fetchImpl?: typeof fetch;
  /** Optional capability resolver (typically bound to `ModelCatalog`). */
  readonly resolveModelInfo?: (provider: ProviderId, modelId: string) => ModelInfo | undefined;
}

export interface CatalogCapableProvider extends LLMProvider {
  listModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
}

/**
 * Subset of `models.dev` API schema keyed by provider ID -> `{ models: { [id]: entry } }`.
 */
export interface ModelsDevModelEntry {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly reasoning?: boolean;
  readonly tool_call?: boolean;
  readonly attachment?: boolean;
  readonly structured_output?: boolean;
  readonly modalities?: {
    readonly input?: readonly string[];
    readonly output?: readonly string[];
  };
  readonly limit?: {
    readonly context?: number;
    readonly input?: number;
    readonly output?: number;
  };
}

export interface ModelsDevProviderEntry {
  readonly id?: string;
  readonly name?: string;
  readonly models?: Readonly<Record<string, ModelsDevModelEntry>>;
}

export type ModelsDevCatalogData = Readonly<Record<string, ModelsDevProviderEntry>>;

export const DEFAULT_BASE_RETRY_DELAY_MS = 500;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

const RETRYABLE_ERROR_CODES = new Set<ProviderErrorCode>([
  'rate_limit',
  'timeout',
  'network',
  'server_error',
]);

export function validateHttpBaseUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label} base URL: "${rawUrl}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported ${label} protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  return rawUrl.replace(/\/+$/, '');
}

export function classifyStatusCode(statusCode: number): ProviderErrorCode {
  if (statusCode === 401 || statusCode === 403) return 'authentication';
  if (statusCode === 404) return 'model_not_found';
  if (statusCode === 408 || statusCode === 504) return 'timeout';
  if (statusCode === 429) return 'rate_limit';
  if (statusCode === 529) return 'server_error';
  if (statusCode === 400 || statusCode === 422) return 'invalid_request';
  if (statusCode >= 500) return 'server_error';
  return 'unknown';
}

export function isRetryableStatusCode(statusCode: number): boolean {
  return (
    statusCode === 408 ||
    statusCode === 429 ||
    statusCode === 500 ||
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504 ||
    statusCode === 529
  );
}

export function isContextLengthMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('context length') ||
    lower.includes('prompt is too long') ||
    lower.includes('prompt_too_long') ||
    lower.includes('maximum context') ||
    lower.includes('token limit') ||
    lower.includes('tokens exceed') ||
    lower.includes('context_length_exceeded')
  );
}

export function createNormalizedError(
  provider: ProviderId,
  code: ProviderErrorCode,
  message: string,
  options?: {
    statusCode?: number;
    retryable?: boolean;
    cause?: unknown;
  },
): NormalizedProviderError {
  return {
    provider,
    code,
    message,
    statusCode: options?.statusCode,
    retryable: options?.retryable ?? RETRYABLE_ERROR_CODES.has(code),
    cause: options?.cause,
  };
}

export function normalizeProviderError(
  provider: ProviderId,
  err: unknown,
): NormalizedProviderError {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    'provider' in err &&
    'retryable' in err &&
    'message' in err
  ) {
    return err as NormalizedProviderError;
  }

  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      return createNormalizedError(provider, 'aborted', err.message || 'Request aborted', {
        retryable: false,
        cause: err,
      });
    }
    if (isContextLengthMessage(err.message)) {
      return createNormalizedError(provider, 'context_length_exceeded', err.message, {
        retryable: false,
        cause: err,
      });
    }

    const maybeStatus =
      'status' in err && typeof err.status === 'number'
        ? err.status
        : 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : undefined;

    if (maybeStatus !== undefined) {
      return createNormalizedError(provider, classifyStatusCode(maybeStatus), err.message, {
        statusCode: maybeStatus,
        retryable: isRetryableStatusCode(maybeStatus),
        cause: err,
      });
    }

    const lower = err.message.toLowerCase();
    if (lower.includes('timeout') || lower.includes('timed out')) {
      return createNormalizedError(provider, 'timeout', err.message, { cause: err });
    }
    if (
      lower.includes('network') ||
      lower.includes('econnreset') ||
      lower.includes('fetch failed')
    ) {
      return createNormalizedError(provider, 'network', err.message, { cause: err });
    }

    return createNormalizedError(provider, 'unknown', err.message, {
      retryable: false,
      cause: err,
    });
  }

  return createNormalizedError(
    provider,
    'unknown',
    typeof err === 'string' ? err : 'Unexpected provider error',
    { retryable: false, cause: err },
  );
}

export function normalizeHttpErrorResponse(
  provider: ProviderId,
  statusCode: number,
  bodyText: string,
): NormalizedProviderError {
  let message = bodyText.trim() || `HTTP ${statusCode}`;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string; type?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string') {
      message = parsed.error;
    } else if (parsed.error?.message) {
      message = parsed.error.message;
    } else if (parsed.message) {
      message = parsed.message;
    }
  } catch {
    // Plain text error body.
  }

  if (isContextLengthMessage(message)) {
    return createNormalizedError(provider, 'context_length_exceeded', message, {
      statusCode,
      retryable: false,
    });
  }

  return createNormalizedError(provider, classifyStatusCode(statusCode), message, {
    statusCode,
    retryable: isRetryableStatusCode(statusCode),
  });
}

export function accumulateUsage(base: UsageMetrics, delta: UsageMetrics): UsageMetrics {
  const inputTokens = base.inputTokens + delta.inputTokens;
  const outputTokens = base.outputTokens + delta.outputTokens;
  const cacheReadTokens = (base.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0);
  const cacheWriteTokens = (base.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0);
  const thinkingTokens = (base.thinkingTokens ?? 0) + (delta.thinkingTokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    thinkingTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

/**
 * Determine whether reasoning/thinking parameters should be emitted for a
 * given request. Fails closed (`false`) whenever the model explicitly reports
 * `capabilities.reasoning === false` so non-reasoning models never hit 400 errors.
 */
export function resolveReasoningSupport(
  config: ModelConfig,
  modelInfo?: ModelInfo,
): boolean {
  if (config.capabilities?.reasoning !== undefined) {
    return config.capabilities.reasoning;
  }
  if (modelInfo !== undefined) {
    return modelInfo.capabilities.reasoning;
  }
  // If no catalog entry or explicit capability override is available, default to false
  // so unknown models never receive unsupported reasoning parameters.
  return false;
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    const err = new Error('Request aborted');
    err.name = 'AbortError';
    throw err;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      const err = new Error('Request aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: {
    readonly provider: ProviderId;
    readonly fetchImpl?: typeof fetch;
    readonly maxRetries?: number;
    readonly baseRetryDelayMs?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const baseDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  let attempt = 0;
  while (true) {
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(
            () => controller.abort(new Error(`Request timed out after ${timeoutMs} ms`)),
            timeoutMs,
          )
        : undefined;
    timer?.unref?.();

    const onExternalAbort = (): void => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const response = await fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });

      if (response.ok) {
        return response;
      }

      if (attempt < maxRetries && isRetryableStatusCode(response.status)) {
        const retryAfterRaw = response.headers.get('retry-after');
        const retryAfterSeconds = retryAfterRaw ? Number.parseFloat(retryAfterRaw) : Number.NaN;
        let delayMs: number;
        if (Number.isFinite(retryAfterSeconds)) {
          delayMs = Math.min(65_000, Math.max(0, retryAfterSeconds * 1_000));
          await response.body?.cancel().catch(() => undefined);
        } else {
          const errText = await response.text().catch(() => '');
          const bodyHintMatch =
            errText.match(/retry\s+in\s+([0-9]+(?:\.[0-9]+)?)s/i) ??
            errText.match(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i);
          const hintedSeconds = bodyHintMatch?.[1] ? Number.parseFloat(bodyHintMatch[1]) : Number.NaN;
          delayMs = Number.isFinite(hintedSeconds)
            ? Math.min(65_000, Math.ceil(hintedSeconds * 1_000) + 300)
            : Math.min(30_000, baseDelayMs * 2 ** attempt);
        }

        attempt++;
        await sleepWithAbort(delayMs, options.signal);
        continue;
      }

      return response;
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }
      const normalized = normalizeProviderError(options.provider, err);
      if (attempt < maxRetries && normalized.retryable) {
        const delayMs = Math.min(30_000, baseDelayMs * 2 ** attempt);
        attempt++;
        await sleepWithAbort(delayMs, options.signal);
        continue;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

export function parseModelTarget(
  target: string,
  defaultProvider?: ProviderId,
): { readonly provider: ProviderId; readonly model: string } {
  const slashIdx = target.indexOf('/');
  if (slashIdx > 0) {
    return {
      provider: target.slice(0, slashIdx) as ProviderId,
      model: target.slice(slashIdx + 1),
    };
  }
  if (!defaultProvider) {
    throw new Error(
      `Model target "${target}" does not specify a "provider/model" prefix and no default provider is configured.`,
    );
  }
  return {
    provider: defaultProvider,
    model: target,
  };
}
