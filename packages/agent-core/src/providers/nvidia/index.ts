import type { LLMStreamParams, NormalizedProviderError } from '../../types/providers.js';
import { OpenAICompatBase, type OpenAICompatRawModel } from '../openai-compat/base.js';
import type { OpenAIChatRequestBody } from '../openai-compat/helpers.js';
import type { ModelInfo, ProviderConfig } from '../types.js';
import { DEFAULT_NVIDIA_BASE_URL, classifyNvidiaError } from './api.js';
import { parseNvidiaModelEntry } from './models.js';
import { applyNvidiaRequestHooks } from './translation.js';

export class NvidiaNimProvider extends OpenAICompatBase {
  public readonly id = 'nvidia' as const;
  public readonly displayName = 'NVIDIA NIM';
  protected readonly defaultBaseUrl = DEFAULT_NVIDIA_BASE_URL;

  public constructor(config: ProviderConfig = {}) {
    super(config);
  }

  protected override customizeRequestBody(
    body: OpenAIChatRequestBody,
    params: LLMStreamParams,
    reasoningEnabled: boolean,
  ): OpenAIChatRequestBody {
    return applyNvidiaRequestHooks(body, params, reasoningEnabled);
  }

  protected override parseModelEntry(entry: OpenAICompatRawModel): ModelInfo {
    return parseNvidiaModelEntry(entry);
  }

  protected override classifyError(statusCode: number, bodyText: string): NormalizedProviderError {
    return classifyNvidiaError(statusCode, bodyText);
  }
}

export { DEFAULT_NVIDIA_BASE_URL, applyNvidiaRequestHooks, parseNvidiaModelEntry };
