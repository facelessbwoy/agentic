export type ReasoningEffort = 'auto' | 'none' | 'low' | 'medium' | 'high';

export interface Model {
  id: string;
  name: string;
  provider: string;
  contextWindow?: number;
  reasoning: boolean;
}

export interface Subagent {
  id: string;
  type: string;
  description: string;
  model: string;
  status: string;
  steps: number;
  turns?: number;
  preview?: string;
}

export interface ToolBlock {
  kind: 'tool';
  id: string;
  name: string;
  /** Position in the streamed `tool_calls` array, used to route argument fragments. */
  index?: number;
  args: string;
  input?: Record<string, unknown>;
  status: 'running' | 'done' | 'error' | 'stopped';
  output?: string;
  truncated?: boolean;
  spilledPath?: string;
  durationMs?: number;
  subagents: Subagent[];
}

export type Block =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'notice'; text: string }
  | ToolBlock;

export type RunStatus = 'streaming' | 'done' | 'stopped' | 'error' | 'max_turns';

export interface UserMessage {
  id: string;
  role: 'user';
  text: string;
}

export interface AssistantMessage {
  id: string;
  role: 'assistant';
  model: string;
  blocks: Block[];
  status: RunStatus;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export type Message = UserMessage | AssistantMessage;

export interface Usage {
  prompt: number;
  completion: number;
  total: number;
}

export interface Session {
  id: string;
  title: string;
  updatedAt: number;
  messages: Message[];
  usage: Usage;
  turns: number;
}

export interface Settings {
  apiKey: string;
  instructions: string;
  maxTurns: number;
  fallbackModel: string;
  model: string;
  effort: ReasoningEffort;
}

export interface Skill {
  id: string;
  trigger: string;
  name: string;
  description: string;
  source?: string;
}

export interface Plugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  skillsCount: number;
  agentsCount: number;
  mcpServers?: { name: string; transport: string; url?: string }[];
}

export interface Health {
  version: string;
  uptimeMs: number;
  providers: string[];
  modelsCount: number;
}

export interface Checkpoint {
  turnCount: number;
  messageCount: number;
}
