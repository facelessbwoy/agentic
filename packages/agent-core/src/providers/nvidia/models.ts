import {
  extractOpenAICompatModelMetadata,
  type OpenAICompatRawModel,
} from '../openai-compat/base.js';
import type { ModelInfo } from '../types.js';

export function parseNvidiaModelEntry(entry: OpenAICompatRawModel): ModelInfo {
  return {
    ...extractOpenAICompatModelMetadata(entry, { reasoning: false, toolCall: false }),
    provider: 'nvidia',
  };
}
