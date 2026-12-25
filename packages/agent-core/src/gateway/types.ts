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

export interface InboundAttachment {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Buffer;
}

export interface InboundEnvelope {
  readonly channelId: ChannelId;
  readonly chatId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly messageId?: string;
  readonly isGroup?: boolean;
  readonly fromMe?: boolean;
  /** True when the message originates from the linked account owner's private self-chat. */
  readonly isSelfChat?: boolean;
  readonly text: string;
  readonly attachments?: readonly InboundAttachment[];
  readonly timestamp?: number;
  readonly reply?: (message: OutboundMessage) => Promise<void>;
  readonly raw?: unknown;
}

export interface OutboundAttachment {
  readonly filename: string;
  readonly path: string;
  readonly mimeType: string;
  readonly data: Buffer;
  readonly isImage: boolean;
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

export interface ChannelPairingSummary {
  readonly channelId: ChannelId;
  readonly dmPolicy: DmPolicy;
  readonly allowFrom: readonly string[];
  readonly pendingCount: number;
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
  readonly pendingPairingCount: number;
  readonly connectedConnectorsCount: number;
}

export interface GatewayPairingSnapshot {
  readonly object: 'gateway.pairing';
  readonly policies: readonly ChannelPairingSummary[];
  readonly pending: readonly PairingRequest[];
}
