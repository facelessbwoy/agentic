import type { OpenAICompatRawModel } from '../openai-compat/base.js';
import type { ModelInfo } from '../types.js';

export function parseNvidiaModelEntry(entry: OpenAICompatRawModel): ModelInfo {
  return {
    id: entry.id,
    provider: 'nvidia',
    displayName: entry.id,
    capabilities: {
      reasoning: false,
      toolCall: false,
    },
    raw: entry,
  };
}
