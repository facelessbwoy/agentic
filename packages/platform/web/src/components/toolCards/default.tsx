import { Wrench } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface DefaultToolCardProps {
  readonly toolCall: ToolCallItem;
}

export function DefaultToolCard({ toolCall }: DefaultToolCardProps) {
  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <Wrench size={14} className="text-secondary" />
          <span>{toolCall.name}</span>
        </div>
        <div className="tool-card-header-right">
          {toolCall.spilled && (
            <span className="pill-badge pill-spilled">spilled to disk</span>
          )}
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">executing</span>
          ) : isError ? (
            <span className="pill-badge pill-error">failed</span>
          ) : (
            <span className="pill-badge pill-done">done</span>
          )}
        </div>
      </div>

      <div className="tool-card-body">
        {toolCall.input && Object.keys(toolCall.input).length > 0 && (
          <pre className="tool-code-preview" style={{ maxHeight: 180 }}>
            <code>{JSON.stringify(toolCall.input, null, 2)}</code>
          </pre>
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
