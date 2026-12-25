import { Search } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface GrepCardProps {
  readonly toolCall: ToolCallItem;
}

export function GrepCard({ toolCall }: GrepCardProps) {
  const pattern = typeof toolCall.input.pattern === 'string' ? toolCall.input.pattern : '';
  const searchPath = typeof toolCall.input.path === 'string' ? toolCall.input.path : '';
  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <Search size={14} className="text-secondary" />
          <span>grep</span>
          <code style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>/{pattern || '...'}/</code>
          {searchPath && <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>in {searchPath}</span>}
        </div>
        <div className="tool-card-header-right">
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">searching</span>
          ) : isError ? (
            <span className="pill-badge pill-error">error</span>
          ) : (
            <span className="pill-badge pill-done">matched</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {toolCall.output ? (
          <pre className="tool-code-preview">
            <code>{toolCall.output}</code>
          </pre>
        ) : (
          !isRunning && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>No matches found.</div>
        )}
      </div>
    </div>
  );
}
