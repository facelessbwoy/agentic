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
  progressLabel?: string;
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

export type UserLocationSource = 'user_stated' | 'manual_setting' | 'ip_lookup' | 'none';

export interface UserLocationResponse {
  location: {
    city: string;
    region: string;
    country: string;
    countryCode: string;
    timezone: string;
    currency: string;
    source: UserLocationSource;
    hasExactLocation: boolean;
  };
  effectiveTimezone: string;
  ipLookupOptOut: boolean;
  privacyNotice: string;
}

export interface UserLocationUpdateInput {
  city?: string;
  region?: string;
  country?: string;
  countryCode?: string;
  timezone?: string;
  currency?: string;
  ipLookupOptOut?: boolean;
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

export type ChannelId = 'whatsapp' | 'telegram' | 'discord' | 'webhook' | (string & {});
export type ChannelConnectionState = 'disconnected' | 'pairing' | 'connecting' | 'connected' | 'error';
export type DmPolicy = 'pairing' | 'allowlist' | 'open';
export type GroupPolicy = 'allowlist' | 'open' | 'disabled';
export type GroupActivation = 'mention' | 'always';
export type StatusReactionMode = 'off' | 'ack' | 'status';

export interface ChannelStatusSnapshot {
  channelId: ChannelId;
  name: string;
  status: ChannelConnectionState;
  detail?: string;
  pairingCode?: string;
  qrDataUrl?: string;
  phoneNumber?: string;
  botUsername?: string;
  webhookPath?: string;
  connectedAt?: number;
  lastError?: string;
  dmPolicy: DmPolicy;
  configured: boolean;
  maskedConfig?: Record<string, string>;
  statusReactions?: StatusReactionMode;
  progressDrafts?: boolean;
  modelTarget?: string;
}

export interface PairingRequest {
  id: string;
  channelId: ChannelId;
  senderId: string;
  chatId: string;
  senderName?: string;
  code: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface AllowedGroupEntry {
  chatId: string;
  name?: string;
  addedAt: number;
  activation?: GroupActivation;
}

export interface ObservedGroupEntry {
  chatId: string;
  name?: string;
  lastSenderId?: string;
  lastSenderName?: string;
  lastSeenAt: number;
}

export interface ChannelPairingSummary {
  channelId: ChannelId;
  dmPolicy: DmPolicy;
  allowFrom: string[];
  pendingCount: number;
  groupPolicy: GroupPolicy;
  groupActivation: GroupActivation;
  groupAllowFrom: string[];
  allowedGroups: AllowedGroupEntry[];
  observedGroups: ObservedGroupEntry[];
}

export interface GatewayErrorRecord {
  ts: string;
  corrId: string;
  channelId?: string;
  event: string;
  message: string;
}

export interface GatewayTimingSummary {
  count: number;
  avgMs: number;
  lastMs: number;
  maxMs: number;
}

export interface GatewayHealthSnapshot {
  healthy: boolean;
  lastError?: GatewayErrorRecord;
  recentErrorCount: number;
  totalTurns: number;
  failedTurns: number;
  timedOutTurns: number;
  lastTurnAt?: string;
  timings: {
    debounce?: GatewayTimingSummary;
    setup?: GatewayTimingSummary;
    ttft?: GatewayTimingSummary;
    tools?: GatewayTimingSummary;
    send?: GatewayTimingSummary;
    total?: GatewayTimingSummary;
  };
}

export interface GatewayStatusResponse {
  object: 'gateway.status';
  channels: ChannelStatusSnapshot[];
  activeQueues: number;
  activeBackgroundTasksCount?: number;
  pendingPairingCount: number;
  connectedConnectorsCount: number;
  health?: GatewayHealthSnapshot;
  recentErrors?: GatewayErrorRecord[];
}

export type BackgroundTaskStatus =
  | 'queued'
  | 'running'
  | 'paused_limit'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'canceled'
  | 'interrupted';

export interface BackgroundTaskOrigin {
  sessionId: string;
  channelId: ChannelId;
  chatId: string;
  canonicalChatId: string;
  isGroup: boolean;
  groupName?: string;
  senderId: string;
  senderName?: string;
  isSelfChat?: boolean;
  agentName: string;
}

export interface BackgroundTaskBrief {
  goal: string;
  requirements: string;
  constraints?: string;
  acceptanceCriteria?: string;
  recentContext?: string;
}

export interface BackgroundTaskMilestone {
  id: string;
  stage: string;
  done: string;
  doingNow: string;
  next: string;
  percent?: number;
  ts: number;
}

export interface BackgroundTaskMailboxMessage {
  id: string;
  direction: 'core_to_worker' | 'worker_to_core';
  kind: 'directive' | 'progress' | 'question' | 'result' | 'system';
  text: string;
  ts: number;
  deliveredAt?: number;
  data?: Record<string, unknown>;
}

export interface BackgroundTaskRecord {
  taskId: string;
  runId: string;
  bgSessionId?: string;
  workingDir?: string;
  origin: BackgroundTaskOrigin;
  description: string;
  prompt: string;
  brief?: BackgroundTaskBrief;
  status: BackgroundTaskStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  deadlineAt: number;
  turnsUsed: number;
  maxTurns?: number;
  idleTimeoutMs?: number;
  toolTimeoutMs?: number;
  promotedFromForeground?: boolean;
  completedNonRepeatableActions?: string[];
  currentAction?: string;
  progressNote?: string;
  latestMilestone?: BackgroundTaskMilestone;
  milestones?: BackgroundTaskMilestone[];
  mailbox?: BackgroundTaskMailboxMessage[];
  pendingQuestion?: string;
  progressUpdatesSent: number;
  summary?: string;
  caveats?: string;
  error?: string;
  createdFiles?: string[];
  canContinue?: boolean;
  resumedCount?: number;
  nonIdempotentWarning?: string;
  announceStatus: 'pending' | 'steered' | 'direct' | 'queued' | 'failed' | 'skipped';
}

export interface BackgroundTaskStreamEvent {
  type: 'task_created' | 'task_updated' | 'task_deleted';
  taskId: string;
  task?: BackgroundTaskRecord;
  ts: number;
}

export interface GatewayPairingSnapshot {
  object: 'gateway.pairing';
  policies: ChannelPairingSummary[];
  pending: PairingRequest[];
}

export type AppConnectorType = 'openapi' | 'github' | 'notion' | 'mcp';

export interface AppConnectorSummary {
  id: string;
  type: AppConnectorType;
  name: string;
  description: string;
  connected: boolean;
  tools: string[];
  maskedConfig?: Record<string, string>;
  connectedAt?: number;
  lastError?: string;
}

export interface ConnectConnectorInput {
  id?: string;
  type: AppConnectorType;
  name?: string;
  token?: string;
  url?: string;
  headerName?: string;
  headerPrefix?: string;
}

