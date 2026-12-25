import type { NormalizedProviderError } from '../../types/providers.js';
import { normalizeHttpErrorResponse } from '../types.js';

export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

export function buildAnthropicHeaders(options: {
  readonly apiKey?: string;
  readonly apiVersion?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly accept?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: options.accept ?? 'text/event-stream',
    'anthropic-version': options.apiVersion ?? DEFAULT_ANTHROPIC_VERSION,
    ...options.defaultHeaders,
  };
  if (options.apiKey) {
    headers['x-api-key'] = options.apiKey;
  }
  return headers;
}

export function classifyAnthropicError(statusCode: number, bodyText: string): NormalizedProviderError {
  return normalizeHttpErrorResponse('anthropic', statusCode, bodyText);
}
