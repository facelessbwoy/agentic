import type { LLMStreamParams, NormalizedProviderError } from '../../types/providers.js';
import { OpenAICompatBase, type OpenAICompatRawModel } from '../openai-compat/base.js';
import type { OpenAIChatRequestBody } from '../openai-compat/helpers.js';
import type { ModelInfo, ProviderConfig } from '../types.js';
import { DEFAULT_OPENAI_BASE_URL, classifyOpenAIError } from './api.js';
import { parseOpenAIModelEntry } from './models.js';
import { applyOpenAIRequestHooks } from './translation.js';

export class OpenAIProvider extends OpenAICompatBase {
  public readonly id = 'openai' as const;
  public readonly displayName = 'OpenAI';
  protected readonly defaultBaseUrl = DEFAULT_OPENAI_BASE_URL;

  public constructor(config: ProviderConfig = {}) {
    super(config);
  }

  protected override customizeRequestBody(
    body: OpenAIChatRequestBody,
    params: LLMStreamParams,
    reasoningEnabled: boolean,
  ): OpenAIChatRequestBody {
    return applyOpenAIRequestHooks(body, params, reasoningEnabled);
  }

  protected override parseModelEntry(entry: OpenAICompatRawModel): ModelInfo {
    return parseOpenAIModelEntry(entry);
  }

  protected override classifyError(statusCode: number, bodyText: string): NormalizedProviderError {
    return classifyOpenAIError(statusCode, bodyText);
  }
}

export { DEFAULT_OPENAI_BASE_URL, applyOpenAIRequestHooks, parseOpenAIModelEntry };
