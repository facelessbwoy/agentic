import {
  extractOpenAICompatModelMetadata,
  type OpenAICompatRawModel,
} from '../openai-compat/base.js';
import type { ModelInfo } from '../types.js';

export function parseOpenAIModelEntry(entry: OpenAICompatRawModel): ModelInfo {
  return {
    ...extractOpenAICompatModelMetadata(entry, { reasoning: false, toolCall: true }),
    provider: 'openai',
  };
}
