export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'auto';

export interface ModelItem {
  readonly id: string;
  readonly displayName: string;
  readonly provider: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly capabilities: {
    readonly streaming: boolean;
    readonly tools: boolean;
    readonly vision: boolean;
    readonly reasoning: boolean;
  };
}

export type ToolStatus = 'running' | 'done' | 'error' | 'spilled';

export interface ToolCallItem {
  readonly id: string;
  readonly name: string;
  input: Record<string, unknown>;
  rawArguments: string;
  status: ToolStatus;
  output?: string;
  durationMs?: number;
  spilled?: boolean;
  spilledPath?: string;
  isError?: boolean;
}

export type SubagentStatus = 'running' | 'completed' | 'aborted' | 'error' | 'max_turns';

export interface SubagentItem {
  readonly subagentId: string;
  readonly parentToolCallId: string;
  readonly agentType: string;
  readonly description: string;
  readonly modelTarget: string;
  status: SubagentStatus;
  turnsUsed?: number;
  outputPreview?: string;
  innerEvents: Array<{ readonly id: string; readonly type: string; readonly timestamp: number }>;
}

export interface CompactionItem {
  readonly id: string;
  readonly tier: 'micro' | 'auto';
  readonly tokensSaved: number;
  readonly status: string;
  readonly summaryText?: string;
}

export interface RecoveryItem {
  readonly id: string;
  readonly kind: 'max_tokens' | 'reactive_compact' | 'model_fallback';
  readonly attempt: number;
  readonly detail?: string;
}

export interface TurnItem {
  readonly turnNumber: number;
  model: string;
  thinking: string;
  thinkingOpen?: boolean;
  toolCalls: ToolCallItem[];
  subagents: SubagentItem[];
  compactions: CompactionItem[];
  recoveries: RecoveryItem[];
  checkpointSaved?: boolean;
}

export interface MessageItem {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  content: string;
  turns?: TurnItem[];
  timestamp: number;
  status?: 'pending' | 'streaming' | 'complete' | 'error';
  errorMessage?: string;
}

export interface SessionItem {
  readonly id: string;
  title: string;
  lastActive: number;
  turnCount: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  model: string;
  reasoningEffort: ReasoningEffort;
  messages: MessageItem[];
}

export interface SkillItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly trigger?: string;
  readonly tags?: readonly string[];
}

export interface PluginItem {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly skillsCount: number;
  readonly agentsCount: number;
  readonly mcpServers?: readonly {
    readonly name: string;
    readonly transport: string;
    readonly url?: string;
    readonly disabled?: boolean;
  }[];
}
