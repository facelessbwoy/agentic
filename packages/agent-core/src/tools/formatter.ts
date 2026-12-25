/**
 * Canonical `role: "tool"` message construction and neutral error formatting.
 *
 * Strictly separates `user`, `assistant`, and `tool` roles so provider adapters
 * can translate tool responses into native shapes (OpenAI `role: "tool"`,
 * Gemini `functionResponse`, or Anthropic grouped `tool_result` blocks) without
 * embedding Anthropic XML tags inside user turns.
 */

import type { Message, ToolResult, ToolResultBlock } from '../types/messages.js';
import type { ToolExecutionResult } from '../types/tools.js';

export interface FormatToolMessageOptions {
  readonly timestamp?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function formatToolError(toolName: string, errorMessage: string): string {
  const prefix = `[TOOL_ERROR: ${toolName}]`;
  const trimmed = errorMessage.trim();
  if (trimmed.startsWith(prefix)) {
    return trimmed;
  }
  return trimmed.length > 0 ? `${prefix} ${trimmed}` : `${prefix} Unknown error`;
}

export function formatToolResult(
  toolCallId: string,
  toolName: string,
  execution: ToolExecutionResult,
): ToolResult {
  const isError = execution.isError === true;
  const content = isError ? formatToolError(toolName, execution.content) : execution.content;
  return {
    toolUseId: toolCallId,
    name: toolName,
    content,
    isError,
    ...(execution.images && execution.images.length > 0 ? { images: execution.images } : {}),
    ...(execution.documents && execution.documents.length > 0 ? { documents: execution.documents } : {}),
    metadata: execution.metadata,
  };
}

export function createToolMessage(
  result: ToolResult,
  options: FormatToolMessageOptions = {},
): Message {
  const block: ToolResultBlock = {
    type: 'tool_result',
    toolUseId: result.toolUseId,
    name: result.name,
    content: result.content,
    isError: result.isError,
    ...(result.images && result.images.length > 0 ? { images: result.images } : {}),
    ...(result.documents && result.documents.length > 0 ? { documents: result.documents } : {}),
  };

  return {
    role: 'tool',
    name: result.name,
    content: [block],
    timestamp: options.timestamp ?? Date.now(),
    metadata: options.metadata ?? result.metadata,
  };
}

export function buildToolErrorMessage(
  toolCallId: string,
  toolName: string,
  errorMessage: string,
  options: FormatToolMessageOptions = {},
): Message {
  const result = formatToolResult(toolCallId, toolName, {
    content: errorMessage,
    isError: true,
  });
  return createToolMessage(result, options);
}
