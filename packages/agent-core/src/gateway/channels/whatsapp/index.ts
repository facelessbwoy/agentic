/**
 * OpenClaw-inspired WhatsApp Baileys Channel Adapter.
 *
 * Aligns directly with OpenClaw's WhatsApp session architecture:
 * - Uses `Browsers.ubuntu('Chrome')` (`CompanionWebClientType.CHROME`) so WhatsApp's
 *   `WASmaxMdCompanionHelloRPC` accepts `requestPairingCode` instead of returning `400 bad-request`
 * - Supports BOTH 8-char Phone Pairing Codes (`XXXX-XXXX`) and OpenClaw-style QR code
 *   scanning (`update.qr` -> `qrDataUrl` PNG data URL)
 * - Waits for Noise handshake readiness (`update.qr` / `open`) before `requestPairingCode`
 * - Serializes `creds.update` writes via `credsSaveQueue` and drains it before reopening
 *   sockets across `DisconnectReason.restartRequired` (515) post-pairing restarts
 * - Resets socket + error state cleanly if pairing fails (never stuck in `pairing`)
 * - Protects against self-chat / outbound echo infinite loops via `SentMessageLoopGuard`
 */

import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type AuthenticationState,
  type ConnectionState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import type { ExecutionEnvironment } from '../../../types/tools.js';
import { createCorrelationId, type GatewayLogger } from '../../logger.js';
import type { PairingStore } from '../../pairing.js';
import type {
  ChannelAdapter,
  ChannelConnectionState,
  ChannelStatusSnapshot,
  DmPolicy,
  GatewayInboundSink,
  InboundAttachment,
  InboundForwardAccess,
  InboundForwardContext,
  InboundForwardTarget,
  InboundGroupTranscriptAccess,
  InboundParticipantInfo,
  InboundPollSummary,
  InboundReplyContext,
  InboundSharedGroupInfo,
  OutboundMessage,
  StatusReactionMode,
  TurnFeedbackHandle,
} from '../../types.js';
import {
  createInboundDebouncer,
  DEFAULT_INBOUND_DEBOUNCE_MS,
  DEFAULT_INBOUND_MAX_WAIT_MS,
  isInboundControlCommand,
  type InboundDebouncer,
} from '../inboundDebouncer.js';
import {
  WhatsappHistoryStore,
  type WhatsappHistoryRecord,
} from './history.js';
import {
  isBroadcastJid,
  normalizeJidDigits,
  SentMessageLoopGuard,
} from './loopGuard.js';
import {
  downloadWhatsappAttachmentsDetailed,
  extractWhatsappMessageParts,
  forwardWhatsappMessage,
  resolveInboundWhatsappMentions,
  sendWhatsappOutbound,
} from './media.js';
import {
  clearWhatsappAuthDir,
  DEFAULT_WHATSAPP_AGENT_NAME,
  DEFAULT_WHATSAPP_PROGRESS_DRAFTS,
  DEFAULT_WHATSAPP_STATUS_REACTIONS,
  ensureWhatsappAuthDir,
  formatPairingCodeDisplay,
  hasLinkedWhatsappCreds,
  loadWhatsappMeta,
  sanitizeStatusReactionMode,
  sanitizeWhatsappAgentName,
  sanitizeWhatsappModelTarget,
  sanitizeWhatsappPhoneNumber,
  updateWhatsappMeta,
} from './pairingAuth.js';
import { WhatsappPollStore } from './polls.js';
import {
  createWhatsappProgressDraftController,
  createWhatsappStatusReactionController,
  formatToolProgressLabel,
} from './status.js';
import { formatMarkdownForWhatsapp } from './format.js';
import { WHATSAPP_MAX_TEXT_CHARS } from './media.js';

export const DEFAULT_WHATSAPP_BROWSER = Browsers.ubuntu('Chrome');

export interface WhatsappGroupParticipantMeta {
  readonly id: string;
  readonly lid?: string;
  readonly phoneNumber?: string;
  readonly name?: string;
  readonly notify?: string;
  readonly verifiedName?: string;
}

export interface WhatsappSocketLike {
  readonly ev: {
    on(event: 'creds.update', listener: () => void): void;
    on(event: 'connection.update', listener: (update: Partial<ConnectionState>) => void): void;
    on(
      event: 'messages.upsert',
      listener: (upsert: { messages: WAMessage[]; type?: string }) => void,
    ): void;
  };
  readonly user?: { readonly id?: string; readonly lid?: string };
  readonly ws?: { readonly isOpen?: boolean };
  readonly signalRepository?: {
    readonly lidMapping?: {
      getPNForLID?(lid: string): Promise<string | null | undefined>;
    };
  };
  groupMetadata?(jid: string): Promise<
    | {
        readonly id?: string;
        readonly subject?: string;
        readonly participants?: readonly WhatsappGroupParticipantMeta[];
      }
    | null
    | undefined
  >;
  groupFetchAllParticipating?(): Promise<
    Record<
      string,
      {
        readonly id?: string;
        readonly subject?: string;
        readonly participants?: readonly WhatsappGroupParticipantMeta[];
      }
    >
  >;
  fetchMessageHistory?(
    count: number,
    oldestMsgKey: WAMessage['key'],
    oldestMsgTimestamp: number,
  ): Promise<string | void>;
  updateMediaMessage?: WASocket['updateMediaMessage'];
  sendPresenceUpdate?(type: 'composing' | 'paused' | 'available', toJid?: string): Promise<void>;
  requestPairingCode(phoneNumber: string): Promise<string>;
  sendMessage: WASocket['sendMessage'];
  end(error: Error | undefined): void;
}

export type WhatsappSocketFactory = (params: {
  readonly auth: AuthenticationState;
  readonly logger: pino.Logger<string>;
}) => Promise<WhatsappSocketLike>;

export interface WhatsAppAdapterOptions {
  readonly gateway: GatewayInboundSink;
  readonly stateEnv: ExecutionEnvironment;
  readonly pairing: PairingStore;
  readonly botMentionNames?: readonly string[];
  readonly socketFactory?: WhatsappSocketFactory;
  readonly authStateLoader?: (dir: string) => Promise<{
    readonly state: AuthenticationState;
    readonly saveCreds: () => Promise<void>;
  }>;
  readonly downloadMedia?: (msg: WAMessage) => Promise<Buffer>;
  readonly qrRenderer?: (qr: string) => Promise<string>;
  /** Idle batching window in ms for consecutive WhatsApp text messages (default: 2000; 0 disables). */
  readonly debounceMs?: number;
  /** Maximum total wait ms before flushing a continuously active message batch (default: 8000). */
  readonly debounceMaxWaitMs?: number;
  /** Maximum inbound/downloadable WhatsApp media size in MB (default: 50). */
  readonly mediaMaxMb?: number;
}

interface BufferedWhatsappTurn {
  readonly debounceKey: string;
  readonly chatId: string;
  readonly canonicalChatId: string;
  readonly senderId: string;
  readonly senderAliases: readonly string[];
  readonly senderName?: string;
  readonly messageId?: string;
  readonly isGroup: boolean;
  readonly groupName?: string;
  readonly groupParticipants?: readonly InboundParticipantInfo[];
  readonly totalParticipantCount?: number;
  readonly extraBotIds?: ReadonlySet<string>;
  readonly sharedGroups?: readonly InboundSharedGroupInfo[];
  readonly groupTranscriptAccess?: InboundGroupTranscriptAccess;
  readonly activePolls?: readonly InboundPollSummary[];
  readonly wasMentioned: boolean;
  readonly fromMe: boolean;
  readonly isSelfChat: boolean;
  readonly text: string;
  readonly replyContext?: InboundReplyContext;
  readonly forwardContext?: InboundForwardContext;
  readonly forwardAccess?: InboundForwardAccess;
  readonly attachments?: readonly InboundAttachment[];
  readonly timestamp: number;
  readonly msg: WAMessage;
}

const MAX_RECONNECT_ATTEMPTS = 8;
const PAIRING_QR_WAIT_TIMEOUT_MS = 12_000;
const CONNECTING_FALLBACK_DELAY_MS = 900;

function formatWhatsappPairingError(rawErr: unknown): string {
  const msg = rawErr instanceof Error ? rawErr.message : String(rawErr);
  if (/bad-request/i.test(msg)) {
    return (
      'WhatsApp rejected the pairing code request (bad-request). Check that the phone number includes your country code without a local leading 0 (e.g. +256760997092), or switch to Scan QR Code.'
    );
  }
  if (/rate-overlimit|429/i.test(msg)) {
    return 'WhatsApp temporarily rate-limited pairing code requests. Please wait a minute or link via QR Code instead.';
  }
  return msg;
}

async function resolveBaileysVersionSafe(): Promise<[number, number, number]> {
  const fallback: [number, number, number] = [2, 3000, 1027934701];
  try {
    const versionInfo = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise<{ version: [number, number, number] }>((resolve) =>
        setTimeout(() => resolve({ version: fallback }), 4_000),
      ),
    ]);
    return versionInfo.version ?? fallback;
  } catch {
    return fallback;
  }
}

export class WhatsAppChannelAdapter implements ChannelAdapter {
  public readonly id = 'whatsapp' as const;
  public readonly name = 'WhatsApp';

  private readonly gateway: GatewayInboundSink;
  private readonly stateEnv: ExecutionEnvironment;
  private readonly pairing: PairingStore;
  private readonly loopGuard = new SentMessageLoopGuard();
  private readonly socketFactory: WhatsappSocketFactory;
  private readonly authStateLoader: NonNullable<WhatsAppAdapterOptions['authStateLoader']>;
  private readonly downloadMedia?: (msg: WAMessage) => Promise<Buffer>;
  private readonly mediaMaxMb?: number;
  private readonly qrRenderer: (qr: string) => Promise<string>;
  private readonly configuredMentionNames: readonly string[];
  private readonly groupSubjectCache = new Map<string, { subject: string; fetchedAt: number }>();
  private readonly groupMetadataLoadedAt = new Map<string, number>();
  private readonly groupParticipantsCache = new Map<string, Map<string, InboundParticipantInfo>>();
  private readonly groupBotIdsCache = new Map<string, Set<string>>();
  private readonly processedInboundIds = new Set<string>();
  private readonly processedInboundOrder: string[] = [];
  private readonly recentInboundMessages = new Map<string, WAMessage>();
  private readonly recentInboundOrder: string[] = [];
  private readonly pollStore = new WhatsappPollStore();
  private readonly historyStore: WhatsappHistoryStore;
  private readonly debouncer: InboundDebouncer<BufferedWhatsappTurn>;

  private sock: WhatsappSocketLike | null = null;
  private state: ChannelConnectionState = 'disconnected';
  private pairingCode?: string;
  private qrDataUrl?: string;
  private completingHandshake = false;
  private agentName: string = DEFAULT_WHATSAPP_AGENT_NAME;
  private statusReactions: StatusReactionMode = DEFAULT_WHATSAPP_STATUS_REACTIONS;
  private progressDrafts: boolean = DEFAULT_WHATSAPP_PROGRESS_DRAFTS;
  private modelTarget?: string;
  private botMentionNames: string[] = [];
  private phoneNumber?: string;
  private linkedJid?: string;
  private linkedLid?: string;
  private connectedAt?: number;
  private lastError?: string;
  private dmPolicy: DmPolicy = 'pairing';
  private stoppedManually = false;
  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private credsSaveQueue: Promise<void> = Promise.resolve();
  private pairingGeneration = 0;
  private resolveWaitReady?: (reason: 'qr' | 'open' | 'connecting') => void;
  private rejectWaitReady?: (err: Error) => void;

  public constructor(options: WhatsAppAdapterOptions) {
    this.gateway = options.gateway;
    this.stateEnv = options.stateEnv;
    this.pairing = options.pairing;
    this.historyStore = new WhatsappHistoryStore(this.stateEnv);
    this.debouncer = createInboundDebouncer<BufferedWhatsappTurn>({
      debounceMs: options.debounceMs ?? DEFAULT_INBOUND_DEBOUNCE_MS,
      maxWaitMs: options.debounceMaxWaitMs ?? DEFAULT_INBOUND_MAX_WAIT_MS,
      buildKey: (item) => item.debounceKey,
      shouldDebounce: (item) =>
        !(item.attachments && item.attachments.length > 0) &&
        !isInboundControlCommand(item.text),
      onFlush: async (items) => {
        await this.flushBufferedTurn(items);
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.getLogger()?.log('error', {
          corrId: createCorrelationId('wa'),
          channelId: this.id,
          reason: 'debouncer_error',
          detail: msg,
        });
      },
    });
    this.downloadMedia = options.downloadMedia;
    this.mediaMaxMb = options.mediaMaxMb;
    this.configuredMentionNames =
      options.botMentionNames && options.botMentionNames.length > 0
        ? options.botMentionNames
        : [];
    this.rebuildMentionNames();
    this.qrRenderer =
      options.qrRenderer ??
      ((qr: string) =>
        QRCode.toDataURL(qr, {
          margin: 2,
          scale: 6,
          color: { dark: '#0f172a', light: '#ffffff' },
        }));
    this.authStateLoader =
      options.authStateLoader ?? ((dir: string) => useMultiFileAuthState(dir));

    this.socketFactory =
      options.socketFactory ??
      (async ({ auth, logger }) => {
        const version = await resolveBaileysVersionSafe();
        type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>;
        const sockLogger = logger as unknown as BaileysLogger;
        const sock = makeWASocket({
          version,
          logger: sockLogger,
          printQRInTerminal: false,
          auth: {
            creds: auth.creds,
            keys: makeCacheableSignalKeyStore(auth.keys, sockLogger),
          },
          // Chrome browser descriptor prevents WhatsApp 400 bad-request on companion_hello.
          browser: DEFAULT_WHATSAPP_BROWSER,
          markOnlineOnConnect: false,
          syncFullHistory: true,
          shouldSyncHistoryMessage: () => true,
          autoImportGroupHistory: true,
          connectTimeoutMs: 25_000,
          defaultQueryTimeoutMs: 25_000,
        });
        return sock as unknown as WhatsappSocketLike;
      });
  }

  private rebuildMentionNames(): void {
    const names = new Set<string>();
    names.add(this.agentName.toLowerCase());
    for (const raw of this.configuredMentionNames) {
      const cleaned = raw.trim().toLowerCase();
      if (cleaned) names.add(cleaned);
    }
    this.botMentionNames = Array.from(names);
  }

  public async setAgentName(rawName?: string): Promise<string> {
    const cleaned = sanitizeWhatsappAgentName(rawName);
    this.agentName = cleaned;
    this.rebuildMentionNames();
    await updateWhatsappMeta(this.stateEnv, { agentName: cleaned });
    return cleaned;
  }

  public async setModelTarget(raw?: string | null): Promise<string | undefined> {
    const cleaned = sanitizeWhatsappModelTarget(raw);
    this.modelTarget = cleaned;
    await updateWhatsappMeta(this.stateEnv, { modelTarget: cleaned });
    return cleaned;
  }

  public async setStatusSettings(settings: {
    readonly statusReactions?: StatusReactionMode;
    readonly progressDrafts?: boolean;
    readonly modelTarget?: string | null;
  }): Promise<{
    readonly statusReactions: StatusReactionMode;
    readonly progressDrafts: boolean;
    readonly modelTarget?: string;
  }> {
    const patch: {
      statusReactions?: StatusReactionMode;
      progressDrafts?: boolean;
      modelTarget?: string;
    } = {};
    if (settings.statusReactions !== undefined) {
      this.statusReactions = sanitizeStatusReactionMode(settings.statusReactions);
      patch.statusReactions = this.statusReactions;
    }
    if (typeof settings.progressDrafts === 'boolean') {
      this.progressDrafts = settings.progressDrafts;
      patch.progressDrafts = this.progressDrafts;
    }
    if (settings.modelTarget !== undefined) {
      this.modelTarget = sanitizeWhatsappModelTarget(settings.modelTarget);
      patch.modelTarget = this.modelTarget;
    }
    await updateWhatsappMeta(this.stateEnv, patch);
    return {
      statusReactions: this.statusReactions,
      progressDrafts: this.progressDrafts,
      modelTarget: this.modelTarget,
    };
  }

  private async hydrateMeta(): Promise<void> {
    const meta = await loadWhatsappMeta(this.stateEnv);
    if (!meta) return;
    if (meta.agentName) {
      this.agentName = sanitizeWhatsappAgentName(meta.agentName);
      this.rebuildMentionNames();
    }
    if (meta.statusReactions !== undefined) {
      this.statusReactions = sanitizeStatusReactionMode(meta.statusReactions);
    }
    if (typeof meta.progressDrafts === 'boolean') {
      this.progressDrafts = meta.progressDrafts;
    }
    if (meta.modelTarget !== undefined && !this.modelTarget) {
      this.modelTarget = sanitizeWhatsappModelTarget(meta.modelTarget);
    }
    if (meta.phoneNumber && !this.phoneNumber) this.phoneNumber = meta.phoneNumber;
    if (meta.linkedJid && !this.linkedJid) this.linkedJid = meta.linkedJid;
    if (meta.linkedLid && !this.linkedLid) this.linkedLid = meta.linkedLid;
  }

  public async restoreIfLinked(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    await this.hydrateMeta();
    if (await hasLinkedWhatsappCreds(this.stateEnv)) {
      await this.start().catch((err) => {
        this.state = 'error';
        this.lastError = err instanceof Error ? err.message : String(err);
      });
    }
  }

  public async start(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    await this.hydrateMeta();
    this.stoppedManually = false;
    this.completingHandshake = false;
    this.clearReconnectTimer();
    await this.openSocket();
  }

  private async initializePairingSession(policyOverride?: DmPolicy): Promise<{
    readonly generation: number;
    readonly readyPromise: Promise<'qr' | 'open' | 'connecting'>;
  }> {
    if (policyOverride) {
      await this.pairing.setDmPolicy(this.id, policyOverride);
      this.dmPolicy = policyOverride;
    } else {
      this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    }

    const generation = ++this.pairingGeneration;
    this.rejectWaitReady?.(new Error('Superseded by a newer WhatsApp pairing attempt.'));
    this.resolveWaitReady = undefined;
    this.rejectWaitReady = undefined;

    await this.closeCurrentSocket();
    await this.waitForCredsSaveQueue();
    await clearWhatsappAuthDir(this.stateEnv);

    this.stoppedManually = false;
    this.completingHandshake = false;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.pairingCode = undefined;
    this.qrDataUrl = undefined;
    this.linkedJid = undefined;
    this.linkedLid = undefined;
    this.lastError = undefined;
    this.state = 'pairing';

    let connectingTimer: ReturnType<typeof setTimeout> | undefined;
    const readyPromise = new Promise<'qr' | 'open' | 'connecting'>((resolve, reject) => {
      const hardTimeout = setTimeout(() => {
        if (connectingTimer) clearTimeout(connectingTimer);
        reject(new Error('Timed out waiting for WhatsApp Noise handshake.'));
      }, PAIRING_QR_WAIT_TIMEOUT_MS);

      this.resolveWaitReady = (reason) => {
        if (reason === 'qr' || reason === 'open') {
          clearTimeout(hardTimeout);
          if (connectingTimer) clearTimeout(connectingTimer);
          resolve(reason);
          return;
        }
        // `connecting` fires before Noise finishes; wait briefly for `update.qr` so real
        // sockets finish registration, while minimal mock sockets resolve cleanly.
        if (!connectingTimer) {
          connectingTimer = setTimeout(() => {
            clearTimeout(hardTimeout);
            resolve('connecting');
          }, CONNECTING_FALLBACK_DELAY_MS);
        }
      };
      this.rejectWaitReady = (err: Error) => {
        clearTimeout(hardTimeout);
        if (connectingTimer) clearTimeout(connectingTimer);
        reject(err);
      };
    });

    return { generation, readyPromise };
  }

  public async startPairing(
    rawPhoneNumber: string,
    policyOverride?: DmPolicy,
    agentNameOverride?: string,
    modelTargetOverride?: string,
  ): Promise<{
    readonly pairingCode: string;
    readonly phoneNumber: string;
    readonly qrDataUrl?: string;
  }> {
    if (modelTargetOverride !== undefined) {
      this.modelTarget = sanitizeWhatsappModelTarget(modelTargetOverride);
    }
    if (!this.modelTarget) {
      throw new Error('Choose a model for WhatsApp before pairing or enabling communications.');
    }
    const cleanPhone = sanitizeWhatsappPhoneNumber(rawPhoneNumber);
    if (agentNameOverride !== undefined) {
      this.agentName = sanitizeWhatsappAgentName(agentNameOverride);
      this.rebuildMentionNames();
    }
    const { generation, readyPromise } = await this.initializePairingSession(policyOverride);
    this.phoneNumber = cleanPhone;
    await updateWhatsappMeta(this.stateEnv, {
      phoneNumber: cleanPhone,
      agentName: this.agentName,
      modelTarget: this.modelTarget,
    });

    try {
      await this.openSocket();
      const readyReason = await readyPromise;

      if (generation !== this.pairingGeneration) {
        throw new Error('WhatsApp pairing attempt was superseded.');
      }
      if (!this.sock) {
        throw new Error('WhatsApp socket failed to initialize during pairing.');
      }
      if (readyReason === 'open' || this.state === 'connected') {
        return { pairingCode: '', phoneNumber: cleanPhone, qrDataUrl: undefined };
      }

      const rawCode = await this.sock.requestPairingCode(cleanPhone);
      if (generation !== this.pairingGeneration) {
        throw new Error('WhatsApp pairing attempt was superseded.');
      }
      const formatted = formatPairingCodeDisplay(rawCode);
      this.pairingCode = formatted;
      this.state = 'pairing';
      this.lastError = undefined;
      return {
        pairingCode: formatted,
        phoneNumber: cleanPhone,
        qrDataUrl: this.qrDataUrl,
      };
    } catch (err) {
      if (generation === this.pairingGeneration) {
        const message = formatWhatsappPairingError(err);
        this.pairingCode = undefined;
        this.qrDataUrl = undefined;
        this.completingHandshake = false;
        this.state = 'error';
        this.lastError = message;
        await this.closeCurrentSocket();
        throw new Error(message);
      }
      throw err;
    }
  }

  public async startQrLogin(
    policyOverride?: DmPolicy,
    agentNameOverride?: string,
    modelTargetOverride?: string,
  ): Promise<{ readonly qrDataUrl?: string; readonly connected: boolean }> {
    if (modelTargetOverride !== undefined) {
      this.modelTarget = sanitizeWhatsappModelTarget(modelTargetOverride);
    }
    if (!this.modelTarget) {
      throw new Error('Choose a model for WhatsApp before pairing or enabling communications.');
    }
    this.phoneNumber = undefined;
    if (agentNameOverride !== undefined) {
      this.agentName = sanitizeWhatsappAgentName(agentNameOverride);
      this.rebuildMentionNames();
    }
    const { generation, readyPromise } = await this.initializePairingSession(policyOverride);
    await updateWhatsappMeta(this.stateEnv, {
      agentName: this.agentName,
      phoneNumber: undefined,
      modelTarget: this.modelTarget,
    });

    try {
      await this.openSocket();
      const readyReason = await readyPromise;
      if (generation !== this.pairingGeneration) {
        throw new Error('WhatsApp QR login was superseded.');
      }
      if (readyReason === 'open' || this.state === 'connected') {
        return { qrDataUrl: undefined, connected: true };
      }
      if (!this.qrDataUrl) {
        throw new Error('WhatsApp did not emit a QR code before timeout. Please retry.');
      }
      return { qrDataUrl: this.qrDataUrl, connected: false };
    } catch (err) {
      if (generation === this.pairingGeneration) {
        const message = formatWhatsappPairingError(err);
        this.pairingCode = undefined;
        this.qrDataUrl = undefined;
        this.completingHandshake = false;
        this.state = 'error';
        this.lastError = message;
        await this.closeCurrentSocket();
        throw new Error(message);
      }
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.stoppedManually = true;
    this.pairingGeneration++;
    this.rejectWaitReady?.(new Error('WhatsApp adapter stopped.'));
    this.resolveWaitReady = undefined;
    this.rejectWaitReady = undefined;
    this.clearReconnectTimer();
    this.debouncer.dispose();
    this.pairingCode = undefined;
    this.qrDataUrl = undefined;
    this.completingHandshake = false;
    await this.closeCurrentSocket();
    await this.waitForCredsSaveQueue();
    this.state = 'disconnected';
  }

  public async clearConfigAndStop(): Promise<void> {
    await this.stop();
    this.agentName = DEFAULT_WHATSAPP_AGENT_NAME;
    this.rebuildMentionNames();
    this.phoneNumber = undefined;
    this.linkedJid = undefined;
    this.linkedLid = undefined;
    this.connectedAt = undefined;
    this.lastError = undefined;
    this.groupSubjectCache.clear();
    this.groupMetadataLoadedAt.clear();
    this.groupParticipantsCache.clear();
    this.groupBotIdsCache.clear();
    this.processedInboundIds.clear();
    this.processedInboundOrder.length = 0;
    await this.historyStore.clearAll();
    await clearWhatsappAuthDir(this.stateEnv);
    if (typeof this.stateEnv.deleteFile === 'function') {
      await this.stateEnv.deleteFile('gateway/whatsapp-meta.json').catch(() => undefined);
    }
  }

  private getGroupParticipantsForPrompt(groupJid: string): InboundParticipantInfo[] {
    const cached = this.groupParticipantsCache.get(groupJid);
    if (!cached) return [];
    const botIds = this.collectBotIdentitySet(this.groupBotIdsCache.get(groupJid));
    return Array.from(cached.values()).filter(
      (p) => !this.matchesBotIdentity(p.jid, botIds) && !this.matchesBotIdentity(p.senderId, botIds),
    );
  }

  private rememberInboundMessage(msg: WAMessage): void {
    const id = msg.key?.id?.trim();
    if (!id) return;
    this.recentInboundMessages.set(id, msg);
    this.recentInboundOrder.push(id);
    while (this.recentInboundOrder.length > 500) {
      const oldest = this.recentInboundOrder.shift();
      if (oldest) this.recentInboundMessages.delete(oldest);
    }
  }

  private async sendReactionSafe(
    chatId: string,
    emoji: string,
    key: WAMessage['key'],
  ): Promise<void> {
    if (!this.sock || !key?.id) return;
    try {
      await this.sock.sendMessage(chatId, { react: { text: emoji, key } });
    } catch {
      // Best-effort status reaction — never block or fail message delivery.
    }
  }

  public beginTurnFeedback(envelope: {
    readonly chatId: string;
    readonly messageId?: string;
    readonly raw?: unknown;
  }): TurnFeedbackHandle | undefined {
    const sock = this.sock;
    if (!sock) return undefined;
    const rawMsg =
      (envelope.raw as WAMessage | undefined) ??
      (envelope.messageId ? this.recentInboundMessages.get(envelope.messageId) : undefined);
    const messageKey = rawMsg?.key;
    const reactions =
      messageKey?.id && this.statusReactions !== 'off'
        ? createWhatsappStatusReactionController({
            mode: this.statusReactions,
            chatId: envelope.chatId,
            messageKey,
            sendReaction: (cid, emoji, key) => this.sendReactionSafe(cid, emoji, key),
          })
        : undefined;
    const draft = this.progressDrafts
      ? createWhatsappProgressDraftController({
          enabled: true,
          chatId: envelope.chatId,
          sendMessage: sock.sendMessage,
          quotedMessage: rawMsg,
          onBotMessageId: (id) => {
            this.loopGuard.recordOutboundId(id);
          },
        })
      : undefined;

    if (!reactions && !draft) return undefined;
    reactions?.markWorking();
    draft?.start();

    return {
      onThinking: () => {
        draft?.markThinking();
      },
      onToolStart: (toolName: string, input?: Readonly<Record<string, unknown>>) => {
        reactions?.markTool(toolName);
        draft?.update(formatToolProgressLabel(toolName, input));
      },
      onStage: (label: string) => {
        draft?.update(label);
      },
      onFinalReply: async (msg: OutboundMessage): Promise<boolean> => {
        if (!draft) return false;
        if (msg.attachments && msg.attachments.length > 0) return false;
        const formatted = formatMarkdownForWhatsapp(msg.text);
        if (!formatted || formatted.length > WHATSAPP_MAX_TEXT_CHARS) return false;
        if (/\[POLL:/i.test(formatted)) return false;
        const replaced = await draft.finalizeWithText(formatted);
        if (replaced) {
          this.loopGuard.recordOutboundText(msg.chatId, formatted);
        }
        return replaced;
      },
      onFinalReplyConfirmed: () => {
        draft?.confirmFinalReplySent();
      },
      onComplete: async (outcome) => {
        if (draft) {
          await draft.clearOrComplete(outcome);
        }
        if (reactions) {
          await reactions.finish(outcome);
        }
      },
    };
  }

  public async send(message: OutboundMessage): Promise<void> {
    if (!this.sock) {
      throw new Error('WhatsApp adapter is not connected.');
    }
    const participants = message.chatId.endsWith('@g.us')
      ? this.getGroupParticipantsForPrompt(message.chatId)
      : undefined;
    const botJid =
      this.linkedJid || (this.phoneNumber ? `${this.phoneNumber}@s.whatsapp.net` : undefined);
    const ownerDigits =
      this.phoneNumber ?? (this.linkedJid ? normalizeJidDigits(this.linkedJid) : undefined);
    const canonicalChatId = message.chatId.endsWith('@g.us')
      ? message.chatId
      : await this.historyStore.resolveCanonicalChatId(message.chatId);
    const quotedMessage = message.replyToMessageId
      ? this.recentInboundMessages.get(message.replyToMessageId)
      : undefined;
    await sendWhatsappOutbound({
      sock: this.sock,
      message,
      quotedMessage,
      loopGuard: this.loopGuard,
      participants,
      pollStore: this.pollStore,
      botJid,
      onBotMessageSent: async (info) => {
        if (!info.messageId || !info.text.trim()) return;
        await this.historyStore.recordMessages([
          {
            id: info.messageId,
            chatId: canonicalChatId,
            senderId: ownerDigits || botJid || 'bot',
            senderName: this.agentName,
            fromMe: true,
            sentByBot: true,
            text: info.text.trim(),
            timestamp: info.timestamp,
          },
        ]);
      },
    });
  }

  public getStatus(): ChannelStatusSnapshot {
    const maskedPhone = this.phoneNumber
      ? `+${this.phoneNumber.slice(0, Math.min(3, this.phoneNumber.length))}***${this.phoneNumber.slice(-2)}`
      : undefined;
    return {
      channelId: this.id,
      name: this.name,
      status: this.state,
      detail:
        this.state === 'connected'
          ? 'Linked via WhatsApp Web multi-device'
          : this.state === 'pairing'
            ? this.completingHandshake
              ? 'Pairing accepted — completing WhatsApp handshake...'
              : this.pairingCode
                ? 'Enter pairing code on WhatsApp -> Linked Devices'
                : this.qrDataUrl
                  ? 'Scan QR code on WhatsApp -> Linked Devices'
                  : 'Initializing WhatsApp pairing session...'
            : this.lastError || 'Pair with phone number or QR code to connect',
      pairingCode: this.pairingCode,
      qrDataUrl: this.qrDataUrl,
      phoneNumber: maskedPhone,
      botUsername: this.agentName,
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      dmPolicy: this.dmPolicy,
      configured: Boolean(this.phoneNumber || this.linkedJid),
      statusReactions: this.statusReactions,
      progressDrafts: this.progressDrafts,
      modelTarget: this.modelTarget,
    };
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private enqueueCredsSave(saveCreds: () => Promise<void>): void {
    this.credsSaveQueue = this.credsSaveQueue
      .catch(() => undefined)
      .then(() => saveCreds())
      .catch(() => undefined);
  }

  private async waitForCredsSaveQueue(): Promise<void> {
    await this.credsSaveQueue.catch(() => undefined);
  }

  private async closeCurrentSocket(): Promise<void> {
    const current = this.sock;
    this.sock = null;
    if (current) {
      try {
        current.end(undefined);
      } catch {
        // Best-effort close.
      }
    }
  }

  private async openSocket(): Promise<void> {
    await this.closeCurrentSocket();
    await this.waitForCredsSaveQueue();
    if (this.state !== 'pairing') {
      this.state = 'connecting';
    }

    const authDir = await ensureWhatsappAuthDir(this.stateEnv);
    const { state, saveCreds } = await this.authStateLoader(authDir);
    const logger = pino<string>({ level: 'silent' });
    const sock = await this.socketFactory({ auth: state, logger });
    this.sock = sock;

    sock.ev.on('creds.update', () => {
      this.enqueueCredsSave(saveCreds);
    });

    sock.ev.on('connection.update', (update) => {
      if (this.sock !== sock) return;

      if (update.qr) {
        void this.qrRenderer(update.qr)
          .then((dataUrl) => {
            if (this.sock === sock && this.state === 'pairing') {
              this.qrDataUrl = dataUrl;
            }
            this.resolveWaitReady?.('qr');
          })
          .catch(() => {
            this.resolveWaitReady?.('qr');
          });
      } else if (update.connection === 'open') {
        this.resolveWaitReady?.('open');
      } else if (update.connection === 'connecting') {
        this.resolveWaitReady?.('connecting');
      }

      if (update.connection === 'open') {
        this.reconnectAttempts = 0;
        this.completingHandshake = false;
        this.state = 'connected';
        this.pairingCode = undefined;
        this.qrDataUrl = undefined;
        this.lastError = undefined;
        this.connectedAt = Date.now();
        this.linkedJid = sock.user?.id;
        this.linkedLid = sock.user?.lid;
        const connectedDigits = sock.user?.id ? normalizeJidDigits(sock.user.id) : undefined;
        if (connectedDigits && !this.phoneNumber) {
          this.phoneNumber = connectedDigits;
        }
        const ownerPnDigits = connectedDigits || this.phoneNumber;
        if (this.linkedLid && ownerPnDigits) {
          void this.historyStore
            .recordLidPnMappings([{ lid: this.linkedLid, pn: ownerPnDigits }])
            .catch(() => undefined);
        }
        void this.refreshAllParticipatingGroups().catch(() => undefined);
        void updateWhatsappMeta(this.stateEnv, {
          phoneNumber: this.phoneNumber,
          linkedJid: this.linkedJid,
          linkedLid: this.linkedLid,
          linkedAt: this.connectedAt,
          agentName: this.agentName,
          ...(this.modelTarget ? { modelTarget: this.modelTarget } : {}),
        }).catch(() => undefined);
        return;
      }

      if (update.connection === 'close') {
        const statusCode = (
          update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          this.rejectWaitReady?.(new Error('WhatsApp logged out during connection.'));
          this.resolveWaitReady = undefined;
          this.rejectWaitReady = undefined;
          this.sock = null;
          this.pairingCode = undefined;
          this.qrDataUrl = undefined;
          this.completingHandshake = false;
          this.state = 'disconnected';
          this.lastError = 'WhatsApp session was logged out from your device. Please pair again.';
          void clearWhatsappAuthDir(this.stateEnv);
          return;
        }

        if (this.stoppedManually) {
          this.state = 'disconnected';
          return;
        }

        const isPostPairingRestart = statusCode === DisconnectReason.restartRequired;
        if (isPostPairingRestart) {
          // OpenClaw pattern: 515 right after QR/pairing code approval is normal and expected;
          // wait for creds.update to finish persisting, keep pairing UI active, and reopen immediately.
          this.completingHandshake = true;
          this.reconnectAttempts = 0;
        } else {
          if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
            this.rejectWaitReady?.(
              new Error(`WhatsApp disconnected (code ${statusCode ?? 'unknown'}).`),
            );
            this.state = 'error';
            this.completingHandshake = false;
            this.lastError = `WhatsApp disconnected after ${MAX_RECONNECT_ATTEMPTS} attempts (code ${statusCode ?? 'unknown'}).`;
            return;
          }
          this.reconnectAttempts++;
          if (this.state !== 'pairing') {
            this.state = 'connecting';
          }
        }

        const delayMs = isPostPairingRestart
          ? 250
          : Math.min(30_000, 1_000 * 2 ** (this.reconnectAttempts - 1));
        this.clearReconnectTimer();
        this.reconnectTimer = setTimeout(() => {
          if (!this.stoppedManually) {
            void this.openSocket().catch((err) => {
              this.state = 'error';
              this.completingHandshake = false;
              this.lastError = err instanceof Error ? err.message : String(err);
            });
          }
        }, delayMs);
        this.reconnectTimer.unref?.();
      }
    });

    sock.ev.on('messages.upsert', (upsert) => {
      if (this.sock !== sock) return;
      if (upsert.type && upsert.type !== 'notify' && upsert.type !== 'append') {
        return;
      }
      for (const msg of upsert.messages) {
        void this.handleUpsertMessage(msg, upsert.type).catch((err) => {
          const detail = err instanceof Error ? err.message : String(err);
          this.lastError = detail;
          this.getLogger()?.log('error', {
            corrId: createCorrelationId('wa'),
            channelId: this.id,
            chatId: msg.key?.remoteJid ?? undefined,
            reason: 'upsert_error',
            detail,
          });
        });
      }
    });

    const attachOptional = (sock.ev as { on?: (ev: string, fn: (arg: unknown) => void) => void }).on?.bind(
      sock.ev,
    );
    if (attachOptional) {
      try {
        attachOptional('groups.update', (updates) => {
          if (this.sock !== sock || !Array.isArray(updates)) return;
          const nowTs = Date.now();
          const groupUpdates: Array<{ id?: string; subject?: string }> = [];
          for (const upd of updates as Array<{ id?: string; subject?: string }>) {
            if (upd?.id && upd?.subject?.trim()) {
              this.groupSubjectCache.set(upd.id, {
                subject: upd.subject.trim(),
                fetchedAt: nowTs,
              });
              groupUpdates.push({ id: upd.id, subject: upd.subject.trim() });
            }
          }
          if (groupUpdates.length > 0) {
            void this.historyStore.recordGroups(groupUpdates, nowTs).catch(() => undefined);
          }
        });

        attachOptional('groups.upsert', (groups) => {
          if (this.sock !== sock || !Array.isArray(groups)) return;
          const typed = groups as Array<{
            id?: string;
            subject?: string;
            participants?: readonly WhatsappGroupParticipantMeta[];
          }>;
          this.ingestGroupMetadataBatch(typed);
          void this.historyStore.recordGroups(typed).catch(() => undefined);
        });

        attachOptional('group-participants.update', (upd) => {
          if (this.sock !== sock || !upd || typeof upd !== 'object') return;
          const groupId = (upd as { id?: string }).id;
          if (groupId && groupId.endsWith('@g.us')) {
            void this.resolveGroupInfo(groupId, true).catch(() => undefined);
          }
        });

        attachOptional('lid-mapping.update', (mapping) => {
          if (this.sock !== sock || !mapping || typeof mapping !== 'object') return;
          const pair = mapping as { lid?: string; pn?: string };
          void this.historyStore.recordLidPnMappings([pair]).catch(() => undefined);
        });

        const handleContacts = (contacts: unknown) => {
          if (this.sock !== sock || !Array.isArray(contacts)) return;
          void this.historyStore
            .recordContacts(
              contacts as ReadonlyArray<{
                id?: string | null;
                lid?: string | null;
                phoneNumber?: string | null;
                name?: string | null;
                notify?: string | null;
                verifiedName?: string | null;
              }>,
            )
            .catch(() => undefined);
        };
        attachOptional('contacts.upsert', handleContacts);
        attachOptional('contacts.update', handleContacts);

        attachOptional('messaging-history.set', (payload) => {
          if (this.sock !== sock || !payload || typeof payload !== 'object') return;
          const data = payload as {
            chats?: ReadonlyArray<{ id?: string | null; name?: string | null; subject?: string | null }>;
            contacts?: ReadonlyArray<{
              id?: string | null;
              lid?: string | null;
              phoneNumber?: string | null;
              name?: string | null;
              notify?: string | null;
              verifiedName?: string | null;
            }>;
            messages?: readonly WAMessage[];
            lidPnMappings?: ReadonlyArray<{ lid?: string | null; pn?: string | null }>;
          };
          void this.handleMessagingHistorySet(data).catch(() => undefined);
        });
      } catch {
        // Minimal test sockets may not expose all optional events.
      }
    }
  }

  private ingestGroupMetadataBatch(
    groups: ReadonlyArray<{
      readonly id?: string | null;
      readonly subject?: string | null;
      readonly participants?: readonly WhatsappGroupParticipantMeta[];
    }>,
    nowTs = Date.now(),
  ): void {
    const baseBotIds = this.collectBotIdentitySet();
    for (const meta of groups) {
      const groupJid = meta?.id?.trim();
      if (!groupJid || !groupJid.endsWith('@g.us')) continue;
      const subject = meta.subject?.trim();
      if (subject) {
        this.groupSubjectCache.set(groupJid, { subject, fetchedAt: nowTs });
      }
      if (Array.isArray(meta.participants)) {
        const partMap =
          this.groupParticipantsCache.get(groupJid) ?? new Map<string, InboundParticipantInfo>();
        const botExtra = this.groupBotIdsCache.get(groupJid) ?? new Set<string>();

        for (const p of meta.participants) {
          if (!p?.id) continue;
          const isBotParticipant =
            this.matchesBotIdentity(p.id, baseBotIds) ||
            (p.lid ? this.matchesBotIdentity(p.lid, baseBotIds) : false) ||
            (p.phoneNumber ? this.matchesBotIdentity(p.phoneNumber, baseBotIds) : false);
          if (isBotParticipant) {
            for (const candidate of [p.id, p.lid, p.phoneNumber]) {
              if (!candidate) continue;
              const trimmed = candidate.trim().toLowerCase();
              if (trimmed) {
                botExtra.add(trimmed);
                botExtra.add(trimmed.replace(/:\d+(?=@)/, ''));
              }
              const digits = normalizeJidDigits(candidate);
              if (digits) botExtra.add(digits);
            }
          }

          const primaryDigits =
            normalizeJidDigits(p.phoneNumber || '') || normalizeJidDigits(p.id);
          const senderId = primaryDigits || p.id;
          const displayName =
            p.name?.trim() || p.notify?.trim() || p.verifiedName?.trim() || undefined;
          const key = primaryDigits || p.id.toLowerCase();
          const prev = partMap.get(key);
          partMap.set(key, {
            jid: p.id,
            senderId,
            name: displayName || prev?.name,
          });
        }

        if (botExtra.size > 0) {
          this.groupBotIdsCache.set(groupJid, botExtra);
        }
        this.groupParticipantsCache.set(groupJid, partMap);
        this.groupMetadataLoadedAt.set(groupJid, nowTs);
      }
    }
  }

  private async refreshAllParticipatingGroups(): Promise<void> {
    if (!this.sock?.groupFetchAllParticipating) return;
    try {
      const all = await this.sock.groupFetchAllParticipating();
      if (!all || typeof all !== 'object') return;
      const list = Object.values(all);
      if (list.length === 0) return;
      this.ingestGroupMetadataBatch(list);
      await this.historyStore.recordGroups(list);
    } catch {
      // Best-effort participating groups preload.
    }
  }

  private async handleMessagingHistorySet(payload: {
    readonly chats?: ReadonlyArray<{ id?: string | null; name?: string | null; subject?: string | null }>;
    readonly contacts?: ReadonlyArray<{
      id?: string | null;
      lid?: string | null;
      phoneNumber?: string | null;
      name?: string | null;
      notify?: string | null;
      verifiedName?: string | null;
    }>;
    readonly messages?: readonly WAMessage[];
    readonly lidPnMappings?: ReadonlyArray<{ lid?: string | null; pn?: string | null }>;
  }): Promise<void> {
    if (Array.isArray(payload.lidPnMappings) && payload.lidPnMappings.length > 0) {
      await this.historyStore.recordLidPnMappings(payload.lidPnMappings);
    }
    if (Array.isArray(payload.contacts) && payload.contacts.length > 0) {
      await this.historyStore.recordContacts(payload.contacts);
    }
    if (Array.isArray(payload.chats) && payload.chats.length > 0) {
      const groupChats = payload.chats
        .filter((c) => c.id?.endsWith('@g.us'))
        .map((c) => ({ id: c.id, subject: c.subject ?? c.name }));
      if (groupChats.length > 0) {
        this.ingestGroupMetadataBatch(groupChats);
        await this.historyStore.recordGroups(groupChats);
      }
    }
    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
      await this.recordRawBaileysMessages(payload.messages);
    }
  }

  private formatHistoryMessageText(extracted: ReturnType<typeof extractWhatsappMessageParts>): string {
    // Strict view-once privacy: never write view-once captions or placeholders to history.
    if (extracted.isViewOnce || extracted.media?.viewOnce) {
      return '';
    }
    const fwdPrefix = extracted.forwarded?.newsletterName
      ? `[Forwarded from ${extracted.forwarded.newsletterName}] `
      : extracted.forwarded?.isFrequentlyForwarded
        ? '[Frequently forwarded] '
        : extracted.forwarded?.isForwarded
          ? '[Forwarded] '
          : '';
    if (extracted.text.trim()) {
      return `${fwdPrefix}${extracted.text.trim()}`;
    }
    if (extracted.media) {
      if (extracted.media.kind === 'image') return `${fwdPrefix}[Image attached]`;
      if (extracted.media.kind === 'video') return `${fwdPrefix}${extracted.media.ptv ? '[Video note]' : '[Video attached]'}`;
      if (extracted.media.kind === 'audio') {
        return `${fwdPrefix}${extracted.media.ptt ? '[Voice note]' : '[Audio message]'}`;
      }
      if (extracted.media.kind === 'sticker') return `${fwdPrefix}[Sticker]`;
      return `${fwdPrefix}[Document attached: ${extracted.media.filename}]`;
    }
    return '';
  }

  private async recordRawBaileysMessages(messages: readonly WAMessage[]): Promise<void> {
    const records: WhatsappHistoryRecord[] = [];
    for (const msg of messages) {
      if (!msg || msg.messageStubType) continue;
      const key = msg.key as
        | (WAMessage['key'] & { remoteJidAlt?: string; participantAlt?: string })
        | undefined;
      const remoteJid = key?.remoteJid?.trim();
      const messageId = key?.id?.trim();
      if (!remoteJid || !messageId || isBroadcastJid(remoteJid)) continue;

      const extracted = extractWhatsappMessageParts(msg);
      if (extracted.isViewOnce || extracted.media?.viewOnce) continue;
      const bodyText = this.formatHistoryMessageText(extracted);
      if (!bodyText) continue;

      const isGroup = remoteJid.endsWith('@g.us');
      const rawSenderJid = (isGroup ? key?.participant : undefined) || remoteJid;
      let altJid = isGroup ? key?.participantAlt : key?.remoteJidAlt;
      if (!altJid && rawSenderJid.endsWith('@lid')) {
        const mappedPn = await this.historyStore.getPnForLid(rawSenderJid);
        if (mappedPn) altJid = `${mappedPn}@s.whatsapp.net`;
      }

      const rawDigits = normalizeJidDigits(rawSenderJid);
      const altDigits = altJid ? normalizeJidDigits(altJid) : '';
      const senderId = key?.fromMe
        ? this.phoneNumber || altDigits || rawDigits || rawSenderJid
        : altDigits || rawDigits || rawSenderJid;

      const canonicalChatId = await this.historyStore.resolveCanonicalChatId(
        remoteJid,
        !isGroup ? altJid : undefined,
      );
      const senderName = key?.fromMe
        ? this.agentName
        : msg.pushName?.trim() ||
          (await this.historyStore.getContactName(senderId)) ||
          (await this.historyStore.getContactName(rawSenderJid));

      records.push({
        id: messageId,
        chatId: canonicalChatId,
        senderId,
        ...(senderName ? { senderName } : {}),
        fromMe: Boolean(key?.fromMe),
        text: bodyText,
        timestamp: this.extractMessageTimestampMs(msg.messageTimestamp),
      });
    }
    if (records.length > 0) {
      await this.historyStore.recordMessages(records);
    }
  }

  private extractMessageTimestampMs(rawTs: WAMessage['messageTimestamp']): number {
    if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
      return rawTs > 1_000_000_000_000 ? rawTs : rawTs * 1000;
    }
    if (rawTs && typeof rawTs === 'object' && 'low' in rawTs && typeof rawTs.low === 'number') {
      return rawTs.low * 1000;
    }
    return Date.now();
  }

  private recordGroupParticipant(
    groupJid: string,
    rawSenderJid: string,
    senderId: string,
    displayName?: string,
  ): void {
    const botIds = this.collectBotIdentitySet(this.groupBotIdsCache.get(groupJid));
    if (
      this.matchesBotIdentity(rawSenderJid, botIds) ||
      this.matchesBotIdentity(senderId, botIds)
    ) {
      return;
    }
    const partMap =
      this.groupParticipantsCache.get(groupJid) ?? new Map<string, InboundParticipantInfo>();
    const key = normalizeJidDigits(senderId) || rawSenderJid.toLowerCase();
    const prev = partMap.get(key);
    partMap.set(key, {
      jid: rawSenderJid,
      senderId,
      name: displayName?.trim() || prev?.name,
    });
    this.groupParticipantsCache.set(groupJid, partMap);
  }

  private lookupGroupParticipantPnJid(groupJid: string, lidJid: string): string | undefined {
    const lidDigits = normalizeJidDigits(lidJid);
    if (!lidDigits) return undefined;
    const partMap = this.groupParticipantsCache.get(groupJid);
    if (!partMap) return undefined;
    for (const p of partMap.values()) {
      if (normalizeJidDigits(p.jid) === lidDigits) {
        const pnDigits = normalizeJidDigits(p.senderId);
        if (pnDigits && pnDigits !== lidDigits) {
          return `${pnDigits}@s.whatsapp.net`;
        }
      }
    }
    return undefined;
  }

  private trackProcessedInboundId(key: string): boolean {
    if (this.processedInboundIds.has(key)) {
      return false;
    }
    this.processedInboundIds.add(key);
    this.processedInboundOrder.push(key);
    while (this.processedInboundOrder.length > 5_000) {
      const oldest = this.processedInboundOrder.shift();
      if (oldest) this.processedInboundIds.delete(oldest);
    }
    return true;
  }

  private async enrichParticipantsWithLidMappings(
    participants: readonly WhatsappGroupParticipantMeta[],
  ): Promise<WhatsappGroupParticipantMeta[]> {
    const enriched: WhatsappGroupParticipantMeta[] = [];
    for (const p of participants) {
      if (!p?.id || p.phoneNumber || !p.id.endsWith('@lid')) {
        enriched.push(p);
        continue;
      }
      let mappedPn = await this.historyStore.getPnForLid(p.id);
      if (!mappedPn) {
        try {
          const fromRepo = await this.sock?.signalRepository?.lidMapping?.getPNForLID?.(p.id);
          if (fromRepo) {
            mappedPn = normalizeJidDigits(fromRepo);
          }
        } catch {
          // Best-effort LID lookup.
        }
      }
      if (mappedPn) {
        const pnJid = mappedPn.includes('@') ? mappedPn : `${mappedPn}@s.whatsapp.net`;
        enriched.push({ ...p, phoneNumber: pnJid });
      } else {
        enriched.push(p);
      }
    }
    return enriched;
  }

  private async resolveGroupInfo(
    groupJid: string,
    forceRefresh = false,
  ): Promise<{
    readonly subject?: string;
    readonly participants: InboundParticipantInfo[];
    readonly botExtraIds?: ReadonlySet<string>;
  }> {
    const cachedSubject = this.groupSubjectCache.get(groupJid);
    const metaLoadedAt = this.groupMetadataLoadedAt.get(groupJid);
    const nowTs = Date.now();
    if (!forceRefresh && metaLoadedAt !== undefined && nowTs - metaLoadedAt < 5 * 60_000) {
      return {
        subject: cachedSubject?.subject,
        participants: this.getGroupParticipantsForPrompt(groupJid),
        botExtraIds: this.groupBotIdsCache.get(groupJid),
      };
    }
    try {
      const meta = await this.sock?.groupMetadata?.(groupJid);
      if (meta) {
        const enrichedParticipants = Array.isArray(meta.participants)
          ? await this.enrichParticipantsWithLidMappings(meta.participants)
          : meta.participants;
        const normalizedMeta = {
          ...meta,
          id: meta.id || groupJid,
          ...(enrichedParticipants ? { participants: enrichedParticipants } : {}),
        };
        this.ingestGroupMetadataBatch([normalizedMeta], nowTs);
        await this.historyStore.recordGroups([normalizedMeta], nowTs);
      }
      return {
        subject: meta?.subject?.trim() ?? cachedSubject?.subject,
        participants: this.getGroupParticipantsForPrompt(groupJid),
        botExtraIds: this.groupBotIdsCache.get(groupJid),
      };
    } catch {
      // Best-effort group metadata lookup.
    }
    return {
      subject: cachedSubject?.subject,
      participants: this.getGroupParticipantsForPrompt(groupJid),
      botExtraIds: this.groupBotIdsCache.get(groupJid),
    };
  }

  private collectBotIdentitySet(extraIds?: ReadonlySet<string>): Set<string> {
    const ids = new Set<string>(extraIds);
    const candidates = [
      this.linkedJid,
      this.linkedLid,
      this.sock?.user?.id,
      this.sock?.user?.lid,
      this.phoneNumber,
    ];
    for (const raw of candidates) {
      if (!raw) continue;
      const trimmed = raw.trim().toLowerCase();
      if (trimmed) {
        ids.add(trimmed);
        ids.add(trimmed.replace(/:\d+(?=@)/, ''));
      }
      const digits = normalizeJidDigits(raw);
      if (digits) ids.add(digits);
    }
    return ids;
  }

  private matchesBotIdentity(jidOrId: string, botIds: ReadonlySet<string>): boolean {
    const cleaned = jidOrId.trim().toLowerCase();
    if (!cleaned) return false;
    if (botIds.has(cleaned) || botIds.has(cleaned.replace(/:\d+(?=@)/, ''))) {
      return true;
    }
    const digits = normalizeJidDigits(cleaned);
    return Boolean(digits && botIds.has(digits));
  }

  private async resolveJidOrLidCandidates(rawJid?: string): Promise<string[]> {
    if (!rawJid) return [];
    const candidates = [rawJid];
    if (rawJid.endsWith('@lid')) {
      const storedPn = await this.historyStore.getPnForLid(rawJid);
      if (storedPn) {
        candidates.push(`${storedPn}@s.whatsapp.net`);
      } else {
        try {
          const pnFromRepo = await this.sock?.signalRepository?.lidMapping?.getPNForLID?.(rawJid);
          if (pnFromRepo) candidates.push(pnFromRepo);
        } catch {
          // Best-effort LID resolution.
        }
      }
    }
    return candidates;
  }

  private async isGroupMessageAddressedToBot(params: {
    readonly text: string;
    readonly mentionedJids?: readonly string[];
    readonly quotedParticipant?: string;
    readonly quotedStanzaId?: string;
    readonly fromMe: boolean;
    readonly extraBotIds?: ReadonlySet<string>;
  }): Promise<boolean> {
    const botIds = this.collectBotIdentitySet(params.extraBotIds);

    // 1. Native WhatsApp @mention (covers both @s.whatsapp.net and @lid JIDs, including :device suffixes)
    if (params.mentionedJids && params.mentionedJids.length > 0) {
      for (const jid of params.mentionedJids) {
        const candidates = await this.resolveJidOrLidCandidates(jid);
        if (candidates.some((c) => this.matchesBotIdentity(c, botIds))) {
          return true;
        }
      }
    }

    // 2. Direct quote-reply to a message sent by this agent (from non-bot senders),
    //    checking both in-memory loopGuard and persistent historyStore across restarts.
    if (!params.fromMe) {
      if (params.quotedStanzaId) {
        if (
          this.loopGuard.wasSentByAgent(params.quotedStanzaId) ||
          (await this.historyStore.wasSentByBot(params.quotedStanzaId))
        ) {
          return true;
        }
      }
      if (params.quotedParticipant) {
        const quotedCandidates = await this.resolveJidOrLidCandidates(params.quotedParticipant);
        if (quotedCandidates.some((c) => this.matchesBotIdentity(c, botIds))) {
          return true;
        }
      }
    }

    // 3. Explicit text wake mention (e.g. "@Skye", "@+256760997092:0", or "@180737374449833:2"),
    //    or standalone /activation command.
    const cleanText = params.text
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
      .trim();
    if (cleanText) {
      if (/^\/activation(?:\s+(?:mention|always))?$/i.test(cleanText)) {
        return true;
      }
      for (const name of this.botMentionNames) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (
          new RegExp(
            `(?:^|[\\s,([{"'])@${escaped}(?=$|[\\s.,!?:;)\\]}'"/\\\\]|[^\\p{L}\\p{N}_-])`,
            'iu',
          ).test(cleanText)
        ) {
          return true;
        }
      }
      for (const id of botIds) {
        if (
          /^\d{7,}$/.test(id) &&
          new RegExp(`(?:^|[\\s,([{"'])@\\+?${id}(?::\\d+)?(?=$|\\D)`).test(cleanText)
        ) {
          return true;
        }
      }
    }

    return false;
  }

  private async handleUpsertMessage(msg: WAMessage, upsertType?: string): Promise<void> {
    if (msg.messageStubType) {
      return;
    }
    const key = msg.key as (WAMessage['key'] & {
      remoteJidAlt?: string;
      participantAlt?: string;
    }) | undefined;
    const remoteJid = key?.remoteJid?.trim();
    const corrId = createCorrelationId('wa');
    if (!remoteJid) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        reason: 'missing_remote_jid',
      });
      return;
    }
    if (isBroadcastJid(remoteJid)) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: remoteJid,
        reason: 'broadcast_ignored',
      });
      return;
    }

    const msgTimestampMs = this.extractMessageTimestampMs(msg.messageTimestamp);
    const extracted = extractWhatsappMessageParts(msg);
    const isGroup = remoteJid.endsWith('@g.us');
    const rawSenderJid = (isGroup ? key?.participant : undefined) || remoteJid;
    let altJid = isGroup ? key?.participantAlt : key?.remoteJidAlt;
    if (!altJid && rawSenderJid.endsWith('@lid')) {
      try {
        altJid = (await this.sock?.signalRepository?.lidMapping?.getPNForLID?.(rawSenderJid)) ?? undefined;
      } catch {
        // Best-effort LID -> phone JID resolution.
      }
      if (!altJid) {
        const storedPn = await this.historyStore.getPnForLid(rawSenderJid);
        if (storedPn) altJid = `${storedPn}@s.whatsapp.net`;
      }
    }

    let groupInfo:
      | {
          readonly subject?: string;
          readonly participants: InboundParticipantInfo[];
          readonly botExtraIds?: ReadonlySet<string>;
        }
      | undefined;
    if (isGroup) {
      groupInfo = await this.resolveGroupInfo(remoteJid);
      if (!altJid && rawSenderJid.endsWith('@lid')) {
        altJid = this.lookupGroupParticipantPnJid(remoteJid, rawSenderJid);
      }
    }

    if (rawSenderJid.endsWith('@lid') && altJid) {
      const pnDigits = normalizeJidDigits(altJid);
      const lidDigits = normalizeJidDigits(rawSenderJid);
      if (pnDigits && lidDigits) {
        await this.historyStore.recordLidPnMappings([{ lid: lidDigits, pn: pnDigits }]);
      }
    }

    const messageId = key?.id ?? undefined;
    const ownerDigits =
      this.phoneNumber ?? (this.linkedJid ? normalizeJidDigits(this.linkedJid) : undefined);
    const lidDigits = this.linkedLid ? normalizeJidDigits(this.linkedLid) : undefined;
    const remoteAltDigits =
      !isGroup && key?.remoteJidAlt
        ? normalizeJidDigits(key.remoteJidAlt)
        : altJid && !isGroup
          ? normalizeJidDigits(altJid)
          : undefined;

    const rawDigits = normalizeJidDigits(rawSenderJid);
    const altDigits = altJid ? normalizeJidDigits(altJid) : '';
    const senderId = altDigits || rawDigits || rawSenderJid;

    const resolvedCanonical = await this.historyStore.resolveCanonicalChatId(
      remoteJid,
      !isGroup ? altJid : undefined,
    );
    const canonicalChatId = isGroup
      ? remoteJid
      : this.loopGuard.shouldProcessUpsertMessage({
            messageId,
            remoteJid,
            remoteAltDigits,
            fromMe: key?.fromMe ?? undefined,
            linkedOwnerDigits: ownerDigits,
            linkedLidDigits: lidDigits,
            text: extracted.text,
          }).isSelfChat
        ? ownerDigits
          ? `${ownerDigits}@s.whatsapp.net`
          : resolvedCanonical
        : resolvedCanonical;

    // 1. Check persistent and in-memory agent echo suppression BEFORE loopGuard/dedupe
    const isPersistentBotEcho =
      Boolean(messageId) && (await this.historyStore.wasSentByBot(messageId));
    const isMemBotIdEcho = this.loopGuard.wasSentByAgent(messageId);
    const isRecentTextEcho =
      Boolean(key?.fromMe) && this.loopGuard.wasRecentOutboundText(remoteJid, extracted.text);
    if (isMemBotIdEcho || isPersistentBotEcho || isRecentTextEcho) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: remoteJid,
        senderId,
        reason: isRecentTextEcho && !isMemBotIdEcho && !isPersistentBotEcho
          ? 'agent_echo_text_suppressed'
          : 'agent_echo_suppressed',
      });
      return;
    }

    // 2. Reject spoofed/non-fromMe messages whose sender JID/LID matches this bot itself
    const allBotIds = this.collectBotIdentitySet(groupInfo?.botExtraIds);
    if (
      !key?.fromMe &&
      (this.matchesBotIdentity(rawSenderJid, allBotIds) ||
        (altJid ? this.matchesBotIdentity(altJid, allBotIds) : false))
    ) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: remoteJid,
        senderId,
        reason: 'self_sender_ignored',
      });
      return;
    }

    const decision = this.loopGuard.shouldProcessUpsertMessage({
      messageId,
      remoteJid,
      remoteAltDigits,
      fromMe: key?.fromMe ?? undefined,
      linkedOwnerDigits: ownerDigits,
      linkedLidDigits: lidDigits,
      text: extracted.text,
    });

    if (!decision.accept) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: remoteJid,
        senderId,
        reason: decision.reason ?? 'loop_guard_rejected',
      });
      return;
    }

    // 3. Deduplicate replayed inbound message IDs (in-memory + delivered archive)
    if (messageId && !extracted.pollUpdate) {
      const dedupeKey = `${canonicalChatId}:${messageId}`;
      const alreadyProcessed =
        !this.trackProcessedInboundId(dedupeKey) ||
        (await this.historyStore.wasDelivered(canonicalChatId, messageId));
      if (alreadyProcessed) {
        this.getLogger()?.log('dropped', {
          corrId,
          channelId: this.id,
          chatId: remoteJid,
          senderId,
          reason: 'duplicate_replayed_message',
        });
        return;
      }
    }

    // 4. Resolve sender display name from pushName -> contact directory -> group participants
    const participantMatch = groupInfo?.participants.find((p) => {
      const pJidDigits = normalizeJidDigits(p.jid);
      const pSenderDigits = normalizeJidDigits(p.senderId);
      return (
        (rawDigits && (pJidDigits === rawDigits || pSenderDigits === rawDigits)) ||
        (altDigits && (pJidDigits === altDigits || pSenderDigits === altDigits))
      );
    });
    const knownContactName =
      msg.pushName?.trim() ||
      (await this.historyStore.getContactName(senderId)) ||
      (await this.historyStore.getContactName(rawSenderJid)) ||
      participantMatch?.name?.trim();

    if (knownContactName && !key?.fromMe) {
      await this.historyStore.recordContacts([
        {
          id: rawSenderJid,
          phoneNumber: altDigits ? `${altDigits}@s.whatsapp.net` : undefined,
          notify: knownContactName,
        },
      ]);
    }

    const contactDirectory = await this.historyStore.getContactDirectory();
    const resolveMentions = (
      rawText: string,
      participants?: readonly InboundParticipantInfo[],
      extraBotIds?: ReadonlySet<string>,
    ): string =>
      resolveInboundWhatsappMentions(rawText, {
        agentName: this.agentName,
        botIds: Array.from(this.collectBotIdentitySet(extraBotIds)),
        participants,
        extraLabelByDigits: contactDirectory,
      });

    const readableText = resolveMentions(
      extracted.text,
      groupInfo?.participants,
      groupInfo?.botExtraIds,
    );

    const wasMentioned = isGroup
      ? await this.isGroupMessageAddressedToBot({
          text: extracted.text,
          mentionedJids: extracted.mentionedJids,
          quotedParticipant: extracted.quotedParticipant,
          quotedStanzaId: extracted.quotedStanzaId,
          fromMe: Boolean(key?.fromMe),
          extraBotIds: groupInfo?.botExtraIds,
        })
      : true;

    // Record live DM/group messages (including unmentioned group chatter & manual owner phone messages)
    // into WhatsappHistoryStore before filtering, skipping bot echoes and ALL view-once messages.
    const isViewOnceMessage = Boolean(extracted.isViewOnce || extracted.media?.viewOnce);
    const historyBody = isViewOnceMessage
      ? ''
      : readableText.trim()
        ? readableText.trim()
        : this.formatHistoryMessageText(extracted);
    if (messageId && historyBody && !isViewOnceMessage) {
      const recordedSenderName = key?.fromMe
        ? isGroup
          ? msg.pushName?.trim() || 'Account owner (phone)'
          : this.agentName
        : knownContactName;
      await this.historyStore.recordMessages([
        {
          id: messageId,
          chatId: canonicalChatId,
          senderId: key?.fromMe ? ownerDigits || senderId : senderId,
          ...(recordedSenderName ? { senderName: recordedSenderName } : {}),
          fromMe: Boolean(key?.fromMe),
          sentByBot: false,
          ...(isGroup ? { wasMentioned } : {}),
          text: historyBody,
          timestamp: msgTimestampMs,
        },
      ]);
    }

    if (upsertType === 'append' && this.connectedAt && msgTimestampMs < this.connectedAt - 60_000) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: remoteJid,
        senderId,
        reason: 'history_replay_ignored',
      });
      return;
    }

    if (extracted.pollUpdate) {
      const partMap = isGroup ? this.groupParticipantsCache.get(remoteJid) : undefined;
      const participantKey = normalizeJidDigits(senderId) || rawSenderJid.toLowerCase();
      const cachedParticipant = partMap?.get(participantKey);
      const voterLabel = knownContactName || cachedParticipant?.name || senderId;
      const voterJid = key?.fromMe
        ? this.linkedJid || this.sock?.user?.id || rawSenderJid
        : rawSenderJid;
      const voterCandidates = [
        rawSenderJid,
        altJid,
        this.linkedJid,
        this.linkedLid,
        this.sock?.user?.id,
        this.sock?.user?.lid,
      ].filter((v): v is string => Boolean(v));
      const creatorCandidates = [
        this.linkedJid,
        this.linkedLid,
        this.sock?.user?.id,
        this.sock?.user?.lid,
      ].filter((v): v is string => Boolean(v));

      this.pollStore.recordPollVoteUpdate({
        pollUpdate: extracted.pollUpdate,
        voterJid,
        voterLabel,
        voterJidCandidates: voterCandidates,
        creatorJidCandidates: creatorCandidates,
      });
      return;
    }

    if (extracted.pollCreation && messageId) {
      this.pollStore.recordPollCreation({
        pollId: messageId,
        chatId: remoteJid,
        creatorJid: key?.fromMe
          ? this.linkedJid || this.sock?.user?.id || rawSenderJid
          : rawSenderJid,
        question: extracted.pollCreation.question,
        options: extracted.pollCreation.options,
        selectableCount: extracted.pollCreation.selectableCount,
        messageSecret: extracted.pollCreation.messageSecret,
        now: msgTimestampMs,
      });
    }

    const senderAliases = Array.from(
      new Set(
        [rawSenderJid, rawDigits, altJid, altDigits].filter(
          (v): v is string => typeof v === 'string' && v.trim().length > 0,
        ),
      ),
    );

    // OpenClaw-style batching key:
    // - 1-to-1 DMs batch per canonical chat
    // - Group chats batch per (group, sender) so distinct speakers stay separate
    const debounceKey = isGroup
      ? `whatsapp:${canonicalChatId}:${senderId}`
      : `whatsapp:${canonicalChatId}`;

    let groupName: string | undefined;
    let groupParticipants: InboundParticipantInfo[] | undefined;
    if (isGroup) {
      this.recordGroupParticipant(
        remoteJid,
        rawSenderJid,
        senderId,
        knownContactName || undefined,
      );
      groupInfo = await this.resolveGroupInfo(remoteJid);
      groupName = groupInfo.subject;
      groupParticipants = groupInfo.participants;
      await this.pairing.recordObservedGroup({
        channelId: this.id,
        chatId: remoteJid,
        name: groupName,
        senderId,
        senderName: knownContactName || undefined,
      });

      const groupActivation = await this.pairing.getGroupActivation(this.id, remoteJid);
      const shouldAddress =
        wasMentioned ||
        (groupActivation === 'always' && !key?.fromMe) ||
        this.debouncer.hasPending(debounceKey);

      if (!shouldAddress) {
        this.getLogger()?.log('dropped', {
          corrId,
          channelId: this.id,
          chatId: remoteJid,
          senderId,
          reason: key?.fromMe ? 'owner_phone_message_not_mentioned' : 'not_mentioned',
        });
        return;
      }
    }

    const preAccess = await this.pairing.checkAccess({
      channelId: this.id,
      senderId,
      senderAliases,
      isSelfChat: decision.isSelfChat,
      isGroup,
      chatId: remoteJid,
      fromMe: Boolean(key?.fromMe),
    });

    if (isGroup && !preAccess.allowed) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: remoteJid,
        senderId,
        reason: preAccess.reason,
      });
      return;
    }

    const downloadResult = await downloadWhatsappAttachmentsDetailed({
      msg,
      extracted,
      downloadMedia: this.downloadMedia,
      reuploadRequest: this.sock?.updateMediaMessage,
      mediaMaxMb: this.mediaMaxMb,
    });
    const attachments = downloadResult.attachments;
    const unavailableNotice = downloadResult.unavailableNotice;

    const combinedBaseText = [extracted.text.trim(), unavailableNotice].filter(Boolean).join('\n');
    if (!combinedBaseText && attachments.length === 0) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: remoteJid,
        senderId,
        reason: 'empty_message',
      });
      return;
    }

    // Re-translate with refreshed group participants if groupMetadata loaded new names above.
    const resolvedBodyText = isGroup
      ? resolveMentions(extracted.text, groupParticipants, groupInfo?.botExtraIds)
      : readableText;
    const finalText = [resolvedBodyText.trim(), unavailableNotice].filter(Boolean).join('\n');

    let replyContext: InboundReplyContext | undefined;
    if (extracted.quoted) {
      const q = extracted.quoted;
      const qDigits = q.participant ? normalizeJidDigits(q.participant) : '';
      const qParticipantMatch = q.participant
        ? groupParticipants?.find(
            (p) =>
              normalizeJidDigits(p.jid) === qDigits || normalizeJidDigits(p.senderId) === qDigits,
          )
        : undefined;
      const qParticipantName =
        qParticipantMatch?.name ||
        (qDigits ? contactDirectory[qDigits] : undefined) ||
        (q.participant && this.matchesBotIdentity(q.participant, allBotIds)
          ? this.agentName
          : undefined);
      const qText = q.text
        ? resolveMentions(q.text, groupParticipants, groupInfo?.botExtraIds)
        : undefined;
      const qMediaSummary = q.media
        ? `${q.media.viewOnce ? 'view-once ' : ''}${q.media.ptv ? 'video note' : q.media.ptt ? 'voice note' : q.media.kind}${
            q.media.kind === 'document' ? ` (${q.media.filename})` : ''
          }`
        : undefined;
      if (qText || qMediaSummary) {
        replyContext = {
          ...(q.stanzaId ? { stanzaId: q.stanzaId } : {}),
          ...(q.participant ? { participant: q.participant } : {}),
          ...(qParticipantName ? { participantName: qParticipantName } : {}),
          ...(q.remoteJid ? { remoteJid: q.remoteJid } : {}),
          ...(qText ? { text: qText } : {}),
          ...(qMediaSummary ? { mediaSummary: qMediaSummary } : {}),
        };
      }
    }

    let sharedGroups: InboundSharedGroupInfo[] | undefined;
    let groupTranscriptAccess: InboundGroupTranscriptAccess | undefined;

    if (preAccess.allowed) {
      let accessibleGroups: InboundSharedGroupInfo[] = [];
      if (isGroup) {
        accessibleGroups = [{ chatId: remoteJid, name: groupName || 'WhatsApp Group' }];
      } else if (decision.isSelfChat) {
        accessibleGroups = await this.historyStore.listRecordedGroups();
      } else {
        const commonGroups = await this.historyStore.findSharedGroups([
          rawSenderJid,
          altJid,
          senderId,
          ...senderAliases,
        ]);
        if (commonGroups.length > 0) {
          sharedGroups = commonGroups;
          accessibleGroups = commonGroups;
        }
      }

      if (accessibleGroups.length > 0) {
        const allowedChatIds = new Set(accessibleGroups.map((g) => g.chatId));
        groupTranscriptAccess = {
          allowedGroups: accessibleGroups,
          getGroupStats: async (chatId) => {
            if (!allowedChatIds.has(chatId)) {
              return { messageCount: 0, todayCount: 0 };
            }
            return this.historyStore.getChatTranscriptStats(chatId);
          },
          readTranscript: async (query) => {
            if (!allowedChatIds.has(query.chatId)) {
              return {
                messages: [],
                totalMatched: 0,
                truncated: false,
                effectiveRangeLabel: 'unauthorized group',
              };
            }
            const rawResult = await this.historyStore.queryGroupTranscript(query);
            const liveContacts = await this.historyStore.getContactDirectory();
            const targetParticipants = this.getGroupParticipantsForPrompt(query.chatId);
            const botIdsList = Array.from(
              this.collectBotIdentitySet(this.groupBotIdsCache.get(query.chatId)),
            );
            return {
              ...rawResult,
              messages: rawResult.messages.map((m) => ({
                ...m,
                text: resolveInboundWhatsappMentions(m.text, {
                  agentName: this.agentName,
                  botIds: botIdsList,
                  participants: targetParticipants,
                  extraLabelByDigits: liveContacts,
                }),
              })),
            };
          },
        };
      }
    }

    const forwardContext: InboundForwardContext | undefined = extracted.forwarded
      ? {
          isForwarded: true,
          ...(extracted.forwarded.forwardingScore ? { forwardingScore: extracted.forwarded.forwardingScore } : {}),
          ...(extracted.forwarded.isFrequentlyForwarded ? { isFrequentlyForwarded: true } : {}),
          ...(extracted.forwarded.newsletterName ? { newsletterName: extracted.forwarded.newsletterName } : {}),
          ...(extracted.forwarded.newsletterJid ? { newsletterJid: extracted.forwarded.newsletterJid } : {}),
        }
      : undefined;

    let forwardAccess: InboundForwardAccess | undefined;
    if (preAccess.allowed) {
      const targetMap = new Map<string, InboundForwardTarget>();
      targetMap.set(remoteJid, {
        chatId: remoteJid,
        label: isGroup ? groupName || 'Current group' : decision.isSelfChat ? 'Self chat' : 'Current chat',
        isGroup,
      });
      if (decision.isSelfChat) {
        const groups = await this.historyStore.listRecordedGroups();
        for (const g of groups) {
          if (!targetMap.has(g.chatId)) {
            targetMap.set(g.chatId, { chatId: g.chatId, label: g.name, isGroup: true });
          }
        }
        const summaryList = await this.pairing.getSummary([this.id]).catch(() => []);
        const waSummary = summaryList.find((s) => s.channelId === this.id);
        for (const entry of waSummary?.allowFrom ?? []) {
          const digits = normalizeJidDigits(entry);
          if (!digits) continue;
          const dmJid = `${digits}@s.whatsapp.net`;
          if (!targetMap.has(dmJid)) {
            const label = contactDirectory[digits] || `+${digits}`;
            targetMap.set(dmJid, { chatId: dmJid, label, isGroup: false });
          }
        }
      }
      const allowedTargets = Array.from(targetMap.values());
      const quotedRaw = extracted.quoted?.rawQuotedMessage;
      const quotedMeta = extracted.quoted;
      const currentMsgSnapshot = msg;
      forwardAccess = {
        allowedTargets,
        forwardMessage: async ({ targetChatId, sourceMessageId, force }) => {
          if (!this.sock) {
            return { ok: false, error: 'WhatsApp socket is not connected.' };
          }
          if (!targetMap.has(targetChatId)) {
            return { ok: false, error: `Target chat "${targetChatId}" is not authorized for forwarding.` };
          }
          let sourceMsg: WAMessage | undefined;
          const lookupId = sourceMessageId?.trim();
          if (lookupId) {
            sourceMsg = this.recentInboundMessages.get(lookupId);
            if (!sourceMsg && currentMsgSnapshot.key?.id === lookupId) {
              sourceMsg = currentMsgSnapshot;
            }
            if (!sourceMsg && quotedRaw && quotedMeta?.stanzaId === lookupId) {
              sourceMsg = {
                key: {
                  id: quotedMeta.stanzaId,
                  remoteJid: quotedMeta.remoteJid ?? remoteJid,
                  participant: quotedMeta.participant,
                  fromMe: false,
                },
                message: quotedRaw,
              } as WAMessage;
            }
          } else if (quotedRaw) {
            sourceMsg = {
              key: {
                id: quotedMeta?.stanzaId,
                remoteJid: quotedMeta?.remoteJid ?? remoteJid,
                participant: quotedMeta?.participant,
                fromMe: false,
              },
              message: quotedRaw,
            } as WAMessage;
          } else {
            sourceMsg = currentMsgSnapshot;
          }
          if (!sourceMsg) {
            return {
              ok: false,
              error: `Message "${lookupId ?? ''}" is not available in recent cache to forward. Reply to/quote the message you want forwarded and try again.`,
            };
          }
          return forwardWhatsappMessage({
            sock: this.sock,
            targetChatId,
            sourceMessage: sourceMsg,
            loopGuard: this.loopGuard,
            force: force ?? true,
          });
        },
      };
    }

    const activePolls = this.pollStore.listActivePolls(remoteJid);

    await this.debouncer.enqueue({
      debounceKey,
      chatId: remoteJid,
      canonicalChatId,
      senderId,
      senderAliases,
      senderName: knownContactName || undefined,
      messageId,
      isGroup,
      groupName,
      groupParticipants:
        groupParticipants && groupParticipants.length > 0 ? groupParticipants : undefined,
      totalParticipantCount:
        isGroup && groupParticipants ? groupParticipants.length + 1 : undefined,
      extraBotIds: groupInfo?.botExtraIds,
      sharedGroups,
      groupTranscriptAccess,
      activePolls: activePolls.length > 0 ? activePolls : undefined,
      wasMentioned: wasMentioned || (isGroup && this.debouncer.hasPending(debounceKey)),
      fromMe: Boolean(key?.fromMe),
      isSelfChat: decision.isSelfChat,
      text: finalText,
      replyContext,
      forwardContext,
      forwardAccess,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: msgTimestampMs,
      msg,
    });
  }

  private async flushBufferedTurn(items: readonly BufferedWhatsappTurn[]): Promise<void> {
    if (items.length === 0) return;
    const latest = items[items.length - 1]!;
    const first = items[0]!;
    const batchIds = Array.from(
      new Set(items.map((i) => i.messageId).filter((id): id is string => Boolean(id))),
    );
    const batchIdSet = new Set(batchIds);

    const combinedText = items
      .map((i) => i.text.trim())
      .filter((t) => t.length > 0)
      .join('\n');

    const mergedAttachments = items.flatMap((i) => i.attachments ?? []);
    if (!combinedText && mergedAttachments.length === 0) {
      return;
    }

    const preAccess = await this.pairing.checkAccess({
      channelId: this.id,
      senderId: latest.senderId,
      senderAliases: latest.senderAliases,
      isSelfChat: latest.isSelfChat,
      isGroup: latest.isGroup,
      chatId: latest.chatId,
      fromMe: latest.fromMe,
    });

    const corrId = createCorrelationId('wa');
    if (latest.isGroup && !preAccess.allowed) {
      this.getLogger()?.log('dropped', {
        corrId,
        channelId: this.id,
        chatId: latest.chatId,
        senderId: latest.senderId,
        reason: preAccess.reason,
      });
      return;
    }

    let syncedHistory: WhatsappHistoryRecord[] | undefined;
    let undeliveredHistory: WhatsappHistoryRecord[] | undefined;

    if (preAccess.allowed) {
      if (
        first.msg.key &&
        first.messageId &&
        this.sock?.fetchMessageHistory &&
        (await this.historyStore.needsOnDemandSync(latest.canonicalChatId))
      ) {
        await this.historyStore.markOnDemandSynced(latest.canonicalChatId);
        const waitPromise = this.historyStore.waitForChatSync(latest.canonicalChatId, 1_200);
        try {
          await this.sock.fetchMessageHistory(50, first.msg.key, first.timestamp);
          await waitPromise;
        } catch {
          // Best-effort on-demand history fetch.
        }
      }

      const contactDir = await this.historyStore.getContactDirectory();
      const botIdsList = Array.from(this.collectBotIdentitySet(latest.extraBotIds));
      const translateHistory = (records: WhatsappHistoryRecord[]): WhatsappHistoryRecord[] =>
        records.map((m) => ({
          ...m,
          text: resolveInboundWhatsappMentions(m.text, {
            agentName: this.agentName,
            botIds: botIdsList,
            participants: latest.groupParticipants,
            extraLabelByDigits: contactDir,
          }),
        }));

      const fullHistory = (await this.historyStore.getMessages(latest.canonicalChatId)).filter(
        (m) => !batchIdSet.has(m.id),
      );
      if (fullHistory.length > 0) {
        syncedHistory = translateHistory(fullHistory);
      }

      const unseen = (
        await this.historyStore.getUndeliveredMessages(latest.canonicalChatId)
      ).filter((m) => !batchIdSet.has(m.id));
      if (unseen.length > 0) {
        undeliveredHistory = translateHistory(unseen);
      }
    }

    const activePolls = this.pollStore.listActivePolls(latest.chatId);
    const botPhoneDigits =
      this.phoneNumber ?? (this.linkedJid ? normalizeJidDigits(this.linkedJid) : undefined);
    const botLidDigits = this.linkedLid ? normalizeJidDigits(this.linkedLid) : undefined;

    const debounceWaitedMs = Math.max(0, Date.now() - first.timestamp);
    this.getLogger()?.log('debounce_flush', {
      corrId,
      channelId: this.id,
      chatId: latest.chatId,
      senderId: latest.senderId,
      data: {
        batchSize: items.length,
        attachments: mergedAttachments.length,
      },
    });

    const sendComposing = (): void => {
      void this.sock?.sendPresenceUpdate?.('composing', latest.chatId).catch(() => undefined);
    };
    sendComposing();
    const COMPOSING_KEEPALIVE_MS = 8_000;
    const presenceTimer = setInterval(() => {
      sendComposing();
      this.getLogger()?.log('presence_keepalive', {
        corrId,
        channelId: this.id,
        chatId: latest.chatId,
        data: { presence: 'composing' },
      });
    }, COMPOSING_KEEPALIVE_MS);
    presenceTimer.unref?.();

    this.rememberInboundMessage(latest.msg);
    try {
      if (!this.modelTarget) {
        this.getLogger()?.log('error', {
          corrId,
          channelId: this.id,
          chatId: latest.chatId,
          reason: 'missing_model_target',
          detail: 'WhatsApp replies are disabled until a model is selected in Apps & Plugins -> WhatsApp.',
        });
        await this.send({
          channelId: this.id,
          chatId: latest.chatId,
          replyToMessageId: latest.messageId,
          text: 'No model is selected for WhatsApp yet. Choose a model under *Apps & Plugins → WhatsApp* to enable replies.',
        }).catch(() => undefined);
        await this.historyStore.markDelivered(latest.canonicalChatId, batchIds).catch(() => undefined);
        return;
      }

      await this.gateway.handleInbound({
        channelId: this.id,
        correlationId: corrId,
        debounceWaitedMs,
        chatId: latest.chatId,
        canonicalChatId: latest.canonicalChatId,
        senderId: latest.senderId,
        senderAliases: latest.senderAliases,
        senderName: latest.senderName,
        agentName: this.agentName,
        botPhoneDigits: botPhoneDigits || undefined,
        botLidDigits: botLidDigits || undefined,
        messageId: latest.messageId,
        isGroup: latest.isGroup,
        groupName: latest.groupName,
        groupParticipants: latest.groupParticipants,
        totalParticipantCount: latest.totalParticipantCount,
        sharedGroups: latest.sharedGroups,
        groupTranscriptAccess: latest.groupTranscriptAccess,
        syncedHistory,
        undeliveredHistory,
        onHistoryDelivered: async (ids) => {
          await this.historyStore.markDelivered(latest.canonicalChatId, [...ids, ...batchIds]);
        },
        activePolls: activePolls.length > 0 ? activePolls : latest.activePolls,
        wasMentioned: items.some((i) => i.wasMentioned),
        fromMe: latest.fromMe,
        isSelfChat: latest.isSelfChat,
        text: combinedText,
        replyContext: latest.replyContext,
        forwardContext: latest.forwardContext,
        forwardAccess: latest.forwardAccess,
        attachments: mergedAttachments.length > 0 ? mergedAttachments : undefined,
        timestamp: latest.timestamp,
        modelTarget: this.modelTarget,
        disableFallback: true,
        raw: latest.msg,
      });
    } finally {
      clearInterval(presenceTimer);
      void this.sock?.sendPresenceUpdate?.('paused', latest.chatId).catch(() => undefined);
    }
  }

  private getLogger(): GatewayLogger | undefined {
    const maybe = (this.gateway as unknown as { logger?: GatewayLogger }).logger;
    return maybe;
  }
}
