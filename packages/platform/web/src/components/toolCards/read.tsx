import { FileText } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface ReadCardProps {
  readonly toolCall: ToolCallItem;
}

export function ReadCard({ toolCall }: ReadCardProps) {
  const filePath = typeof toolCall.input.path === 'string' ? toolCall.input.path : '';
  const offset = typeof toolCall.input.offset === 'number' ? toolCall.input.offset : undefined;
  const limit = typeof toolCall.input.limit === 'number' ? toolCall.input.limit : undefined;

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;
  const isSpilled = Boolean(toolCall.spilled);

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <FileText size={14} className="text-secondary" />
          <span>read</span>
          <code style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{filePath || '...'}</code>
        </div>
        <div className="tool-card-header-right">
          {offset !== undefined && limit !== undefined && (
            <span className="pill-badge pill-neutral">L{offset}–L{offset + limit}</span>
          )}
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isSpilled ? (
            <span className="pill-badge pill-spill">spilled</span>
          ) : isRunning ? (
            <span className="pill-badge pill-running">reading</span>
          ) : isError ? (
            <span className="pill-badge pill-error">error</span>
          ) : (
            <span className="pill-badge pill-done">read</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {toolCall.spilledPath && (
          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: 4 }}>
            Output spilled to: <code>{toolCall.spilledPath}</code>
          </div>
        )}

        {toolCall.output ? (
          <pre className="tool-code-preview">
            <code>{toolCall.output}</code>
          </pre>
        ) : (
          !isRunning && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Empty or read-only result.</div>
        )}
      </div>
    </div>
  );
}
