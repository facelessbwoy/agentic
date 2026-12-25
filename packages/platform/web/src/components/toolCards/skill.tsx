import { Sparkles, BookOpen } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface SkillCardProps {
  readonly toolCall: ToolCallItem;
}

export function SkillCard({ toolCall }: SkillCardProps) {
  const skillName =
    typeof toolCall.input.name === 'string'
      ? toolCall.input.name
      : typeof toolCall.input.skill === 'string'
        ? toolCall.input.skill
        : typeof toolCall.input.skillName === 'string'
          ? toolCall.input.skillName
          : 'skill';

  const args = toolCall.input.args || toolCall.input.parameters || toolCall.input.input;
  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <Sparkles size={14} className="text-secondary" />
          <span>skill: {skillName}</span>
        </div>
        <div className="tool-card-header-right">
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">invoking</span>
          ) : isError ? (
            <span className="pill-badge pill-error">failed</span>
          ) : (
            <span className="pill-badge pill-done">loaded</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <BookOpen size={13} style={{ color: 'var(--text-muted)' }} />
          <span style={{ fontSize: '12.5px', color: 'var(--text-primary)' }}>
            Activating domain skill instructions
          </span>
        </div>

        {args !== undefined && (
          <pre className="tool-code-preview" style={{ maxHeight: 160 }}>
            <code>{typeof args === 'string' ? args : JSON.stringify(args, null, 2)}</code>
          </pre>
        )}

        {toolCall.output && (
          <pre className="tool-code-preview" style={{ maxHeight: 200 }}>
            <code>{toolCall.output}</code>
          </pre>
        )}
      </div>
    </div>
  );
}
