export type ReasoningEffort = 'auto' | 'none' | 'low' | 'medium' | 'high';

export interface Model {
  id: string;
  name: string;
  description?: string;
  provider: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning: boolean;
  vision?: boolean;
  tools?: boolean;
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

export interface ToolMediaSummary {
  imageCount: number;
  documentCount: number;
  pageCount?: number;
  renderedPages?: number;
  pathway?: string;
  isScanned?: boolean;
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
  media?: ToolMediaSummary;
  subagents: Subagent[];
}

export type Block =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'notice'; text: string }
  | ToolBlock;

export type RunStatus = 'streaming' | 'done' | 'stopped' | 'error' | 'max_turns';

export type UploadedFileCategory = 'image' | 'pdf' | 'text' | 'zip';

export interface UploadedFileRef {
  id: string;
  filename: string;
  originalName: string;
  path: string;
  mimeType: string;
  category: UploadedFileCategory;
  formatLabel: string;
  sizeBytes: number;
  uploadedAt: number;
  pageCount?: number;
  isScanned?: boolean;
  extractedDir?: string;
  extractedFiles?: string[];
  previewUrl?: string;
}

export interface UserMessage {
  id: string;
  role: 'user';
  text: string;
  attachments?: UploadedFileRef[];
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

export type MarketplaceSourceId = 'product' | 'claude' | 'openai';

export interface Skill {
  id: string;
  trigger: string;
  name: string;
  description: string;
  argumentHint?: string;
  source?: string;
  baseDir?: string;
}

export interface MarketplaceSkill {
  id: string;
  name: string;
  description: string;
  source: MarketplaceSourceId;
  argumentHint?: string;
  tags?: string[];
  version?: string;
  repository?: string;
  installed?: boolean;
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
