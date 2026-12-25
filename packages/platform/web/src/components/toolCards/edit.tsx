import { FileCode } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface EditCardProps {
  readonly toolCall: ToolCallItem;
}

export function EditCard({ toolCall }: EditCardProps) {
  const filePath = typeof toolCall.input.path === 'string' ? toolCall.input.path : '';
  const oldString = typeof toolCall.input.old_string === 'string' ? toolCall.input.old_string : '';
  const newString = typeof toolCall.input.new_string === 'string' ? toolCall.input.new_string : '';

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <FileCode size={14} className="text-secondary" />
          <span>edit</span>
          <code style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{filePath || '...'}</code>
        </div>
        <div className="tool-card-header-right">
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">editing</span>
          ) : isError ? (
            <span className="pill-badge pill-error">error</span>
          ) : (
            <span className="pill-badge pill-done">patched</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {oldString || newString ? (
          <div className="edit-diff-container">
            <div className="diff-pane">
              <div className="diff-pane-header">Original (Removed)</div>
              <pre className="diff-pane-content diff-pane-del">
                <code>{oldString || '(empty)'}</code>
              </pre>
            </div>
            <div className="diff-pane">
              <div className="diff-pane-header">Replacement (Added)</div>
              <pre className="diff-pane-content diff-pane-add">
                <code>{newString || '(empty)'}</code>
              </pre>
            </div>
          </div>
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
