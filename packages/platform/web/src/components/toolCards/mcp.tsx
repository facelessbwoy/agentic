import { Cpu, Server } from 'lucide-react';
import type { ToolCallItem } from '../../types/agent.ts';

export interface McpCardProps {
  readonly toolCall: ToolCallItem;
}

export function McpCard({ toolCall }: McpCardProps) {
  // Tool call name might look like "mcp__github__create_issue" or toolCall.input.server
  const parts = toolCall.name.split('__');
  const server =
    typeof toolCall.input.server === 'string'
      ? toolCall.input.server
      : parts.length > 2
        ? parts[1]
        : 'mcp-server';

  const mcpTool =
    typeof toolCall.input.tool === 'string'
      ? toolCall.input.tool
      : parts.length > 2
        ? parts.slice(2).join('__')
        : toolCall.name;

  const isRunning = toolCall.status === 'running';
  const isError = toolCall.status === 'error' || toolCall.isError;

  return (
    <div className="tool-card">
      <div className="tool-card-header">
        <div className="tool-card-header-left">
          <Cpu size={14} className="text-secondary" />
          <span>mcp: {mcpTool}</span>
        </div>
        <div className="tool-card-header-right">
          <span className="pill-badge pill-neutral" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Server size={10} />
            {server}
          </span>
          {toolCall.durationMs !== undefined && (
            <span className="pill-badge pill-neutral">{toolCall.durationMs}ms</span>
          )}
          {isRunning ? (
            <span className="pill-badge pill-running">calling</span>
          ) : isError ? (
            <span className="pill-badge pill-error">error</span>
          ) : (
            <span className="pill-badge pill-done">success</span>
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
