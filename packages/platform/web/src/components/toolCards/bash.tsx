import { Terminal } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface BashCardProps {
  readonly toolCall: ToolCallItem;
}

export function BashCard({ toolCall }: BashCardProps) {
  const command =
    typeof toolCall.input.command === 'string'
      ? toolCall.input.command
      : typeof toolCall.input.cmd === 'string'
        ? toolCall.input.cmd
        : toolCall.rawArguments || '';

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <Terminal size={14} className="text-secondary" />
          <span>bash</span>
        </div>
        <div className="tool-card-header-right">
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">executing</span>
          ) : isError ? (
            <span className="pill-badge pill-error">failed</span>
          ) : (
            <span className="pill-badge pill-done">exit 0</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>$</span>
          <code style={{ fontSize: '12.5px', color: 'var(--accent)' }}>{command || '...'}</code>
        </div>

        {toolCall.output && (
          <pre className="tool-code-preview">
            <code>{toolCall.output}</code>
          </pre>
        )}
      </div>
    </div>
  );
}
