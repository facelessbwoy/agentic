/**
 * OpenAI-specific request translation hook.
 *
 * Maps `reasoningEffort` to standard `reasoning_effort` strictly when
 * `capabilities.reasoning === true`. Also switches to `max_completion_tokens`
 * when reasoning is enabled on OpenAI models.
 */

import type { LLMStreamParams } from '../../types/providers.js';
import type { OpenAIChatRequestBody } from '../openai-compat/helpers.js';

export function applyOpenAIRequestHooks(
  body: OpenAIChatRequestBody,
  params: LLMStreamParams,
  reasoningEnabled: boolean,
): OpenAIChatRequestBody {
  const next: OpenAIChatRequestBody = { ...body };

  if (!reasoningEnabled) {
    delete next.reasoning_effort;
    return next;
  }

  if (next.max_tokens !== undefined && next.max_completion_tokens === undefined) {
    next.max_completion_tokens = next.max_tokens;
    delete next.max_tokens;
  }

  const effort = params.config.reasoningEffort;
  if (effort && effort !== 'auto' && effort !== 'none') {
    next.reasoning_effort = effort;
  }

  return next;
}
