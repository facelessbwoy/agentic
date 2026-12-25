import type { OpenAICompatRawModel } from '../openai-compat/base.js';
import type { ModelInfo } from '../types.js';

export function parseOpenAIModelEntry(entry: OpenAICompatRawModel): ModelInfo {
  return {
    id: entry.id,
    provider: 'openai',
    displayName: entry.id,
    capabilities: {
      reasoning: false,
      toolCall: true,
    },
    raw: entry,
  };
}
