/**
 * Core contracts for the Phase 9B Agent Gateway, Multi-Channel Adapters,
 * DM Pairing Security Store, and App & Plugin Connectors.
 */

export type ChannelId = 'whatsapp' | 'telegram' | 'discord' | 'webhook' | (string & {});

export type ChannelConnectionState =
  | 'disconnected'
  | 'pairing'
  | 'connecting'
  | 'connected'
  | 'error';

export type DmPolicy = 'pairing' | 'allowlist' | 'open';
export type GroupPolicy = 'allowlist' | 'open' | 'disabled';
export type GroupActivation = 'mention' | 'always';
export type StatusReactionMode = 'off' | 'ack' | 'status';

export interface InboundAttachment {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Buffer;
  readonly kind?: 'image' | 'video' | 'audio' | 'document' | 'sticker';
  readonly viewOnce?: boolean;
  readonly ephemeral?: boolean;
  readonly ptt?: boolean;
  readonly ptv?: boolean;
  readonly animated?: boolean;
  readonly fromQuoted?: boolean;
}

export interface InboundReplyContext {
  readonly stanzaId?: string;
  readonly participant?: string;
  readonly participantName?: string;
  readonly remoteJid?: string;
  readonly text?: string;
  readonly mediaSummary?: string;
}

export interface InboundForwardContext {
  readonly isForwarded: boolean;
  readonly forwardingScore?: number;
  readonly isFrequentlyForwarded?: boolean;
  readonly newsletterName?: string;
  readonly newsletterJid?: string;
}

export interface InboundForwardTarget {
  readonly chatId: string;
  readonly label: string;
  readonly isGroup: boolean;
}

export interface InboundForwardAccess {
  readonly allowedTargets: readonly InboundForwardTarget[];
  forwardMessage(params: {
    readonly targetChatId: string;
    readonly sourceMessageId?: string;
    readonly force?: boolean;
  }): Promise<{ readonly ok: boolean; readonly forwardedMessageId?: string; readonly error?: string }>;
}

export interface InboundParticipantInfo {
  readonly jid: string;
  readonly senderId: string;
  readonly name?: string;
}

export interface InboundPollSummary {
  readonly question: string;
  readonly totalVotes: number;
  readonly options: ReadonlyArray<{
    readonly name: string;
    readonly votes: number;
    readonly voters: readonly string[];
  }>;
}

export interface InboundSharedGroupInfo {
  readonly chatId: string;
  readonly name: string;
}

export interface InboundHistoryMessage {
  readonly id?: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly fromMe: boolean;
  /** True when explicitly sent by the automated bot; false/undefined for manual phone-owner messages. */
  readonly sentByBot?: boolean;
  /** False when captured from an unmentioned group message; true/undefined otherwise. */
  readonly wasMentioned?: boolean;
  readonly text: string;
  readonly timestamp: number;
}

export interface InboundGroupTranscriptQuery {
  readonly chatId: string;
  readonly date?: string;
  readonly from?: string;
  readonly to?: string;
  readonly query?: string;
  readonly sender?: string;
  readonly limit?: number;
}

export interface InboundGroupTranscriptStats {
  readonly messageCount: number;
  readonly todayCount: number;
  readonly earliestTimestamp?: number;
  readonly latestTimestamp?: number;
}

export interface InboundGroupTranscriptResult {
  readonly messages: readonly InboundHistoryMessage[];
  readonly totalMatched: number;
  readonly truncated: boolean;
  readonly earliestTimestamp?: number;
  readonly latestTimestamp?: number;
  readonly effectiveRangeLabel: string;
}

export interface InboundGroupTranscriptAccess {
  readonly allowedGroups: readonly InboundSharedGroupInfo[];
  getGroupStats(chatId: string): Promise<InboundGroupTranscriptStats>;
  readTranscript(query: InboundGroupTranscriptQuery): Promise<InboundGroupTranscriptResult>;
}

export interface InboundEnvelope {
  readonly channelId: ChannelId;
  readonly chatId: string;
  /** Canonical chat/peer identifier for session & memory isolation (e.g. unifying WhatsApp LID & PN DMs). */
  readonly canonicalChatId?: string;
  readonly senderId: string;
  /** Alternative sender identifiers (e.g. WhatsApp LID & phone JID forms) for allowlist/pairing matching. */
  readonly senderAliases?: readonly string[];
  readonly senderName?: string;
  readonly agentName?: string;
  /** Linked bot phone digits (e.g. "256760997092") for unambiguous mention/identity context. */
  readonly botPhoneDigits?: string;
  /** Linked bot LID digits (e.g. "180737374449833") for unambiguous mention/identity context. */
  readonly botLidDigits?: string;
  readonly messageId?: string;
  readonly isGroup?: boolean;
  readonly groupName?: string;
  readonly groupParticipants?: readonly InboundParticipantInfo[];
  /** Total member count of the group including the bot itself (when known from group metadata). */
  readonly totalParticipantCount?: number;
  readonly sharedGroups?: readonly InboundSharedGroupInfo[];
  /** Per-turn permission-scoped read-only access to WhatsApp group chat transcripts. */
  readonly groupTranscriptAccess?: InboundGroupTranscriptAccess;
  readonly activePolls?: readonly InboundPollSummary[];
  /** Full prior synced WhatsApp chat history for initial turn seeding. */
  readonly syncedHistory?: readonly InboundHistoryMessage[];
  /** Unseen WhatsApp messages captured since the last checkpointed turn. */
  readonly undeliveredHistory?: readonly InboundHistoryMessage[];
  readonly onHistoryDelivered?: (messageIds: readonly string[]) => Promise<void> | void;
  readonly wasMentioned?: boolean;
  readonly fromMe?: boolean;
  /** True when the message originates from the linked account owner's private self-chat. */
  readonly isSelfChat?: boolean;
  readonly text: string;
  readonly replyContext?: InboundReplyContext;
  readonly forwardContext?: InboundForwardContext;
  /** Per-turn permission-scoped WhatsApp native message forwarding hook. */
  readonly forwardAccess?: InboundForwardAccess;
  readonly attachments?: readonly InboundAttachment[];
  readonly correlationId?: string;
  readonly debounceWaitedMs?: number;
  readonly timestamp?: number;
  readonly reply?: (message: OutboundMessage) => Promise<void>;
  /** Optional per-message model override pinned by the channel (e.g. WhatsApp settings). */
  readonly modelTarget?: string;
  /** When true, skip fallback model selection and transient retries so raw provider errors surface directly. */
  readonly disableFallback?: boolean;
  readonly raw?: unknown;
}

export interface OutboundAttachment {
  readonly filename: string;
  readonly path: string;
  readonly mimeType: string;
  readonly data: Buffer;
  readonly isImage: boolean;
  readonly isAudio?: boolean;
  readonly isVideo?: boolean;
  readonly isSticker?: boolean;
  readonly ptt?: boolean;
  readonly caption?: string;
}

export interface OutboundMessage {
  readonly channelId: ChannelId;
  readonly chatId: string;
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly attachments?: readonly OutboundAttachment[];
}

export interface ChannelStatusSnapshot {
  readonly channelId: ChannelId;
  readonly name: string;
  readonly status: ChannelConnectionState;
  readonly detail?: string;
  readonly pairingCode?: string;
  readonly qrDataUrl?: string;
  readonly phoneNumber?: string;
  readonly botUsername?: string;
  readonly webhookPath?: string;
  readonly connectedAt?: number;
  readonly lastError?: string;
  readonly dmPolicy: DmPolicy;
  readonly configured: boolean;
  readonly maskedConfig?: Readonly<Record<string, string>>;
  readonly statusReactions?: StatusReactionMode;
  readonly progressDrafts?: boolean;
  readonly modelTarget?: string;
}

export interface TurnFeedbackHandle {
  onThinking?(): void;
  onToolStart?(toolName: string, input?: Readonly<Record<string, unknown>>): void;
  onStage?(label: string): void;
  /** Optional final-reply delivery hook (e.g. edits an active progress draft in place). Return true if delivered. */
  onFinalReply?(message: OutboundMessage): Promise<boolean>;
  /** Marks final reply delivery as confirmed so an un-edited orphan draft may be cleaned up safely. */
  onFinalReplyConfirmed?(): void;
  onComplete?(outcome: 'ok' | 'error' | 'promoted' | 'cancelled'): Promise<void> | void;
}

export interface GatewayInboundSink {
  handleInbound(envelope: InboundEnvelope): Promise<void>;
}

export interface ChannelAdapter {
  readonly id: ChannelId;
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(message: OutboundMessage): Promise<void>;
  getStatus(): ChannelStatusSnapshot;
  beginTurnFeedback?(envelope: InboundEnvelope): TurnFeedbackHandle | undefined;
}

export interface PairingRequest {
  readonly id: string;
  readonly channelId: ChannelId;
  readonly senderId: string;
  readonly chatId: string;
  readonly senderName?: string;
  readonly code: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
}

export interface AllowedGroupEntry {
  readonly chatId: string;
  readonly name?: string;
  readonly addedAt: number;
  readonly activation?: GroupActivation;
}

export interface ObservedGroupEntry {
  readonly chatId: string;
  readonly name?: string;
  readonly lastSenderId?: string;
  readonly lastSenderName?: string;
  readonly lastSeenAt: number;
}

export interface ChannelPairingSummary {
  readonly channelId: ChannelId;
  readonly dmPolicy: DmPolicy;
  readonly allowFrom: readonly string[];
  readonly pendingCount: number;
  readonly groupPolicy: GroupPolicy;
  readonly groupActivation: GroupActivation;
  readonly groupAllowFrom: readonly string[];
  readonly allowedGroups: readonly AllowedGroupEntry[];
  readonly observedGroups: readonly ObservedGroupEntry[];
}

export type AppConnectorType = 'openapi' | 'github' | 'notion' | 'mcp';

export interface AppConnectorSummary {
  readonly id: string;
  readonly type: AppConnectorType;
  readonly name: string;
  readonly description: string;
  readonly connected: boolean;
  readonly tools: readonly string[];
  readonly maskedConfig?: Readonly<Record<string, string>>;
  readonly connectedAt?: number;
  readonly lastError?: string;
}

export interface ConnectConnectorInput {
  readonly id?: string;
  readonly type: AppConnectorType;
  readonly name?: string;
  readonly token?: string;
  readonly url?: string;
  readonly headerName?: string;
  readonly headerPrefix?: string;
  readonly allowPrivateUrls?: boolean;
}

export interface GatewayStatusResponse {
  readonly object: 'gateway.status';
  readonly channels: readonly ChannelStatusSnapshot[];
  readonly activeQueues: number;
  readonly activeBackgroundTasksCount?: number;
  readonly pendingPairingCount: number;
  readonly connectedConnectorsCount: number;
}

export interface GatewayPairingSnapshot {
  readonly object: 'gateway.pairing';
  readonly policies: readonly ChannelPairingSummary[];
  readonly pending: readonly PairingRequest[];
}
