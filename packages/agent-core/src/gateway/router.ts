/**
 * OpenClaw-inspired `AgentGateway`:
 * - Maps `(channelId, chatId)` -> canonical session `gw:<channelId>:<chatId>`
 * - Serializes concurrent inbound turns per `sessionId` via FIFO execution queues
 * - Enforces `PairingStore` (`pairing` | `allowlist` | `open`) before touching AgentEngine
 * - Stages inbound media/files via Phase 9A `processAndStageUpload` + `buildAttachmentContext`
 * - Runs `AgentEngine.run()` / `resume()` and returns chunked replies + newly created workspace files
 */

import { detectMagicSignature } from '../api/service/fileMagic.js';
import {
  buildAttachmentContext,
  processAndStageUpload,
} from '../api/service/files.js';
import type { UploadedFileRef } from '../api/service/types.js';
import type { AgentEngine } from '../loop/engine.js';
import type { MemoryManager } from '../memory/index.js';
import {
  formatViewOnceMediaReminder,
  normalizeAttachmentToBlocks,
  wrapInSystemReminder,
} from '../prompts/attachments.js';
import type { PromptSection } from '../prompts/defaults.js';
import { selectFallbackModel, selectPreferredModel } from '../providers/catalog.js';
import type { ContentBlock, ImageMediaType, Message, ToolUseBlock } from '../types/messages.js';
import type { LoopState } from '../types/state.js';
import { processImageForModel } from '../utils/imageProcessor.js';
import type { ConnectorManager } from './connectors.js';
import { buildWhatsappPromptSections } from './channels/whatsapp/prompts.js';
import { createWhatsappGroupTranscriptTools } from './channels/whatsapp/tools.js';
import {
  BackgroundTaskManager,
  createBackgroundTaskTools,
  formatDurationShort,
  isActiveTaskStatus,
  type BackgroundTaskAnnounceResult,
  type BackgroundTaskInternalEvent,
} from './backgroundTasks.js';
import { buildCoordinatorPromptSection } from './coordinatorPrompts.js';
import {
  DEFAULT_QUEUE_CAP,
  PRIORITY_BACKGROUND,
  PRIORITY_FOREGROUND,
  PriorityLaneScheduler,
  SteeringGate,
  type SteeringMailItem,
} from './lanes.js';
import {
  formatPairingChallengeReply,
  PairingStore,
} from './pairing.js';
import type {
  ChannelAdapter,
  ChannelId,
  ChannelStatusSnapshot,
  GatewayInboundSink,
  InboundEnvelope,
  InboundHistoryMessage,
  OutboundAttachment,
  OutboundMessage,
} from './types.js';

import {
  createSendFileTool,
  MAX_OUTBOUND_FILES_PER_TURN,
  MAX_OUTBOUND_FILE_BYTES,
} from './sendFile.js';
import {
  createCorrelationId,
  GatewayLogger,
  type GatewayErrorRecord,
  type GatewayHealthSnapshot,
} from './logger.js';

const DEFAULT_GATEWAY_MAX_TURNS_PER_TURN = 6;
const DEFAULT_GATEWAY_TURN_TIMEOUT_MS = 180_000;
const DEFAULT_DELIVERY_RETRIES = 3;
const DEFAULT_DELIVERY_RETRY_BASE_MS = 40;
const MODEL_DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000;
const GATEWAY_CONTROL_CMD_REGEX = /^(?:@[\w.-]+\s+)?\/(stop|reset|new|tasks)(?:\s+([\s\S]*))?$/i;

const MAX_SEEDED_HISTORY_MESSAGES = 60;
const MAX_SEEDED_HISTORY_CHARS = 18_000;
const MAX_DIGEST_CHARS = 3_000;

function formatHistoryTimestamp(tsMs: number): string {
  const safeTs = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : Date.now();
  return new Date(safeTs).toISOString().slice(0, 16).replace('T', ' ');
}

function formatSingleHistoryLine(
  msg: InboundHistoryMessage,
  isGroup: boolean,
  agentName: string,
): string {
  const time = formatHistoryTimestamp(msg.timestamp);
  if (isGroup) {
    const speaker = msg.fromMe
      ? agentName
      : msg.senderName?.trim()
        ? `${msg.senderName.trim()} (${msg.senderId})`
        : msg.senderId;
    return `[${time}] [${speaker}]: ${msg.text}`;
  }
  const speaker = msg.fromMe
    ? agentName
    : msg.senderName?.trim() || msg.senderId;
  return `[${time}] ${speaker}: ${msg.text}`;
}

function buildSeededWhatsappHistory(params: {
  readonly history: readonly InboundHistoryMessage[];
  readonly isGroup: boolean;
  readonly agentName: string;
  readonly currentContentBlocks: readonly ContentBlock[];
  readonly currentTimestamp: number;
}): {
  readonly initialMessages: Message[];
  readonly syncedHistoryDigest?: string;
  readonly includedIds: string[];
} {
  const sorted = [...params.history]
    .filter((m) => m.text && m.text.trim().length > 0)
    .sort((a, b) => a.timestamp - b.timestamp);

  const includedIds = sorted
    .map((m) => m.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  if (sorted.length === 0) {
    return {
      initialMessages: [
        {
          role: 'user',
          content: params.currentContentBlocks,
          timestamp: params.currentTimestamp,
        },
      ],
      includedIds: [],
    };
  }

  // Split into recent seeded window (within message/char budget) and older digest
  const recentWindow: InboundHistoryMessage[] = [];
  let charBudget = 0;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const item = sorted[i]!;
    if (recentWindow.length >= MAX_SEEDED_HISTORY_MESSAGES) break;
    if (recentWindow.length > 0 && charBudget + item.text.length > MAX_SEEDED_HISTORY_CHARS) {
      break;
    }
    recentWindow.unshift(item);
    charBudget += item.text.length;
  }

  const overflowCount = sorted.length - recentWindow.length;
  const overflowItems = overflowCount > 0 ? sorted.slice(0, overflowCount) : [];
  const digestLines: string[] = [];
  let digestChars = 0;
  for (const item of overflowItems) {
    const line = formatSingleHistoryLine(item, params.isGroup, params.agentName).slice(0, 220);
    if (digestChars + line.length + 1 > MAX_DIGEST_CHARS) break;
    digestLines.push(line);
    digestChars += line.length + 1;
  }

  // Build strict alternating user / assistant message turns from recentWindow
  const coalesced: Array<{ role: 'user' | 'assistant'; text: string; timestamp: number }> = [];
  for (const m of recentWindow) {
    const role: 'user' | 'assistant' = m.fromMe ? 'assistant' : 'user';
    const text =
      role === 'assistant'
        ? m.text.trim()
        : formatSingleHistoryLine(m, params.isGroup, params.agentName);
    const prev = coalesced[coalesced.length - 1];
    if (prev && prev.role === role) {
      prev.text = `${prev.text}\n${text}`;
      prev.timestamp = m.timestamp;
    } else {
      coalesced.push({ role, text, timestamp: m.timestamp });
    }
  }

  // Ensure seeded conversation starts with a `user` message; fold any leading `assistant` turn into digest.
  while (coalesced.length > 0 && coalesced[0]!.role === 'assistant') {
    const leading = coalesced.shift()!;
    if (digestChars < MAX_DIGEST_CHARS) {
      const snippet = `${params.agentName} (earlier): ${leading.text}`.slice(0, 300);
      digestLines.push(snippet);
      digestChars += snippet.length + 1;
    }
  }

  // If the last historical turn is `user`, merge it into the current inbound `user` turn
  // so `initialMessages` strictly alternates and always ends with `user`.
  let trailingUserContext: string | undefined;
  if (coalesced.length > 0 && coalesced[coalesced.length - 1]!.role === 'user') {
    trailingUserContext = coalesced.pop()!.text;
  }

  const initialMessages: Message[] = coalesced.map((turn) => ({
    role: turn.role,
    content: [{ type: 'text', text: turn.text }],
    timestamp: turn.timestamp,
  }));

  const currentBlocks: ContentBlock[] = trailingUserContext
    ? [
        {
          type: 'text',
          text: `[Earlier synced messages in this WhatsApp chat]:\n${trailingUserContext}\n\n[Current message]:`,
        },
        ...params.currentContentBlocks,
      ]
    : [...params.currentContentBlocks];

  initialMessages.push({
    role: 'user',
    content: currentBlocks,
    timestamp: params.currentTimestamp,
  });

  const syncedHistoryDigest =
    digestLines.length > 0 ? digestLines.join('\n') : undefined;

  return {
    initialMessages,
    syncedHistoryDigest,
    includedIds,
  };
}

function buildUndeliveredHistoryBlocks(params: {
  readonly history: readonly InboundHistoryMessage[];
  readonly isGroup: boolean;
  readonly agentName: string;
  readonly currentContentBlocks: readonly ContentBlock[];
}): { readonly contentBlocks: ContentBlock[]; readonly includedIds: string[] } {
  const sorted = [...params.history]
    .filter((m) => m.text && m.text.trim().length > 0)
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_SEEDED_HISTORY_MESSAGES);

  const includedIds = sorted
    .map((m) => m.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  if (sorted.length === 0) {
    return {
      contentBlocks: [...params.currentContentBlocks],
      includedIds: [],
    };
  }

  const lines = sorted.map((m) => formatSingleHistoryLine(m, params.isGroup, params.agentName));
  return {
    contentBlocks: [
      {
        type: 'text',
        text: `[Recent WhatsApp messages in this chat since your last reply]:\n${lines.join('\n')}\n\n[Current message]:`,
      },
      ...params.currentContentBlocks,
    ],
    includedIds,
  };
}

export interface AgentGatewayOptions {
  readonly engine: AgentEngine;
  readonly pairing?: PairingStore;
  readonly connectors?: ConnectorManager;
  readonly defaultModelTarget?: string;
  /** Optional fast model target specifically for Coordinator (core) turns. */
  readonly coreModelTarget?: string;
  /** Optional model target specifically for Background Worker Agent turns. */
  readonly workerModelTarget?: string;
  /** Maximum additional tool/model loop iterations allowed per single core turn (default: 6). */
  readonly maxTurnsPerTurn?: number;
  /** Maximum wall-clock duration in ms allowed per single gateway turn before aborting (default: 180000). */
  readonly turnTimeoutMs?: number;
  /** Maximum pending queued items per session before summarize overflow triggers (default: 20). */
  readonly queueCap?: number;
  /** Number of retry attempts for outbound reply delivery (default: 3). */
  readonly deliveryRetries?: number;
  /** Base backoff delay in ms for outbound reply delivery retries (default: 40). */
  readonly deliveryRetryBaseMs?: number;
  /** Optional TTL in ms for caching discovered default model (default: 300000). */
  readonly modelCacheTtlMs?: number;
  /** Optional structured logger and health tracker. */
  readonly logger?: GatewayLogger;
  /** Optional custom background task manager (mainly for testing). */
  readonly backgroundTasks?: BackgroundTaskManager;
  readonly onTurnError?: (err: unknown, envelope: InboundEnvelope) => void;
}

interface ActiveTurnHandle {
  readonly controller: AbortController;
  readonly steeringGate: SteeringGate<InboundEnvelope>;
  reason?: 'stop' | 'reset' | 'timeout';
}

interface ParsedGatewayControlCommand {
  readonly command: 'stop' | 'reset' | 'new' | 'tasks';
  readonly arg?: string;
}

function parseGatewayControlCommand(text: string): ParsedGatewayControlCommand | undefined {
  const cleaned = text
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .trim();
  const match = GATEWAY_CONTROL_CMD_REGEX.exec(cleaned);
  if (!match?.[1]) return undefined;
  const arg = match[2]?.trim();
  return {
    command: match[1].toLowerCase() as ParsedGatewayControlCommand['command'],
    arg: arg && arg.length > 0 ? arg : undefined,
  };
}

/**
 * Ensures a loaded checkpoint ends cleanly on an `assistant` (or `user`) message
 * rather than an unfinished `tool` result or orphan `tool_use` call, preserving
 * provider alternation and preventing interrupted tool loops from hijacking the
 * next inbound chat message.
 */
export function sanitizeDanglingCheckpoint(state: LoopState, nowMs = Date.now()): {
  readonly state: LoopState;
  readonly changed: boolean;
} {
  const msgs = state.messages;
  if (msgs.length === 0) {
    return { state, changed: false };
  }
  const last = msgs[msgs.length - 1]!;
  if (last.role === 'tool') {
    return {
      changed: true,
      state: {
        ...state,
        messages: [
          ...msgs,
          {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: '(Previous tool task ended before completion. Respond directly to the user\'s next message without resuming the old task unless asked.)',
              },
            ],
            timestamp: nowMs,
          },
        ],
      },
    };
  }
  if (last.role === 'assistant') {
    const toolUses = last.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
    if (toolUses.length > 0) {
      return {
        changed: true,
        state: {
          ...state,
          messages: [
            ...msgs,
            {
              role: 'tool',
              content: toolUses.map((tu) => ({
                type: 'tool_result' as const,
                toolUseId: tu.id,
                name: tu.name,
                content: 'Previous run was interrupted before this tool finished.',
                isError: true,
              })),
              timestamp: nowMs,
            },
            {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: '(Previous tool task ended before completion. Respond directly to the user\'s next message without resuming the old task unless asked.)',
                },
              ],
              timestamp: nowMs,
            },
          ],
        },
      };
    }
  }
  return { state, changed: false };
}

export class AgentGateway implements GatewayInboundSink {
  public readonly engine: AgentEngine;
  public readonly pairing: PairingStore;
  public readonly connectors?: ConnectorManager;
  public readonly backgroundTasks: BackgroundTaskManager;
  public readonly logger: GatewayLogger;
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  private readonly laneScheduler: PriorityLaneScheduler<InboundEnvelope | undefined>;
  private readonly activeSessionAborts = new Map<string, ActiveTurnHandle>();
  private readonly sessionResetGenerations = new Map<string, number>();
  private readonly scopedMemoryManagers = new Map<string, MemoryManager>();
  private defaultModelTarget?: string;
  private coreModelTarget?: string;
  private workerModelTarget?: string;
  private readonly modelCacheTtlMs: number;
  private cachedDiscoveredModel?: { target: string; expiresAt: number };
  private inflightModelDiscovery?: Promise<string>;
  private readonly maxTurnsPerTurn: number;
  private readonly turnTimeoutMs: number;
  private readonly deliveryRetries: number;
  private readonly deliveryRetryBaseMs: number;
  private readonly onTurnError?: (err: unknown, envelope: InboundEnvelope) => void;

  public constructor(options: AgentGatewayOptions) {
    this.engine = options.engine;
    this.pairing = options.pairing ?? new PairingStore(options.engine.stateEnv);
    this.connectors = options.connectors;
    this.logger = options.logger ?? new GatewayLogger();
    this.defaultModelTarget = options.defaultModelTarget;
    this.coreModelTarget = options.coreModelTarget;
    this.workerModelTarget = options.workerModelTarget;
    this.modelCacheTtlMs = Math.max(0, options.modelCacheTtlMs ?? MODEL_DISCOVERY_CACHE_TTL_MS);
    this.maxTurnsPerTurn = Math.max(
      1,
      Math.floor(options.maxTurnsPerTurn ?? DEFAULT_GATEWAY_MAX_TURNS_PER_TURN),
    );
    this.turnTimeoutMs = Math.max(
      100,
      Math.floor(options.turnTimeoutMs ?? DEFAULT_GATEWAY_TURN_TIMEOUT_MS),
    );
    this.deliveryRetries = Math.max(0, Math.floor(options.deliveryRetries ?? DEFAULT_DELIVERY_RETRIES));
    this.deliveryRetryBaseMs = Math.max(
      5,
      Math.floor(options.deliveryRetryBaseMs ?? DEFAULT_DELIVERY_RETRY_BASE_MS),
    );
    this.onTurnError = options.onTurnError;
    this.laneScheduler = new PriorityLaneScheduler<InboundEnvelope | undefined>({
      cap: options.queueCap ?? DEFAULT_QUEUE_CAP,
      maxConcurrentPerLane: 1,
    });

    this.backgroundTasks =
      options.backgroundTasks ??
      new BackgroundTaskManager({
        engine: this.engine,
        stateEnv: this.engine.stateEnv,
        resolveModelTarget: () => this.resolveWorkerModelTarget(),
        resolveFallbackModelTarget: (primaryTarget) =>
          this.resolveFallbackModelTarget(primaryTarget),
        onInternalEvent: (event) => this.handleInternalBackgroundEvent(event),
      });
  }

  public setDefaultModelTarget(modelTarget: string): void {
    this.defaultModelTarget = modelTarget;
    this.cachedDiscoveredModel = undefined;
  }

  public setCoreModelTarget(modelTarget: string | undefined): void {
    this.coreModelTarget = modelTarget;
  }

  public setWorkerModelTarget(modelTarget: string | undefined): void {
    this.workerModelTarget = modelTarget;
  }

  public registerAdapter(adapter: ChannelAdapter): this {
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  public getAdapter<T extends ChannelAdapter = ChannelAdapter>(channelId: ChannelId): T | undefined {
    return this.adapters.get(channelId) as T | undefined;
  }

  public listAdapters(): ChannelAdapter[] {
    return Array.from(this.adapters.values());
  }

  public listStatuses(): ChannelStatusSnapshot[] {
    return Array.from(this.adapters.values()).map((adapter) => adapter.getStatus());
  }

  public getActiveQueueCount(): number {
    return this.laneScheduler.getActiveLaneCount();
  }

  public getActiveBackgroundTaskCount(): number {
    return this.backgroundTasks.getActiveCount();
  }

  public getHealthSnapshot(): GatewayHealthSnapshot {
    return this.logger.getHealthSnapshot();
  }

  public getRecentErrors(limit = 10): GatewayErrorRecord[] {
    return this.logger.getRecentErrors(limit);
  }

  public resolveSessionId(channelId: ChannelId, chatId: string): string {
    return `gw:${channelId}:${chatId}`;
  }

  public async stopAll(): Promise<void> {
    await Promise.allSettled([
      ...Array.from(this.adapters.values()).map((adapter) => adapter.stop()),
      this.backgroundTasks.stopAll(),
    ]);
    await this.laneScheduler.waitForAll();
  }

  private async resolveModelTarget(): Promise<string> {
    if (this.coreModelTarget) return this.coreModelTarget;
    if (this.defaultModelTarget) return this.defaultModelTarget;
    return this.discoverDefaultModelCached();
  }

  private async resolveWorkerModelTarget(): Promise<string> {
    if (this.workerModelTarget) return this.workerModelTarget;
    if (this.defaultModelTarget) return this.defaultModelTarget;
    return this.discoverDefaultModelCached();
  }

  private async resolveFallbackModelTarget(primaryTarget: string): Promise<string | undefined> {
    const models = await this.engine.catalog.listAllModels().catch(() => []);
    const fallback = selectFallbackModel(models, primaryTarget);
    if (fallback) {
      return `${fallback.provider}/${fallback.id}`;
    }
    if (this.workerModelTarget && this.workerModelTarget !== primaryTarget) {
      return this.workerModelTarget;
    }
    if (this.defaultModelTarget && this.defaultModelTarget !== primaryTarget) {
      return this.defaultModelTarget;
    }
    return undefined;
  }

  private async discoverDefaultModelCached(): Promise<string> {
    const now = Date.now();
    if (this.cachedDiscoveredModel && now < this.cachedDiscoveredModel.expiresAt) {
      return this.cachedDiscoveredModel.target;
    }
    if (this.inflightModelDiscovery) {
      return this.inflightModelDiscovery;
    }
    this.inflightModelDiscovery = (async () => {
      try {
        const models = await this.engine.catalog.listAllModels().catch(() => []);
        const preferred = selectPreferredModel(models);
        if (preferred) {
          const target = `${preferred.provider}/${preferred.id}`;
          if (this.modelCacheTtlMs > 0) {
            this.cachedDiscoveredModel = {
              target,
              expiresAt: Date.now() + this.modelCacheTtlMs,
            };
          }
          return target;
        }
        throw new Error('No configured LLM provider/model is available for gateway turns.');
      } finally {
        this.inflightModelDiscovery = undefined;
      }
    })();
    return this.inflightModelDiscovery;
  }

  private enqueueSession(
    sessionId: string,
    work: (overflowSummary?: string) => Promise<void>,
    options: {
      readonly priority?: -1 | 0 | 1;
      readonly protectFromQueueOverflow?: boolean;
      readonly summaryText?: string;
      readonly payload?: InboundEnvelope;
    } = {},
  ): Promise<void> {
    return this.laneScheduler.enqueue(sessionId, {
      priority: options.priority ?? PRIORITY_FOREGROUND,
      protectFromQueueOverflow: options.protectFromQueueOverflow ?? false,
      summaryText: options.summaryText,
      payload: options.payload,
      run: work,
    }).promise;
  }

  private async deliverMessage(
    envelope: InboundEnvelope,
    msg: OutboundMessage,
    corrId?: string,
  ): Promise<void> {
    const cid = corrId ?? envelope.correlationId ?? createCorrelationId('send');
    const sendStart = Date.now();
    let lastErr: unknown;

    for (let attempt = 0; attempt <= this.deliveryRetries; attempt++) {
      try {
        if (envelope.reply) {
          await envelope.reply(msg);
        } else {
          const adapter = this.adapters.get(envelope.channelId);
          if (!adapter) {
            throw new Error(`No registered channel adapter for "${envelope.channelId}".`);
          }
          await adapter.send(msg);
        }
        const durationMs = Date.now() - sendStart;
        this.logger.recordTiming('send', durationMs);
        this.logger.log('reply_send', {
          corrId: cid,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          durationMs,
          data: {
            ok: true,
            attempt: attempt + 1,
            attachments: msg.attachments?.length ?? 0,
          },
        });
        return;
      } catch (err) {
        lastErr = err;
        this.logger.log('reply_send', {
          corrId: cid,
          level: attempt < this.deliveryRetries ? 'warn' : 'error',
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          detail: err instanceof Error ? err.message : String(err),
          data: { ok: false, attempt: attempt + 1, maxAttempts: this.deliveryRetries + 1 },
        });
        if (attempt < this.deliveryRetries) {
          const delayMs = Math.min(2_000, this.deliveryRetryBaseMs * 2 ** attempt);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    this.logger.log('error', {
      corrId: cid,
      channelId: envelope.channelId,
      chatId: envelope.chatId,
      reason: 'delivery_failed',
      detail: lastErr instanceof Error ? lastErr.message : String(lastErr),
    });
    throw lastErr;
  }

  private resolveScopedMemoryManager(envelope: InboundEnvelope): MemoryManager {
    const chatKey = (envelope.canonicalChatId?.trim() || envelope.chatId).trim();
    const scopeKind = envelope.isGroup ? 'group' : 'dm';
    const scopeKey = `${envelope.channelId}_${scopeKind}_${chatKey}`;
    let manager = this.scopedMemoryManagers.get(scopeKey);
    if (!manager) {
      manager = this.engine.createScopedMemoryManager(scopeKey);
      this.scopedMemoryManagers.set(scopeKey, manager);
    }
    return manager;
  }

  public async handleInbound(rawEnvelope: InboundEnvelope): Promise<void> {
    const corrId = rawEnvelope.correlationId ?? createCorrelationId('gw');
    const envelope: InboundEnvelope =
      rawEnvelope.correlationId === corrId ? rawEnvelope : { ...rawEnvelope, correlationId: corrId };

    this.logger.log('received', {
      corrId,
      channelId: envelope.channelId,
      chatId: envelope.chatId,
      senderId: envelope.senderId,
      data: {
        isGroup: Boolean(envelope.isGroup),
        hasAttachments: Boolean(envelope.attachments && envelope.attachments.length > 0),
        textLength: envelope.text.length,
      },
    });
    if (typeof envelope.debounceWaitedMs === 'number') {
      this.logger.recordTiming('debounce', envelope.debounceWaitedMs);
    }

    const access = await this.pairing.checkAccess({
      channelId: envelope.channelId,
      senderId: envelope.senderId,
      senderAliases: envelope.senderAliases,
      isSelfChat: envelope.isSelfChat,
      isGroup: envelope.isGroup,
      chatId: envelope.chatId,
      fromMe: envelope.fromMe,
    });

    this.logger.log('access_decision', {
      corrId,
      channelId: envelope.channelId,
      chatId: envelope.chatId,
      senderId: envelope.senderId,
      reason: access.allowed ? 'allowed' : access.reason ?? 'denied',
      data: { allowed: access.allowed },
    });

    if (!access.allowed) {
      if (access.reason === 'pairing_required' && !envelope.isGroup) {
        const upsert = await this.pairing.upsertPairingRequest({
          channelId: envelope.channelId,
          senderId: envelope.senderId,
          senderAliases: envelope.senderAliases,
          chatId: envelope.chatId,
          senderName: envelope.senderName,
        });
        if (upsert.created && upsert.request) {
          await this.deliverMessage(
            envelope,
            {
              channelId: envelope.channelId,
              chatId: envelope.chatId,
              replyToMessageId: envelope.messageId,
              text: formatPairingChallengeReply({
                channelId: envelope.channelId,
                senderId: envelope.senderId,
                code: upsert.request.code,
              }),
            },
            corrId,
          ).catch(() => undefined);
        }
      } else {
        this.logger.log('dropped', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          senderId: envelope.senderId,
          reason: access.reason ?? 'access_denied',
        });
      }
      return;
    }

    const sessionChatKey = envelope.canonicalChatId?.trim() || envelope.chatId;
    const sessionId = this.resolveSessionId(envelope.channelId, sessionChatKey);

    const controlCmd = parseGatewayControlCommand(envelope.text);
    if (controlCmd) {
      await this.handleControlCommand(sessionId, controlCmd, envelope);
      return;
    }

    // OpenClaw-style mid-run steering: try admitting plain text follow-ups into an active
    // turn's SteeringGate first. If paused/closed/full (or if the message carries attachments),
    // fall back cleanly to the foreground priority queue.
    const activeTurn = this.activeSessionAborts.get(sessionId);
    const hasAttachments = Boolean(envelope.attachments && envelope.attachments.length > 0);
    if (activeTurn && !hasAttachments && envelope.text.trim().length > 0) {
      const speakerLabel = envelope.senderName
        ? `${envelope.senderName} (${envelope.senderId})`
        : envelope.senderId;
      const steerText = envelope.isGroup
        ? `[${speakerLabel}]: ${envelope.text}`
        : envelope.text;
      const admitted = activeTurn.steeringGate.tryAdmit({
        id: envelope.messageId || `steer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: steerText,
        receivedAt: envelope.timestamp ?? Date.now(),
        source: 'user',
        payload: envelope,
      });
      if (admitted) {
        this.logger.log('steered', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          senderId: envelope.senderId,
        });
        return;
      }
    }

    const queuedGeneration = this.sessionResetGenerations.get(sessionId) ?? 0;
    const summaryText = envelope.senderName
      ? `${envelope.senderName}: ${envelope.text}`
      : envelope.text;
    this.logger.log('queued', {
      corrId,
      channelId: envelope.channelId,
      chatId: envelope.chatId,
      senderId: envelope.senderId,
      data: { pendingInLane: this.laneScheduler.getPendingCount(sessionId) + 1 },
    });
    await this.enqueueSession(
      sessionId,
      async (overflowSummary) => {
        if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== queuedGeneration) {
          this.logger.log('dropped', {
            corrId,
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            reason: 'stale_generation',
          });
          return;
        }
        await this.processAuthorizedTurn(sessionId, envelope, queuedGeneration, overflowSummary);
      },
      {
        priority: PRIORITY_FOREGROUND,
        protectFromQueueOverflow: !envelope.isGroup || Boolean(envelope.wasMentioned),
        summaryText,
        payload: envelope,
      },
    );
  }

  private async handleControlCommand(
    sessionId: string,
    parsed: ParsedGatewayControlCommand,
    envelope: InboundEnvelope,
  ): Promise<void> {
    const active = this.activeSessionAborts.get(sessionId);
    const { command, arg } = parsed;

    if (command === 'tasks') {
      await this.backgroundTasks.restore();
      const tasks = this.backgroundTasks.listTasks({ sessionId }).slice(0, 10);
      const now = Date.now();
      let text: string;
      if (tasks.length === 0) {
        text = 'No background tasks for this chat right now.';
      } else {
        const lines = tasks.map((t) => {
          const elapsed = formatDurationShort((t.finishedAt ?? now) - (t.startedAt ?? t.createdAt));
          const detail = t.currentAction || t.progressNote || t.status;
          return `- \`${t.taskId}\` [${t.status}] ${t.description} (${elapsed}, ${t.turnsUsed} steps) — ${detail}`;
        });
        text = `Background tasks for this chat:\n${lines.join('\n')}\n\nSend \`/stop <taskId>\` to cancel an active one.`;
      }
      if (envelope.onHistoryDelivered && envelope.messageId) {
        await Promise.resolve(envelope.onHistoryDelivered([envelope.messageId])).catch(
          () => undefined,
        );
      }
      await this.deliverMessage(envelope, {
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        text,
      }).catch(() => undefined);
      return;
    }

    if (command === 'stop') {
      if (arg) {
        const stopRes = await this.backgroundTasks.stopTask(arg.split(/\s+/)[0]!, { sessionId });
        if (envelope.onHistoryDelivered && envelope.messageId) {
          await Promise.resolve(envelope.onHistoryDelivered([envelope.messageId])).catch(
            () => undefined,
          );
        }
        await this.deliverMessage(envelope, {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: stopRes.reason,
        }).catch(() => undefined);
        return;
      }

      if (active) {
        active.reason = 'stop';
        active.steeringGate.close();
        active.controller.abort(new Error('Stopped by user command.'));
      }
      await this.backgroundTasks.restore();
      const activeBg = this.backgroundTasks
        .listTasks({ sessionId })
        .filter((t) => isActiveTaskStatus(t.status));
      if (envelope.onHistoryDelivered && envelope.messageId) {
        await Promise.resolve(envelope.onHistoryDelivered([envelope.messageId])).catch(
          () => undefined,
        );
      }
      const reply = active
        ? activeBg.length > 0
          ? `Stopped the current reply. Still running in background: ${activeBg.map((t) => `\`${t.taskId}\``).join(', ')} (send \`/stop <taskId>\` to cancel one).`
          : 'Stopped the current task.'
        : activeBg.length > 0
          ? `No reply running right now, but these background tasks are still active: ${activeBg.map((t) => `\`${t.taskId}\` (${t.description})`).join(', ')}. Send \`/stop <taskId>\` to cancel one.`
          : 'Nothing running right now.';
      await this.deliverMessage(envelope, {
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        text: reply,
      }).catch(() => undefined);
      return;
    }

    // `/reset` or `/new`: invalidate any queued/in-flight turn, abort active run, clear checkpoint.
    const nextGen = (this.sessionResetGenerations.get(sessionId) ?? 0) + 1;
    this.sessionResetGenerations.set(sessionId, nextGen);
    this.laneScheduler.clearPending(sessionId);
    if (active) {
      active.reason = 'reset';
      active.steeringGate.close();
      active.controller.abort(new Error('Session reset by user command.'));
    }
    await this.engine.checkpointStore.delete?.(sessionId).catch(() => undefined);

    if (envelope.onHistoryDelivered) {
      const idsToMark: string[] = [];
      for (const m of envelope.undeliveredHistory ?? []) {
        if (m.id) idsToMark.push(m.id);
      }
      if (envelope.messageId) idsToMark.push(envelope.messageId);
      if (idsToMark.length > 0) {
        await Promise.resolve(envelope.onHistoryDelivered(idsToMark)).catch(() => undefined);
      }
    }

    await this.deliverMessage(envelope, {
      channelId: envelope.channelId,
      chatId: envelope.chatId,
      replyToMessageId: envelope.messageId,
      text: 'Fresh start — chat context cleared.',
    }).catch(() => undefined);
  }

  private async processAuthorizedTurn(
    sessionId: string,
    envelope: InboundEnvelope,
    turnGeneration: number,
    overflowSummary?: string,
  ): Promise<void> {
    const corrId = envelope.correlationId ?? createCorrelationId('turn');
    const turnWallStart = Date.now();
    const turnAbort = new AbortController();
    const steeringGate = new SteeringGate<InboundEnvelope>();
    const activeHandle: ActiveTurnHandle = { controller: turnAbort, steeringGate };
    this.activeSessionAborts.set(sessionId, activeHandle);

    let rejectTimeout: ((err: Error) => void) | undefined;
    const timeoutError = new Error(
      `Gateway turn timed out after ${Math.round(this.turnTimeoutMs / 1000)}s.`,
    );
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    // Prevent unhandled rejection if the turn finishes normally before the timer fires.
    timeoutPromise.catch(() => undefined);

    const timeoutTimer = setTimeout(() => {
      if (!activeHandle.reason) {
        activeHandle.reason = 'timeout';
        turnAbort.abort(timeoutError);
        rejectTimeout?.(timeoutError);
      }
    }, this.turnTimeoutMs);

    let deliveredHistoryIds: string[] = [];
    let turnStarted = false;
    let turnSucceeded = false;
    let historyMarked = false;

    const markHistoryOnce = async (): Promise<void> => {
      if (historyMarked || !envelope.onHistoryDelivered) return;
      historyMarked = true;
      const toMark = envelope.messageId
        ? [...deliveredHistoryIds, envelope.messageId]
        : deliveredHistoryIds;
      if (toMark.length > 0) {
        await Promise.resolve(envelope.onHistoryDelivered(toMark)).catch(() => undefined);
      }
    };

    this.logger.log('turn_start', {
      corrId,
      channelId: envelope.channelId,
      chatId: envelope.chatId,
      senderId: envelope.senderId,
      data: { timeoutMs: this.turnTimeoutMs },
    });

    let hasViewOnceImages = false;

    const scrubViewOnceImagesFromCheckpoint = async (): Promise<void> => {
      if (!hasViewOnceImages) return;
      try {
        const latest = await this.engine.checkpointStore.load(sessionId);
        if (!latest) return;
        let changed = false;
        const scrubbedMessages = latest.messages.map((msg) => {
          let msgChanged = false;
          const nextContent = msg.content.map((block): ContentBlock => {
            if (
              block.type === 'image' &&
              typeof block.label === 'string' &&
              block.label.endsWith('(view-once)')
            ) {
              msgChanged = true;
              changed = true;
              return {
                type: 'text',
                text: wrapInSystemReminder(
                  `View-once image "${block.label}" was shown ephemerally on that turn and discarded — not saved to disk.`,
                ),
              };
            }
            return block;
          });
          return msgChanged ? { ...msg, content: nextContent } : msg;
        });
        if (changed) {
          await this.engine.checkpointStore.save(sessionId, {
            ...latest,
            messages: scrubbedMessages,
          });
        }
      } catch {
        // Best-effort post-turn scrubbing of ephemeral view-once image bytes.
      }
    };

    const executeTurnBody = async (): Promise<void> => {
      const modelTarget = await this.resolveModelTarget();
      const slash = modelTarget.indexOf('/');
      const providerId = slash === -1 ? '' : modelTarget.slice(0, slash);
      const modelId = slash === -1 ? modelTarget : modelTarget.slice(slash + 1);
      const modelInfo =
        providerId && this.engine.catalog
          ? await this.engine.catalog.resolveModel(providerId as never, modelId).catch(() => undefined)
          : undefined;
      const visionEnabled = modelInfo?.capabilities.vision !== false;

      const stagedRefs: UploadedFileRef[] = [];
      const ephemeralBlocks: ContentBlock[] = [];
      const attachmentErrors: string[] = [];

      for (const att of envelope.attachments ?? []) {
        if (att.viewOnce) {
          // Strict privacy boundary: NEVER write view-once media to uploads/, uploads-meta.json, or workspace.
          const detected = detectMagicSignature(att.data);
          const isImage =
            att.kind === 'image' ||
            detected.kind === 'image' ||
            att.mimeType.toLowerCase().startsWith('image/');
          if (isImage) {
            const processed = await processImageForModel(att.data, {
              hintMimeType:
                detected.kind === 'image'
                  ? detected.mimeType
                  : ((att.mimeType.split(';')[0]?.trim().toLowerCase() as ImageMediaType) ||
                    'image/jpeg'),
            });
            if (!processed.ok) {
              ephemeralBlocks.push({
                type: 'text',
                text: wrapInSystemReminder(
                  `View-once image "${att.filename}" could not be processed in memory (${processed.message}). It was NOT saved to disk.`,
                ),
              });
            } else {
              hasViewOnceImages = true;
              ephemeralBlocks.push(
                ...normalizeAttachmentToBlocks(
                  {
                    type: 'file_image',
                    path: '(view-once — in memory only)',
                    displayName: att.filename,
                    mimeType: processed.mimeType,
                    sizeBytes: processed.processedBytes,
                    base64Data: processed.base64,
                    viewOnce: true,
                    ephemeral: true,
                    width: processed.width,
                    height: processed.height,
                    originalWidth: processed.originalWidth,
                    originalHeight: processed.originalHeight,
                    originalBytes: processed.originalBytes,
                    resized: processed.resized,
                    compressed: processed.compressed,
                  },
                  { visionEnabled },
                ),
              );
            }
            continue;
          }
          if (att.kind === 'video' || att.mimeType.toLowerCase().startsWith('video/')) {
            ephemeralBlocks.push({
              type: 'text',
              text: formatViewOnceMediaReminder({
                kind: 'video',
                filename: att.filename,
                mimeType: att.mimeType,
                sizeBytes: att.data.byteLength,
              }),
            });
            continue;
          }
          if (att.kind === 'audio' || att.mimeType.toLowerCase().startsWith('audio/')) {
            ephemeralBlocks.push({
              type: 'text',
              text: formatViewOnceMediaReminder({
                kind: 'audio',
                filename: att.filename,
                mimeType: att.mimeType,
                sizeBytes: att.data.byteLength,
                ptt: att.ptt,
              }),
            });
            continue;
          }
          ephemeralBlocks.push({
            type: 'text',
            text: wrapInSystemReminder(
              `View-once media "${att.filename}" (${att.mimeType}) was received and kept strictly in memory (NOT saved to disk). This media type cannot be inspected directly.`,
            ),
          });
          continue;
        }

        try {
          const ref = await processAndStageUpload({
            filename: att.filename,
            mimeType: att.mimeType,
            data: att.data,
            env: this.engine.env,
            stateEnv: this.engine.stateEnv,
          });
          stagedRefs.push(ref);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          attachmentErrors.push(`Attachment "${att.filename}" could not be processed: ${msg}`);
        }
      }

      const speakerLabel = envelope.senderName
        ? `${envelope.senderName} (${envelope.senderId})`
        : envelope.senderId;
      const trimmedInput = envelope.text.trim();
      const attributedText =
        trimmedInput.length > 0
          ? envelope.isGroup
            ? `[${speakerLabel}]: ${envelope.text}`
            : envelope.text
          : '';

      const contentBlocks: ContentBlock[] = [];
      if (overflowSummary) {
        contentBlocks.push({ type: 'text', text: overflowSummary });
      }
      if (attributedText.length > 0) {
        contentBlocks.push({ type: 'text', text: attributedText });
      }
      if (ephemeralBlocks.length > 0) {
        contentBlocks.push(...ephemeralBlocks);
      }
      if (stagedRefs.length > 0) {
        const attachmentBlocks = await buildAttachmentContext({
          attachments: stagedRefs,
          env: this.engine.env,
          stateEnv: this.engine.stateEnv,
          activeModelTarget: modelTarget,
          visionEnabled,
        });
        contentBlocks.push(...attachmentBlocks);
      }
      if (attachmentErrors.length > 0) {
        contentBlocks.push({
          type: 'text',
          text: `[System notice regarding inbound attachment]\n${attachmentErrors.join('\n')}`,
        });
      }
      if (contentBlocks.length === 0) {
        contentBlocks.push({ type: 'text', text: '(Empty message received)' });
      }

      const outboundAttachments: OutboundAttachment[] = [];
      let savedCheckpoint = await this.engine.checkpointStore.load(sessionId);
      if (savedCheckpoint) {
        const sanitized = sanitizeDanglingCheckpoint(savedCheckpoint);
        if (sanitized.changed) {
          savedCheckpoint = sanitized.state;
          await this.engine.checkpointStore.save(sessionId, savedCheckpoint);
        }
      }
      const scopedMemoryManager = this.resolveScopedMemoryManager(envelope);
      const agentDisplayName = envelope.agentName || 'Skye';

      let initialMessagesForRun: Message[] | undefined;
      let resumeContentBlocks: ContentBlock[] = contentBlocks;
      let syncedHistoryDigest: string | undefined;

      if (!savedCheckpoint) {
        if (envelope.syncedHistory && envelope.syncedHistory.length > 0) {
          const seeded = buildSeededWhatsappHistory({
            history: envelope.syncedHistory,
            isGroup: Boolean(envelope.isGroup),
            agentName: agentDisplayName,
            currentContentBlocks: contentBlocks,
            currentTimestamp: envelope.timestamp ?? Date.now(),
          });
          initialMessagesForRun = seeded.initialMessages;
          syncedHistoryDigest = seeded.syncedHistoryDigest;
          deliveredHistoryIds = seeded.includedIds;
        } else {
          initialMessagesForRun = [
            {
              role: 'user',
              content: contentBlocks,
              timestamp: envelope.timestamp ?? Date.now(),
            },
          ];
        }
      } else if (envelope.undeliveredHistory && envelope.undeliveredHistory.length > 0) {
        const catchUp = buildUndeliveredHistoryBlocks({
          history: envelope.undeliveredHistory,
          isGroup: Boolean(envelope.isGroup),
          agentName: agentDisplayName,
          currentContentBlocks: contentBlocks,
        });
        resumeContentBlocks = catchUp.contentBlocks;
        deliveredHistoryIds = catchUp.includedIds;
      }

      const accessibleTranscriptGroups = envelope.groupTranscriptAccess?.allowedGroups;
      const transcriptTools =
        envelope.channelId === 'whatsapp' &&
        envelope.groupTranscriptAccess &&
        accessibleTranscriptGroups &&
        accessibleTranscriptGroups.length > 0
          ? createWhatsappGroupTranscriptTools({
              access: envelope.groupTranscriptAccess,
              agentName: agentDisplayName,
              isGroup: Boolean(envelope.isGroup),
              isSelfChat: Boolean(envelope.isSelfChat),
              currentChatId: envelope.chatId,
            })
          : [];

      const backgroundTools = createBackgroundTaskTools({
        manager: this.backgroundTasks,
        origin: {
          sessionId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          canonicalChatId: envelope.canonicalChatId?.trim() || envelope.chatId,
          isGroup: Boolean(envelope.isGroup),
          groupName: envelope.groupName,
          senderId: envelope.senderId,
          senderName: envelope.senderName,
          replyToMessageId: envelope.messageId,
          isSelfChat: envelope.isSelfChat,
          agentName: agentDisplayName,
        },
        memoryManager: scopedMemoryManager,
      });

      const sendFileTool = createSendFileTool({
        env: this.engine.env,
        stateEnv: this.engine.stateEnv,
        attachments: outboundAttachments,
        maxFiles: MAX_OUTBOUND_FILES_PER_TURN,
        maxBytes: MAX_OUTBOUND_FILE_BYTES,
      });

      const additionalTools = [...transcriptTools, ...backgroundTools, sendFileTool];

      await this.backgroundTasks.restore();
      const pendingTasksSection = this.backgroundTasks.buildPendingPromptSection(sessionId);

      const coordinatorSection = buildCoordinatorPromptSection();

      let channelContextPrompt: string | undefined;
      let additionalSystemSections: PromptSection[] | undefined;

      if (envelope.channelId === 'whatsapp') {
        additionalSystemSections = [
          coordinatorSection,
          ...buildWhatsappPromptSections({
            agentName: agentDisplayName,
            botPhoneDigits: envelope.botPhoneDigits,
            botLidDigits: envelope.botLidDigits,
            chatId: envelope.chatId,
            isGroup: Boolean(envelope.isGroup),
            isSelfChat: envelope.isSelfChat,
            groupName: envelope.groupName,
            senderLabel: speakerLabel,
            participants: envelope.groupParticipants,
            totalParticipantCount: envelope.totalParticipantCount,
            sharedGroups: envelope.sharedGroups,
            accessibleGroups: accessibleTranscriptGroups,
            activePolls: envelope.activePolls,
            syncedHistoryDigest,
          }),
          ...(pendingTasksSection ? [pendingTasksSection] : []),
        ];
      } else {
        channelContextPrompt = [
          `Active messaging channel: ${envelope.channelId}`,
          envelope.isGroup
            ? `Conversation Type: Group Chat`
            : `Conversation Type: 1-to-1 Direct Message${envelope.isSelfChat ? ' (Owner Self-Chat)' : ''}`,
          ...(envelope.isGroup
            ? [
                `Group Name: ${envelope.groupName || 'Group Chat'} (${envelope.chatId})`,
                `Active Speaker: ${speakerLabel}`,
                `Context Rules: This is a shared group chat. User messages are prefixed with [Speaker]. Only discuss context from THIS group chat or general knowledge—never reference private 1-to-1 DMs or other chats.`,
              ]
            : [
                `Chat ID: ${envelope.chatId}`,
                `Sender: ${speakerLabel}`,
                `Context Rules: This is a private 1-to-1 chat isolated from all other users and group chats.`,
              ]),
          `Big tasks: Use \`start_background_task\` with a full structured brief for long multi-step work so you can reply naturally right away and keep chatting.`,
          `Files are NOT sent automatically. Call \`send_file(path, caption?)\` explicitly to send a workspace file back to the user on ${envelope.channelId}.`,
        ].join('\n');
        additionalSystemSections = [
          coordinatorSection,
          ...(pendingTasksSection ? [pendingTasksSection] : []),
        ];
      }

      if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== turnGeneration) {
        return;
      }

      const fallbackModelTarget = await this.resolveFallbackModelTarget(modelTarget);
      const maxTransientRetries = fallbackModelTarget ? 1 : undefined;

      const effectiveMaxTurns = (savedCheckpoint?.turnCount ?? 0) + this.maxTurnsPerTurn;
      const setupMs = Date.now() - turnWallStart;
      this.logger.recordTiming('setup', setupMs);
      turnStarted = true;
      let modelReqAt = Date.now();
      let sawFirstToken = false;
      let toolBatchStartedAt: number | undefined;

      this.logger.log('model_request', {
        corrId,
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        data: {
          modelTarget,
          ...(fallbackModelTarget ? { fallbackModelTarget } : {}),
          setupMs,
          resumed: Boolean(savedCheckpoint),
        },
      });

      const generator = savedCheckpoint
        ? this.engine.resume(sessionId, attributedText || undefined, {
            overrideContent: resumeContentBlocks,
            model: modelTarget,
            fallbackModel: fallbackModelTarget,
            maxTransientRetries,
            maxTurns: effectiveMaxTurns,
            signal: turnAbort.signal,
            additionalSystemPrompt: channelContextPrompt,
            additionalSystemSections,
            memoryManager: scopedMemoryManager,
            additionalTools,
            steeringGate,
          })
        : this.engine.run({
            sessionId,
            input: attributedText || envelope.text,
            model: modelTarget,
            fallbackModel: fallbackModelTarget,
            maxTransientRetries,
            maxTurns: effectiveMaxTurns,
            signal: turnAbort.signal,
            additionalSystemPrompt: channelContextPrompt,
            additionalSystemSections,
            memoryManager: scopedMemoryManager,
            additionalTools,
            steeringGate,
            initialMessages: initialMessagesForRun,
            metadata: {
              gateway: true,
              corrId,
              channelId: envelope.channelId,
              chatId: envelope.chatId,
              canonicalChatId: envelope.canonicalChatId ?? envelope.chatId,
              isGroup: Boolean(envelope.isGroup),
              groupName: envelope.groupName,
              senderId: envelope.senderId,
            },
          });

      let terminalFinalText = '';
      let terminalReason: string | undefined;
      let terminalError: string | undefined;
      while (true) {
        if (activeHandle.reason === 'timeout') {
          throw timeoutError;
        }
        const next = await Promise.race([generator.next(), timeoutPromise]);
        if (next.done) {
          terminalFinalText = next.value.finalText;
          terminalReason = next.value.reason;
          terminalError = next.value.error;
          break;
        }
        const ev = next.value;
        if (ev.type === 'turn_start') {
          modelReqAt = Date.now();
          sawFirstToken = false;
        } else if (ev.type === 'model_chunk' && !sawFirstToken) {
          if (ev.chunk.type === 'text_delta' || ev.chunk.type === 'tool_call_start') {
            sawFirstToken = true;
            const ttftMs = Date.now() - modelReqAt;
            this.logger.recordTiming('ttft', ttftMs);
            this.logger.log('first_token', {
              corrId,
              channelId: envelope.channelId,
              chatId: envelope.chatId,
              durationMs: ttftMs,
              data: { turnCount: ev.turnCount },
            });
          }
        } else if (ev.type === 'recovery') {
          this.logger.log('model_request', {
            corrId,
            level: 'warn',
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            reason: ev.kind,
            detail: ev.detail,
          });
        } else if (ev.type === 'tool_batch_start') {
          toolBatchStartedAt = Date.now();
        } else if (ev.type === 'tool_result') {
          const toolMs = ev.durationMs ?? (toolBatchStartedAt ? Date.now() - toolBatchStartedAt : undefined);
          if (toolMs !== undefined) this.logger.recordTiming('tools', toolMs);
          const isError =
            Array.isArray(ev.message.content) &&
            ev.message.content.some((b) => b.type === 'tool_result' && Boolean(b.isError));
          this.logger.log('tool_call', {
            corrId,
            level: isError ? 'warn' : 'info',
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            durationMs: toolMs,
            data: {
              tool: ev.call.name,
              ok: !isError,
            },
          });
        }
      }

      // If `/stop` or `/reset` interrupted this turn, their handler already notified the user.
      if (
        (this.sessionResetGenerations.get(sessionId) ?? 0) !== turnGeneration ||
        activeHandle.reason === 'stop' ||
        activeHandle.reason === 'reset'
      ) {
        return;
      }

      // Outbound attachments are strictly limited to files explicitly queued via `send_file`.
      if (terminalReason === 'error') {
        this.logger.log('error', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          reason: 'turn_error',
          detail: terminalError || 'Engine returned error reason.',
        });
      }

      const replyText =
        activeHandle.reason === 'timeout'
          ? 'That request took too long and timed out — try again or break it into a smaller step.'
          : terminalReason === 'error'
            ? terminalError
              ? `Sorry, I ran into an error: ${terminalError}`
              : 'Sorry, I ran into an unexpected error while processing your message.'
            : terminalFinalText.trim() ||
              (outboundAttachments.length > 0
                ? `Attached ${outboundAttachments.length} file(s).`
                : terminalReason === 'max_turns'
                  ? 'I hit my step limit on that task before finishing. Send a follow-up if you want me to continue.'
                  : '(Completed with no text output)');

      await this.deliverMessage(
        envelope,
        {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: replyText,
          attachments: outboundAttachments.length > 0 ? outboundAttachments : undefined,
        },
        corrId,
      );

      if (terminalReason !== 'error' && activeHandle.reason !== 'timeout') {
        turnSucceeded = true;
      }
      const totalMs = Date.now() - turnWallStart;
      this.logger.recordTiming('total', totalMs);
      this.logger.log('turn_complete', {
        corrId,
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        durationMs: totalMs,
        data: { reason: terminalReason ?? 'end_turn', succeeded: turnSucceeded },
      });

      await markHistoryOnce();
    };

    try {
      await Promise.race([executeTurnBody(), timeoutPromise]);
    } catch (err) {
      if (
        (this.sessionResetGenerations.get(sessionId) ?? 0) === turnGeneration &&
        activeHandle.reason !== 'stop' &&
        activeHandle.reason !== 'reset'
      ) {
        const isTimeout = activeHandle.reason === 'timeout' || err === timeoutError;
        this.logger.log(isTimeout ? 'turn_timeout' : 'error', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          senderId: envelope.senderId,
          reason: isTimeout ? 'timeout' : 'turn_error',
          durationMs: Date.now() - turnWallStart,
          detail: err instanceof Error ? err.message : String(err),
        });
        this.onTurnError?.(err, envelope);
        const errMsg = isTimeout
          ? 'That request took too long and timed out — please try again or break it into a smaller step.'
          : `Sorry, something went wrong while handling your message: ${err instanceof Error ? err.message : String(err)}`;
        await this.deliverMessage(
          envelope,
          {
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            replyToMessageId: envelope.messageId,
            text: errMsg,
          },
          corrId,
        ).catch(() => undefined);
        // Ensure undelivered message IDs do not loop forever after an honest failure reply.
        await markHistoryOnce();
      }
    } finally {
      clearTimeout(timeoutTimer);
      const withdrawnMail = activeHandle.steeringGate.close();
      if (this.activeSessionAborts.get(sessionId) === activeHandle) {
        this.activeSessionAborts.delete(sessionId);
      }
      if (turnStarted) {
        await markHistoryOnce();
        await scrubViewOnceImagesFromCheckpoint();
      }
      if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== turnGeneration) {
        await this.engine.checkpointStore.delete?.(sessionId).catch(() => undefined);
      } else if (activeHandle.reason !== 'reset' && activeHandle.reason !== 'stop') {
        // Requeue any unconsumed withdrawn mail AND any drained user steering messages
        // if this turn failed or timed out so zero steered messages vanish!
        const toRequeue: SteeringMailItem<InboundEnvelope>[] = [...withdrawnMail];
        if (!turnSucceeded) {
          const seenIds = new Set(toRequeue.map((i) => i.id));
          for (const drained of activeHandle.steeringGate.getDrainedItems()) {
            if (drained.source === 'user' && drained.payload && !seenIds.has(drained.id)) {
              seenIds.add(drained.id);
              toRequeue.push(drained);
            }
          }
        }
        if (toRequeue.length > 0) {
          this.logger.log('requeued', {
            corrId,
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            data: { count: toRequeue.length, turnSucceeded },
          });
          this.requeueWithdrawnMail(sessionId, toRequeue, turnGeneration);
        }
      }
    }
  }

  private requeueWithdrawnMail(
    sessionId: string,
    items: readonly SteeringMailItem<InboundEnvelope>[],
    generation: number,
  ): void {
    for (const item of items) {
      if (item.source === 'user' && item.payload) {
        const env = item.payload;
        void this.enqueueSession(
          sessionId,
          async (overflowSummary) => {
            if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== generation) return;
            await this.processAuthorizedTurn(sessionId, env, generation, overflowSummary);
          },
          {
            priority: PRIORITY_FOREGROUND,
            protectFromQueueOverflow: true,
            summaryText: env.text,
            payload: env,
          },
        ).catch(() => undefined);
      }
    }
  }

  /**
   * Queues a background worker milestone, question, completion, or restart event
   * as an internal event on the originating chat lane so CORE authors the reply
   * with full chat context (never throwaway `composeNaturalTaskUpdate` calls, and
   * never interleaving two replies or starving live user messages).
   */
  private async handleInternalBackgroundEvent(
    event: BackgroundTaskInternalEvent,
  ): Promise<BackgroundTaskAnnounceResult> {
    const { task } = event;
    const adapter = this.adapters.get(task.origin.channelId);
    if (!adapter) {
      return { status: 'failed', detail: `No adapter registered for "${task.origin.channelId}".` };
    }

    const corrId = createCorrelationId('bgevt');
    this.logger.log('task_event', {
      corrId,
      channelId: task.origin.channelId,
      chatId: task.origin.chatId,
      reason: event.kind,
      data: { taskId: task.taskId, status: task.status },
    });

    const elapsed = formatDurationShort(
      (task.finishedAt ?? Date.now()) - (task.startedAt ?? task.createdAt),
    );
    const filesNote =
      event.createdFilePaths && event.createdFilePaths.length > 0
        ? `\nReported files (call send_file if user should receive them): ${event.createdFilePaths.join(', ')}`
        : '';
    const caveatsNote = task.caveats ? `\nCaveats: ${task.caveats}` : '';

    let internalInstruction: string;
    if (event.kind === 'question') {
      internalInstruction = [
        `[Internal background event — QUESTION from ${task.taskId} ("${task.brief.goal}")]`,
        `The background worker is blocked and needs this from the user:`,
        event.question ?? event.summary,
        `Write a concise, natural message in the chat's tone asking the user this question so you can pass their answer back via \`send_to_task\`.`,
      ].join('\n');
    } else if (event.kind === 'milestone') {
      const ms = event.milestone;
      internalInstruction = [
        `[Internal background event — MILESTONE from ${task.taskId} ("${task.brief.goal}", ${elapsed} elapsed)]`,
        ms
          ? `Stage: ${ms.stage}\nDone: ${ms.done}\nDoing now: ${ms.doingNow}\nNext: ${ms.next}${typeof ms.percent === 'number' ? ` (${ms.percent}%)` : ''}`
          : event.summary,
        `Share this real milestone briefly and naturally with the user in the chat's tone. Do not add filler.`,
      ].join('\n');
    } else if (event.kind === 'interrupted') {
      internalInstruction = [
        `[Internal background event — INTERRUPTED ${task.taskId} ("${task.brief.goal}")]`,
        event.summary,
        `Let the user know honestly that this task was interrupted by a restart and had no checkpoint to resume from.`,
      ].join('\n');
    } else {
      internalInstruction = [
        `[Internal background event — TASK ${task.status.toUpperCase()} for ${task.taskId} ("${task.brief.goal}", ${elapsed})]`,
        event.summary ? `Report:\n${event.summary.slice(0, 3_000)}` : `Task ended with status: ${task.status}.`,
        caveatsNote,
        filesNote,
        task.canContinue
          ? 'Note: Partial progress is saved and this task can be continued if the user wants.'
          : '',
        `Share the outcome naturally with the user using full chat context. Never dump raw JSON or internal IDs unnecessarily.`,
      ]
        .filter(Boolean)
        .join('\n');
    }

    const sessionId = task.origin.sessionId;
    const queuedGeneration = this.sessionResetGenerations.get(sessionId) ?? 0;

    // Enqueue behind foreground user messages on the chat's serialized lane so
    // live replies come first and two replies NEVER interleave.
    const synthEnvelope: InboundEnvelope = {
      channelId: task.origin.channelId,
      chatId: task.origin.chatId,
      canonicalChatId: task.origin.canonicalChatId,
      senderId: task.origin.senderId,
      senderName: task.origin.senderName,
      agentName: task.origin.agentName,
      isGroup: task.origin.isGroup,
      groupName: task.origin.groupName,
      isSelfChat: task.origin.isSelfChat,
      correlationId: corrId,
      text: internalInstruction,
      timestamp: Date.now(),
    };

    void this.enqueueSession(
      sessionId,
      async () => {
        if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== queuedGeneration) {
          return;
        }
        await this.processAuthorizedTurn(sessionId, synthEnvelope, queuedGeneration);
      },
      {
        priority: PRIORITY_BACKGROUND,
        protectFromQueueOverflow: true,
        summaryText: `[${event.kind}] ${task.taskId}: ${task.brief.goal}`,
        payload: synthEnvelope,
      },
    ).catch((err) => {
      this.logger.log('error', {
        corrId,
        channelId: task.origin.channelId,
        chatId: task.origin.chatId,
        reason: 'internal_event_failed',
        detail: err instanceof Error ? err.message : String(err),
      });
    });

    return {
      status: 'queued',
      detail: `Queued ${event.kind} internal event on chat lane for Core to write.`,
    };
  }
}
