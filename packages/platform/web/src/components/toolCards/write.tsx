import { FilePlus } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface WriteCardProps {
  readonly toolCall: ToolCallItem;
}

export function WriteCard({ toolCall }: WriteCardProps) {
  const filePath = typeof toolCall.input.path === 'string' ? toolCall.input.path : '';
  const content = typeof toolCall.input.content === 'string' ? toolCall.input.content : '';
  const linesCount = content ? content.split('\n').length : 0;
  const byteCount = content ? new Blob([content]).size : 0;

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <FilePlus size={14} className="text-secondary" />
          <span>write</span>
          <code style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{filePath || '...'}</code>
        </div>
        <div className="tool-card-header-right">
          {linesCount > 0 && (
            <span className="pill-badge pill-neutral">{linesCount} lines ({byteCount} B)</span>
          )}
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">writing</span>
          ) : isError ? (
            <span className="pill-badge pill-error">error</span>
          ) : (
            <span className="pill-badge pill-done">written</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {content ? (
          <pre className="tool-code-preview">
            <code>{content}</code>
          </pre>
        ) : (
          toolCall.output && (
            <pre className="tool-code-preview">
              <code>{toolCall.output}</code>
            </pre>
          )
        )}
      </div>
    </div>
  );
}
