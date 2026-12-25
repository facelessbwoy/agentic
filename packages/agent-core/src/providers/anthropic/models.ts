import type { ModelInfo } from '../types.js';

export interface AnthropicRawModel {
  readonly id: string;
  readonly display_name?: string;
  readonly max_input_tokens?: number;
  readonly max_tokens?: number;
  readonly capabilities?: {
    readonly thinking?: { readonly supported?: boolean };
    readonly image_input?: { readonly supported?: boolean };
  };
  readonly [key: string]: unknown;
}

export function parseAnthropicModelEntry(entry: AnthropicRawModel): ModelInfo {
  const vision = entry.capabilities?.image_input?.supported;
  const reasoning = entry.capabilities?.thinking?.supported === true;
  return {
    id: entry.id,
    provider: 'anthropic',
    displayName: entry.display_name ?? entry.id,
    ...(typeof entry.max_input_tokens === 'number' && entry.max_input_tokens > 0
      ? { contextWindow: entry.max_input_tokens }
      : {}),
    ...(typeof entry.max_tokens === 'number' && entry.max_tokens > 0
      ? { maxOutputTokens: entry.max_tokens }
      : {}),
    capabilities: {
      reasoning,
      toolCall: true,
      promptCaching: true,
      ...(typeof vision === 'boolean' ? { vision } : {}),
    },
    raw: entry,
  };
}
