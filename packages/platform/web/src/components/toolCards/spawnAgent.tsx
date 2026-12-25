import { Bot, Layers, ArrowRight } from 'lucide-react';
import type { ToolCallItem, SubagentItem } from '../../types/agent.ts';

export interface SpawnAgentCardProps {
  readonly toolCall: ToolCallItem;
  readonly subagents?: readonly SubagentItem[];
}

export function SpawnAgentCard({ toolCall, subagents }: SpawnAgentCardProps) {
  const agentType =
    typeof toolCall.input.agentType === 'string'
      ? toolCall.input.agentType
      : typeof toolCall.input.type === 'string'
        ? toolCall.input.type
        : 'worker';

  const description =
    typeof toolCall.input.description === 'string'
      ? toolCall.input.description
      : typeof toolCall.input.goal === 'string'
        ? toolCall.input.goal
        : typeof toolCall.input.prompt === 'string'
          ? toolCall.input.prompt
          : '';

  const model =
    typeof toolCall.input.model === 'string'
      ? toolCall.input.model
      : typeof toolCall.input.modelTarget === 'string'
        ? toolCall.input.modelTarget
        : undefined;

  const maxTurns =
    typeof toolCall.input.maxTurns === 'number' ? toolCall.input.maxTurns : undefined;

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  // Find linked subagent from SSE agent.subagent_* events
  const linkedSubagent = subagents?.find((s) => s.parentToolCallId === toolCall.id);

  return (
    <div className="tool-card" style={{ borderColor: 'var(--accent)' }}>
      <div className="tool-card-header" style={{ backgroundColor: 'var(--surface-sunken)' }}>
        <div className="tool-card-header-left">
          <Bot size={15} style={{ color: 'var(--accent)' }} />
          <span style={{ fontWeight: 600 }}>spawnAgent: {agentType}</span>
          {model && (
            <span className="pill-badge pill-neutral" style={{ fontSize: '11px' }}>
              {model}
            </span>
          )}
        </div>
        <div className="tool-card-header-right">
          {maxTurns !== undefined && (
            <span className="pill-badge pill-neutral">max {maxTurns} turns</span>
          )}
          {linkedSubagent?.turnsUsed !== undefined && (
            <span className="pill-badge pill-neutral">
              {linkedSubagent.turnsUsed} turns used
            </span>
          )}
          {isRunning || linkedSubagent?.status === 'running' ? (
            <span className="pill-badge pill-running">worker active</span>
          ) : isError || linkedSubagent?.status === 'error' ? (
            <span className="pill-badge pill-error">error</span>
          ) : (
            <span className="pill-badge pill-done">completed</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {description && (
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
            <ArrowRight size={13} style={{ color: 'var(--accent)', marginTop: 3, flexShrink: 0 }} />
            <span style={{ fontSize: '13px', color: 'var(--text-primary)' }}>{description}</span>
          </div>
        )}

        {linkedSubagent && linkedSubagent.innerEvents.length > 0 && (
          <div
            style={{
              marginTop: 6,
              padding: '6px 10px',
              backgroundColor: 'var(--surface-sunken)',
              borderRadius: 'var(--radius-sm)',
              fontSize: '11.5px',
              color: 'var(--text-secondary)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Layers size={13} />
            <span>
              Worker emitted {linkedSubagent.innerEvents.length} inner event
              {linkedSubagent.innerEvents.length === 1 ? '' : 's'}
            </span>
          </div>
        )}

        {toolCall.output && (
          <pre className="tool-code-preview" style={{ maxHeight: 220 }}>
            <code>{toolCall.output}</code>
          </pre>
        )}
      </div>
    </div>
  );
}
