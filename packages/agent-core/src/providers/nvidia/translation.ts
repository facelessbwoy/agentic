/**
 * NVIDIA NIM-specific request translation hook.
 *
 * Isolates NVIDIA NIM reasoning controls (`chat_template_kwargs.thinking` and
 * optional `reasoning_effort`) from standard OpenAI, omitting them cleanly
 * whenever `capabilities.reasoning === false`.
 */

import type { LLMStreamParams } from '../../types/providers.js';
import type { OpenAIChatRequestBody } from '../openai-compat/helpers.js';

export function applyNvidiaRequestHooks(
  body: OpenAIChatRequestBody,
  params: LLMStreamParams,
  reasoningEnabled: boolean,
): OpenAIChatRequestBody {
  const next: OpenAIChatRequestBody = { ...body };

  if (!reasoningEnabled) {
    delete next.chat_template_kwargs;
    delete next.reasoning_effort;
    return next;
  }

  const effort = params.config.reasoningEffort;
  const thinkingFlag = params.config.thinking?.enabled;

  if (effort === 'none' || thinkingFlag === false) {
    next.chat_template_kwargs = {
      ...(typeof next.chat_template_kwargs === 'object' && next.chat_template_kwargs !== null
        ? (next.chat_template_kwargs as Record<string, unknown>)
        : {}),
      thinking: false,
      enable_thinking: false,
    };
    return next;
  }

  if (effort || thinkingFlag === true) {
    next.chat_template_kwargs = {
      ...(typeof next.chat_template_kwargs === 'object' && next.chat_template_kwargs !== null
        ? (next.chat_template_kwargs as Record<string, unknown>)
        : {}),
      thinking: true,
      enable_thinking: true,
    };
    if (effort && effort !== 'auto') {
      next.reasoning_effort = effort;
    }
  }

  return next;
}
