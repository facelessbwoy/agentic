import { ExternalLink, Globe } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface WebSearchCardProps {
  readonly toolCall: ToolCallItem;
}

function parseMarkdownLinks(text: string): Array<{ title: string; url: string }> {
  const links: Array<{ title: string; url: string }> = [];
  const re = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    links.push({ title: match[1]!, url: match[2]! });
  }
  return links;
}

export function WebSearchCard({ toolCall }: WebSearchCardProps) {
  const query =
    typeof toolCall.input.query === 'string'
      ? toolCall.input.query
      : typeof toolCall.input.q === 'string'
        ? toolCall.input.q
        : '';

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;
  const links = toolCall.output ? parseMarkdownLinks(toolCall.output) : [];

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <Globe size={14} className="text-secondary" />
          <span>web_search</span>
          <code style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>"{query || '...'}"</code>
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
            <span className="pill-badge pill-done">results</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {toolCall.output && (
          <div style={{ fontSize: '13px', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
            {toolCall.output}
          </div>
        )}

        {links.length > 0 && (
          <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
            <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
              SOURCES
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {links.map((link, idx) => (
                <a
                  key={idx}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="pill-badge pill-neutral"
                  style={{ textDecoration: 'none' }}
                >
                  <span>{link.title}</span>
                  <ExternalLink size={10} />
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
