/**
 * Tier 1 — Micro-Compaction.
 *
 * Zero-LLM, pure pruning pass that clears bulky `role: "tool"` payloads older
 * than the most recent `keepRecentToolMessages` tool responses while keeping
 * `toolUseId`, `name`, `isError`, role structure, and recent turns untouched.
 */

import type { ContentBlock, Message } from '../../types/messages.js';
import { estimateMessagesTokens } from '../tokenEstimator.js';

export const DEFAULT_KEEP_RECENT_TOOL_MESSAGES = 5;
export const CLEARED_TOOL_OUTPUT_STUB = '[Earlier tool output cleared to save context]';

export interface MicroCompactOptions {
  /** Number of most recent `role: "tool"` messages to keep verbatim (default: 5). */
  readonly keepRecentToolMessages?: number;
  /** Minimum character length before a stale tool result is worth clearing (default: 64). */
  readonly minCharsToClear?: number;
  /** Replacement stub text for cleared tool outputs. */
  readonly clearedStub?: string;
}

export interface MicroCompactResult {
  readonly messages: Message[];
  readonly clearedCount: number;
  readonly estimatedTokensBefore: number;
  readonly estimatedTokensAfter: number;
  readonly tokensSaved: number;
}

function contentLength(content: string | readonly { readonly text: string }[]): number {
  if (typeof content === 'string') return content.length;
  let total = 0;
  for (const part of content) {
    total += part.text.length;
  }
  return total;
}

export function microCompactMessages(
  messages: readonly Message[],
  options: MicroCompactOptions = {},
): MicroCompactResult {
  const keepRecent = Math.max(0, options.keepRecentToolMessages ?? DEFAULT_KEEP_RECENT_TOOL_MESSAGES);
  const minChars = options.minCharsToClear ?? 64;
  const clearedStub = options.clearedStub ?? CLEARED_TOOL_OUTPUT_STUB;

  const estimatedTokensBefore = estimateMessagesTokens(messages);

  const toolMessageIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'tool') {
      toolMessageIndices.push(i);
    }
  }

  const protectedIndices = new Set<number>(
    keepRecent === 0 ? [] : toolMessageIndices.slice(-keepRecent),
  );

  let clearedCount = 0;
  const nextMessages: Message[] = messages.map((msg, idx) => {
    if (msg.role !== 'tool' || protectedIndices.has(idx)) {
      return msg;
    }

    let changed = false;
    const nextContent: ContentBlock[] = msg.content.map((block) => {
      if (block.type !== 'tool_result') {
        return block;
      }
      const existingLen = contentLength(block.content);
      if (block.content === clearedStub || existingLen < minChars) {
        return block;
      }
      changed = true;
      clearedCount++;
      return {
        ...block,
        content: clearedStub,
      };
    });

    if (!changed) {
      return msg;
    }

    return {
      ...msg,
      content: nextContent,
    };
  });

  const estimatedTokensAfter =
    clearedCount === 0 ? estimatedTokensBefore : estimateMessagesTokens(nextMessages);

  return {
    messages: nextMessages,
    clearedCount,
    estimatedTokensBefore,
    estimatedTokensAfter,
    tokensSaved: Math.max(0, estimatedTokensBefore - estimatedTokensAfter),
  };
}
