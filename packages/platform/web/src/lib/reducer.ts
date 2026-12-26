import type { AssistantMessage, Block, Session, Subagent, ToolBlock } from './types.ts';
import type { Frame } from './sse.ts';

/*
 * Pure functions that fold one SSE frame into a session. Nothing here mutates
 * its input, so React can safely run updaters twice.
 */

function appendDelta(blocks: Block[], kind: 'text' | 'thinking', delta: string): Block[] {
  const last = blocks.at(-1);
  if (last?.kind === kind) {
    return [...blocks.slice(0, -1), { kind, text: last.text + delta }];
  }
  return [...blocks, { kind, text: delta }];
}

function updateTool(
  blocks: Block[],
  id: string,
  update: (tool: ToolBlock) => ToolBlock,
): Block[] {
  return blocks.map((b) => (b.kind === 'tool' && b.id === id ? update(b) : b));
}

function newTool(id: string, name: string): ToolBlock {
  return { kind: 'tool', id, name, args: '', status: 'running', subagents: [] };
}

function updateSubagent(
  blocks: Block[],
  data: { parentToolCallId: string; subagentId: string },
  update: (s: Subagent) => Subagent,
): Block[] {
  return updateTool(blocks, data.parentToolCallId, (tool) => ({
    ...tool,
    subagents: tool.subagents.map((s) => (s.id === data.subagentId ? update(s) : s)),
  }));
}

function parseArgs(raw: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined; // still streaming
  }
}

function applyAgentEvent(msg: AssistantMessage, event: string, d: any): AssistantMessage {
  const blocks = msg.blocks;
  switch (event) {
    case 'agent.tool_progress': {
      if (!d?.toolCallId || typeof d.message !== 'string') return msg;
      return {
        ...msg,
        blocks: updateTool(blocks, d.toolCallId, (t) => ({
          ...t,
          progressLabel: d.message,
        })),
      };
    }
    case 'agent.tool_result': {
      const exists = blocks.some((b) => b.kind === 'tool' && b.id === d.toolCallId);
      const withTool = exists ? blocks : [...blocks, newTool(d.toolCallId, d.toolName)];
      return {
        ...msg,
        blocks: updateTool(withTool, d.toolCallId, (t) => ({
          ...t,
          input: d.input ?? t.input,
          output: d.output,
          truncated: d.truncated,
          spilledPath: d.spilled ? d.spilledPath : undefined,
          durationMs: d.durationMs,
          media: d.media ?? t.media,
          status: d.isError ? 'error' : 'done',
        })),
      };
    }
    case 'agent.subagent_start':
      return {
        ...msg,
        blocks: updateTool(blocks, d.parentToolCallId, (t) => ({
          ...t,
          subagents: [
            ...t.subagents,
            {
              id: d.subagentId,
              type: d.agentType,
              description: d.description,
              model: d.modelTarget,
              status: 'running',
              steps: 0,
            },
          ],
        })),
      };
    case 'agent.subagent_event':
      // Count model turns and tool calls, not every streamed token.
      if (d.innerType !== 'turn_start' && d.innerType !== 'tool_result') return msg;
      return { ...msg, blocks: updateSubagent(blocks, d, (s) => ({ ...s, steps: s.steps + 1 })) };
    case 'agent.subagent_complete':
      return {
        ...msg,
        blocks: updateSubagent(blocks, d, (s) => ({
          ...s,
          status: d.status,
          turns: d.turnsUsed,
          preview: d.outputPreview,
        })),
      };
    case 'agent.compaction': {
      if (d.status === 'cleared' && !d.tokensSaved) return msg;
      const text =
        d.status === 'failed' || d.status === 'circuit_open'
          ? `Context compaction failed${d.error ? `: ${d.error}` : ''}`
          : `Context compacted, about ${Number(d.tokensSaved).toLocaleString()} tokens freed`;
      return { ...msg, blocks: [...blocks, { kind: 'notice', text }] };
    }
    case 'agent.recovery': {
      const text =
        d.kind === 'model_fallback'
          ? `Switched to fallback model (${d.detail})`
          : d.kind === 'image_fallback'
            ? `Image could not be analyzed — continuing with text (${d.detail ?? 'provider error'})`
            : d.kind === 'max_tokens'
              ? 'Reply hit the output limit, continuing'
              : 'Context too long, compacting and retrying';
      return { ...msg, blocks: [...blocks, { kind: 'notice', text }] };
    }
    case 'agent.run_complete': {
      const status =
        d.reason === 'completed'
          ? 'done'
          : d.reason === 'max_turns'
            ? 'max_turns'
            : d.reason === 'aborted'
              ? 'stopped'
              : 'error';
      return { ...msg, status, error: status === 'error' ? d.error : undefined };
    }
    default:
      return msg;
  }
}

function applyChunk(msg: AssistantMessage, delta: any): AssistantMessage {
  let blocks = msg.blocks;
  if (delta.reasoning_content) blocks = appendDelta(blocks, 'thinking', delta.reasoning_content);
  if (delta.content) blocks = appendDelta(blocks, 'text', delta.content);

  for (const call of delta.tool_calls ?? []) {
    if (call.id && call.function?.name) {
      if (!blocks.some((b) => b.kind === 'tool' && b.id === call.id)) {
        blocks = [...blocks, { ...newTool(call.id, call.function.name), index: call.index }];
      }
    }
    const fragment = call.function?.arguments;
    if (fragment) {
      // Argument fragments carry only the call index. Take the newest match.
      const target = blocks.findLast(
        (b): b is ToolBlock => b.kind === 'tool' && b.index === call.index,
      );
      if (target) {
        blocks = updateTool(blocks, target.id, (t) => {
          const args = t.args + fragment;
          return { ...t, args, input: parseArgs(args) ?? t.input };
        });
      }
    }
  }
  return blocks === msg.blocks ? msg : { ...msg, blocks };
}

/** Marks a run as over, closing any tool still shown as running. */
export function settle(msg: AssistantMessage, status: AssistantMessage['status'], error?: string) {
  return {
    ...msg,
    status,
    error: error ?? msg.error,
    endedAt: msg.endedAt ?? Date.now(),
    blocks: msg.blocks.map((b) =>
      b.kind === 'tool' && b.status === 'running' ? { ...b, status: 'stopped' as const } : b,
    ),
  };
}

export function applyFrame(session: Session, messageId: string, frame: Frame): Session {
  let data: any;
  try {
    data = JSON.parse(frame.data);
  } catch {
    return session;
  }

  let { usage, turns } = session;
  if (frame.event === 'agent.turn_start') turns = data.turnCount;
  if (data.usage) {
    // The server reports totals for the whole checkpointed session.
    usage = {
      prompt: data.usage.prompt_tokens,
      completion: data.usage.completion_tokens,
      total: data.usage.total_tokens,
    };
  }

  const messages = session.messages.map((m) => {
    if (m.id !== messageId || m.role !== 'assistant') return m;
    if (frame.event) return applyAgentEvent(m, frame.event, data);
    if (data.error) return settle(m, 'error', data.error.message);
    const delta = data.choices?.[0]?.delta;
    return delta ? applyChunk(m, delta) : m;
  });

  return { ...session, messages, usage, turns };
}
