/**
 * Bidirectional mapper converting OpenAI Chat Completions requests/responses/SSE
 * frames <-> `@harness/agent-core` canonical `Message[]` & `LoopEvent` streams.
 */

import type { LoopEvent, LoopTerminalReason, LoopTerminalResult } from '../../loop/queryLoop.js';
import {
  extractTextContent,
  extractToolCalls,
  type ContentBlock,
  type Message,
} from '../../types/messages.js';

function extractThinkingText(message: Message): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'thinking') {
      parts.push(block.thinking);
    }
  }
  return parts.join('');
}
import type { UsageMetrics } from '../../types/providers.js';
import type {
  AgentSseEventName,
  OpenAIChatCompletionChunk,
  OpenAIChatCompletionResponse,
  OpenAIChatMessage,
  OpenAIChatMessageToolCall,
  OpenAIFinishReason,
  OpenAIUsage,
} from './types.js';

export interface MappedOpenAiInput {
  readonly systemPrompt?: string;
  readonly messages: readonly Message[];
  readonly lastUserText: string;
}

function normalizeOpenAiMessageContent(content: OpenAIChatMessage['content']): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

export function mapOpenAiMessagesToHarness(
  inputMessages: readonly OpenAIChatMessage[],
  nowMs = Date.now(),
): MappedOpenAiInput {
  const systemParts: string[] = [];
  const messages: Message[] = [];
  let lastUserText = '';

  for (let i = 0; i < inputMessages.length; i++) {
    const msg = inputMessages[i]!;
    const text = normalizeOpenAiMessageContent(msg.content);

    if (msg.role === 'system' || msg.role === 'developer') {
      if (text.trim().length > 0) {
        systemParts.push(text.trim());
      }
      continue;
    }

    if (msg.role === 'user') {
      lastUserText = text;
      messages.push({
        id: `msg_u_${i}_${nowMs}`,
        role: 'user',
        content: [{ type: 'text', text }],
        timestamp: nowMs,
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: ContentBlock[] = [];
      if (msg.reasoning_content && msg.reasoning_content.trim().length > 0) {
        blocks.push({ type: 'thinking', thinking: msg.reasoning_content });
      }
      if (text.length > 0) {
        blocks.push({ type: 'text', text });
      }
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        for (const tc of msg.tool_calls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: safeJsonParseObject(tc.function.arguments),
          });
        }
      }
      messages.push({
        id: `msg_a_${i}_${nowMs}`,
        role: 'assistant',
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
        timestamp: nowMs,
      });
      continue;
    }

    if (msg.role === 'tool') {
      messages.push({
        id: `msg_t_${i}_${nowMs}`,
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolUseId: msg.tool_call_id ?? `call_${i}`,
            content: text,
            isError: false,
          },
        ],
        timestamp: nowMs,
      });
    }
  }

  return {
    systemPrompt: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    messages,
    lastUserText,
  };
}

export function mapUsageToOpenAi(usage: UsageMetrics): OpenAIUsage {
  const promptTokens = usage.inputTokens;
  const completionTokens = usage.outputTokens;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: usage.totalTokens ?? promptTokens + completionTokens,
  };
}

export function mapTerminalReasonToFinishReason(
  reason: LoopTerminalReason,
  hasToolCalls = false,
): Exclude<OpenAIFinishReason, null> {
  if (hasToolCalls) return 'tool_calls';
  switch (reason) {
    case 'completed':
      return 'stop';
    case 'max_turns':
    case 'budget_exceeded':
      return 'length';
    case 'aborted':
    case 'error':
      return 'stop';
  }
}

export function terminalResultToOpenAiCompletion(params: {
  readonly id: string;
  readonly created: number;
  readonly model: string;
  readonly result: LoopTerminalResult;
  readonly sessionId?: string;
}): OpenAIChatCompletionResponse {
  const { id, created, model, result, sessionId } = params;
  const lastAssistant = [...result.state.messages]
    .reverse()
    .find((m) => m.role === 'assistant');

  const text = result.finalText || (lastAssistant ? extractTextContent(lastAssistant) : '');
  const thinking = lastAssistant ? extractThinkingText(lastAssistant) : '';
  const calls = lastAssistant ? extractToolCalls(lastAssistant) : [];

  const openAiToolCalls: OpenAIChatMessageToolCall[] | undefined =
    calls.length > 0
      ? calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.input),
          },
        }))
      : undefined;

  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text.length > 0 || !openAiToolCalls ? text : null,
          ...(thinking.length > 0 ? { reasoning_content: thinking } : {}),
          ...(openAiToolCalls ? { tool_calls: openAiToolCalls } : {}),
        },
        finish_reason: mapTerminalReasonToFinishReason(
          result.reason,
          Boolean(openAiToolCalls && openAiToolCalls.length > 0),
        ),
      },
    ],
    usage: mapUsageToOpenAi(result.state.tokenUsage),
    ...(sessionId ? { session_id: sessionId } : {}),
  };
}

export interface StreamChunkMapperState {
  readonly id: string;
  readonly created: number;
  readonly model: string;
  sentRoleHeader: boolean;
  nextToolCallIndex: number;
  readonly toolCallIndexById: Map<string, number>;
}

export function createStreamChunkMapperState(
  id: string,
  created: number,
  model: string,
): StreamChunkMapperState {
  return {
    id,
    created,
    model,
    sentRoleHeader: false,
    nextToolCallIndex: 0,
    toolCallIndexById: new Map<string, number>(),
  };
}

export function loopEventToOpenAiChunks(
  event: LoopEvent,
  state: StreamChunkMapperState,
): OpenAIChatCompletionChunk[] {
  if (event.type !== 'model_chunk') {
    return [];
  }

  const chunk = event.chunk;
  const rolePatch = !state.sentRoleHeader ? ({ role: 'assistant' } as const) : {};

  if (chunk.type === 'text_delta' && chunk.delta.length > 0) {
    state.sentRoleHeader = true;
    return [
      {
        id: state.id,
        object: 'chat.completion.chunk',
        created: state.created,
        model: state.model,
        choices: [
          {
            index: 0,
            delta: {
              ...rolePatch,
              content: chunk.delta,
            },
            finish_reason: null,
          },
        ],
      },
    ];
  }

  if (chunk.type === 'thinking_delta' && chunk.delta.length > 0) {
    state.sentRoleHeader = true;
    return [
      {
        id: state.id,
        object: 'chat.completion.chunk',
        created: state.created,
        model: state.model,
        choices: [
          {
            index: 0,
            delta: {
              ...rolePatch,
              reasoning_content: chunk.delta,
            },
            finish_reason: null,
          },
        ],
      },
    ];
  }

  if (chunk.type === 'tool_call_start') {
    state.sentRoleHeader = true;
    let idx = state.toolCallIndexById.get(chunk.toolCallId);
    if (idx === undefined) {
      idx = state.nextToolCallIndex++;
      state.toolCallIndexById.set(chunk.toolCallId, idx);
    }
    return [
      {
        id: state.id,
        object: 'chat.completion.chunk',
        created: state.created,
        model: state.model,
        choices: [
          {
            index: 0,
            delta: {
              ...rolePatch,
              tool_calls: [
                {
                  index: idx,
                  id: chunk.toolCallId,
                  type: 'function',
                  function: {
                    name: chunk.toolName,
                    arguments: '',
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
    ];
  }

  if (chunk.type === 'tool_call_delta' && chunk.argumentsDelta.length > 0) {
    state.sentRoleHeader = true;
    let idx = state.toolCallIndexById.get(chunk.toolCallId);
    if (idx === undefined) {
      idx = state.nextToolCallIndex++;
      state.toolCallIndexById.set(chunk.toolCallId, idx);
    }
    return [
      {
        id: state.id,
        object: 'chat.completion.chunk',
        created: state.created,
        model: state.model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: idx,
                  function: {
                    arguments: chunk.argumentsDelta,
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
    ];
  }

  return [];
}

export interface MappedAgentSseEvent {
  readonly event: AgentSseEventName;
  readonly data: unknown;
}

/** Upper bound for tool output mirrored into a single SSE frame. */
const MAX_SSE_TOOL_OUTPUT_CHARS = 20_000;

function toolResultPreview(message: Message): {
  readonly output: string;
  readonly isError: boolean;
  readonly truncated: boolean;
  readonly media?: {
    readonly imageCount: number;
    readonly documentCount: number;
    readonly pageCount?: number;
    readonly renderedPages?: number;
    readonly pathway?: string;
    readonly isScanned?: boolean;
  };
} {
  let output = '';
  let isError = false;
  let imageCount = 0;
  let documentCount = 0;
  for (const block of message.content) {
    if (block.type !== 'tool_result') continue;
    output +=
      typeof block.content === 'string'
        ? block.content
        : block.content.map((part) => part.text).join('');
    isError ||= block.isError === true;
    imageCount += block.images?.length ?? 0;
    documentCount += block.documents?.length ?? 0;
  }
  const truncated = output.length > MAX_SSE_TOOL_OUTPUT_CHARS;
  const meta = message.metadata;
  const isPdf = meta?.kind === 'pdf';
  const media =
    imageCount > 0 || documentCount > 0 || isPdf
      ? {
          imageCount,
          documentCount,
          ...(typeof meta?.pageCount === 'number' ? { pageCount: meta.pageCount } : {}),
          ...(typeof meta?.renderedPages === 'number' ? { renderedPages: meta.renderedPages } : {}),
          ...(typeof meta?.pathway === 'string' ? { pathway: meta.pathway } : {}),
          ...(typeof meta?.isScanned === 'boolean' ? { isScanned: meta.isScanned } : {}),
        }
      : undefined;
  return {
    output: truncated ? output.slice(0, MAX_SSE_TOOL_OUTPUT_CHARS) : output,
    isError,
    truncated,
    ...(media ? { media } : {}),
  };
}

export function loopEventToAgentSse(event: LoopEvent): MappedAgentSseEvent | null {
  switch (event.type) {
    case 'tool_progress':
      return {
        event: 'agent.tool_progress',
        data: {
          turnCount: event.turnCount,
          toolCallId: event.toolCallId,
          message: event.message,
          ...(event.fraction !== undefined ? { fraction: event.fraction } : {}),
        },
      };
    case 'tool_result':
      return {
        event: 'agent.tool_result',
        data: {
          turnCount: event.turnCount,
          toolCallId: event.call.id,
          toolName: event.call.name,
          input: event.call.input,
          ...toolResultPreview(event.message),
          durationMs: event.durationMs,
          spilled: event.spilled,
          spilledPath: event.spilledPath,
        },
      };
    case 'subagent_start':
      return {
        event: 'agent.subagent_start',
        data: {
          subagentId: event.subagentId,
          parentToolCallId: event.parentToolCallId,
          agentType: event.agentType,
          description: event.description,
          modelTarget: event.modelTarget,
        },
      };
    case 'subagent_event':
      return {
        event: 'agent.subagent_event',
        data: {
          subagentId: event.subagentId,
          parentToolCallId: event.parentToolCallId,
          innerType: event.event.type,
        },
      };
    case 'subagent_complete':
      return {
        event: 'agent.subagent_complete',
        data: {
          subagentId: event.subagentId,
          parentToolCallId: event.parentToolCallId,
          agentType: event.agentType,
          status: event.status,
          turnsUsed: event.turnsUsed,
          usage: event.usage,
          outputPreview: event.outputPreview,
        },
      };
    case 'compaction':
      return {
        event: 'agent.compaction',
        data: {
          tier: event.tier,
          tokensSaved: event.tokensSaved,
          status: event.status,
          summaryText: event.summaryText,
          error: event.error,
        },
      };
    case 'checkpoint_saved':
      return {
        event: 'agent.checkpoint_saved',
        data: {
          sessionId: event.sessionId,
          turnCount: event.turnCount,
        },
      };
    case 'turn_start':
      return {
        event: 'agent.turn_start',
        data: { turnCount: event.turnCount, modelTarget: event.modelTarget },
      };
    case 'recovery':
      return {
        event: 'agent.recovery',
        data: { kind: event.kind, attempt: event.attempt, detail: event.detail },
      };
    case 'loop_complete':
      return {
        event: 'agent.run_complete',
        data: {
          reason: event.reason,
          turnCount: event.state.turnCount,
          error: event.error,
        },
      };
    default:
      return null;
  }
}

export function formatSseFrame(data: string | object, event?: string): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  if (event) {
    return `event: ${event}\ndata: ${payload}\n\n`;
  }
  return `data: ${payload}\n\n`;
}
