import type { ToolCallItem, SubagentItem } from '../../types/agent.ts';
import { BashCard } from './bash.tsx';
import { ReadCard } from './read.tsx';
import { WriteCard } from './write.tsx';
import { EditCard } from './edit.tsx';
import { GlobCard } from './glob.tsx';
import { GrepCard } from './grep.tsx';
import { WebSearchCard } from './webSearch.tsx';
import { WebFetchCard } from './webFetch.tsx';
import { SkillCard } from './skill.tsx';
import { McpCard } from './mcp.tsx';
import { SpawnAgentCard } from './spawnAgent.tsx';
import { DefaultToolCard } from './default.tsx';

export interface ToolCardDispatcherProps {
  readonly toolCall: ToolCallItem;
  readonly subagents?: readonly SubagentItem[];
}

export function ToolCard({ toolCall, subagents }: ToolCardDispatcherProps) {
  const name = toolCall.name.toLowerCase();

  if (name === 'bash' || name === 'terminal' || name === 'sh' || name === 'run_command') {
    return <BashCard toolCall={toolCall} />;
  }

  if (name === 'read' || name === 'readfile' || name === 'view_file' || name === 'read_file') {
    return <ReadCard toolCall={toolCall} />;
  }

  if (name === 'write' || name === 'writefile' || name === 'write_to_file' || name === 'write_file') {
    return <WriteCard toolCall={toolCall} />;
  }

  if (
    name === 'edit' ||
    name === 'editfile' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content' ||
    name === 'edit_file'
  ) {
    return <EditCard toolCall={toolCall} />;
  }

  if (name === 'glob' || name === 'list_dir' || name === 'listfiles' || name === 'find_files') {
    return <GlobCard toolCall={toolCall} />;
  }

  if (name === 'grep' || name === 'grepsearch' || name === 'search_code' || name === 'ripgrep') {
    return <GrepCard toolCall={toolCall} />;
  }

  if (
    name === 'websearch' ||
    name === 'search_web' ||
    name === 'brave_search' ||
    name === 'google_search' ||
    name === 'search'
  ) {
    return <WebSearchCard toolCall={toolCall} />;
  }

  if (name === 'webfetch' || name === 'fetchurl' || name === 'readurl' || name === 'fetch_url') {
    return <WebFetchCard toolCall={toolCall} />;
  }

  if (name === 'skill' || name === 'invokeskill' || name === 'executeskill') {
    return <SkillCard toolCall={toolCall} />;
  }

  if (name.startsWith('mcp__') || name === 'mcp' || name === 'call_mcp') {
    return <McpCard toolCall={toolCall} />;
  }

  if (
    name === 'spawnagent' ||
    name === 'subagent' ||
    name === 'agent' ||
    name === 'dispatch_subagent' ||
    name === 'run_subagent'
  ) {
    return <SpawnAgentCard toolCall={toolCall} subagents={subagents} />;
  }

  return <DefaultToolCard toolCall={toolCall} />;
}

export {
  BashCard,
  ReadCard,
  WriteCard,
  EditCard,
  GlobCard,
  GrepCard,
  WebSearchCard,
  WebFetchCard,
  SkillCard,
  McpCard,
  SpawnAgentCard,
  DefaultToolCard,
};
