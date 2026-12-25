/**
 * Fast, zero-dependency provider-agnostic token estimator for canonical
 * messages, multi-part content blocks, and JSON tool definitions.
 */

import type { ContentBlock, Message } from '../types/messages.js';
import type { ToolDefinition } from '../types/tools.js';

export const CHARS_PER_TOKEN = 4;
export const MESSAGE_OVERHEAD_TOKENS = 4;
export const TOOL_SCHEMA_OVERHEAD_TOKENS = 12;
export const IMAGE_PLACEHOLDER_TOKENS = 2_000;

const BASE64_OR_DATA_URL_PATTERN = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/g;

export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;

  let imageMatches = 0;
  const withoutDataUrls = text.replace(BASE64_OR_DATA_URL_PATTERN, () => {
    imageMatches++;
    return '';
  });

  const textTokens = Math.ceil(withoutDataUrls.length / CHARS_PER_TOKEN);
  return textTokens + imageMatches * IMAGE_PLACEHOLDER_TOKENS;
}

function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return estimateTextTokens(value);
  try {
    return estimateTextTokens(JSON.stringify(value));
  } catch {
    return estimateTextTokens(String(value));
  }
}

export function estimateContentBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
      return estimateTextTokens(block.text);
    case 'thinking':
      return estimateTextTokens(block.thinking);
    case 'tool_use':
      return 6 + estimateTextTokens(block.name) + estimateJsonTokens(block.input);
    case 'tool_result': {
      const base = 6 + estimateTextTokens(block.toolUseId) + (block.name ? estimateTextTokens(block.name) : 0);
      if (typeof block.content === 'string') {
        return base + estimateTextTokens(block.content);
      }
      let nested = 0;
      for (const item of block.content) {
        nested += estimateTextTokens(item.text);
      }
      return base + nested;
    }
  }
}

export function estimateMessageTokens(message: Message): number {
  let total = MESSAGE_OVERHEAD_TOKENS;
  if (message.name) {
    total += estimateTextTokens(message.name);
  }
  for (const block of message.content) {
    total += estimateContentBlockTokens(block);
  }
  return total;
}

export function estimateToolDefinitionTokens(tool: ToolDefinition): number {
  return (
    TOOL_SCHEMA_OVERHEAD_TOKENS +
    estimateTextTokens(tool.name) +
    estimateTextTokens(tool.description) +
    estimateJsonTokens(tool.inputSchema)
  );
}

export interface TokenEstimateInput {
  readonly messages: readonly Message[];
  readonly systemPrompt?: string;
  readonly tools?: readonly ToolDefinition[];
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

export function estimateConversationTokens(input: TokenEstimateInput): number {
  let total = estimateMessagesTokens(input.messages);
  if (input.systemPrompt) {
    total += MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(input.systemPrompt);
  }
  if (input.tools) {
    for (const tool of input.tools) {
      total += estimateToolDefinitionTokens(tool);
    }
  }
  return total;
}
