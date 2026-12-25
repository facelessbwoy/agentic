import { Bot, Layers, CheckCircle, AlertCircle, Clock } from 'lucide-react';
import type { SubagentItem } from '../types/agent.ts';

export interface SubagentProps {
  readonly subagent: SubagentItem;
}

export function Subagent({ subagent }: SubagentProps) {
  const isRunning = subagent.status === 'running';
  const isError = subagent.status === 'error';
  const isComplete = subagent.status === 'completed';

  return (
    <div
      style={{
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-md)',
        backgroundColor: 'var(--surface)',
        padding: '10px 14px',
        margin: '8px 0',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Bot size={15} style={{ color: 'var(--accent)' }} />
          <span style={{ fontWeight: 600, fontSize: '13px' }}>
            Sub-agent: {subagent.agentType}
          </span>
          <span className="pill-badge pill-neutral" style={{ fontSize: '10.5px' }}>
            {subagent.modelTarget}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {subagent.turnsUsed !== undefined && (
            <span className="pill-badge pill-neutral">
              {subagent.turnsUsed} turn{subagent.turnsUsed === 1 ? '' : 's'}
            </span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Clock size={11} /> running
            </span>
          ) : isError ? (
            <span className="pill-badge pill-error" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <AlertCircle size={11} /> error
            </span>
          ) : isComplete ? (
            <span className="pill-badge pill-done" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <CheckCircle size={11} /> complete
            </span>
          ) : (
            <span className="pill-badge pill-neutral">{subagent.status}</span>
          )}
        </div>
      </div>

      {subagent.description && (
        <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', marginTop: 6 }}>
          {subagent.description}
        </div>
      )}

      {subagent.innerEvents.length > 0 && (
        <div
          style={{
            marginTop: 8,
            fontSize: '11px',
            color: 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <Layers size={12} />
          <span>{subagent.innerEvents.length} inner execution events recorded</span>
        </div>
      )}

      {subagent.outputPreview && (
        <pre className="tool-code-preview" style={{ marginTop: 8, maxHeight: 180 }}>
          <code>{subagent.outputPreview}</code>
        </pre>
      )}
    </div>
  );
}
