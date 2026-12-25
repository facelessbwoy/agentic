import type { ModelInfo } from '../types.js';

export interface AnthropicRawModel {
  readonly id: string;
  readonly display_name?: string;
  readonly [key: string]: unknown;
}

export function parseAnthropicModelEntry(entry: AnthropicRawModel): ModelInfo {
  return {
    id: entry.id,
    provider: 'anthropic',
    displayName: entry.display_name ?? entry.id,
    capabilities: {
      reasoning: false,
      toolCall: true,
      promptCaching: true,
    },
    raw: entry,
  };
}
