import type { NormalizedProviderError } from '../../types/providers.js';
import { normalizeHttpErrorResponse } from '../types.js';

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_GEMINI_API_VERSION = 'v1beta';

export function buildGeminiHeaders(options: {
  readonly apiKey?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly accept?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: options.accept ?? 'text/event-stream',
    ...options.defaultHeaders,
  };
  if (options.apiKey) {
    headers['x-goog-api-key'] = options.apiKey;
  }
  return headers;
}

export function classifyGeminiError(statusCode: number, bodyText: string): NormalizedProviderError {
  return normalizeHttpErrorResponse('gemini', statusCode, bodyText);
}
