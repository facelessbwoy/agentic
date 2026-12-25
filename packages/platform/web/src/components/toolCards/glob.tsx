import { FolderSearch } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface GlobCardProps {
  readonly toolCall: ToolCallItem;
}

export function GlobCard({ toolCall }: GlobCardProps) {
  const pattern = typeof toolCall.input.pattern === 'string' ? toolCall.input.pattern : '';
  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  const matches = toolCall.output ? toolCall.output.trim().split('\n').filter(Boolean) : [];

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <FolderSearch size={14} className="text-secondary" />
          <span>glob</span>
          <code style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{pattern || '...'}</code>
        </div>
        <div className="tool-card-header-right">
          {matches.length > 0 && (
            <span className="pill-badge pill-neutral">{matches.length} matches</span>
          )}
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">scanning</span>
          ) : isError ? (
            <span className="pill-badge pill-error">error</span>
          ) : (
            <span className="pill-badge pill-done">found</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {matches.length > 0 ? (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: '12px', fontFamily: 'var(--font-mono)' }}>
            {matches.map((file, idx) => (
              <li key={idx} style={{ margin: '2px 0' }}>{file}</li>
            ))}
          </ul>
        ) : (
          toolCall.output ? (
            <pre className="tool-code-preview"><code>{toolCall.output}</code></pre>
          ) : (
            !isRunning && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>No matching files found.</div>
          )
        )}
      </div>
    </div>
  );
}
