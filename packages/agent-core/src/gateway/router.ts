/**
 * OpenClaw-inspired `AgentGateway`:
 * - Maps `(channelId, chatId)` -> canonical session `gw:<channelId>:<chatId>`
 * - Serializes concurrent inbound turns per `sessionId` via FIFO execution queues
 * - Enforces `PairingStore` (`pairing` | `allowlist` | `open`) before touching AgentEngine
 * - Stages inbound media/files via Phase 9A `processAndStageUpload` + `buildAttachmentContext`
 * - Runs `AgentEngine.run()` / `resume()` and returns chunked replies + newly created workspace files
 */

import { detectMagicSignature } from '../api/service/fileMagic.js';
import type { AgentEngine } from '../loop/engine.js';
import type { MemoryManager } from '../memory/index.js';
import {
  escapeDelimiterTags,
  formatViewOnceMediaReminder,
  normalizeAttachmentToBlocks,
  sanitizeUntrustedDisplayName,
  wrapInSystemReminder,
} from '../prompts/attachments.js';
import type { PromptSection } from '../prompts/defaults.js';
import { selectFallbackModel, selectPreferredModel } from '../providers/catalog.js';
import type { ContentBlock, ImageMediaType, Message } from '../types/messages.js';
import { createInitialLoopState, type LoopState } from '../types/state.js';
import { getDefaultToolTimeoutMs } from '../tools/orchestrator.js';
import { processImageForModel } from '../utils/imageProcessor.js';
import {
  buildAttachmentContext,
  DEFAULT_CHANNEL_MEDIA_MAX_MB,
  DEFAULT_INLINE_MEDIA_MAX_BYTES,
  processAndStageUpload,
} from '../api/service/files.js';
import type { UploadedFileRef } from '../api/service/types.js';
import type { ConnectorManager } from './connectors.js';
import { buildWhatsappPromptSections } from './channels/whatsapp/prompts.js';
import {
  createWhatsappChatStyleTool,
  type WhatsappChatStyleId,
} from './channels/whatsapp/chatStyles.js';
import {
  createWhatsappForwardTool,
  createWhatsappGroupTranscriptTools,
} from './channels/whatsapp/tools.js';
import {
  BackgroundTaskManager,
  createBackgroundTaskTools,
  DEFAULT_TASK_IDLE_TIMEOUT_MS,
  DEFAULT_TASK_TIMEOUT_MS,
  extractCompletedNonRepeatableActions,
  formatDurationShort,
  isActiveTaskStatus,
  sanitizeLoopStateForResume,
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
const DEFAULT_GATEWAY_MODEL_IDLE_TIMEOUT_MS = DEFAULT_TASK_IDLE_TIMEOUT_MS;
const DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS = DEFAULT_TASK_TIMEOUT_MS;
const DEFAULT_GATEWAY_FOREGROUND_PROMOTE_MS = 0;
const DEFAULT_DELIVERY_RETRIES = 3;
const DEFAULT_DELIVERY_RETRY_BASE_MS = 40;
const MODEL_DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000;
const GATEWAY_CONTROL_CMD_REGEX = /^(?:@[\w.-]+\s+)?\/(stop|reset|new|tasks|continue|activation)(?:\s+([\s\S]*))?$/i;

const MAX_SEEDED_HISTORY_MESSAGES = 60;
const MAX_SEEDED_HISTORY_CHARS = 18_000;
const MAX_DIGEST_CHARS = 3_000;

function formatHistoryTimestamp(tsMs: number): string {
  const safeTs = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : Date.now();
  return new Date(safeTs).toISOString().slice(0, 16).replace('T', ' ');
}

function isBotHistoryMessage(msg: InboundHistoryMessage, isGroup: boolean): boolean {
  if (typeof msg.sentByBot === 'boolean') {
    return msg.sentByBot;
  }
  return !isGroup && Boolean(msg.fromMe);
}

function formatSingleHistoryLine(
  msg: InboundHistoryMessage,
  isGroup: boolean,
  agentName: string,
): string {
  const time = formatHistoryTimestamp(msg.timestamp);
  const isBotMsg = isBotHistoryMessage(msg, isGroup);
  if (isGroup) {
    const baseSpeaker = isBotMsg
      ? agentName
      : msg.fromMe
        ? `${msg.senderName?.trim() || 'Account owner'} (sent from phone)`
        : msg.senderName?.trim()
          ? `${msg.senderName.trim()} (${msg.senderId})`
          : msg.senderId;
    const unmentionedTag = !isBotMsg && msg.wasMentioned === false ? ' - unmentioned' : '';
    return `[${time}] [${baseSpeaker}${unmentionedTag}]: ${msg.text}`;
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
  // In groups, only actual bot replies (`sentByBot === true`) occupy the `assistant` role.
  const coalesced: Array<{ role: 'user' | 'assistant'; text: string; timestamp: number }> = [];
  for (const m of recentWindow) {
    const role: 'user' | 'assistant' = isBotHistoryMessage(m, params.isGroup) ? 'assistant' : 'user';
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

  const contextHeader = params.isGroup
    ? '[Unmentioned / earlier group messages (background context only)]:'
    : '[Earlier synced messages in this WhatsApp chat]:';

  const currentBlocks: ContentBlock[] = trailingUserContext
    ? [
        {
          type: 'text',
          text: `${contextHeader}\n${trailingUserContext}\n\n[Current message]:`,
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
  const header = params.isGroup
    ? '[Unmentioned / recent group messages since your last reply (background context only)]:'
    : '[Recent WhatsApp messages in this chat since your last reply]:';
  return {
    contentBlocks: [
      {
        type: 'text',
        text: `${header}\n${lines.join('\n')}\n\n[Current message]:`,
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
  /** Maximum additional tool/model loop iterations allowed in the foreground turn before auto-promoting (default: 6). */
  readonly maxTurnsPerTurn?: number;
  /** Backwards-compatible alias for `idleTimeoutMs`. */
  readonly turnTimeoutMs?: number;
  /** Model idle timeout in ms — stops only if no tokens or tool progress arrive (default: 120000). */
  readonly idleTimeoutMs?: number;
  /** Per-tool inactivity timeout in ms enforced by ToolOrchestrator (default: 120000). */
  readonly toolTimeoutMs?: number;
  /** Generous hard total ceiling in ms across foreground & background turns (default: 48h). */
  readonly maxTotalTimeoutMs?: number;
  /** Soft foreground duration budget in ms before active work auto-promotes to background (0 disables; default: 90000). */
  readonly foregroundPromoteAfterMs?: number;
  /** Maximum pending queued items per session before summarize overflow triggers (default: 20). */
  readonly queueCap?: number;
  /** Number of retry attempts for outbound reply delivery (default: 3). */
  readonly deliveryRetries?: number;
  /** Base backoff delay in ms for outbound reply delivery retries (default: 40). */
  readonly deliveryRetryBaseMs?: number;
  /** Optional TTL in ms for caching discovered default model (default: 300000). */
  readonly modelCacheTtlMs?: number;
  /** Maximum inbound channel media size in MB (default: 50). */
  readonly mediaMaxMb?: number;
  /** Optional structured logger and health tracker. */
  readonly logger?: GatewayLogger;
  /** Optional custom background task manager (mainly for testing). */
  readonly backgroundTasks?: BackgroundTaskManager;
  readonly onTurnError?: (err: unknown, envelope: InboundEnvelope) => void;
}

interface ActiveTurnHandle {
  readonly controller: AbortController;
  readonly steeringGate: SteeringGate<InboundEnvelope>;
  reason?: 'stop' | 'reset' | 'idle_timeout' | 'ceiling_timeout' | 'promote_time';
}

interface ParsedGatewayControlCommand {
  readonly command: 'stop' | 'reset' | 'new' | 'tasks' | 'continue' | 'activation';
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
  return sanitizeLoopStateForResume(state, nowMs);
}

/**
 * Scrubs ephemeral view-once images and audio/video media blocks out of a
 * LoopState before persisting to checkpoints or handing off to a background worker.
 */
export function scrubEphemeralMediaFromState(state: LoopState): {
  readonly state: LoopState;
  readonly changed: boolean;
} {
  let changed = false;
  const messages = state.messages.map((msg) => {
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
            `View-once image "${sanitizeUntrustedDisplayName(block.label, 'view-once-image')}" was shown ephemerally on that turn and discarded — not saved to disk.`,
          ),
        };
      }
      if (block.type === 'media' && block.ephemeral === true) {
        msgChanged = true;
        changed = true;
        const kindLabel = block.ptt && block.mediaKind === 'audio' ? 'voice note' : block.mediaKind;
        return {
          type: 'text',
          text: wrapInSystemReminder(
            `View-once ${kindLabel} "${sanitizeUntrustedDisplayName(block.label ?? block.filename ?? 'view-once-media', 'view-once-media')}" was shown ephemerally on that turn and discarded — not saved to disk.`,
          ),
        };
      }
      return block;
    });
    return msgChanged ? { ...msg, content: nextContent } : msg;
  });
  return changed ? { state: { ...state, messages }, changed: true } : { state, changed: false };
}

const MAX_HANDOFF_CONTEXT_MESSAGES = 12;
const MAX_HANDOFF_CONTEXT_CHARS = 3_500;
const MAX_HANDOFF_LINE_CHARS = 500;

/**
 * Extracts a concise, strictly same-chat conversation excerpt for background
 * task handoffs while scrubbing view-once/ephemeral media and tool noise.
 */
export function buildRecentChatContextExcerpt(params: {
  readonly messages: readonly Message[];
  readonly agentName?: string;
  readonly replyContextText?: string;
  readonly maxMessages?: number;
  readonly maxChars?: number;
}): string | undefined {
  const maxMessages = Math.max(1, params.maxMessages ?? MAX_HANDOFF_CONTEXT_MESSAGES);
  const maxChars = Math.max(200, params.maxChars ?? MAX_HANDOFF_CONTEXT_CHARS);
  const assistantLabel = params.agentName?.trim() || 'Skye';

  const lines: string[] = [];
  for (const msg of params.messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const parts: string[] = [];
    for (const block of msg.content) {
      if (block.type === 'text') {
        const trimmed = block.text.trim();
        if (!trimmed) continue;
        // Skip internal system reminders / ephemeral placeholders / internal event headers.
        if (trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>')) {
          continue;
        }
        const cleaned = trimmed
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
          .trim();
        if (cleaned) parts.push(cleaned);
      } else if (block.type === 'image') {
        const isViewOnce = typeof block.label === 'string' && block.label.endsWith('(view-once)');
        if (isViewOnce) {
          parts.push('[View-once image omitted for privacy]');
        } else {
          const safeLabel = sanitizeUntrustedDisplayName(block.label || 'image', 'image');
          parts.push(`[Attached image: ${safeLabel}]`);
        }
      } else if (block.type === 'media') {
        if (block.ephemeral) {
          parts.push(`[View-once ${block.mediaKind} omitted for privacy]`);
        } else {
          const safeLabel = sanitizeUntrustedDisplayName(
            block.label || block.filename || block.mediaKind,
            block.mediaKind,
          );
          parts.push(`[Attached ${block.mediaKind}: ${safeLabel}]`);
        }
      }
    }
    const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (!joined) continue;
    const clipped =
      joined.length > MAX_HANDOFF_LINE_CHARS
        ? `${joined.slice(0, MAX_HANDOFF_LINE_CHARS - 3)}...`
        : joined;
    const speaker = msg.role === 'assistant' ? assistantLabel : 'User';
    lines.push(`${speaker}: ${clipped}`);
  }

  const trimmedReply = params.replyContextText?.replace(/\s+/g, ' ').trim();
  if (trimmedReply && !lines.some((l) => l.includes(trimmedReply.slice(0, 80)))) {
    const replyLine = `Replying to: ${trimmedReply.slice(0, 300)}`;
    if (lines.length > 0) {
      lines.splice(lines.length - 1, 0, replyLine);
    } else {
      lines.push(replyLine);
    }
  }

  if (lines.length === 0) return undefined;
  const recent = lines.slice(-maxMessages);
  const selected: string[] = [];
  let usedChars = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const line = recent[i]!;
    if (selected.length > 0 && usedChars + line.length + 1 > maxChars) break;
    selected.unshift(line);
    usedChars += line.length + 1;
  }
  return selected.length > 0 ? selected.join('\n') : undefined;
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
  private readonly whatsappChatStyles = new Map<string, WhatsappChatStyleId>();
  private readonly internalBackgroundEnvelopes = new WeakMap<
    InboundEnvelope,
    { kind: BackgroundTaskInternalEvent['kind']; taskId: string; goal: string }
  >();
  private defaultModelTarget?: string;
  private coreModelTarget?: string;
  private workerModelTarget?: string;
  private readonly modelCacheTtlMs: number;
  private cachedDiscoveredModel?: { target: string; expiresAt: number };
  private inflightModelDiscovery?: Promise<string>;
  private readonly maxTurnsPerTurn: number;
  private readonly idleTimeoutMs: number;
  private readonly toolTimeoutMs: number;
  private readonly maxTotalTimeoutMs: number;
  private readonly foregroundPromoteAfterMs: number;
  private readonly mediaMaxMb: number;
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
    this.idleTimeoutMs = Math.max(
      20,
      Math.floor(options.idleTimeoutMs ?? options.turnTimeoutMs ?? DEFAULT_GATEWAY_MODEL_IDLE_TIMEOUT_MS),
    );
    this.toolTimeoutMs = Math.max(
      20,
      Math.floor(options.toolTimeoutMs ?? getDefaultToolTimeoutMs()),
    );
    this.maxTotalTimeoutMs = Math.max(
      100,
      Math.floor(options.maxTotalTimeoutMs ?? DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS),
    );
    // Automatic time-based promotion is disabled: only the LLM Coordinator decides
    // when to hand multi-step work (>5 steps) to a background worker via start_background_task.
    this.foregroundPromoteAfterMs = 0;
    this.mediaMaxMb =
      typeof options.mediaMaxMb === 'number' && Number.isFinite(options.mediaMaxMb) && options.mediaMaxMb > 0
        ? options.mediaMaxMb
        : DEFAULT_CHANNEL_MEDIA_MAX_MB;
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
        defaultTimeoutMs: this.maxTotalTimeoutMs,
        defaultIdleTimeoutMs: this.idleTimeoutMs,
        defaultToolTimeoutMs: this.toolTimeoutMs,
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
    const configured = this.engine.defaultFallbackModelTarget?.trim();
    if (configured && configured.toLowerCase() !== primaryTarget.trim().toLowerCase()) {
      return configured;
    }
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

    if (command === 'activation') {
      if (envelope.onHistoryDelivered && envelope.messageId) {
        await Promise.resolve(envelope.onHistoryDelivered([envelope.messageId])).catch(
          () => undefined,
        );
      }
      if (!envelope.isGroup) {
        await this.deliverMessage(envelope, {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: '`/activation` only applies inside group chats.',
        }).catch(() => undefined);
        return;
      }
      const mode = arg?.trim().toLowerCase();
      if (mode === 'mention' || mode === 'always') {
        await this.pairing.setGroupActivation(envelope.channelId, mode, envelope.chatId);
        await this.deliverMessage(envelope, {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: `Group activation set to "${mode}".`,
        }).catch(() => undefined);
      } else {
        const current = await this.pairing.getGroupActivation(envelope.channelId, envelope.chatId);
        await this.deliverMessage(envelope, {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: `Current group activation: "${current}". Usage: \`/activation mention\` or \`/activation always\`.`,
        }).catch(() => undefined);
      }
      return;
    }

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

    if (command === 'continue') {
      await this.backgroundTasks.restore();
      let targetTaskId: string | undefined;
      let note: string | undefined = arg;
      if (arg) {
        const parts = arg.split(/\s+/);
        if (/^task-[a-z0-9]+$/i.test(parts[0]!)) {
          targetTaskId = parts[0]!;
          const rest = arg.slice(targetTaskId.length).trim();
          note = rest.length > 0 ? rest : undefined;
        }
      }
      if (!targetTaskId) {
        const candidate = this.backgroundTasks
          .listTasks({ sessionId })
          .find(
            (t) =>
              t.canContinue ||
              t.status === 'paused_limit' ||
              t.status === 'timed_out' ||
              t.status === 'failed' ||
              t.status === 'interrupted',
          );
        targetTaskId = candidate?.taskId;
      }
      if (envelope.onHistoryDelivered && envelope.messageId) {
        await Promise.resolve(envelope.onHistoryDelivered([envelope.messageId])).catch(
          () => undefined,
        );
      }
      if (!targetTaskId) {
        await this.deliverMessage(envelope, {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: 'No paused or unfinished background task found for this chat.',
        }).catch(() => undefined);
        return;
      }
      const contRes = await this.backgroundTasks.continueTask(targetTaskId, note, { sessionId });
      await this.deliverMessage(envelope, {
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        text: contRes.reason,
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
    const internalEventMeta = this.internalBackgroundEnvelopes.get(envelope);
    const isInternalBgEvent = Boolean(internalEventMeta);
    const turnWallStart = Date.now();
    const turnAbort = new AbortController();
    const steeringGate = new SteeringGate<InboundEnvelope>();
    const activeHandle: ActiveTurnHandle = { controller: turnAbort, steeringGate };
    this.activeSessionAborts.set(sessionId, activeHandle);

    let rejectAbortRace: ((err: Error) => void) | undefined;
    const idleTimeoutError = new Error(
      `Model stopped responding (idle timeout after ${formatDurationShort(this.idleTimeoutMs)}).`,
    );
    const ceilingTimeoutError = new Error(
      `Reached maximum execution ceiling (${formatDurationShort(this.maxTotalTimeoutMs)}).`,
    );
    const promoteTimeError = new Error(
      `Foreground time budget reached (${formatDurationShort(this.foregroundPromoteAfterMs)}); promoting to background.`,
    );
    const abortRacePromise = new Promise<never>((_resolve, reject) => {
      rejectAbortRace = reject;
    });
    // Prevent unhandled rejection if the turn finishes normally before timers fire.
    abortRacePromise.catch(() => undefined);

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let inToolBatch = false;
    let hasObservedProgress = false;

    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const armIdleTimer = (): void => {
      clearIdleTimer();
      if (activeHandle.reason || inToolBatch) return;
      idleTimer = setTimeout(() => {
        if (!activeHandle.reason && !inToolBatch) {
          activeHandle.reason = 'idle_timeout';
          turnAbort.abort(idleTimeoutError);
          rejectAbortRace?.(idleTimeoutError);
        }
      }, this.idleTimeoutMs);
    };

    armIdleTimer();

    const ceilingTimer = setTimeout(() => {
      if (!activeHandle.reason) {
        activeHandle.reason = 'ceiling_timeout';
        turnAbort.abort(ceilingTimeoutError);
        rejectAbortRace?.(ceilingTimeoutError);
      }
    }, this.maxTotalTimeoutMs);
    ceilingTimer.unref?.();

    let promoteTimer: ReturnType<typeof setTimeout> | undefined;
    const clearPromoteTimer = (): void => {
      if (promoteTimer !== undefined) {
        clearTimeout(promoteTimer);
        promoteTimer = undefined;
      }
    };
    // Never automatically promote a foreground chat turn after N seconds.
    // Only the LLM Coordinator may hand work off via `start_background_task`.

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
      data: {
        idleTimeoutMs: this.idleTimeoutMs,
        toolTimeoutMs: this.toolTimeoutMs,
        maxTotalTimeoutMs: this.maxTotalTimeoutMs,
        foregroundPromoteAfterMs: this.foregroundPromoteAfterMs,
      },
    });

    let hasEphemeralMedia = false;
    let savedCheckpointForPromo: LoopState | null = null;
    let initialMessagesForPromo: Message[] | undefined;
    let channelAttachmentRefsForPromo: UploadedFileRef[] = [];
    let attributedTextForPromo = envelope.text;
    let modelTargetForPromo: string | undefined;
    let scopedMemoryForPromo: MemoryManager | undefined;
    const turnCompletedNonRepeatable: string[] = [];
    let lastAssistantSnippet = '';
    const turnFeedback = !isInternalBgEvent
      ? this.adapters.get(envelope.channelId)?.beginTurnFeedback?.(envelope)
      : undefined;
    let turnFeedbackOutcome: 'ok' | 'error' | 'promoted' | 'cancelled' = 'error';

    const scrubViewOnceImagesFromCheckpoint = async (): Promise<void> => {
      if (!hasEphemeralMedia) return;
      try {
        const latest = await this.engine.checkpointStore.load(sessionId);
        if (!latest) return;
        const scrubbed = scrubEphemeralMediaFromState(latest);
        if (scrubbed.changed) {
          await this.engine.checkpointStore.save(sessionId, scrubbed.state);
        }
      } catch {
        // Best-effort post-turn scrubbing of ephemeral view-once media bytes.
      }
    };

    const promoteActiveTurnToBackground = async (
      reason: 'steps' | 'time',
      terminalState?: LoopState,
      partialFinalText?: string,
    ): Promise<void> => {
      const latestCheckpoint =
        terminalState ?? (await this.engine.checkpointStore.load(sessionId).catch(() => null));

      const rawBaseState: LoopState =
        latestCheckpoint ??
        savedCheckpointForPromo ?? {
          ...createInitialLoopState(sessionId),
          messages:
            initialMessagesForPromo && initialMessagesForPromo.length > 0
              ? [...initialMessagesForPromo]
              : [
                  {
                    role: 'user',
                    content: [{ type: 'text', text: attributedTextForPromo }],
                    timestamp: turnWallStart,
                  },
                ],
        };
      // Strict privacy boundary: ALWAYS scrub view-once image & media blocks before
      // handing a checkpoint to a background worker or re-saving foreground state.
      const baseState = scrubEphemeralMediaFromState(rawBaseState).state;

      const extractedFromCheckpoint = extractCompletedNonRepeatableActions(
        baseState.messages,
        (toolName) => this.engine.toolRegistry.get(toolName)?.isReadOnly,
      );
      const mergedActions = Array.from(
        new Set([...extractedFromCheckpoint, ...turnCompletedNonRepeatable]),
      ).slice(-20);

      const partialSummary = (partialFinalText?.trim() || lastAssistantSnippet.trim() || undefined);
      const rawGoal = envelope.text.replace(/\s+/g, ' ').trim();
      const shortDesc =
        rawGoal.length > 80 ? `${rawGoal.slice(0, 77)}...` : rawGoal || 'Continued task';
      const workerModel = await this.resolveWorkerModelTarget().catch(() => modelTargetForPromo);

      const promo = await this.backgroundTasks.launchFromForeground({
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
          agentName: envelope.agentName || 'Skye',
        },
        description: shortDesc,
        prompt: attributedTextForPromo || envelope.text,
        checkpointState: baseState,
        promotionReason: reason,
        ...(channelAttachmentRefsForPromo.length > 0
          ? { attachments: channelAttachmentRefsForPromo }
          : {}),
        completedNonRepeatableActions: mergedActions,
        partialSummary,
        modelTarget: workerModel ?? modelTargetForPromo,
        timeoutMs: this.maxTotalTimeoutMs,
        idleTimeoutMs: this.idleTimeoutMs,
        toolTimeoutMs: this.toolTimeoutMs,
        memoryManager: scopedMemoryForPromo,
      });

      const carriedText =
        channelAttachmentRefsForPromo.length > 0
          ? 'with your photo/files and our chat context'
          : 'with our chat context';

      const handoffReply =
        promo.status === 'accepted'
          ? [
              partialSummary ? `${partialSummary}\n\n` : '',
              `Still on this — it needs a bit more time, so I moved it to the background (\`${promo.taskId}\`) ${carriedText} saved`,
              mergedActions.length > 0
                ? ' so I won\'t redo what\'s already done'
                : '',
              '. Keep chatting normally — ask "how far?" anytime and I\'ll update you as it goes.',
            ].join('')
          : [
              partialSummary ? `${partialSummary}\n\n` : '',
              `I saved where I got so far, though my background slots are full right now (${promo.error ?? 'limit reached'}). Stop or finish one, or tell me to pick this back up in a bit.`,
            ].join('');

      // Reset foreground checkpoint cleanly onto an assistant turn so live follow-up
      // messages ("how far?", new questions) keep flowing without re-entering the tool loop.
      const cleanForeground = sanitizeLoopStateForResume(
        baseState,
        Date.now(),
        handoffReply,
      );
      const cleanMsgs = [...cleanForeground.state.messages];
      if (cleanMsgs.length === 0 || cleanMsgs[cleanMsgs.length - 1]!.role !== 'assistant') {
        cleanMsgs.push({
          role: 'assistant',
          content: [{ type: 'text', text: handoffReply }],
          timestamp: Date.now(),
        });
      }
      await this.engine.checkpointStore.save(sessionId, {
        ...cleanForeground.state,
        sessionId,
        messages: cleanMsgs,
      });

      await this.deliverMessage(
        envelope,
        {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: handoffReply,
        },
        corrId,
      );
      turnSucceeded = promo.status === 'accepted';
      const totalMs = Date.now() - turnWallStart;
      this.logger.recordTiming('total', totalMs);
      this.logger.log('turn_complete', {
        corrId,
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        durationMs: totalMs,
        data: {
          reason: `promoted_${reason}`,
          promotedTaskId: promo.taskId,
          succeeded: turnSucceeded,
        },
      });
      await markHistoryOnce();
    };

    const executeTurnBody = async (): Promise<void> => {
      const pinnedModelTarget = envelope.modelTarget?.trim() || undefined;
      const modelTarget = pinnedModelTarget ?? (await this.resolveModelTarget());
      modelTargetForPromo = modelTarget;
      const slash = modelTarget.indexOf('/');
      const providerId = slash === -1 ? '' : modelTarget.slice(0, slash);
      const modelId = slash === -1 ? modelTarget : modelTarget.slice(slash + 1);
      const modelInfo =
        providerId && this.engine.catalog
          ? await this.engine.catalog.resolveModel(providerId as never, modelId).catch(() => undefined)
          : undefined;
      const visionEnabled = modelInfo?.capabilities.vision !== false;

      const channelAttachmentRefs: UploadedFileRef[] = [];
      const ephemeralBlocks: ContentBlock[] = [];
      const attachmentErrors: string[] = [];
      const isGeminiModel = modelTarget.toLowerCase().startsWith('gemini/');
      const channelMaxBytes =
        typeof this.mediaMaxMb === 'number' && Number.isFinite(this.mediaMaxMb) && this.mediaMaxMb > 0
          ? Math.floor(this.mediaMaxMb * 1024 * 1024)
          : DEFAULT_CHANNEL_MEDIA_MAX_MB * 1024 * 1024;

      for (const att of envelope.attachments ?? []) {
        const safeName = sanitizeUntrustedDisplayName(att.filename || 'attachment', 'attachment');
        if (att.viewOnce) {
          // Strict privacy boundary: NEVER write view-once media to uploads/, uploads-meta.json, or workspace.
          const detected = detectMagicSignature(att.data);
          const cleanMime = (att.mimeType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream');
          const isImage =
            att.kind === 'image' ||
            att.kind === 'sticker' ||
            detected.kind === 'image' ||
            cleanMime.startsWith('image/');
          if (isImage) {
            const processed = await processImageForModel(att.data, {
              hintMimeType:
                detected.kind === 'image'
                  ? detected.mimeType
                  : ((cleanMime as ImageMediaType) || 'image/jpeg'),
            });
            if (!processed.ok) {
              ephemeralBlocks.push({
                type: 'text',
                text: wrapInSystemReminder(
                  `View-once image "${safeName}" could not be processed in memory (${processed.message}). It was NOT saved to disk.`,
                ),
              });
            } else {
              hasEphemeralMedia = true;
              ephemeralBlocks.push(
                ...normalizeAttachmentToBlocks(
                  {
                    type: 'file_image',
                    path: '(view-once — in memory only)',
                    displayName: safeName,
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
          const isVideo = att.kind === 'video' || cleanMime.startsWith('video/');
          if (isVideo) {
            if (isGeminiModel && att.data.byteLength > 0 && att.data.byteLength <= DEFAULT_INLINE_MEDIA_MAX_BYTES) {
              hasEphemeralMedia = true;
              const videoMime = cleanMime.startsWith('video/') ? cleanMime : 'video/mp4';
              ephemeralBlocks.push(
                {
                  type: 'text',
                  text: wrapInSystemReminder(
                    `VIEW-ONCE ${att.ptv ? 'video note' : 'video'} "${safeName}" (${videoMime}) is shown ephemerally in memory only — NOT saved to disk. Inspect it now; it will be discarded right after this turn.`,
                  ),
                },
                {
                  type: 'media',
                  mediaKind: 'video',
                  mimeType: videoMime,
                  data: att.data.toString('base64'),
                  filename: safeName,
                  label: `${safeName} (view-once)`,
                  ...(att.ptv ? { ptt: true } : {}),
                  ephemeral: true,
                },
              );
            } else {
              ephemeralBlocks.push({
                type: 'text',
                text: formatViewOnceMediaReminder({
                  kind: 'video',
                  filename: safeName,
                  mimeType: cleanMime,
                  sizeBytes: att.data.byteLength,
                }),
              });
            }
            continue;
          }
          const isAudio = att.kind === 'audio' || cleanMime.startsWith('audio/');
          if (isAudio) {
            if (isGeminiModel && att.data.byteLength > 0 && att.data.byteLength <= DEFAULT_INLINE_MEDIA_MAX_BYTES) {
              hasEphemeralMedia = true;
              const audioMime = cleanMime.startsWith('audio/')
                ? (cleanMime === 'audio/mp3' ? 'audio/mpeg' : cleanMime)
                : 'audio/ogg';
              ephemeralBlocks.push(
                {
                  type: 'text',
                  text: wrapInSystemReminder(
                    `VIEW-ONCE ${att.ptt ? 'voice note' : 'audio'} "${safeName}" (${audioMime}) is kept ephemerally in memory only — NOT saved to disk. Listen to it now; it will be discarded right after this turn.`,
                  ),
                },
                {
                  type: 'media',
                  mediaKind: 'audio',
                  mimeType: audioMime,
                  data: att.data.toString('base64'),
                  filename: safeName,
                  label: `${safeName} (view-once)`,
                  ...(att.ptt ? { ptt: true } : {}),
                  ephemeral: true,
                },
              );
            } else {
              ephemeralBlocks.push({
                type: 'text',
                text: formatViewOnceMediaReminder({
                  kind: 'audio',
                  filename: safeName,
                  mimeType: cleanMime,
                  sizeBytes: att.data.byteLength,
                  ptt: att.ptt,
                }),
              });
            }
            continue;
          }
          ephemeralBlocks.push({
            type: 'text',
            text: wrapInSystemReminder(
              `View-once media "${safeName}" (${cleanMime}) was received and kept strictly in memory (NOT saved to disk). This media type cannot be inspected directly.`,
            ),
          });
          continue;
        }

        try {
          const ref = await processAndStageUpload({
            filename: att.filename || 'attachment',
            mimeType: att.mimeType || 'application/octet-stream',
            data: att.data,
            env: this.engine.env,
            stateEnv: this.engine.stateEnv,
            allowChannelMedia: true,
            maxBytes: channelMaxBytes,
            attachmentMeta: {
              ...(att.ptt ? { ptt: true } : {}),
              ...(att.ptv ? { ptv: true } : {}),
              ...(att.animated ? { animated: true } : {}),
            },
          });
          channelAttachmentRefs.push(ref);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          attachmentErrors.push(
            msg.includes('could not be processed')
              ? msg
              : `${msg.replace(/\.$/, '')} — could not be processed.`,
          );
          this.logger.log('error', {
            corrId,
            level: 'warn',
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            reason: 'attachment_stage_failed',
            detail: msg.slice(0, 200),
          });
        }
      }

      channelAttachmentRefsForPromo = channelAttachmentRefs;

      const channelAttachmentBlocks: ContentBlock[] =
        channelAttachmentRefs.length > 0
          ? await buildAttachmentContext({
              attachments: channelAttachmentRefs,
              env: this.engine.env,
              stateEnv: this.engine.stateEnv,
              activeModelTarget: modelTarget,
              visionEnabled,
            })
          : [];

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
      attributedTextForPromo = attributedText || envelope.text;

      const contentBlocks: ContentBlock[] = [];
      if (overflowSummary) {
        contentBlocks.push({ type: 'text', text: overflowSummary });
      }
      if (envelope.replyContext && (envelope.replyContext.text || envelope.replyContext.mediaSummary)) {
        const rc = envelope.replyContext;
        const rcSender = sanitizeUntrustedDisplayName(
          rc.participantName || rc.participant || 'message',
          'message',
        );
        const rcDetails = [
          rc.mediaSummary ? `[${escapeDelimiterTags(rc.mediaSummary)}]` : '',
          rc.text ? escapeDelimiterTags(rc.text.slice(0, 600)) : '',
        ]
          .filter(Boolean)
          .join(' ');
        if (rcDetails) {
          contentBlocks.push({
            type: 'text',
            text: `[Replying to ${rcSender}]: ${rcDetails}`,
          });
        }
      }
      if (envelope.forwardContext?.isForwarded) {
        const fc = envelope.forwardContext;
        const fwdLabel = fc.newsletterName
          ? `[Forwarded from WhatsApp Channel: ${sanitizeUntrustedDisplayName(fc.newsletterName, 'channel')}]`
          : fc.isFrequentlyForwarded
            ? `[Frequently forwarded message${fc.forwardingScore ? ` (×${fc.forwardingScore})` : ''}]`
            : `[Forwarded message${fc.forwardingScore && fc.forwardingScore > 1 ? ` (×${fc.forwardingScore})` : ''}]`;
        contentBlocks.push({ type: 'text', text: fwdLabel });
      }
      if (ephemeralBlocks.length > 0) {
        contentBlocks.push(...ephemeralBlocks);
      }
      if (channelAttachmentBlocks.length > 0) {
        contentBlocks.push(...channelAttachmentBlocks);
      }
      if (attributedText.length > 0) {
        contentBlocks.push({ type: 'text', text: attributedText });
      }
      if (attachmentErrors.length > 0) {
        contentBlocks.push({
          type: 'text',
          text: wrapInSystemReminder(
            `Inbound attachment rejection notice:\n${attachmentErrors.join('\n')}\n` +
              `Steering instructions: These attachment error(s) cannot be recovered automatically. Do NOT retry uploading/reading rejected files and do NOT launch a background task. Briefly tell the user why each file was rejected and what format or alternative to send instead.`,
          ),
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
      savedCheckpointForPromo = savedCheckpoint;
      const scopedMemoryManager = this.resolveScopedMemoryManager(envelope);
      scopedMemoryForPromo = scopedMemoryManager;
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
        initialMessagesForPromo = initialMessagesForRun;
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

      const whatsappDynamicTools =
        envelope.channelId === 'whatsapp'
          ? [
              createWhatsappChatStyleTool({
                sessionId,
                getActiveStyle: (sid) => this.whatsappChatStyles.get(sid),
                setActiveStyle: (sid, style) => {
                  this.whatsappChatStyles.set(sid, style);
                },
              }),
              ...(envelope.forwardAccess && envelope.forwardAccess.allowedTargets.length > 0
                ? [
                    createWhatsappForwardTool({
                      access: envelope.forwardAccess,
                      currentMessageId: envelope.messageId,
                      quotedMessageId: envelope.replyContext?.stanzaId,
                    }),
                  ]
                : []),
            ]
          : [];

      const replyContextSummaryText =
        envelope.replyContext && (envelope.replyContext.text || envelope.replyContext.mediaSummary)
          ? [
              envelope.replyContext.participantName || envelope.replyContext.participant
                ? `${sanitizeUntrustedDisplayName(envelope.replyContext.participantName || envelope.replyContext.participant || 'message', 'message')}:`
                : '',
              envelope.replyContext.mediaSummary
                ? `[${escapeDelimiterTags(envelope.replyContext.mediaSummary)}]`
                : '',
              envelope.replyContext.text
                ? escapeDelimiterTags(envelope.replyContext.text.slice(0, 400))
                : '',
            ]
              .filter(Boolean)
              .join(' ')
          : undefined;

      const noFallback = Boolean(envelope.disableFallback || envelope.modelTarget?.trim());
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
        attachments: channelAttachmentRefs,
        modelTarget,
        disableFallback: noFallback,
        getRecentChatContext: () => {
          const priorMessages = savedCheckpoint
            ? [...savedCheckpoint.messages, { role: 'user' as const, content: resumeContentBlocks, timestamp: envelope.timestamp ?? Date.now() }]
            : (initialMessagesForRun ?? []);
          return buildRecentChatContextExcerpt({
            messages: priorMessages,
            agentName: agentDisplayName,
            replyContextText: replyContextSummaryText,
          });
        },
      });

      const sendFileTool = createSendFileTool({
        env: this.engine.env,
        stateEnv: this.engine.stateEnv,
        attachments: outboundAttachments,
        maxFiles: MAX_OUTBOUND_FILES_PER_TURN,
        maxBytes: MAX_OUTBOUND_FILE_BYTES,
      });

      const additionalTools = [
        ...transcriptTools,
        ...whatsappDynamicTools,
        ...backgroundTools,
        sendFileTool,
      ];

      await this.backgroundTasks.restore();
      const pendingTasksSection = this.backgroundTasks.buildPendingPromptSection(sessionId);

      const coordinatorSection = buildCoordinatorPromptSection(agentDisplayName);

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
            activeChatStyle: this.whatsappChatStyles.get(sessionId),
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
          `Quick questions vs. background tasks: Answer casual chat, quick questions, single-photo questions, and short tasks (<=5 steps) directly right away. ONLY when you judge a request is genuine multi-step work (>5 steps, like building a project, multi-file edits, or deep research) call \`start_background_task\` — non-view-once photos/files and recent chat context go along automatically. After it returns accepted, tell the user warmly in ${agentDisplayName}'s voice that you handed it to a background worker so you can keep chatting while it runs.`,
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

      const fallbackModelTarget = noFallback
        ? undefined
        : await this.resolveFallbackModelTarget(modelTarget);
      const maxTransientRetries = noFallback ? 0 : 1;

      const effectiveMaxTurns = isInternalBgEvent
        ? (savedCheckpoint?.turnCount ?? 0) + Math.max(this.maxTurnsPerTurn, 6)
        : (savedCheckpoint?.turnCount ?? 0) + this.maxTurnsPerTurn;
      const setupMs = Date.now() - turnWallStart;
      this.logger.recordTiming('setup', setupMs);
      turnStarted = true;
      let modelReqAt = Date.now();
      let sawFirstToken = false;
      let toolBatchStartedAt: number | undefined;

      const imageBlockCount = contentBlocks.filter((b) => b.type === 'image').length;
      const mediaBlockCount = contentBlocks.filter((b) => b.type === 'media').length;

      this.logger.log('model_request', {
        corrId,
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        data: {
          modelTarget,
          ...(fallbackModelTarget ? { fallbackModelTarget } : {}),
          setupMs,
          resumed: Boolean(savedCheckpoint),
          visionEnabled,
          attachmentCount: (envelope.attachments ?? []).length,
          imageBlockCount,
          mediaBlockCount,
          attachmentErrorCount: attachmentErrors.length,
        },
      });

      const generator = savedCheckpoint
        ? this.engine.resume(sessionId, attributedText || undefined, {
            overrideContent: resumeContentBlocks,
            model: modelTarget,
            fallbackModel: fallbackModelTarget,
            maxTransientRetries,
            maxTurns: effectiveMaxTurns,
            toolTimeoutMs: this.toolTimeoutMs,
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
            toolTimeoutMs: this.toolTimeoutMs,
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
      let terminalState: LoopState | undefined;
      while (true) {
        if (activeHandle.reason === 'idle_timeout') {
          throw idleTimeoutError;
        }
        if (activeHandle.reason === 'ceiling_timeout') {
          throw ceilingTimeoutError;
        }
        if (activeHandle.reason === 'promote_time') {
          throw promoteTimeError;
        }
        const next = await Promise.race([generator.next(), abortRacePromise]);
        if (next.done) {
          terminalFinalText = next.value.finalText;
          terminalReason = next.value.reason;
          terminalError = next.value.error;
          terminalState = next.value.state;
          clearIdleTimer();
          break;
        }
        const ev = next.value;
        if (ev.type === 'turn_start') {
          inToolBatch = false;
          if (ev.turnCount > 1) {
            hasObservedProgress = true;
            turnFeedback?.onThinking?.();
          }
          armIdleTimer();
          modelReqAt = Date.now();
          sawFirstToken = false;
        } else if (ev.type === 'model_chunk') {
          hasObservedProgress = true;
          armIdleTimer();
          if (ev.chunk.type === 'text_delta') {
            lastAssistantSnippet = `${lastAssistantSnippet}${ev.chunk.delta}`.slice(-800);
          } else if (ev.chunk.type === 'tool_call_start' && ev.chunk.toolName) {
            turnFeedback?.onToolStart?.(ev.chunk.toolName);
          }
          if (
            !sawFirstToken &&
            (ev.chunk.type === 'text_delta' || ev.chunk.type === 'tool_call_start')
          ) {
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
        } else if (ev.type === 'tool_progress') {
          hasObservedProgress = true;
          if (ev.message) turnFeedback?.onStage?.(ev.message);
        } else if (
          ev.type === 'compaction' ||
          ev.type === 'subagent_start' ||
          ev.type === 'subagent_event' ||
          ev.type === 'subagent_complete' ||
          ev.type === 'checkpoint_saved'
        ) {
          hasObservedProgress = true;
          armIdleTimer();
          if (ev.type === 'compaction') turnFeedback?.onStage?.('Summarizing context');
        } else if (ev.type === 'recovery') {
          hasObservedProgress = true;
          armIdleTimer();
          this.logger.log('model_request', {
            corrId,
            level: 'warn',
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            reason: ev.kind,
            detail: ev.detail,
          });
        } else if (ev.type === 'tool_batch_start') {
          inToolBatch = true;
          hasObservedProgress = true;
          clearIdleTimer();
          toolBatchStartedAt = Date.now();
        } else if (ev.type === 'tool_result') {
          hasObservedProgress = true;
          armIdleTimer();
          const toolMs = ev.durationMs ?? (toolBatchStartedAt ? Date.now() - toolBatchStartedAt : undefined);
          if (toolMs !== undefined) this.logger.recordTiming('tools', toolMs);
          const isError =
            Array.isArray(ev.message.content) &&
            ev.message.content.some((b) => b.type === 'tool_result' && Boolean(b.isError));
          if (!isError && this.engine.toolRegistry.get(ev.call.name)?.isReadOnly !== true) {
            const args = JSON.stringify(ev.call.input ?? {});
            const argPreview = args.length > 100 ? `${args.slice(0, 97)}...` : args;
            turnCompletedNonRepeatable.push(`${ev.call.name}(${argPreview})`);
          }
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
        turnFeedbackOutcome = 'cancelled';
        return;
      }

      // Never auto-promote foreground turns to the background on max_turns —
      // only the LLM Coordinator hands off via `start_background_task`.
      if (terminalReason === 'max_turns' && !isInternalBgEvent) {
        turnFeedbackOutcome = 'error';
        clearPromoteTimer();
        clearIdleTimer();
        this.logger.log('error', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          reason: 'max_turns_reached',
          detail: 'Foreground turn reached maxTurnsPerTurn without explicit LLM handoff.',
        });
        const partial = terminalFinalText.trim();
        const limitMsg = partial
          ? `${partial}\n\nI hit my step limit before finishing this one. Want me to hand the rest off to a background worker so we can keep chatting while it finishes?`
          : 'I hit my step limit before finishing this one. Tell me if you want me to pick it back up or hand it off to a background worker.';
        const limitOutbound: OutboundMessage = {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: limitMsg,
        };
        const editedLimit = turnFeedback?.onFinalReply
          ? await turnFeedback.onFinalReply(limitOutbound).catch(() => false)
          : false;
        if (!editedLimit) {
          await this.deliverMessage(envelope, limitOutbound, corrId);
        }
        await markHistoryOnce();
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

      // Never spam the user when a background milestone fails to render on a dead model.
      const isTurnFailure = terminalReason === 'error' || activeHandle.reason === 'idle_timeout';
      if (isTurnFailure && isInternalBgEvent && internalEventMeta?.kind === 'milestone') {
        turnFeedbackOutcome = 'cancelled';
        this.logger.log('error', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          reason: 'milestone_suppressed_on_error',
          detail: terminalError || activeHandle.reason || 'model_error',
        });
        await markHistoryOnce();
        return;
      }

      const replyText = isTurnFailure && isInternalBgEvent
        ? `Quick heads-up on "${internalEventMeta?.goal ?? 'your background task'}" (${internalEventMeta?.taskId ?? 'task'}): it ended, but I hit a temporary model issue while summarizing it. Ask me for an update once things are back.`
        : activeHandle.reason === 'idle_timeout'
          ? 'The model stopped responding (idle timeout) — please try again shortly.'
          : terminalReason === 'error'
            ? terminalError
              ? `Sorry, I ran into an error: ${terminalError}`
              : 'Sorry, I ran into an unexpected error while processing your message.'
            : terminalFinalText.trim() ||
              (outboundAttachments.length > 0
                ? `Attached ${outboundAttachments.length} file(s).`
                : '(Completed with no text output)');

      const outboundMsg: OutboundMessage = {
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        text: replyText,
        attachments: outboundAttachments.length > 0 ? outboundAttachments : undefined,
      };
      const editedInPlace =
        outboundAttachments.length === 0 && turnFeedback?.onFinalReply
          ? await turnFeedback.onFinalReply(outboundMsg).catch(() => false)
          : false;
      if (editedInPlace) {
        this.logger.log('reply_send', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          data: { ok: true, attempt: 1, attachments: 0, editedDraft: true },
        });
      } else {
        await this.deliverMessage(envelope, outboundMsg, corrId);
      }

      if (!isTurnFailure) {
        turnSucceeded = true;
        turnFeedbackOutcome = 'ok';
      } else {
        turnFeedbackOutcome = 'error';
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
      await Promise.race([executeTurnBody(), abortRacePromise]);
    } catch (err) {
      if (
        (this.sessionResetGenerations.get(sessionId) ?? 0) === turnGeneration &&
        activeHandle.reason !== 'stop' &&
        activeHandle.reason !== 'reset'
      ) {
        turnFeedbackOutcome = 'error';
        const isIdleTimeout =
          activeHandle.reason === 'idle_timeout' ||
          activeHandle.reason === 'ceiling_timeout' ||
          activeHandle.reason === 'promote_time' ||
          err === idleTimeoutError ||
          err === ceilingTimeoutError ||
          err === promoteTimeError;
        this.logger.log(isIdleTimeout ? 'turn_timeout' : 'error', {
          corrId,
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          senderId: envelope.senderId,
          reason: isIdleTimeout ? 'idle_timeout' : 'turn_error',
          durationMs: Date.now() - turnWallStart,
          detail: err instanceof Error ? err.message : String(err),
        });
        this.onTurnError?.(err, envelope);
        // Never spam the chat when a background milestone fails on a broken/timed-out model.
        if (isInternalBgEvent && internalEventMeta?.kind === 'milestone') {
          turnFeedbackOutcome = 'cancelled';
          await markHistoryOnce();
          return;
        }
        const errMsg = isInternalBgEvent
          ? `Quick heads-up on "${internalEventMeta?.goal ?? 'your background task'}" (${internalEventMeta?.taskId ?? 'task'}): it finished, though I hit a temporary model issue writing the summary. Ask me for an update shortly.`
          : isIdleTimeout
            ? 'The model stopped responding (idle timeout — timed out waiting for output). Please try again shortly.'
            : `Sorry, something went wrong while handling your message: ${err instanceof Error ? err.message : String(err)}`;
        const errOutbound: OutboundMessage = {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: errMsg,
        };
        const editedErrInPlace = turnFeedback?.onFinalReply
          ? await turnFeedback.onFinalReply(errOutbound).catch(() => false)
          : false;
        if (!editedErrInPlace) {
          await this.deliverMessage(envelope, errOutbound, corrId).catch(() => undefined);
        }
        // Ensure undelivered message IDs do not loop forever after an honest failure reply.
        await markHistoryOnce();
      } else {
        turnFeedbackOutcome = 'cancelled';
      }
    } finally {
      clearTimeout(ceilingTimer);
      clearIdleTimer();
      clearPromoteTimer();
      if (turnFeedback?.onComplete) {
        await Promise.resolve(turnFeedback.onComplete(turnFeedbackOutcome)).catch(() => undefined);
      }
      const withdrawnMail = activeHandle.steeringGate.close();
      if (this.activeSessionAborts.get(sessionId) === activeHandle) {
        this.activeSessionAborts.delete(sessionId);
      }
      if (turnStarted) {
        await markHistoryOnce();
        await scrubViewOnceImagesFromCheckpoint();
      }
      const isTimeoutFailure =
        activeHandle.reason === 'idle_timeout' ||
        activeHandle.reason === 'ceiling_timeout';
      if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== turnGeneration) {
        await this.engine.checkpointStore.delete?.(sessionId).catch(() => undefined);
      } else if (isTimeoutFailure) {
        // Hanging/timed-out model: inform the user once and STOP — never auto-requeue into another timeout loop.
        const droppedCount = withdrawnMail.length + activeHandle.steeringGate.getDrainedItems().length;
        if (droppedCount > 0) {
          this.logger.log('dropped', {
            corrId,
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            reason: 'requeue_skipped_on_timeout',
            data: { droppedCount, abortReason: activeHandle.reason ?? 'idle_timeout' },
          });
        }
      } else if (activeHandle.reason !== 'reset' && activeHandle.reason !== 'stop') {
        const toRequeue: SteeringMailItem<InboundEnvelope>[] = [...withdrawnMail];
        if (!turnSucceeded) {
          const seenIds = new Set(toRequeue.map((i) => i.id));
          for (const drained of activeHandle.steeringGate.getDrainedItems()) {
            // Never requeue the exact same failed envelope or background events — only distinct user follow-ups.
            if (
              drained.source === 'user' &&
              drained.payload &&
              drained.payload !== envelope &&
              !this.internalBackgroundEnvelopes.has(drained.payload) &&
              !seenIds.has(drained.id)
            ) {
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

    const agentName = task.origin.agentName?.trim() || 'Skye';
    let internalInstruction: string;
    if (event.kind === 'question') {
      internalInstruction = [
        `[Internal background event — QUESTION from ${task.taskId} ("${task.brief.goal}")]`,
        `The background worker is blocked and needs this from the user:`,
        event.question ?? event.summary,
        `Write a short, natural message in ${agentName}'s voice asking the user this question so you can pass their answer back via \`send_to_task\`.`,
      ].join('\n');
    } else if (event.kind === 'milestone') {
      const ms = event.milestone;
      internalInstruction = [
        `[Internal background event — MILESTONE from ${task.taskId} ("${task.brief.goal}", ${elapsed} elapsed)]`,
        ms
          ? `Stage: ${ms.stage}\nDone: ${ms.done}\nDoing now: ${ms.doingNow}\nNext: ${ms.next}${typeof ms.percent === 'number' ? ` (${ms.percent}%)` : ''}`
          : event.summary,
        `Share this real milestone briefly and naturally in ${agentName}'s voice. No filler or robotic phrasing.`,
      ].join('\n');
    } else if (event.kind === 'interrupted') {
      internalInstruction = [
        `[Internal background event — INTERRUPTED ${task.taskId} ("${task.brief.goal}")]`,
        event.summary,
        `Let the user know honestly in ${agentName}'s natural voice that this task got interrupted by a restart and had no checkpoint to resume from.`,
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
        `Share the outcome naturally in ${agentName}'s voice using full chat context. Skip robotic status templates, raw JSON, or unnecessary internal IDs.`,
      ]
        .filter(Boolean)
        .join('\n');
    }

    const sessionId = task.origin.sessionId;
    const queuedGeneration = this.sessionResetGenerations.get(sessionId) ?? 0;

    // Enqueue behind foreground user messages on the chat's serialized lane so
    // live replies come first and two replies NEVER interleave.
    const adapterModelTarget = adapter.getStatus().modelTarget?.trim() || undefined;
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
      modelTarget: adapterModelTarget,
      disableFallback: Boolean(adapterModelTarget || task.origin.channelId === 'whatsapp'),
    };
    this.internalBackgroundEnvelopes.set(synthEnvelope, {
      kind: event.kind,
      taskId: task.taskId,
      goal: task.brief.goal,
    });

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
