/**
 * OpenClaw-inspired `AgentGateway`:
 * - Maps `(channelId, chatId)` -> canonical session `gw:<channelId>:<chatId>`
 * - Serializes concurrent inbound turns per `sessionId` via FIFO execution queues
 * - Enforces `PairingStore` (`pairing` | `allowlist` | `open`) before touching AgentEngine
 * - Stages inbound media/files via Phase 9A `processAndStageUpload` + `buildAttachmentContext`
 * - Runs `AgentEngine.run()` / `resume()` and returns chunked replies + newly created workspace files
 */

import * as path from 'node:path';
import {
  buildAttachmentContext,
  getExtension,
  processAndStageUpload,
} from '../api/service/files.js';
import type { UploadedFileRef } from '../api/service/types.js';
import type { AgentEngine } from '../loop/engine.js';
import type { MemoryManager } from '../memory/index.js';
import { selectPreferredModel } from '../providers/catalog.js';
import type { ContentBlock, Message, ToolUseBlock } from '../types/messages.js';
import type { LoopState } from '../types/state.js';
import type { ExecutionEnvironment } from '../types/tools.js';
import type { ConnectorManager } from './connectors.js';
import type { PromptSection } from '../prompts/defaults.js';
import { buildWhatsappPromptSections } from './channels/whatsapp/prompts.js';
import { createWhatsappGroupTranscriptTools } from './channels/whatsapp/tools.js';
import {
  BackgroundTaskManager,
  createBackgroundTaskTools,
  formatDurationShort,
  isActiveTaskStatus,
  type BackgroundTaskAnnounceResult,
  type BackgroundTaskProgressEvent,
  type BackgroundTaskRecord,
} from './backgroundTasks.js';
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

const MAX_OUTBOUND_FILES_PER_TURN = 5;
const MAX_OUTBOUND_FILE_BYTES = 15 * 1024 * 1024;
const DEFAULT_GATEWAY_MAX_TURNS_PER_TURN = 20;
const DEFAULT_GATEWAY_TURN_TIMEOUT_MS = 180_000;
const GATEWAY_CONTROL_CMD_REGEX = /^(?:@[\w.-]+\s+)?\/(stop|reset|new|tasks)(?:\s+([\s\S]*))?$/i;
const SKIP_DIR_PREFIXES = [
  '.git/',
  'node_modules/',
  '.agent/',
  '.agent-state/',
  'uploads/',
  'dist/',
  '.next/',
  '.turbo/',
  '.cache/',
];

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.zip': 'application/zip',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function buildExcludedPrefixes(
  env: ExecutionEnvironment,
  stateEnv?: ExecutionEnvironment,
): string[] {
  const prefixes = [...SKIP_DIR_PREFIXES];
  if (stateEnv && stateEnv.cwd && env.cwd) {
    const rel = path.relative(env.cwd, stateEnv.cwd).split(path.sep).join('/').replace(/^\.\//, '');
    if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const normalized = rel.endsWith('/') ? rel : `${rel}/`;
      if (!prefixes.includes(normalized)) {
        prefixes.push(normalized);
      }
    }
  }
  return prefixes;
}

function isExcludedWorkspacePath(relPath: string, excludedPrefixes: readonly string[]): boolean {
  const normalized = relPath.split(path.sep).join('/').replace(/^\.\//, '');
  return excludedPrefixes.some(
    (prefix) => normalized.startsWith(prefix) || normalized === prefix.slice(0, -1),
  );
}

async function snapshotWorkspaceFiles(
  env: ExecutionEnvironment,
  excludedPrefixes: readonly string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const entries = await env.listFiles('.', true);
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      if (isExcludedWorkspacePath(entry.path, excludedPrefixes)) {
        continue;
      }
      let mtime = entry.sizeBytes ?? 0;
      if (typeof env.statFile === 'function') {
        const stat = await env.statFile(entry.path).catch(() => undefined);
        if (stat?.exists) {
          mtime = stat.mtimeMs || stat.size;
        }
      }
      result.set(entry.path, mtime);
    }
  } catch {
    // Workspace might not support listing in minimal mocks.
  }
  return result;
}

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
  /** Maximum additional tool/model loop iterations allowed per single gateway turn (default: 20). */
  readonly maxTurnsPerTurn?: number;
  /** Maximum wall-clock duration in ms allowed per single gateway turn before aborting (default: 180000). */
  readonly turnTimeoutMs?: number;
  /** Maximum pending queued items per session before summarize overflow triggers (default: 20). */
  readonly queueCap?: number;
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
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  private readonly laneScheduler: PriorityLaneScheduler<InboundEnvelope | undefined>;
  private readonly activeSessionAborts = new Map<string, ActiveTurnHandle>();
  private readonly sessionResetGenerations = new Map<string, number>();
  private readonly scopedMemoryManagers = new Map<string, MemoryManager>();
  private defaultModelTarget?: string;
  private readonly maxTurnsPerTurn: number;
  private readonly turnTimeoutMs: number;
  private readonly onTurnError?: (err: unknown, envelope: InboundEnvelope) => void;

  public constructor(options: AgentGatewayOptions) {
    this.engine = options.engine;
    this.pairing = options.pairing ?? new PairingStore(options.engine.stateEnv);
    this.connectors = options.connectors;
    this.defaultModelTarget = options.defaultModelTarget;
    this.maxTurnsPerTurn = Math.max(
      1,
      Math.floor(options.maxTurnsPerTurn ?? DEFAULT_GATEWAY_MAX_TURNS_PER_TURN),
    );
    this.turnTimeoutMs = Math.max(
      100,
      Math.floor(options.turnTimeoutMs ?? DEFAULT_GATEWAY_TURN_TIMEOUT_MS),
    );
    this.onTurnError = options.onTurnError;
    this.laneScheduler = new PriorityLaneScheduler<InboundEnvelope | undefined>({
      cap: options.queueCap ?? DEFAULT_QUEUE_CAP,
      maxConcurrentPerLane: 1,
    });

    const excludedPrefixes = buildExcludedPrefixes(this.engine.env, this.engine.stateEnv);
    this.backgroundTasks =
      options.backgroundTasks ??
      new BackgroundTaskManager({
        engine: this.engine,
        stateEnv: this.engine.stateEnv,
        resolveModelTarget: () => this.resolveModelTarget(),
        snapshotFiles: () => snapshotWorkspaceFiles(this.engine.env, excludedPrefixes),
        diffCreatedFiles: async (before, after) => {
          const created: string[] = [];
          for (const [relPath, mtimeAfter] of after.entries()) {
            if (isExcludedWorkspacePath(relPath, excludedPrefixes)) continue;
            const prev = before.get(relPath);
            if (prev === undefined || prev !== mtimeAfter) {
              created.push(relPath);
            }
          }
          return created.slice(0, MAX_OUTBOUND_FILES_PER_TURN);
        },
        onProgressUpdate: (event) => this.handleBackgroundTaskProgress(event),
        onTaskSettled: (task, createdFiles) => this.announceBackgroundTaskResult(task, createdFiles),
      });
  }

  public setDefaultModelTarget(modelTarget: string): void {
    this.defaultModelTarget = modelTarget;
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
    if (this.defaultModelTarget) return this.defaultModelTarget;
    const models = await this.engine.catalog.listAllModels().catch(() => []);
    const preferred = selectPreferredModel(models);
    if (preferred) {
      return `${preferred.provider}/${preferred.id}`;
    }
    throw new Error('No configured LLM provider/model is available for gateway turns.');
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

  private async deliverMessage(envelope: InboundEnvelope, msg: OutboundMessage): Promise<void> {
    if (envelope.reply) {
      await envelope.reply(msg);
      return;
    }
    const adapter = this.adapters.get(envelope.channelId);
    if (!adapter) {
      throw new Error(`No registered channel adapter for "${envelope.channelId}".`);
    }
    await adapter.send(msg);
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

  public async handleInbound(envelope: InboundEnvelope): Promise<void> {
    const access = await this.pairing.checkAccess({
      channelId: envelope.channelId,
      senderId: envelope.senderId,
      senderAliases: envelope.senderAliases,
      isSelfChat: envelope.isSelfChat,
      isGroup: envelope.isGroup,
      chatId: envelope.chatId,
      fromMe: envelope.fromMe,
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
          await this.deliverMessage(envelope, {
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            replyToMessageId: envelope.messageId,
            text: formatPairingChallengeReply({
              channelId: envelope.channelId,
              senderId: envelope.senderId,
              code: upsert.request.code,
            }),
          }).catch(() => undefined);
        }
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
        return;
      }
    }

    const queuedGeneration = this.sessionResetGenerations.get(sessionId) ?? 0;
    const summaryText = envelope.senderName
      ? `${envelope.senderName}: ${envelope.text}`
      : envelope.text;
    await this.enqueueSession(
      sessionId,
      async (overflowSummary) => {
        if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== queuedGeneration) {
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
    const turnAbort = new AbortController();
    const steeringGate = new SteeringGate<InboundEnvelope>();
    const activeHandle: ActiveTurnHandle = { controller: turnAbort, steeringGate };
    this.activeSessionAborts.set(sessionId, activeHandle);
    const timeoutTimer = setTimeout(() => {
      if (!activeHandle.reason) {
        activeHandle.reason = 'timeout';
        turnAbort.abort(
          new Error(`Gateway turn timed out after ${Math.round(this.turnTimeoutMs / 1000)}s.`),
        );
      }
    }, this.turnTimeoutMs);
    timeoutTimer.unref?.();

    let deliveredHistoryIds: string[] = [];
    let turnStarted = false;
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

    try {
      const modelTarget = await this.resolveModelTarget();
      const stagedRefs: UploadedFileRef[] = [];
      const attachmentErrors: string[] = [];

      for (const att of envelope.attachments ?? []) {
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
      if (stagedRefs.length > 0) {
        const attachmentBlocks = await buildAttachmentContext({
          attachments: stagedRefs,
          env: this.engine.env,
          stateEnv: this.engine.stateEnv,
          activeModelTarget: modelTarget,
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

      const excludedPrefixes = buildExcludedPrefixes(this.engine.env, this.engine.stateEnv);
      const beforeFiles = await snapshotWorkspaceFiles(this.engine.env, excludedPrefixes);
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

      const additionalTools = [...transcriptTools, ...backgroundTools];

      await this.backgroundTasks.restore();
      const pendingTasksSection = this.backgroundTasks.buildPendingPromptSection(sessionId);

      let channelContextPrompt: string | undefined;
      let additionalSystemSections: PromptSection[] | undefined;

      if (envelope.channelId === 'whatsapp') {
        additionalSystemSections = [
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
          `Big tasks: Use \`start_background_task\` for long multi-step work so you can reply naturally in plain text right away and keep chatting.`,
          `Files created or updated in the workspace during this turn will automatically be sent back to the user on ${envelope.channelId}.`,
        ].join('\n');
        if (pendingTasksSection) {
          additionalSystemSections = [pendingTasksSection];
        }
      }

      if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== turnGeneration) {
        return;
      }

      const effectiveMaxTurns = (savedCheckpoint?.turnCount ?? 0) + this.maxTurnsPerTurn;
      turnStarted = true;
      const generator = savedCheckpoint
        ? this.engine.resume(sessionId, attributedText || undefined, {
            overrideContent: resumeContentBlocks,
            model: modelTarget,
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
        const next = await generator.next();
        if (next.done) {
          terminalFinalText = next.value.finalText;
          terminalReason = next.value.reason;
          terminalError = next.value.error;
          break;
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

      const afterFiles = await snapshotWorkspaceFiles(this.engine.env, excludedPrefixes);
      const outboundAttachments = await this.collectCreatedWorkspaceFiles(
        beforeFiles,
        afterFiles,
        excludedPrefixes,
      );

      const replyText =
        activeHandle.reason === 'timeout'
          ? 'That task took too long and timed out — try again or break it into a smaller step.'
          : terminalFinalText.trim() ||
            (outboundAttachments.length > 0
              ? `Attached ${outboundAttachments.length} workspace file(s).`
              : terminalReason === 'max_turns'
                ? 'I hit my step limit on that task before finishing. Send a follow-up if you want me to continue.'
                : terminalReason === 'error' && terminalError
                  ? `Agent error while processing your request: ${terminalError}`
                  : '(Completed with no text output)');

      await this.deliverMessage(envelope, {
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        text: replyText,
        attachments: outboundAttachments.length > 0 ? outboundAttachments : undefined,
      });

      await markHistoryOnce();
    } catch (err) {
      if (
        (this.sessionResetGenerations.get(sessionId) ?? 0) === turnGeneration &&
        activeHandle.reason !== 'stop' &&
        activeHandle.reason !== 'reset'
      ) {
        this.onTurnError?.(err, envelope);
        const errMsg =
          activeHandle.reason === 'timeout'
            ? 'That task took too long and timed out — try again or break it into a smaller step.'
            : `Agent error while processing your request: ${err instanceof Error ? err.message : String(err)}`;
        await this.deliverMessage(envelope, {
          channelId: envelope.channelId,
          chatId: envelope.chatId,
          replyToMessageId: envelope.messageId,
          text: errMsg,
        }).catch(() => undefined);
      }
    } finally {
      clearTimeout(timeoutTimer);
      const withdrawnMail = activeHandle.steeringGate.close();
      if (this.activeSessionAborts.get(sessionId) === activeHandle) {
        this.activeSessionAborts.delete(sessionId);
      }
      if (turnStarted) {
        await markHistoryOnce();
      }
      if ((this.sessionResetGenerations.get(sessionId) ?? 0) !== turnGeneration) {
        await this.engine.checkpointStore.delete?.(sessionId).catch(() => undefined);
      } else if (withdrawnMail.length > 0 && activeHandle.reason !== 'reset') {
        // Fallback: re-enqueue any messages admitted right as this turn closed so zero
        // messages are silently dropped at the boundary.
        this.requeueWithdrawnMail(sessionId, withdrawnMail, turnGeneration);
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

  private async composeNaturalTaskUpdate(
    task: BackgroundTaskRecord,
    instruction: string,
    fallbackText: string,
  ): Promise<string> {
    try {
      const modelTarget = task.modelTarget ?? (await this.resolveModelTarget());
      const promptSessionId = `bg-msg:${task.taskId}:${Date.now()}`;
      const gen = this.engine.run({
        sessionId: promptSessionId,
        input: instruction,
        model: modelTarget,
        maxTurns: 1,
        additionalSystemPrompt: [
          `You are ${task.origin.agentName}, texting naturally on ${task.origin.channelId}.`,
          'Write ONE short, warm, human-sounding update in plain text. NO emojis, NO robotic status headers, NO internal tool/path jargon.',
        ].join('\n'),
      });
      let text = '';
      while (true) {
        const next = await gen.next();
        if (next.done) {
          text = next.value.finalText.trim();
          break;
        }
      }
      await this.engine.checkpointStore.delete?.(promptSessionId).catch(() => undefined);
      return text || fallbackText;
    } catch {
      return fallbackText;
    }
  }

  private async handleBackgroundTaskProgress(event: BackgroundTaskProgressEvent): Promise<boolean> {
    const adapter = this.adapters.get(event.task.origin.channelId);
    if (!adapter) return false;
    const elapsed = formatDurationShort(Date.now() - (event.task.startedAt ?? event.task.createdAt));
    const latestActions = event.recentActions.slice(-3).join(', ') || 'working through it';
    const fallback = `Quick update on ${event.task.taskId} (${event.task.description}): ${elapsed} in, currently ${latestActions}.`;
    const text = await this.composeNaturalTaskUpdate(
      event.task,
      `Give a quick 1-sentence casual progress update for background task "${event.task.taskId}" (${event.task.description}). It has been running for ${elapsed} (${event.task.turnsUsed} steps) and has been ${latestActions}. Plain text only, no emojis.`,
      fallback,
    );
    try {
      await adapter.send({
        channelId: event.task.origin.channelId,
        chatId: event.task.origin.chatId,
        replyToMessageId: event.task.origin.replyToMessageId,
        text,
      });
      return true;
    } catch {
      return false;
    }
  }

  private async announceBackgroundTaskResult(
    task: BackgroundTaskRecord,
    createdFilePaths: readonly string[],
  ): Promise<BackgroundTaskAnnounceResult> {
    const adapter = this.adapters.get(task.origin.channelId);
    if (!adapter) {
      return { status: 'failed', detail: `No adapter registered for "${task.origin.channelId}".` };
    }

    const duration = formatDurationShort(
      (task.finishedAt ?? Date.now()) - (task.startedAt ?? task.createdAt),
    );
    const outcomeLine =
      task.status === 'completed'
        ? `Finished "${task.description}" (${task.taskId}) in ${duration}.`
        : task.status === 'timed_out'
          ? `Task "${task.taskId}" (${task.description}) timed out after ${duration}.`
          : `Task "${task.taskId}" (${task.description}) failed after ${duration}: ${task.error ?? 'unknown error'}.`;

    const summarySnippet = (task.summary ?? task.error ?? '').trim().slice(0, 2_500);
    const fallbackText = summarySnippet
      ? `${outcomeLine}\n\n${summarySnippet}`
      : outcomeLine;

    const attachments = await this.loadAttachmentsFromPaths(createdFilePaths);

    // Phase 1 (`steer-primary`): if a live turn is actively accepting steering AND there are
    // no files that need immediate direct delivery, inject into the active turn cleanly.
    const activeTurn = this.activeSessionAborts.get(task.origin.sessionId);
    if (activeTurn && attachments.length === 0 && activeTurn.steeringGate.accepting) {
      const steered = activeTurn.steeringGate.tryAdmit({
        id: `bg-done-${task.taskId}`,
        text: `${outcomeLine}\n${summarySnippet ? `Summary:\n${summarySnippet}` : ''}\nRelay this naturally to the user in plain text (no emojis).`,
        receivedAt: Date.now(),
        source: 'background_announce',
      });
      if (steered) {
        return { status: 'steered', detail: 'Injected into active reply turn.' };
      }
    }

    // Phase 2 (`direct-primary`): if the chat is idle, compose a natural LLM message and
    // deliver directly (along with any newly created workspace files).
    if (!activeTurn && this.laneScheduler.getPendingCount(task.origin.sessionId) === 0) {
      const text = await this.composeNaturalTaskUpdate(
        task,
        `Your background task "${task.taskId}" (${task.description}) finished with status "${task.status}" in ${duration}. ${summarySnippet ? `Here are the findings:\n${summarySnippet}` : ''}${attachments.length > 0 ? `\nFiles attached: ${attachments.map((a) => a.filename).join(', ')}.` : ''}\n\nWrite a concise, natural message sharing the result (plain text, no emojis).`,
        fallbackText,
      );
      try {
        await adapter.send({
          channelId: task.origin.channelId,
          chatId: task.origin.chatId,
          replyToMessageId: task.origin.replyToMessageId,
          text,
          attachments: attachments.length > 0 ? attachments : undefined,
        });
        return { status: 'direct', detail: 'Delivered directly to idle chat.' };
      } catch (err) {
        return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
      }
    }

    // Phase 3 (`background` queue fallback): enqueue behind foreground user messages so live
    // conversation keeps priority while guaranteeing delivery.
    void this.enqueueSession(
      task.origin.sessionId,
      async () => {
        const text = await this.composeNaturalTaskUpdate(
          task,
          `Your background task "${task.taskId}" (${task.description}) finished with status "${task.status}" in ${duration}. ${summarySnippet ? `Findings:\n${summarySnippet}` : ''}${attachments.length > 0 ? `\nFiles attached: ${attachments.map((a) => a.filename).join(', ')}.` : ''}\n\nShare the result concisely and naturally (plain text, no emojis).`,
          fallbackText,
        );
        await adapter.send({
          channelId: task.origin.channelId,
          chatId: task.origin.chatId,
          replyToMessageId: task.origin.replyToMessageId,
          text,
          attachments: attachments.length > 0 ? attachments : undefined,
        });
      },
      {
        priority: PRIORITY_BACKGROUND,
        protectFromQueueOverflow: true,
        summaryText: outcomeLine,
      },
    ).catch(() => undefined);

    return { status: 'queued', detail: 'Queued on background lane behind live messages.' };
  }

  private async loadAttachmentsFromPaths(
    paths: readonly string[],
  ): Promise<OutboundAttachment[]> {
    const attachments: OutboundAttachment[] = [];
    for (const relPath of paths) {
      if (attachments.length >= MAX_OUTBOUND_FILES_PER_TURN) break;
      try {
        const b64 = await this.engine.env.readFile(relPath, 'base64');
        const data = Buffer.from(b64, 'base64');
        if (data.byteLength === 0 || data.byteLength > MAX_OUTBOUND_FILE_BYTES) continue;
        const ext = getExtension(relPath);
        attachments.push({
          filename: path.posix.basename(relPath),
          path: relPath,
          mimeType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
          data,
          isImage: IMAGE_EXTS.has(ext),
        });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
    return attachments;
  }

  private async collectCreatedWorkspaceFiles(
    before: ReadonlyMap<string, number>,
    after: ReadonlyMap<string, number>,
    excludedPrefixes: readonly string[],
  ): Promise<OutboundAttachment[]> {
    const attachments: OutboundAttachment[] = [];
    for (const [relPath, mtimeAfter] of after.entries()) {
      if (attachments.length >= MAX_OUTBOUND_FILES_PER_TURN) break;
      if (isExcludedWorkspacePath(relPath, excludedPrefixes)) continue;
      const prev = before.get(relPath);
      if (prev !== undefined && prev === mtimeAfter) {
        continue;
      }
      try {
        const b64 = await this.engine.env.readFile(relPath, 'base64');
        const data = Buffer.from(b64, 'base64');
        if (data.byteLength === 0 || data.byteLength > MAX_OUTBOUND_FILE_BYTES) {
          continue;
        }
        const ext = getExtension(relPath);
        const filename = path.posix.basename(relPath);
        attachments.push({
          filename,
          path: relPath,
          mimeType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
          data,
          isImage: IMAGE_EXTS.has(ext),
        });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
    return attachments;
  }
}
