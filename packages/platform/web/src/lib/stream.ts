import type { ReasoningEffort } from '../types/agent.ts';

export interface StreamChatOptions {
  readonly sessionId: string;
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly reasoningEffort?: ReasoningEffort;
  readonly maxTurns?: number;
  readonly signal?: AbortSignal;
  readonly onTextDelta?: (text: string) => void;
  readonly onThinkingDelta?: (thinking: string) => void;
  readonly onToolCallStart?: (id: string, name: string) => void;
  readonly onToolCallDelta?: (id: string, argsFragment: string) => void;
  readonly onToolResult?: (data: {
    readonly turnCount?: number;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly durationMs?: number;
    readonly spilled?: boolean;
    readonly spilledPath?: string;
  }) => void;
  readonly onSubagentStart?: (data: {
    readonly subagentId: string;
    readonly parentToolCallId: string;
    readonly agentType: string;
    readonly description: string;
    readonly modelTarget: string;
  }) => void;
  readonly onSubagentEvent?: (data: {
    readonly subagentId: string;
    readonly parentToolCallId: string;
    readonly innerType: string;
  }) => void;
  readonly onSubagentComplete?: (data: {
    readonly subagentId: string;
    readonly parentToolCallId: string;
    readonly agentType: string;
    readonly status: string;
    readonly turnsUsed?: number;
    readonly outputPreview?: string;
  }) => void;
  readonly onCompaction?: (data: {
    readonly tier: 'micro' | 'auto';
    readonly tokensSaved: number;
    readonly status: string;
    readonly summaryText?: string;
  }) => void;
  readonly onCheckpointSaved?: (data: {
    readonly sessionId: string;
    readonly turnCount: number;
  }) => void;
  readonly onUsage?: (usage: {
    readonly prompt_tokens: number;
    readonly completion_tokens: number;
    readonly total_tokens: number;
  }) => void;
  readonly onError?: (err: Error) => void;
  readonly onDone?: () => void;
}

export async function runChatStream(options: StreamChatOptions): Promise<void> {
  const body = {
    model: options.model,
    session_id: options.sessionId,
    stream: true,
    include_agent_events: true,
    reasoning_effort: options.reasoningEffort && options.reasoningEffort !== 'auto' ? options.reasoningEffort : undefined,
    max_turns: options.maxTurns,
    messages: options.messages,
  };

  const response = await fetch('/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Agent-Events': 'true',
      'X-Session-Id': options.sessionId,
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });

  if (!response.ok) {
    let errMessage = `HTTP ${response.status} ${response.statusText}`;
    try {
      const errJson = await response.json();
      if (errJson?.error?.message) {
        errMessage = String(errJson.error.message);
      }
    } catch {
      // Keep status text
    }
    const error = new Error(errMessage);
    options.onError?.(error);
    throw error;
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Response body is not readable.');
  }

  const decoder = new TextDecoder();
  let buffer = '';

  const toolNamesById = new Map<number, { id: string; name: string }>();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const block of parts) {
        const trimmed = block.trim();
        if (!trimmed) continue;

        let eventName: string | undefined;
        const dataLines: string[] = [];

        for (const line of trimmed.split('\n')) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }

        const dataStr = dataLines.join('\n').trim();
        if (!dataStr) continue;
        if (dataStr === '[DONE]') {
          options.onDone?.();
          return;
        }

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        // Handle named agent.* events
        if (eventName) {
          switch (eventName) {
            case 'agent.tool_result':
              options.onToolResult?.({
                turnCount: typeof parsed.turnCount === 'number' ? parsed.turnCount : undefined,
                toolCallId: String(parsed.toolCallId ?? ''),
                toolName: String(parsed.toolName ?? ''),
                durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : undefined,
                spilled: Boolean(parsed.spilled),
                spilledPath: typeof parsed.spilledPath === 'string' ? parsed.spilledPath : undefined,
              });
              break;
            case 'agent.subagent_start':
              options.onSubagentStart?.({
                subagentId: String(parsed.subagentId ?? ''),
                parentToolCallId: String(parsed.parentToolCallId ?? ''),
                agentType: String(parsed.agentType ?? ''),
                description: String(parsed.description ?? ''),
                modelTarget: String(parsed.modelTarget ?? ''),
              });
              break;
            case 'agent.subagent_event':
              options.onSubagentEvent?.({
                subagentId: String(parsed.subagentId ?? ''),
                parentToolCallId: String(parsed.parentToolCallId ?? ''),
                innerType: String(parsed.innerType ?? ''),
              });
              break;
            case 'agent.subagent_complete':
              options.onSubagentComplete?.({
                subagentId: String(parsed.subagentId ?? ''),
                parentToolCallId: String(parsed.parentToolCallId ?? ''),
                agentType: String(parsed.agentType ?? ''),
                status: String(parsed.status ?? 'completed'),
                turnsUsed: typeof parsed.turnsUsed === 'number' ? parsed.turnsUsed : undefined,
                outputPreview: typeof parsed.outputPreview === 'string' ? parsed.outputPreview : undefined,
              });
              break;
            case 'agent.compaction':
              options.onCompaction?.({
                tier: parsed.tier === 'auto' ? 'auto' : 'micro',
                tokensSaved: typeof parsed.tokensSaved === 'number' ? parsed.tokensSaved : 0,
                status: String(parsed.status ?? 'completed'),
                summaryText: typeof parsed.summaryText === 'string' ? parsed.summaryText : undefined,
              });
              break;
            case 'agent.checkpoint_saved':
              options.onCheckpointSaved?.({
                sessionId: String(parsed.sessionId ?? ''),
                turnCount: typeof parsed.turnCount === 'number' ? parsed.turnCount : 1,
              });
              break;
          }
          continue;
        }

        // Handle standard OpenAI chunk
        if (parsed.object === 'chat.completion.chunk') {
          if (parsed.usage && typeof parsed.usage === 'object') {
            const u = parsed.usage as Record<string, number>;
            options.onUsage?.({
              prompt_tokens: u.prompt_tokens ?? 0,
              completion_tokens: u.completion_tokens ?? 0,
              total_tokens: u.total_tokens ?? 0,
            });
          }

          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          for (const choice of choices) {
            const delta = (choice as Record<string, unknown>)?.delta as Record<string, unknown> | undefined;
            if (!delta) continue;

            if (typeof delta.content === 'string' && delta.content.length > 0) {
              options.onTextDelta?.(delta.content);
            }

            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              options.onThinkingDelta?.(delta.reasoning_content);
            }

            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = typeof tc.index === 'number' ? tc.index : 0;
                if (tc.id && tc.function?.name) {
                  toolNamesById.set(idx, { id: String(tc.id), name: String(tc.function.name) });
                  options.onToolCallStart?.(String(tc.id), String(tc.function.name));
                }
                if (typeof tc.function?.arguments === 'string') {
                  const existing = toolNamesById.get(idx);
                  if (existing) {
                    options.onToolCallDelta?.(existing.id, tc.function.arguments);
                  }
                }
              }
            }
          }
        }
      }
    }
    options.onDone?.();
  } catch (err) {
    if (options.signal?.aborted) {
      options.onDone?.();
      return;
    }
    const error = err instanceof Error ? err : new Error(String(err));
    options.onError?.(error);
    throw error;
  }
}
