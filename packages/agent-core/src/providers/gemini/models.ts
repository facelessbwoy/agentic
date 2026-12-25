import type { ModelInfo } from '../types.js';

export interface GeminiRawModel {
  readonly name: string;
  readonly displayName?: string;
  readonly inputTokenLimit?: number;
  readonly outputTokenLimit?: number;
  readonly thinking?: boolean;
  readonly supportedGenerationMethods?: readonly string[];
  readonly [key: string]: unknown;
}

export function parseGeminiModelEntry(entry: GeminiRawModel): ModelInfo {
  const id = entry.name.replace(/^models\//, '');
  return {
    id,
    provider: 'gemini',
    displayName: entry.displayName ?? id,
    contextWindow: entry.inputTokenLimit,
    maxOutputTokens: entry.outputTokenLimit,
    capabilities: {
      reasoning: entry.thinking === true,
      toolCall: true,
    },
    raw: entry,
  };
}
