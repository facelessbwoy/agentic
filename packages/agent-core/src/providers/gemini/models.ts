import type { ModelInfo } from '../types.js';

export interface GeminiRawModel {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly inputTokenLimit?: number;
  readonly outputTokenLimit?: number;
  readonly thinking?: boolean;
  readonly inputModalities?: readonly string[];
  readonly supportedGenerationMethods?: readonly string[];
  readonly [key: string]: unknown;
}

export function parseGeminiModelEntry(entry: GeminiRawModel): ModelInfo {
  const id = entry.name.replace(/^models\//, '');
  const description =
    typeof entry.description === 'string' && entry.description.trim()
      ? entry.description.trim()
      : undefined;
  const vision = Array.isArray(entry.inputModalities)
    ? entry.inputModalities.some((m) => /image|vision/i.test(m))
    : undefined;
  return {
    id,
    provider: 'gemini',
    displayName: entry.displayName ?? id,
    ...(description ? { description } : {}),
    contextWindow: entry.inputTokenLimit,
    maxOutputTokens: entry.outputTokenLimit,
    capabilities: {
      reasoning: entry.thinking === true,
      toolCall: true,
      ...(vision !== undefined ? { vision } : {}),
    },
    raw: entry,
  };
}
