import { Globe, ArrowUpRight } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface WebFetchCardProps {
  readonly toolCall: ToolCallItem;
}

export function WebFetchCard({ toolCall }: WebFetchCardProps) {
  const url =
    typeof toolCall.input.url === 'string'
      ? toolCall.input.url
      : typeof toolCall.input.targetUrl === 'string'
        ? toolCall.input.targetUrl
        : '';

  const selector =
    typeof toolCall.input.selector === 'string'
      ? toolCall.input.selector
      : undefined;

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <Globe size={14} className="text-secondary" />
          <span>webFetch</span>
        </div>
        <div className="tool-card-header-right">
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">fetching</span>
          ) : isError ? (
            <span className="pill-badge pill-error">failed</span>
          ) : (
            <span className="pill-badge pill-done">fetched</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {url ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, wordBreak: 'break-all' }}>
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                color: 'var(--accent)',
                textDecoration: 'none',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: '12.5px',
                fontFamily: 'var(--font-mono)',
              }}
            >
              <span>{url}</span>
              <ArrowUpRight size={12} />
            </a>
          </div>
        ) : (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>No URL specified</div>
        )}

        {selector && (
          <div style={{ marginTop: 4, fontSize: '11.5px', color: 'var(--text-secondary)' }}>
            CSS Selector: <code style={{ color: 'var(--accent)' }}>{selector}</code>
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
