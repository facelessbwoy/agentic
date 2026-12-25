import type { NormalizedProviderError } from '../../types/providers.js';
import { normalizeHttpErrorResponse } from '../types.js';

export const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';

export function classifyNvidiaError(statusCode: number, bodyText: string): NormalizedProviderError {
  return normalizeHttpErrorResponse('nvidia', statusCode, bodyText);
}
