import type { NormalizedProviderError } from '../../types/providers.js';
import { normalizeHttpErrorResponse } from '../types.js';

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

export function classifyOpenAIError(statusCode: number, bodyText: string): NormalizedProviderError {
  return normalizeHttpErrorResponse('openai', statusCode, bodyText);
}
