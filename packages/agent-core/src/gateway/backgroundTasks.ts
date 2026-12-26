/**
 * Channel-independent Background Task Registry, Two-Way Mailbox, Isolated Worker
 * Runner, Checkpoint Recovery, and Coordinator/Worker Tool Factories.
 *
 * Key properties:
 * - Non-blocking `start_background_task` accepts a structured brief and returns
 *   `{ status: "accepted", taskId, runId }` immediately so Core replies naturally.
 * - Durable atomic persistence (`temp file + rename`) in `stateEnv`
 *   (`gateway/background-tasks.json`): brief, milestones, two-way mailbox,
 *   checkpoint session ID, working folder, and delivery status.
 * - Strict per-chat isolation across all reads, steering, stops, and resumes.
 * - Per-task working directory (`tasks/<taskId>/`) so parallel tasks never collide.
 * - Two-way mailbox: Core -> Worker via `send_to_task` (delivered via SteeringGate
 *   at the next safe tool batch boundary); Worker -> Core via `report_progress`,
 *   `ask_core`, and final result.
 * - Restart recovery: resumes active tasks that have a saved checkpoint (warning
 *   against blindly repeating non-idempotent actions) and redelivers undelivered
 *   terminal results.
 * - Live event subscription (`subscribe()`) powers Phase 4 SSE task streams.
 */

import * as crypto from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { buildAttachmentContext } from '../api/service/files.js';
import type { UploadedFileRef } from '../api/service/types.js';
import type { AgentEngine } from '../loop/engine.js';
import type { LoopEvent } from '../loop/queryLoop.js';
import type { MemoryManager } from '../memory/index.js';
import { wrapInSystemReminder } from '../prompts/attachments.js';
import type { PromptSection } from '../prompts/defaults.js';
import { LocalExecutionEnvironment } from '../tools/environments/local.js';
import { InMemoryExecutionEnvironment } from '../tools/environments/memory.js';
import type {
  ContentBlock,
  Message,
  ToolUseBlock,
} from '../types/messages.js';
import type { LoopState } from '../types/state.js';
import { getDefaultToolTimeoutMs } from '../tools/orchestrator.js';
import type { AgentTool, ExecutionEnvironment, ToolExecutionResult } from '../types/tools.js';
import { atomicWriteFile } from './atomicWrite.js';
import { buildBackgroundWorkerPromptSection } from './coordinatorPrompts.js';
import { SteeringGate } from './lanes.js';
import type { ChannelId } from './types.js';
import { formatDurationShort } from './backgroundTaskTools.js';

export { createBackgroundTaskTools, formatDurationShort } from './backgroundTaskTools.js';

export const BACKGROUND_TASKS_STORE_PATH = 'gateway/background-tasks.json';
export const DEFAULT_MAX_TASKS_PER_CHAT = 3;
export const DEFAULT_MAX_TASKS_GLOBAL = 6;
export const DEFAULT_TASK_TIMEOUT_MS = 48 * 60 * 60 * 1000; // 48 hours generous total ceiling
export const DEFAULT_TASK_IDLE_TIMEOUT_MS = 120_000; // 120s idle timeout when no tokens/activity arrive
export const DEFAULT_TASK_MAX_TURNS = 60;
export const DEFAULT_PROGRESS_INTERVAL_MS = 120_000; // Max 1 proactive update per 2 minutes
export const MAX_PERSISTED_TASKS = 200;
export const MAX_MILESTONES_PER_TASK = 50;
export const MAX_MAILBOX_PER_TASK = 100;

export const WORKER_EXCLUDED_TOOL_NAMES: readonly string[] = [
  'send_file',
  'start_background_task',
  'send_to_task',
  'continue_background_task',
  'stop_background_task',
  'get_task_status',
  'list_background_tasks',
];

export type BackgroundTaskStatus =
  | 'queued'
  | 'running'
  | 'paused_limit'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'canceled'
  | 'interrupted';

export type BackgroundTaskAnnounceStatus =
  | 'pending'
  | 'steered'
  | 'direct'
  | 'queued'
  | 'failed'
  | 'skipped';

export interface BackgroundTaskOrigin {
  readonly sessionId: string;
  readonly channelId: ChannelId;
  readonly chatId: string;
  readonly canonicalChatId: string;
  readonly isGroup: boolean;
  readonly groupName?: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly replyToMessageId?: string;
  readonly isSelfChat?: boolean;
  readonly agentName: string;
}

export interface BackgroundTaskBrief {
  readonly goal: string;
  readonly requirements: string;
  readonly constraints?: string;
  readonly acceptanceCriteria?: string;
  readonly recentContext?: string;
}

export interface BackgroundTaskMilestone {
  readonly id: string;
  readonly stage: string;
  readonly done: string;
  readonly doingNow: string;
  readonly next: string;
  readonly percent?: number;
  readonly ts: number;
}

export type BackgroundTaskMailboxDirection = 'core_to_worker' | 'worker_to_core';
export type BackgroundTaskMailboxKind =
  | 'directive'
  | 'progress'
  | 'question'
  | 'result'
  | 'system';

export interface BackgroundTaskMailboxMessage {
  readonly id: string;
  readonly direction: BackgroundTaskMailboxDirection;
  readonly kind: BackgroundTaskMailboxKind;
  readonly text: string;
  readonly ts: number;
  readonly deliveredAt?: number;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface BackgroundTaskRecord {
  readonly taskId: string;
  readonly runId: string;
  readonly bgSessionId: string;
  readonly workingDir: string;
  readonly origin: BackgroundTaskOrigin;
  readonly description: string;
  readonly prompt: string;
  readonly brief: BackgroundTaskBrief;
  /** Non-view-once staged attachments handed off from the originating turn (metadata only, never base64). */
  readonly attachments?: readonly UploadedFileRef[];
  readonly modelTarget?: string;
  readonly disableFallback?: boolean;
  readonly maxTurns: number;
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
  readonly promotedFromForeground?: boolean;
  readonly completedNonRepeatableActions?: readonly string[];
  readonly status: BackgroundTaskStatus;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly deadlineAt: number;
  readonly turnsUsed: number;
  readonly currentAction?: string;
  readonly progressNote?: string;
  readonly latestMilestone?: BackgroundTaskMilestone;
  readonly milestones: readonly BackgroundTaskMilestone[];
  readonly mailbox: readonly BackgroundTaskMailboxMessage[];
  readonly pendingQuestion?: string;
  readonly progressUpdatesSent: number;
  readonly lastProgressSentAt?: number;
  readonly summary?: string;
  readonly caveats?: string;
  readonly error?: string;
  readonly createdFiles?: readonly string[];
  readonly canContinue: boolean;
  readonly resumedCount: number;
  readonly nonIdempotentWarning?: string;
  readonly announceStatus: BackgroundTaskAnnounceStatus;
  readonly announcedAt?: number;
  readonly announceDetail?: string;
}

export interface BackgroundTaskLaunchRequest {
  readonly origin: BackgroundTaskOrigin;
  readonly description: string;
  readonly prompt: string;
  readonly brief?: Partial<BackgroundTaskBrief>;
  /** Non-view-once staged attachments from the originating turn (view-once MUST never be passed). */
  readonly attachments?: readonly UploadedFileRef[];
  readonly modelTarget?: string;
  readonly disableFallback?: boolean;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
  readonly maxTurns?: number;
  readonly memoryManager?: MemoryManager;
}

export interface BackgroundTaskPromoteRequest {
  readonly origin: BackgroundTaskOrigin;
  readonly description: string;
  readonly prompt: string;
  readonly checkpointState: LoopState;
  readonly promotionReason: 'steps' | 'time';
  /** Non-view-once staged attachments from the originating turn (view-once MUST never be passed). */
  readonly attachments?: readonly UploadedFileRef[];
  readonly completedNonRepeatableActions?: readonly string[];
  readonly partialSummary?: string;
  readonly modelTarget?: string;
  readonly disableFallback?: boolean;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
  readonly maxTurns?: number;
  readonly memoryManager?: MemoryManager;
}

export interface BackgroundTaskLaunchResult {
  readonly status: 'accepted' | 'rejected';
  readonly taskId?: string;
  readonly runId?: string;
  readonly description?: string;
  readonly workingDir?: string;
  readonly error?: string;
  readonly note: string;
}

export interface BackgroundTaskAnnounceResult {
  readonly status: BackgroundTaskAnnounceStatus;
  readonly detail?: string;
}

export interface BackgroundTaskProgressEvent {
  readonly task: BackgroundTaskRecord;
  readonly recentActions: readonly string[];
  readonly milestone?: BackgroundTaskMilestone;
}

export type BackgroundTaskInternalEventKind =
  | 'milestone'
  | 'question'
  | 'settled'
  | 'resumed'
  | 'interrupted';

export interface BackgroundTaskInternalEvent {
  readonly kind: BackgroundTaskInternalEventKind;
  readonly task: BackgroundTaskRecord;
  readonly summary: string;
  readonly question?: string;
  readonly milestone?: BackgroundTaskMilestone;
  readonly createdFilePaths?: readonly string[];
}

export interface BackgroundTaskStreamEvent {
  readonly type: 'task_created' | 'task_updated' | 'task_deleted';
  readonly taskId: string;
  readonly task?: BackgroundTaskRecord;
  readonly ts: number;
}

export interface BackgroundTaskManagerOptions {
  readonly engine: AgentEngine;
  readonly stateEnv?: ExecutionEnvironment;
  readonly maxPerChat?: number;
  readonly maxGlobal?: number;
  readonly defaultTimeoutMs?: number;
  readonly defaultIdleTimeoutMs?: number;
  readonly defaultToolTimeoutMs?: number;
  readonly defaultMaxTurns?: number;
  readonly progressIntervalMs?: number;
  readonly workdirPrefix?: string;
  readonly resolveModelTarget?: () => Promise<string>;
  readonly resolveFallbackModelTarget?: (primaryTarget: string) => Promise<string | undefined>;
  /** Required coordinator sink: background workers NEVER send directly to DMs or group chats. */
  readonly onInternalEvent?: (
    event: BackgroundTaskInternalEvent,
  ) => Promise<BackgroundTaskAnnounceResult>;
  readonly now?: () => number;
}

interface PersistedTasksPayload {
  readonly version: 2;
  readonly tasks: BackgroundTaskRecord[];
}

export function isTerminalTaskStatus(status: BackgroundTaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'timed_out' ||
    status === 'canceled' ||
    status === 'interrupted' ||
    status === 'paused_limit'
  );
}

export function isActiveTaskStatus(status: BackgroundTaskStatus): boolean {
  return status === 'queued' || status === 'running';
}

export function formatPendingTasksNotice(
  tasks: readonly BackgroundTaskRecord[],
  nowMs = Date.now(),
): string | undefined {
  const active = tasks.filter((t) => isActiveTaskStatus(t.status) || t.pendingQuestion);
  if (active.length === 0) return undefined;
  const lines = active.map((t) => {
    const elapsed = formatDurationShort(nowMs - (t.startedAt ?? t.createdAt));
    const detail = t.latestMilestone
      ? `${t.latestMilestone.stage}: ${t.latestMilestone.doingNow}`
      : t.currentAction || t.progressNote || t.status;
    return `- ${t.taskId} [${t.status}] "${t.description}" (${elapsed}, ${t.turnsUsed} steps): ${detail}`;
  });
  return `Active background tasks for this chat:\n${lines.join('\n')}`;
}

function makeTaskId(): string {
  return `task-${crypto.randomBytes(2).toString('hex')}`;
}

function makeRunId(): string {
  return `run-${crypto.randomBytes(4).toString('hex')}`;
}

function makeEntryId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

function describeToolAction(toolName: string): string {
  switch (toolName) {
    case 'read_file':
      return 'reading files';
    case 'write_file':
    case 'edit_file':
      return 'editing files';
    case 'bash':
    case 'shell':
      return 'running commands';
    case 'web_search':
      return 'searching the web';
    case 'web_fetch':
      return 'fetching sources';
    case 'getTime':
      return 'checking the time';
    case 'grep':
    case 'search':
      return 'searching workspace';
    case 'glob':
    case 'list_files':
      return 'scanning project files';
    case 'whatsapp_read_group_transcript':
      return 'reviewing group transcripts';
    case 'spawn_agent':
      return 'coordinating a helper step';
    case 'report_progress':
      return 'reporting progress';
    case 'ask_core':
      return 'asking coordinator';
    default:
      return `using ${toolName.replaceAll('_', ' ')}`;
  }
}

function formatBriefPrompt(taskId: string, brief: BackgroundTaskBrief, fallbackPrompt: string): string {
  const parts = [`Task ID: ${taskId}`, `Goal: ${brief.goal}`];
  if (brief.requirements.trim()) {
    parts.push(`Requirements (user's words):\n${brief.requirements.trim()}`);
  } else if (fallbackPrompt.trim()) {
    parts.push(`Requirements:\n${fallbackPrompt.trim()}`);
  }
  if (brief.constraints?.trim()) {
    parts.push(`Constraints:\n${brief.constraints.trim()}`);
  }
  if (brief.acceptanceCriteria?.trim()) {
    parts.push(`Acceptance Criteria:\n${brief.acceptanceCriteria.trim()}`);
  }
  if (brief.recentContext?.trim()) {
    parts.push(`Relevant Recent Context (originating chat only):\n${brief.recentContext.trim()}`);
  }
  return parts.join('\n\n');
}

function normalizePersistedRecord(raw: Partial<BackgroundTaskRecord>): BackgroundTaskRecord | undefined {
  if (!raw || typeof raw.taskId !== 'string' || !raw.origin?.sessionId) {
    return undefined;
  }
  const goal = raw.brief?.goal ?? raw.description ?? raw.taskId;
  const requirements = raw.brief?.requirements ?? raw.prompt ?? '';
  return {
    taskId: raw.taskId,
    runId: raw.runId ?? makeRunId(),
    bgSessionId: raw.bgSessionId ?? `bg:${raw.taskId}`,
    workingDir: raw.workingDir ?? `tasks/${raw.taskId}`,
    origin: raw.origin,
    description: raw.description ?? goal,
    prompt: raw.prompt ?? requirements,
    brief: {
      goal,
      requirements,
      ...(raw.brief?.constraints ? { constraints: raw.brief.constraints } : {}),
      ...(raw.brief?.acceptanceCriteria ? { acceptanceCriteria: raw.brief.acceptanceCriteria } : {}),
      ...(raw.brief?.recentContext ? { recentContext: raw.brief.recentContext } : {}),
    },
    ...(Array.isArray(raw.attachments) && raw.attachments.length > 0
      ? { attachments: raw.attachments.filter((a) => a && typeof a.path === 'string' && a.path.startsWith('uploads/')) }
      : {}),
    modelTarget: raw.modelTarget,
    ...(raw.disableFallback ? { disableFallback: true } : {}),
    maxTurns: raw.maxTurns ?? DEFAULT_TASK_MAX_TURNS,
    timeoutMs: raw.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
    ...(typeof raw.idleTimeoutMs === 'number' ? { idleTimeoutMs: raw.idleTimeoutMs } : {}),
    ...(typeof raw.toolTimeoutMs === 'number' ? { toolTimeoutMs: raw.toolTimeoutMs } : {}),
    ...(raw.promotedFromForeground ? { promotedFromForeground: true } : {}),
    ...(Array.isArray(raw.completedNonRepeatableActions)
      ? { completedNonRepeatableActions: raw.completedNonRepeatableActions }
      : {}),
    status: raw.status ?? 'interrupted',
    createdAt: raw.createdAt ?? Date.now(),
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    deadlineAt: raw.deadlineAt ?? (raw.createdAt ?? Date.now()) + DEFAULT_TASK_TIMEOUT_MS,
    turnsUsed: raw.turnsUsed ?? 0,
    currentAction: raw.currentAction,
    progressNote: raw.progressNote,
    latestMilestone: raw.latestMilestone,
    milestones: Array.isArray(raw.milestones) ? raw.milestones : [],
    mailbox: Array.isArray(raw.mailbox) ? raw.mailbox : [],
    pendingQuestion: raw.pendingQuestion,
    progressUpdatesSent: raw.progressUpdatesSent ?? 0,
    lastProgressSentAt: raw.lastProgressSentAt,
    summary: raw.summary,
    caveats: raw.caveats,
    error: raw.error,
    createdFiles: raw.createdFiles,
    canContinue: Boolean(raw.canContinue),
    resumedCount: raw.resumedCount ?? 0,
    nonIdempotentWarning: raw.nonIdempotentWarning,
    announceStatus: raw.announceStatus ?? 'pending',
    announcedAt: raw.announcedAt,
    announceDetail: raw.announceDetail,
  };
}

const KNOWN_READ_ONLY_TOOL_NAMES = new Set<string>([
  'read_file',
  'grep',
  'search',
  'glob',
  'list_files',
  'web_search',
  'web_fetch',
  'get_task_status',
  'list_background_tasks',
  'whatsapp_read_group_transcript',
  'report_progress',
  'ask_core',
]);

export function sanitizeLoopStateForResume(
  state: LoopState,
  nowMs = Date.now(),
  interruptionNote = '(Previous tool task ended before completion. Respond directly to the user\'s next message without resuming the old task unless asked.)',
): {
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
            content: [{ type: 'text', text: interruptionNote }],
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
              content: [{ type: 'text', text: interruptionNote }],
              timestamp: nowMs,
            },
          ],
        },
      };
    }
  }
  return { state, changed: false };
}

export function extractCompletedNonRepeatableActions(
  messages: readonly Message[],
  isReadOnlyLookup?: (toolName: string) => boolean | undefined,
): string[] {
  const callById = new Map<string, ToolUseBlock>();
  const completedActions: string[] = [];

  for (const msg of messages) {
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool_use') {
          callById.set(block.id, block);
        }
      }
      continue;
    }
    if (msg.role === 'tool') {
      for (const block of msg.content) {
        if (block.type !== 'tool_result' || block.isError) continue;
        const call = callById.get(block.toolUseId);
        const toolName = call?.name || block.name || 'unknown_tool';
        const knownReadOnly = isReadOnlyLookup
          ? isReadOnlyLookup(toolName)
          : KNOWN_READ_ONLY_TOOL_NAMES.has(toolName);
        if (knownReadOnly === true || KNOWN_READ_ONLY_TOOL_NAMES.has(toolName)) {
          continue;
        }
        let argsPreview = '';
        if (call?.input && Object.keys(call.input).length > 0) {
          const compact = JSON.stringify(call.input);
          argsPreview = compact.length > 100 ? `${compact.slice(0, 97)}...` : compact;
        }
        const resultText =
          typeof block.content === 'string'
            ? block.content.trim()
            : block.content
                .map((b: ContentBlock) => (b.type === 'text' ? b.text : ''))
                .join(' ')
                .trim();
        const resultPreview =
          resultText.length > 90 ? `${resultText.slice(0, 87)}...` : resultText;
        const entry = `${toolName}(${argsPreview})${resultPreview ? ` => ${resultPreview}` : ''}`;
        if (!completedActions.includes(entry)) {
          completedActions.push(entry);
        }
      }
    }
  }
  return completedActions.slice(-20);
}

export function extractPartialResultsSummary(params: {
  readonly finalText: string;
  readonly checkpoint?: LoopState | null;
  readonly record: BackgroundTaskRecord;
  readonly recentActions: readonly string[];
}): string | undefined {
  const parts: string[] = [];
  if (params.finalText.trim()) {
    parts.push(params.finalText.trim());
  }
  if (params.record.latestMilestone) {
    const ms = params.record.latestMilestone;
    parts.push(
      `Latest milestone (${ms.stage}): Done: ${ms.done}. Next: ${ms.next}.`,
    );
  } else if (params.record.milestones.length > 0) {
    const lastMs = params.record.milestones[params.record.milestones.length - 1]!;
    parts.push(`Latest milestone (${lastMs.stage}): ${lastMs.done}.`);
  }
  if (!params.finalText.trim() && params.checkpoint) {
    for (let i = params.checkpoint.messages.length - 1; i >= 0; i--) {
      const m = params.checkpoint.messages[i]!;
      // Never leak an assistant reply from an earlier user turn into this task's summary.
      if (m.role === 'user') break;
      if (m.role !== 'assistant') continue;
      const txt = m.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text.trim())
        .filter((t) => t.length > 0 && !t.startsWith('(Previous'))
        .join(' ');
      if (txt) {
        parts.push(txt.slice(0, 600));
        break;
      }
    }
  }
  if (parts.length === 0 && params.recentActions.length > 0) {
    parts.push(`Recent steps completed: ${params.recentActions.join(', ')}.`);
  }
  const combined = parts.join('\n').trim();
  return combined.length > 0 ? combined : undefined;
}

function appendCapped<T>(list: readonly T[], item: T, cap: number): T[] {
  const next = [...list, item];
  if (next.length > cap) {
    return next.slice(next.length - cap);
  }
  return next;
}

function extractReportedFiles(text: string): string[] {
  const found = new Set<string>();
  const regex = /(?:^|[\s`"'(])((?:tasks\/[\w.-]+\/)?[\w./-]+\.(?:csv|json|md|txt|html|pdf|png|jpg|jpeg|webp|zip|ts|tsx|js|jsx|py|sql|yaml|yml))\b/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const candidate = match[1]?.replace(/^\.\//, '');
    if (candidate && !candidate.startsWith('..') && !candidate.includes('node_modules')) {
      found.add(candidate);
    }
    if (found.size >= 10) break;
  }
  return Array.from(found);
}

export class BackgroundTaskStore {
  private readonly env: ExecutionEnvironment;
  private tasks = new Map<string, BackgroundTaskRecord>();
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;

  public constructor(env: ExecutionEnvironment) {
    this.env = env;
  }

  public async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await this.env.readFile(BACKGROUND_TASKS_STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<{ version: number; tasks: Partial<BackgroundTaskRecord>[] }>;
      if (parsed && Array.isArray(parsed.tasks)) {
        for (const item of parsed.tasks) {
          const normalized = normalizePersistedRecord(item);
          if (normalized) {
            this.tasks.set(normalized.taskId, normalized);
          }
        }
      }
    } catch {
      // Missing or invalid store file starts fresh cleanly.
    }
  }

  public get(taskId: string): BackgroundTaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  public listAll(): BackgroundTaskRecord[] {
    return Array.from(this.tasks.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  public listBySession(sessionId: string): BackgroundTaskRecord[] {
    return this.listAll().filter((task) => task.origin.sessionId === sessionId);
  }

  public upsert(record: BackgroundTaskRecord): void {
    this.tasks.set(record.taskId, record);
    this.prune();
    void this.schedulePersist();
  }

  public delete(taskId: string): boolean {
    const removed = this.tasks.delete(taskId);
    if (removed) {
      void this.schedulePersist();
    }
    return removed;
  }

  public async flush(): Promise<void> {
    await this.writeChain;
  }

  private prune(): void {
    if (this.tasks.size <= MAX_PERSISTED_TASKS) return;
    const sorted = this.listAll();
    const toKeep = new Map<string, BackgroundTaskRecord>();
    for (const task of sorted) {
      if (isActiveTaskStatus(task.status) || toKeep.size < MAX_PERSISTED_TASKS) {
        toKeep.set(task.taskId, task);
      }
    }
    this.tasks = toKeep;
  }

  private schedulePersist(): Promise<void> {
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        const payload: PersistedTasksPayload = {
          version: 2,
          tasks: this.listAll(),
        };
        await atomicWriteFile(
          this.env,
          BACKGROUND_TASKS_STORE_PATH,
          JSON.stringify(payload, null, 2),
        );
      })
      .catch(() => undefined);
    return this.writeChain;
  }
}

interface ActiveWorkerHandle {
  readonly controller: AbortController;
  readonly steeringGate: SteeringGate<BackgroundTaskMailboxMessage>;
  promise: Promise<void>;
  cancelReason?: 'canceled' | 'idle_timeout' | 'paused_ceiling';
}

export class BackgroundTaskManager {
  public readonly store: BackgroundTaskStore;
  private readonly engine: AgentEngine;
  private readonly maxPerChat: number;
  private readonly maxGlobal: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultIdleTimeoutMs: number;
  private readonly defaultToolTimeoutMs: number;
  private readonly defaultMaxTurns: number;
  private readonly progressIntervalMs: number;
  private readonly workdirPrefix: string;
  private readonly resolveModelTarget?: () => Promise<string>;
  private readonly resolveFallbackModelTarget?: (primaryTarget: string) => Promise<string | undefined>;
  private readonly onInternalEvent?: BackgroundTaskManagerOptions['onInternalEvent'];
  private readonly now: () => number;
  private readonly workers = new Map<string, ActiveWorkerHandle>();
  private readonly subscribers = new Set<(event: BackgroundTaskStreamEvent) => void>();
  private restored = false;

  public constructor(options: BackgroundTaskManagerOptions) {
    this.engine = options.engine;
    this.store = new BackgroundTaskStore(options.stateEnv ?? options.engine.stateEnv);
    this.maxPerChat = Math.max(1, options.maxPerChat ?? DEFAULT_MAX_TASKS_PER_CHAT);
    this.maxGlobal = Math.max(this.maxPerChat, options.maxGlobal ?? DEFAULT_MAX_TASKS_GLOBAL);
    this.defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS);
    this.defaultIdleTimeoutMs = Math.max(
      20,
      options.defaultIdleTimeoutMs ?? DEFAULT_TASK_IDLE_TIMEOUT_MS,
    );
    this.defaultToolTimeoutMs = Math.max(
      20,
      options.defaultToolTimeoutMs ?? getDefaultToolTimeoutMs(),
    );
    this.defaultMaxTurns = Math.max(1, options.defaultMaxTurns ?? DEFAULT_TASK_MAX_TURNS);
    this.progressIntervalMs = Math.max(100, options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS);
    this.workdirPrefix = (options.workdirPrefix ?? 'tasks').replace(/^\/+|\/+$/g, '');
    this.resolveModelTarget = options.resolveModelTarget;
    this.resolveFallbackModelTarget = options.resolveFallbackModelTarget;
    this.onInternalEvent = options.onInternalEvent;
    this.now = options.now ?? (() => Date.now());
  }

  public subscribe(listener: (event: BackgroundTaskStreamEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private emit(type: BackgroundTaskStreamEvent['type'], taskId: string, task?: BackgroundTaskRecord): void {
    const ev: BackgroundTaskStreamEvent = { type, taskId, task, ts: this.now() };
    for (const listener of this.subscribers) {
      try {
        listener(ev);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private saveRecord(record: BackgroundTaskRecord, eventType: BackgroundTaskStreamEvent['type'] = 'task_updated'): void {
    this.store.upsert(record);
    this.emit(eventType, record.taskId, record);
  }

  private async createTaskEnvironment(record: BackgroundTaskRecord): Promise<ExecutionEnvironment> {
    if (record.promotedFromForeground || record.workingDir === '.') {
      return this.engine.env;
    }
    if (this.engine.env instanceof InMemoryExecutionEnvironment) {
      return new InMemoryExecutionEnvironment({
        cwd: path.posix.join(this.engine.env.cwd, record.workingDir),
      });
    }
    const taskAbs = path.resolve(this.engine.env.cwd, record.workingDir);
    await mkdir(taskAbs, { recursive: true }).catch(() => undefined);
    return new LocalExecutionEnvironment({ cwd: taskAbs });
  }

  public async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    await this.store.load();
    const ts = this.now();

    for (const task of this.store.listAll()) {
      if (isActiveTaskStatus(task.status) && !this.workers.has(task.taskId)) {
        const rawCheckpoint = await this.engine.checkpointStore.load(task.bgSessionId).catch(() => undefined);
        if (rawCheckpoint) {
          const sanitized = sanitizeLoopStateForResume(
            rawCheckpoint,
            ts,
            '(Previous background worker was interrupted by a restart. Continue from this checkpoint carefully.)',
          );
          if (sanitized.changed) {
            await this.engine.checkpointStore.save(task.bgSessionId, sanitized.state);
          }
          const warning =
            'Recovered after server restart from checkpoint. Do NOT blindly repeat non-idempotent actions (external sends, deployments, deletes). Inspect existing files/state first and report any uncertain steps in your caveats.';
          const resumedRecord: BackgroundTaskRecord = {
            ...task,
            status: 'queued',
            resumedCount: task.resumedCount + 1,
            nonIdempotentWarning: warning,
            progressNote: 'Resuming from saved checkpoint after restart.',
            mailbox: appendCapped(
              task.mailbox,
              {
                id: makeEntryId('sys'),
                direction: 'core_to_worker',
                kind: 'system',
                text: warning,
                ts,
              },
              MAX_MAILBOX_PER_TASK,
            ),
          };
          this.saveRecord(resumedRecord, 'task_updated');
          this.spawnWorker(resumedRecord, undefined, true);
        } else {
          const interrupted: BackgroundTaskRecord = {
            ...task,
            status: 'interrupted',
            finishedAt: ts,
            currentAction: undefined,
            canContinue: false,
            error: 'Server restarted while this task was running and no checkpoint was found.',
            progressNote: 'Interrupted by server restart (no checkpoint available).',
            announceStatus: 'pending',
          };
          this.saveRecord(interrupted, 'task_updated');
          if (this.onInternalEvent) {
            void this.onInternalEvent({
              kind: 'interrupted',
              task: interrupted,
              summary: interrupted.error ?? 'Interrupted by server restart.',
            })
              .then((res) => {
                this.saveRecord({
                  ...this.store.get(interrupted.taskId) ?? interrupted,
                  announceStatus: res.status,
                  announcedAt: this.now(),
                  announceDetail: res.detail,
                });
              })
              .catch(() => undefined);
          }
        }
      } else if (
        isTerminalTaskStatus(task.status) &&
        task.status !== 'canceled' &&
        (task.announceStatus === 'pending' || task.announceStatus === 'failed')
      ) {
        // Redeliver undelivered results strictly through Core/Coordinator after restart.
        if (this.onInternalEvent) {
          void this.onInternalEvent({
            kind: 'settled',
            task,
            summary: task.summary ?? task.error ?? task.progressNote ?? task.status,
            createdFilePaths: task.createdFiles ?? [],
          })
            .then((res) => {
              const latest = this.store.get(task.taskId);
              if (latest) {
                this.saveRecord({
                  ...latest,
                  announceStatus: res.status,
                  announcedAt: this.now(),
                  announceDetail: res.detail,
                });
              }
            })
            .catch(() => undefined);
        }
      }
    }
    await this.store.flush();
  }

  public getTask(taskId: string, scope?: { readonly sessionId?: string }): BackgroundTaskRecord | undefined {
    const record = this.store.get(taskId);
    if (!record) return undefined;
    if (scope?.sessionId && record.origin.sessionId !== scope.sessionId) {
      return undefined;
    }
    return record;
  }

  public listTasks(filter: {
    readonly sessionId?: string;
    readonly status?: BackgroundTaskStatus;
  } = {}): BackgroundTaskRecord[] {
    const base = filter.sessionId ? this.store.listBySession(filter.sessionId) : this.store.listAll();
    if (filter.status) {
      return base.filter((t) => t.status === filter.status);
    }
    return base;
  }

  public getActiveCount(sessionId?: string): number {
    const tasks = sessionId ? this.store.listBySession(sessionId) : this.store.listAll();
    return tasks.filter((t) => isActiveTaskStatus(t.status)).length;
  }

  public async launch(req: BackgroundTaskLaunchRequest): Promise<BackgroundTaskLaunchResult> {
    await this.restore();

    const activeForChat = this.getActiveCount(req.origin.sessionId);
    if (activeForChat >= this.maxPerChat) {
      return {
        status: 'rejected',
        error: `This chat already has ${activeForChat}/${this.maxPerChat} active background tasks. Wait for one to finish or stop one first.`,
        note: 'Do NOT claim this task started. Explain honestly to the user that the per-chat background task limit is reached.',
      };
    }

    const activeGlobal = this.getActiveCount();
    if (activeGlobal >= this.maxGlobal) {
      return {
        status: 'rejected',
        error: `Global background task capacity reached (${activeGlobal}/${this.maxGlobal}). Try again shortly.`,
        note: 'Do NOT claim this task started. Explain honestly to the user that background capacity is temporarily full.',
      };
    }

    const taskId = makeTaskId();
    const runId = makeRunId();
    const now = this.now();
    const timeoutMs = Math.max(100, req.timeoutMs ?? this.defaultTimeoutMs);
    const idleTimeoutMs = Math.max(20, req.idleTimeoutMs ?? this.defaultIdleTimeoutMs);
    const toolTimeoutMs = Math.max(20, req.toolTimeoutMs ?? this.defaultToolTimeoutMs);
    const maxTurns = Math.max(1, req.maxTurns ?? this.defaultMaxTurns);
    const workingDir = `${this.workdirPrefix}/${taskId}`;

    const brief: BackgroundTaskBrief = {
      goal: (req.brief?.goal ?? req.description).trim(),
      requirements: (req.brief?.requirements ?? req.prompt).trim(),
      ...(req.brief?.constraints?.trim() ? { constraints: req.brief.constraints.trim() } : {}),
      ...(req.brief?.acceptanceCriteria?.trim()
        ? { acceptanceCriteria: req.brief.acceptanceCriteria.trim() }
        : {}),
      ...(req.brief?.recentContext?.trim() ? { recentContext: req.brief.recentContext.trim() } : {}),
    };

    const safeAttachments =
      req.attachments && req.attachments.length > 0
        ? req.attachments.filter((a) => a.path.startsWith('uploads/') && !a.path.includes('..'))
        : undefined;

    const record: BackgroundTaskRecord = {
      taskId,
      runId,
      bgSessionId: `bg:${taskId}`,
      workingDir,
      origin: req.origin,
      description: req.description.trim() || brief.goal,
      prompt: formatBriefPrompt(taskId, brief, req.prompt),
      brief,
      ...(safeAttachments && safeAttachments.length > 0 ? { attachments: safeAttachments } : {}),
      modelTarget: req.modelTarget,
      ...(req.disableFallback ? { disableFallback: true } : {}),
      maxTurns,
      timeoutMs,
      idleTimeoutMs,
      toolTimeoutMs,
      status: 'queued',
      createdAt: now,
      deadlineAt: now + timeoutMs,
      turnsUsed: 0,
      progressNote: 'Queued to start in background.',
      milestones: [],
      mailbox: [
        {
          id: makeEntryId('msg'),
          direction: 'core_to_worker',
          kind: 'system',
          text: `Task brief accepted: ${brief.goal}`,
          ts: now,
          deliveredAt: now,
        },
      ],
      progressUpdatesSent: 0,
      canContinue: false,
      resumedCount: 0,
      announceStatus: 'pending',
    };

    this.saveRecord(record, 'task_created');
    await this.store.flush();
    this.spawnWorker(record, req.memoryManager, false);

    return {
      status: 'accepted',
      taskId,
      runId,
      description: record.description,
      workingDir,
      note: 'Task accepted and running asynchronously. Reply naturally in your own words without canned templates, and keep chatting normally while it runs.',
    };
  }

  public async launchFromForeground(
    req: BackgroundTaskPromoteRequest,
  ): Promise<BackgroundTaskLaunchResult> {
    await this.restore();

    const activeForChat = this.getActiveCount(req.origin.sessionId);
    if (activeForChat >= this.maxPerChat) {
      return {
        status: 'rejected',
        error: `This chat already has ${activeForChat}/${this.maxPerChat} active background tasks.`,
        note: 'Per-chat background task limit reached.',
      };
    }

    const activeGlobal = this.getActiveCount();
    if (activeGlobal >= this.maxGlobal) {
      return {
        status: 'rejected',
        error: `Global background task capacity reached (${activeGlobal}/${this.maxGlobal}).`,
        note: 'Global background task capacity reached.',
      };
    }

    const taskId = makeTaskId();
    const runId = makeRunId();
    const bgSessionId = `bg:${taskId}`;
    const now = this.now();
    const timeoutMs = Math.max(100, req.timeoutMs ?? this.defaultTimeoutMs);
    const idleTimeoutMs = Math.max(20, req.idleTimeoutMs ?? this.defaultIdleTimeoutMs);
    const toolTimeoutMs = Math.max(20, req.toolTimeoutMs ?? this.defaultToolTimeoutMs);
    const sanitized = sanitizeLoopStateForResume(
      {
        ...req.checkpointState,
        sessionId: bgSessionId,
      },
      now,
      '(Promoted from the foreground chat turn to finish in the background. Continue the task cleanly from here.)',
    );
    const baseTurns = sanitized.state.turnCount;
    const maxTurns = baseTurns + Math.max(5, req.maxTurns ?? this.defaultMaxTurns);
    const completedActions =
      req.completedNonRepeatableActions ??
      extractCompletedNonRepeatableActions(sanitized.state.messages);

    const actionsListText =
      completedActions.length > 0
        ? `Already completed non-repeatable actions (DO NOT redo these):\n- ${completedActions.join('\n- ')}`
        : 'Inspect existing checkpoint messages and files before acting so you do NOT redo completed non-repeatable actions.';

    const nonIdempotentWarning = [
      `Promoted from foreground chat turn (${req.promotionReason === 'steps' ? 'needed more steps' : 'needed more time'}).`,
      actionsListText,
      'Continue directly from the saved checkpoint and finish the user request.',
    ].join('\n');

    await this.engine.checkpointStore.save(bgSessionId, {
      ...sanitized.state,
      sessionId: bgSessionId,
    });

    const brief: BackgroundTaskBrief = {
      goal: req.description.trim() || 'Continue foreground request',
      requirements: req.prompt.trim() || req.description.trim(),
      constraints: actionsListText,
    };

    const safePromoAttachments =
      req.attachments && req.attachments.length > 0
        ? req.attachments.filter((a) => a.path.startsWith('uploads/') && !a.path.includes('..'))
        : undefined;

    const record: BackgroundTaskRecord = {
      taskId,
      runId,
      bgSessionId,
      workingDir: '.',
      origin: req.origin,
      description: req.description.trim() || brief.goal,
      prompt: formatBriefPrompt(taskId, brief, req.prompt),
      brief,
      ...(safePromoAttachments && safePromoAttachments.length > 0 ? { attachments: safePromoAttachments } : {}),
      modelTarget: req.modelTarget,
      ...(req.disableFallback ? { disableFallback: true } : {}),
      maxTurns,
      timeoutMs,
      idleTimeoutMs,
      toolTimeoutMs,
      promotedFromForeground: true,
      completedNonRepeatableActions: completedActions,
      nonIdempotentWarning,
      status: 'queued',
      createdAt: now,
      deadlineAt: now + timeoutMs,
      turnsUsed: baseTurns,
      progressNote:
        req.partialSummary?.trim() ||
        'Continued automatically in background from foreground checkpoint.',
      summary: req.partialSummary?.trim() || undefined,
      milestones: [],
      mailbox: [
        {
          id: makeEntryId('promo'),
          direction: 'core_to_worker',
          kind: 'system',
          text: nonIdempotentWarning,
          ts: now,
          deliveredAt: now,
        },
      ],
      progressUpdatesSent: 0,
      canContinue: true,
      resumedCount: 1,
      announceStatus: 'pending',
    };

    this.saveRecord(record, 'task_created');
    await this.store.flush();
    this.spawnWorker(
      record,
      req.memoryManager,
      true,
      `[Foreground Promotion Context]\n${nonIdempotentWarning}\nFinish the user's request cleanly from the existing checkpoint without repeating completed non-repeatable actions.`,
    );

    return {
      status: 'accepted',
      taskId,
      runId,
      description: record.description,
      workingDir: record.workingDir,
      note: 'Automatically promoted from foreground turn with checkpoint and completed-action guards.',
    };
  }

  private spawnWorker(
    record: BackgroundTaskRecord,
    memoryManager: MemoryManager | undefined,
    isResume: boolean,
    resumeNote?: string,
  ): void {
    const controller = new AbortController();
    const steeringGate = new SteeringGate<BackgroundTaskMailboxMessage>();
    const handle: ActiveWorkerHandle = {
      controller,
      steeringGate,
      promise: Promise.resolve(),
    };
    this.workers.set(record.taskId, handle);
    handle.promise = this.runWorker(record, handle, memoryManager, isResume, resumeNote).finally(() => {
      if (this.workers.get(record.taskId) === handle) {
        this.workers.delete(record.taskId);
      }
    });
  }

  public async sendToTask(
    taskId: string,
    message: string,
    options: { readonly sessionId?: string } = {},
  ): Promise<{ readonly sent: boolean; readonly delivered: 'steered' | 'queued_for_resume'; readonly reason: string }> {
    await this.restore();
    const existing = this.store.get(taskId);
    if (!existing) {
      return { sent: false, delivered: 'queued_for_resume', reason: `No background task found with ID "${taskId}".` };
    }
    if (options.sessionId && existing.origin.sessionId !== options.sessionId) {
      return { sent: false, delivered: 'queued_for_resume', reason: `Task "${taskId}" does not belong to this chat.` };
    }
    const cleanMsg = message.trim();
    if (!cleanMsg) {
      return { sent: false, delivered: 'queued_for_resume', reason: 'Message cannot be empty.' };
    }

    const ts = this.now();
    const mailItem: BackgroundTaskMailboxMessage = {
      id: makeEntryId('dir'),
      direction: 'core_to_worker',
      kind: 'directive',
      text: cleanMsg,
      ts,
    };

    const updated: BackgroundTaskRecord = {
      ...existing,
      pendingQuestion: undefined,
      mailbox: appendCapped(existing.mailbox, mailItem, MAX_MAILBOX_PER_TASK),
    };
    this.saveRecord(updated, 'task_updated');
    await this.store.flush();

    const active = this.workers.get(taskId);
    if (active && active.steeringGate.accepting) {
      const admitted = active.steeringGate.tryAdmit({
        id: mailItem.id,
        text: `[Coordinator update]: ${cleanMsg}`,
        receivedAt: ts,
        source: 'user',
        payload: mailItem,
      });
      if (admitted) {
        return {
          sent: true,
          delivered: 'steered',
          reason: `Delivered to "${taskId}" — worker will pick it up at the next safe step boundary.`,
        };
      }
    }

    return {
      sent: true,
      delivered: 'queued_for_resume',
      reason: `Saved in "${taskId}" mailbox — it will be read when the task starts or resumes.`,
    };
  }

  public async continueTask(
    taskId: string,
    note?: string,
    options: {
      readonly sessionId?: string;
      readonly extraTurns?: number;
      readonly extraTimeoutMs?: number;
    } = {},
  ): Promise<{ readonly continued: boolean; readonly reason: string; readonly task?: BackgroundTaskRecord }> {
    await this.restore();
    const existing = this.store.get(taskId);
    if (!existing) {
      return { continued: false, reason: `No background task found with ID "${taskId}".` };
    }
    if (options.sessionId && existing.origin.sessionId !== options.sessionId) {
      return { continued: false, reason: `Task "${taskId}" does not belong to this chat.` };
    }
    if (isActiveTaskStatus(existing.status)) {
      return { continued: false, reason: `Task "${taskId}" is already running.` };
    }
    const checkpoint = await this.engine.checkpointStore.load(existing.bgSessionId).catch(() => undefined);
    if (!checkpoint) {
      return { continued: false, reason: `Task "${taskId}" has no saved checkpoint to continue from.` };
    }
    const sanitized = sanitizeLoopStateForResume(
      checkpoint,
      this.now(),
      '(Task paused before completion. Continuing from checkpoint.)',
    );
    if (sanitized.changed) {
      await this.engine.checkpointStore.save(existing.bgSessionId, sanitized.state);
    }

    const activeForChat = this.getActiveCount(existing.origin.sessionId);
    if (activeForChat >= this.maxPerChat) {
      return { continued: false, reason: `Chat already has ${activeForChat}/${this.maxPerChat} active background tasks.` };
    }

    const ts = this.now();
    const extraTurns = Math.max(5, options.extraTurns ?? this.defaultMaxTurns);
    const extraTimeoutMs = Math.max(100, options.extraTimeoutMs ?? this.defaultTimeoutMs);
    const directive = note?.trim() || 'Continue from where you left off and finish the remaining requirements.';

    const updated: BackgroundTaskRecord = {
      ...existing,
      status: 'queued',
      finishedAt: undefined,
      error: undefined,
      canContinue: false,
      maxTurns: Math.max(existing.turnsUsed + extraTurns, sanitized.state.turnCount + extraTurns),
      timeoutMs: extraTimeoutMs,
      deadlineAt: ts + extraTimeoutMs,
      resumedCount: existing.resumedCount + 1,
      progressNote: 'Continuing from checkpoint.',
      announceStatus: 'pending',
      mailbox: appendCapped(
        existing.mailbox,
        {
          id: makeEntryId('cont'),
          direction: 'core_to_worker',
          kind: 'directive',
          text: directive,
          ts,
        },
        MAX_MAILBOX_PER_TASK,
      ),
    };
    this.saveRecord(updated, 'task_updated');
    await this.store.flush();
    this.spawnWorker(updated, undefined, true, directive);
    return { continued: true, reason: `Task "${taskId}" resumed.`, task: updated };
  }

  public async stopTask(
    taskId: string,
    options: { readonly sessionId?: string } = {},
  ): Promise<{ readonly stopped: boolean; readonly reason: string; readonly task?: BackgroundTaskRecord }> {
    await this.restore();
    const existing = this.store.get(taskId);
    if (!existing) {
      return { stopped: false, reason: `No background task found with ID "${taskId}".` };
    }
    if (options.sessionId && existing.origin.sessionId !== options.sessionId) {
      return { stopped: false, reason: `Task "${taskId}" does not belong to this chat.` };
    }
    if (isTerminalTaskStatus(existing.status)) {
      return {
        stopped: false,
        reason: `Task "${taskId}" is already ${existing.status}.`,
        task: existing,
      };
    }

    const handle = this.workers.get(taskId);
    if (handle) {
      handle.cancelReason = 'canceled';
      handle.steeringGate.close();
      handle.controller.abort(new Error('Background task stopped by user.'));
    }

    const updated: BackgroundTaskRecord = {
      ...existing,
      status: 'canceled',
      finishedAt: this.now(),
      currentAction: undefined,
      canContinue: true,
      progressNote: 'Canceled by user.',
      announceStatus: 'skipped',
    };
    this.saveRecord(updated, 'task_updated');
    await this.store.flush();
    return { stopped: true, reason: `Stopped background task "${taskId}".`, task: updated };
  }

  public async dismissTask(taskId: string): Promise<{ readonly dismissed: boolean; readonly reason: string }> {
    await this.restore();
    const existing = this.store.get(taskId);
    if (!existing) {
      return { dismissed: false, reason: `No background task found with ID "${taskId}".` };
    }
    if (isActiveTaskStatus(existing.status)) {
      await this.stopTask(taskId);
    }
    const deleted = this.store.delete(taskId);
    if (deleted) {
      this.emit('task_deleted', taskId);
      await this.store.flush();
      return { dismissed: true, reason: `Dismissed background task "${taskId}".` };
    }
    return { dismissed: false, reason: `Failed to dismiss background task "${taskId}".` };
  }

  public async stopAll(): Promise<void> {
    const active = Array.from(this.workers.values());
    for (const handle of active) {
      handle.cancelReason = 'canceled';
      handle.steeringGate.close();
      handle.controller.abort(new Error('Gateway shutting down.'));
    }
    await Promise.allSettled(active.map((h) => h.promise));
    await this.store.flush();
  }

  public async waitForAll(): Promise<void> {
    while (this.workers.size > 0) {
      await Promise.allSettled(Array.from(this.workers.values()).map((h) => h.promise));
    }
    await this.store.flush();
  }

  public buildPendingPromptSection(sessionId: string): PromptSection | undefined {
    const active = this.store
      .listBySession(sessionId)
      .filter((t) => isActiveTaskStatus(t.status) || t.pendingQuestion);
    if (active.length === 0) return undefined;

    const now = this.now();
    const lines = active.map((t) => {
      const elapsed = formatDurationShort(now - (t.startedAt ?? t.createdAt));
      const latest = t.latestMilestone
        ? `stage="${t.latestMilestone.stage}" done="${t.latestMilestone.done}" doing="${t.latestMilestone.doingNow}"${typeof t.latestMilestone.percent === 'number' ? ` (${t.latestMilestone.percent}%)` : ''}`
        : t.currentAction || t.progressNote || t.status;
      const q = t.pendingQuestion ? ` | WAITING FOR ANSWER: "${t.pendingQuestion}"` : '';
      return `- ${t.taskId} [${t.status}] "${t.description}" (${elapsed}, ${t.turnsUsed} steps): ${latest}${q}`;
    });

    return {
      id: 'active_background_tasks',
      title: 'Active Background Tasks for This Chat',
      cacheable: false,
      order: 65,
      content: [
        'These background tasks belong strictly to this chat:',
        ...lines,
        'Use `get_task_status` for full milestone details, `send_to_task` to pass updates/answers, or `stop_background_task` to cancel one.',
      ].join('\n'),
    };
  }

  private buildWorkerTools(
    taskId: string,
    getCurrent: () => BackgroundTaskRecord,
    updateCurrent: (next: BackgroundTaskRecord) => void,
    maybeNotifyMilestone: (milestone: BackgroundTaskMilestone) => void,
    notifyQuestion: (question: string) => void,
  ): AgentTool[] {
    const reportProgressTool: AgentTool<{
      stage: string;
      done: string;
      doing_now: string;
      next: string;
      percent?: number;
    }> = {
      name: 'report_progress',
      isReadOnly: false,
      isConcurrencySafe: () => true,
      description:
        'Report a real milestone to the Coordinator after completing a meaningful stage. Do NOT spam filler updates.',
      inputSchema: {
        type: 'object',
        properties: {
          stage: { type: 'string', description: 'Short name for the current stage.' },
          done: { type: 'string', description: 'What has been concretely completed so far.' },
          doing_now: { type: 'string', description: 'What you are actively doing right now.' },
          next: { type: 'string', description: 'What comes next.' },
          percent: { type: 'number', minimum: 0, maximum: 100, description: 'Optional completion percentage (0-100).' },
        },
        required: ['stage', 'done', 'doing_now', 'next'],
        additionalProperties: false,
      },
      async execute(input): Promise<ToolExecutionResult> {
        const cur = getCurrent();
        const ts = Date.now();
        const milestone: BackgroundTaskMilestone = {
          id: makeEntryId('ms'),
          stage: String(input.stage).trim(),
          done: String(input.done).trim(),
          doingNow: String(input.doing_now).trim(),
          next: String(input.next).trim(),
          ...(typeof input.percent === 'number' && Number.isFinite(input.percent)
            ? { percent: Math.max(0, Math.min(100, Math.round(input.percent))) }
            : {}),
          ts,
        };
        const mailText = `[${milestone.stage}] Done: ${milestone.done} | Doing: ${milestone.doingNow} | Next: ${milestone.next}${typeof milestone.percent === 'number' ? ` (${milestone.percent}%)` : ''}`;
        const nextRecord: BackgroundTaskRecord = {
          ...cur,
          currentAction: milestone.doingNow,
          progressNote: `${milestone.stage}: ${milestone.doingNow}`,
          latestMilestone: milestone,
          milestones: appendCapped(cur.milestones, milestone, MAX_MILESTONES_PER_TASK),
          mailbox: appendCapped(
            cur.mailbox,
            {
              id: makeEntryId('prog'),
              direction: 'worker_to_core',
              kind: 'progress',
              text: mailText,
              ts,
              deliveredAt: ts,
              data: { milestoneId: milestone.id, stage: milestone.stage, percent: milestone.percent },
            },
            MAX_MAILBOX_PER_TASK,
          ),
        };
        updateCurrent(nextRecord);
        maybeNotifyMilestone(milestone);
        return { content: `Progress recorded for ${taskId}: ${milestone.stage}.`, data: milestone };
      },
    };

    const askCoreTool: AgentTool<{ question: string }> = {
      name: 'ask_core',
      isReadOnly: false,
      isConcurrencySafe: () => true,
      description:
        'Send a question to the Coordinator ONLY when genuinely blocked on a decision or missing info you cannot safely infer.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Clear, concise question the Coordinator should ask the user.' },
        },
        required: ['question'],
        additionalProperties: false,
      },
      async execute(input): Promise<ToolExecutionResult> {
        const question = String(input.question ?? '').trim();
        if (!question) {
          return { content: 'Question cannot be empty.', isError: true };
        }
        const cur = getCurrent();
        const ts = Date.now();
        const nextRecord: BackgroundTaskRecord = {
          ...cur,
          pendingQuestion: question,
          progressNote: `Waiting for coordinator answer: ${question}`,
          mailbox: appendCapped(
            cur.mailbox,
            {
              id: makeEntryId('ask'),
              direction: 'worker_to_core',
              kind: 'question',
              text: question,
              ts,
              deliveredAt: ts,
            },
            MAX_MAILBOX_PER_TASK,
          ),
        };
        updateCurrent(nextRecord);
        notifyQuestion(question);
        return {
          content:
            'Question sent to the Coordinator. Keep working on any unblocked parts; any answer will arrive in your next step via steering.',
          data: { question },
        };
      },
    };

    return [reportProgressTool, askCoreTool];
  }

  private async runWorker(
    initial: BackgroundTaskRecord,
    handle: ActiveWorkerHandle,
    memoryManager: MemoryManager | undefined,
    isResume: boolean,
    resumeNote?: string,
  ): Promise<void> {
    const startedAt = this.now();
    const timeoutMs = initial.timeoutMs;
    const idleTimeoutMs = initial.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
    const toolTimeoutMs = initial.toolTimeoutMs ?? this.defaultToolTimeoutMs;
    let current: BackgroundTaskRecord = {
      ...initial,
      idleTimeoutMs,
      toolTimeoutMs,
      status: 'running',
      startedAt: initial.startedAt ?? startedAt,
      deadlineAt: startedAt + timeoutMs,
      progressNote: isResume ? 'Resumed in background.' : 'Starting work in background.',
    };
    this.saveRecord(current, 'task_updated');

    const updateCurrent = (next: BackgroundTaskRecord): void => {
      current = next;
      this.saveRecord(current, 'task_updated');
    };

    let rejectAbortWait: ((err: Error) => void) | undefined;
    const idleErr = new Error(
      `Background task stopped because the model stopped responding (idle timeout after ${formatDurationShort(idleTimeoutMs)}).`,
    );
    const ceilingErr = new Error(
      `Background task paused at total ceiling (${formatDurationShort(timeoutMs)}). Partial progress saved and ready to continue.`,
    );
    const abortWaitPromise = new Promise<never>((_resolve, reject) => {
      rejectAbortWait = reject;
    });
    abortWaitPromise.catch(() => undefined);

    const ceilingTimer = setTimeout(() => {
      if (!handle.cancelReason) {
        handle.cancelReason = 'paused_ceiling';
        handle.controller.abort(ceilingErr);
        rejectAbortWait?.(ceilingErr);
      }
    }, timeoutMs);
    ceilingTimer.unref?.();

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let inToolBatch = false;

    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const armIdleTimer = (): void => {
      clearIdleTimer();
      if (handle.cancelReason || inToolBatch) return;
      idleTimer = setTimeout(() => {
        if (!handle.cancelReason && !inToolBatch) {
          handle.cancelReason = 'idle_timeout';
          handle.controller.abort(idleErr);
          rejectAbortWait?.(idleErr);
        }
      }, idleTimeoutMs);
    };

    armIdleTimer();

    const recentActions: string[] = [];
    let lastProgressSentAt = startedAt;
    let progressInFlight = false;

    const deliverInternal = async (event: BackgroundTaskInternalEvent): Promise<BackgroundTaskAnnounceResult> => {
      if (this.onInternalEvent) {
        return this.onInternalEvent(event);
      }
      return {
        status: 'skipped',
        detail: 'No Core coordinator event handler configured; background workers never send directly to chat.',
      };
    };

    const maybeNotifyMilestone = (milestone: BackgroundTaskMilestone): void => {
      if (progressInFlight || handle.cancelReason) return;
      const elapsedSinceLast = this.now() - lastProgressSentAt;
      if (elapsedSinceLast < this.progressIntervalMs) return;
      progressInFlight = true;
      lastProgressSentAt = this.now();
      const snapshot = current;
      void deliverInternal({
        kind: 'milestone',
        task: snapshot,
        milestone,
        summary: `${milestone.stage}: ${milestone.done} (now: ${milestone.doingNow})`,
      })
        .then((res) => {
          if (res.status !== 'skipped' && res.status !== 'failed' && this.store.get(current.taskId)?.status === 'running') {
            updateCurrent({
              ...current,
              progressUpdatesSent: current.progressUpdatesSent + 1,
              lastProgressSentAt: this.now(),
            });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          progressInFlight = false;
        });
    };

    const notifyQuestion = (question: string): void => {
      if (handle.cancelReason) return;
      const snapshot = current;
      void deliverInternal({
        kind: 'question',
        task: snapshot,
        question,
        summary: question,
      }).catch(() => undefined);
    };

    const runBody = async (): Promise<void> => {
      const modelTarget =
        initial.modelTarget ??
        (this.resolveModelTarget ? await this.resolveModelTarget() : undefined);
      const noFallback = Boolean(initial.disableFallback);
      const fallbackModelTarget =
        !noFallback && modelTarget && this.resolveFallbackModelTarget
          ? await this.resolveFallbackModelTarget(modelTarget).catch(() => undefined)
          : undefined;
      const maxTransientRetries = noFallback ? 0 : 1;

      // Flush any undelivered core_to_worker directives that arrived before worker started.
      const pendingDirectives = current.mailbox.filter(
        (m) => m.direction === 'core_to_worker' && m.kind === 'directive' && !m.deliveredAt,
      );
      if (pendingDirectives.length > 0) {
        const ts = this.now();
        updateCurrent({
          ...current,
          mailbox: current.mailbox.map((m) =>
            pendingDirectives.some((p) => p.id === m.id) ? { ...m, deliveredAt: ts } : m,
          ),
        });
      }

      const taskEnv = await this.createTaskEnvironment(initial);
      const workerTools = this.buildWorkerTools(
        initial.taskId,
        () => current,
        updateCurrent,
        maybeNotifyMilestone,
        notifyQuestion,
      );
      const workerSection = buildBackgroundWorkerPromptSection({
        taskId: initial.taskId,
        goal: initial.brief.goal,
        workingDir: initial.workingDir,
      });

      const resumePromptText = [
        current.nonIdempotentWarning ? `[Restart safety notice]: ${current.nonIdempotentWarning}` : '',
        resumeNote ? `[Coordinator note]: ${resumeNote}` : '',
        ...pendingDirectives.map((d) => `[Coordinator update]: ${d.text}`),
      ]
        .filter(Boolean)
        .join('\n\n') || 'Continue executing the task carefully from your checkpoint.';

      let initialMessages: Message[] | undefined;
      if (!isResume && initial.attachments && initial.attachments.length > 0) {
        let visionEnabled = true;
        if (modelTarget && this.engine.catalog) {
          const slash = modelTarget.indexOf('/');
          const providerId = slash === -1 ? '' : modelTarget.slice(0, slash);
          const modelId = slash === -1 ? modelTarget : modelTarget.slice(slash + 1);
          if (providerId) {
            const info = await this.engine.catalog
              .resolveModel(providerId as never, modelId)
              .catch(() => undefined);
            if (info) {
              visionEnabled = info.capabilities.vision !== false;
            }
          }
        }
        const workerContentBlocks: ContentBlock[] = [];
        try {
          const attBlocks = await buildAttachmentContext({
            attachments: initial.attachments,
            env: this.engine.env,
            stateEnv: this.engine.stateEnv,
            activeModelTarget: modelTarget,
            visionEnabled,
          });
          if (attBlocks.length > 0) {
            workerContentBlocks.push(
              {
                type: 'text',
                text: wrapInSystemReminder(
                  `Staged handoff attachments from the originating chat (located under workspace root "${this.engine.env.cwd}"):\n` +
                    initial.attachments
                      .map((a) => `- ${a.path} (${a.originalName || a.filename}, ${a.category})`)
                      .join('\n'),
                ),
              },
              ...attBlocks,
            );
          }
        } catch (attErr) {
          const msg = attErr instanceof Error ? attErr.message : String(attErr);
          workerContentBlocks.push({
            type: 'text',
            text: wrapInSystemReminder(
              `Note: Could not reload handed-off attachment(s) from uploads/: ${msg.slice(0, 200)}`,
            ),
          });
        }
        workerContentBlocks.push({ type: 'text', text: initial.prompt });
        initialMessages = [
          {
            role: 'user',
            content: workerContentBlocks,
            timestamp: startedAt,
          },
        ];
      }

      const workerLocation = initial.origin.isGroup
        ? undefined
        : await this.engine.locationStore
            ?.resolveForUser({
              userKey: `${initial.origin.channelId}:${initial.origin.canonicalChatId || initial.origin.chatId}`,
            })
            .catch(() => undefined);
      const workerPromptLocation = workerLocation?.hasExactLocation
        ? {
            city: workerLocation.city,
            region: workerLocation.region,
            country: workerLocation.country,
            countryCode: workerLocation.countryCode,
            currency: workerLocation.currency,
            timezone: workerLocation.timezone,
          }
        : undefined;
      const workerTimezone = initial.origin.isGroup ? undefined : workerLocation?.timezone;

      const generator = isResume
        ? this.engine.resume(initial.bgSessionId, resumePromptText, {
            model: modelTarget,
            fallbackModel: fallbackModelTarget,
            maxTransientRetries,
            maxTurns: initial.maxTurns,
            toolTimeoutMs,
            signal: handle.controller.signal,
            env: taskEnv,
            memoryManager,
            additionalTools: workerTools,
            excludedToolNames: WORKER_EXCLUDED_TOOL_NAMES,
            steeringGate: handle.steeringGate,
            additionalSystemSections: [workerSection],
            userTimezone: workerTimezone,
            userLocation: workerPromptLocation,
          })
        : this.engine.run({
            sessionId: initial.bgSessionId,
            input: initial.prompt,
            ...(initialMessages ? { initialMessages } : {}),
            model: modelTarget,
            fallbackModel: fallbackModelTarget,
            maxTransientRetries,
            maxTurns: initial.maxTurns,
            toolTimeoutMs,
            signal: handle.controller.signal,
            env: taskEnv,
            memoryManager,
            additionalTools: workerTools,
            excludedToolNames: WORKER_EXCLUDED_TOOL_NAMES,
            steeringGate: handle.steeringGate,
            additionalSystemSections: [workerSection],
            userTimezone: workerTimezone,
            userLocation: workerPromptLocation,
            metadata: {
              backgroundTask: true,
              taskId: initial.taskId,
              runId: initial.runId,
              originSessionId: initial.origin.sessionId,
              channelId: initial.origin.channelId,
              chatId: initial.origin.chatId,
              isGroup: initial.origin.isGroup,
              workingDir: initial.workingDir,
            },
          });

      let finalText = '';
      let terminalReason: string | undefined;
      let terminalError: string | undefined;
      let terminalState: LoopState | undefined;

      while (true) {
        const next = await Promise.race([generator.next(), abortWaitPromise]);
        if (next.done) {
          finalText = next.value.finalText;
          terminalReason = next.value.reason;
          terminalError = next.value.error;
          terminalState = next.value.state;
          clearIdleTimer();
          break;
        }
        const ev: LoopEvent = next.value;
        if (ev.type === 'turn_start') {
          inToolBatch = false;
          armIdleTimer();
          // Mark any directives drained by SteeringGate as delivered in persisted mailbox.
          const consumed = new Set(handle.steeringGate.getConsumedIds());
          const updatedMailbox = current.mailbox.map((m) =>
            consumed.has(m.id) && !m.deliveredAt ? { ...m, deliveredAt: this.now() } : m,
          );
          updateCurrent({
            ...current,
            turnsUsed: ev.turnCount,
            mailbox: updatedMailbox,
            progressNote: current.latestMilestone
              ? `${current.latestMilestone.stage} (step ${ev.turnCount})`
              : `Step ${ev.turnCount} in progress`,
          });
        } else if (ev.type === 'tool_batch_start') {
          // orchestrator.ts enforces per-tool inactivity timeout via toolTimeoutMs.
          inToolBatch = true;
          clearIdleTimer();
        } else if (ev.type === 'tool_progress') {
          updateCurrent({
            ...current,
            currentAction: ev.message,
            progressNote: `Step ${ev.turnCount}: ${ev.message}`,
          });
        } else if (
          ev.type === 'model_chunk' ||
          ev.type === 'compaction' ||
          ev.type === 'recovery' ||
          ev.type === 'subagent_start' ||
          ev.type === 'subagent_event' ||
          ev.type === 'subagent_complete' ||
          ev.type === 'checkpoint_saved'
        ) {
          armIdleTimer();
        } else if (ev.type === 'tool_result') {
          armIdleTimer();
          const action = describeToolAction(ev.call.name);
          if (recentActions[recentActions.length - 1] !== action) {
            recentActions.push(action);
            if (recentActions.length > 6) recentActions.shift();
          }
          updateCurrent({
            ...current,
            currentAction: action,
            progressNote: current.latestMilestone
              ? `${current.latestMilestone.stage}: ${action}`
              : `Step ${current.turnsUsed}: ${action}`,
          });
        }
      }

      if (handle.cancelReason === 'canceled') {
        return;
      }

      const finishedAt = this.now();
      const idleTimedOut = handle.cancelReason === 'idle_timeout';
      const hitCeiling = handle.cancelReason === 'paused_ceiling';
      const hitMaxTurns = !idleTimedOut && (hitCeiling || terminalReason === 'max_turns');
      const failed = !idleTimedOut && !hitMaxTurns && (terminalReason === 'error' || terminalReason === 'budget_exceeded');
      const finalStatus: BackgroundTaskStatus = idleTimedOut
        ? 'timed_out'
        : hitMaxTurns
          ? 'paused_limit'
          : failed
            ? 'failed'
            : 'completed';

      let checkpointForSummary =
        terminalState ?? (await this.engine.checkpointStore.load(initial.bgSessionId).catch(() => null));
      if ((hitMaxTurns || idleTimedOut) && checkpointForSummary) {
        const sanitized = sanitizeLoopStateForResume(
          checkpointForSummary,
          finishedAt,
          '(Task paused before completion. Ready to continue on request.)',
        );
        if (sanitized.changed) {
          checkpointForSummary = sanitized.state;
          await this.engine.checkpointStore.save(initial.bgSessionId, sanitized.state);
        }
      }

      const reportedFiles = extractReportedFiles(finalText);
      const resultSummary = extractPartialResultsSummary({
        finalText,
        checkpoint: checkpointForSummary,
        record: current,
        recentActions,
      });
      const caveats =
        current.nonIdempotentWarning ||
        (hitCeiling
          ? `Paused cleanly at total time ceiling (${formatDurationShort(timeoutMs)}). Partial progress saved; ask me to continue anytime.`
          : hitMaxTurns
            ? `Paused cleanly after reaching step budget (${initial.maxTurns} steps). Partial progress saved; ask me to continue anytime.`
            : undefined);

      updateCurrent({
        ...current,
        status: finalStatus,
        finishedAt,
        currentAction: undefined,
        pendingQuestion: undefined,
        canContinue: idleTimedOut || hitMaxTurns || failed,
        progressNote:
          finalStatus === 'completed'
            ? 'Finished.'
            : finalStatus === 'paused_limit'
              ? hitCeiling
                ? `Paused at ceiling (${formatDurationShort(timeoutMs)}). Partial progress saved; ready to continue.`
                : `Paused at step budget (${initial.maxTurns}). Partial progress saved; ready to continue.`
              : finalStatus === 'timed_out'
                ? `Stopped after model idle timeout (${formatDurationShort(idleTimeoutMs)}).`
                : terminalError || 'Failed before finishing.',
        summary: resultSummary,
        caveats,
        error:
          finalStatus === 'timed_out'
            ? idleErr.message
            : failed
              ? terminalError || 'Task encountered an error.'
              : undefined,
        createdFiles: reportedFiles.length > 0 ? reportedFiles : undefined,
        mailbox: appendCapped(
          current.mailbox,
          {
            id: makeEntryId('res'),
            direction: 'worker_to_core',
            kind: 'result',
            text: resultSummary ?? current.error ?? current.progressNote ?? finalStatus,
            ts: finishedAt,
            deliveredAt: finishedAt,
            data: { status: finalStatus, files: reportedFiles },
          },
          MAX_MAILBOX_PER_TASK,
        ),
      });

      const announce = await deliverInternal({
        kind: 'settled',
        task: current,
        summary: resultSummary ?? current.error ?? current.progressNote ?? finalStatus,
        createdFilePaths: reportedFiles,
      }).catch((err) => ({
        status: 'failed' as const,
        detail: err instanceof Error ? err.message : String(err),
      }));

      updateCurrent({
        ...current,
        announceStatus: announce.status,
        announcedAt: this.now(),
        announceDetail: announce.detail,
      });
    };

    try {
      await Promise.race([runBody(), abortWaitPromise]);
    } catch (err) {
      if (handle.cancelReason === 'canceled') {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isIdleTimeout = handle.cancelReason === 'idle_timeout' || err === idleErr;
      const isCeilingPause = handle.cancelReason === 'paused_ceiling' || err === ceilingErr;
      const loadedCheckpoint = await this.engine.checkpointStore.load(initial.bgSessionId).catch(() => null);
      if ((isIdleTimeout || isCeilingPause) && loadedCheckpoint) {
        const sanitized = sanitizeLoopStateForResume(
          loadedCheckpoint,
          this.now(),
          '(Task paused before completion. Ready to continue on request.)',
        );
        if (sanitized.changed) {
          await this.engine.checkpointStore.save(initial.bgSessionId, sanitized.state);
        }
      }
      const partialSummary = extractPartialResultsSummary({
        finalText: '',
        checkpoint: loadedCheckpoint,
        record: current,
        recentActions,
      });
      const nextStatus: BackgroundTaskStatus = isCeilingPause
        ? 'paused_limit'
        : isIdleTimeout
          ? 'timed_out'
          : 'failed';
      const note = isCeilingPause
        ? `Paused at ceiling (${formatDurationShort(timeoutMs)}). Partial progress saved; ready to continue.`
        : isIdleTimeout
          ? `Stopped because the model stopped responding (idle timeout after ${formatDurationShort(idleTimeoutMs)}).`
          : message;

      updateCurrent({
        ...current,
        status: nextStatus,
        finishedAt: this.now(),
        currentAction: undefined,
        canContinue: true,
        summary: partialSummary ?? current.summary,
        progressNote: note,
        error: isCeilingPause ? undefined : message,
        caveats: isCeilingPause
          ? `Paused cleanly at ceiling (${formatDurationShort(timeoutMs)}). Partial progress saved; ask me to continue anytime.`
          : current.caveats,
        mailbox: appendCapped(
          current.mailbox,
          {
            id: makeEntryId('err'),
            direction: 'worker_to_core',
            kind: 'result',
            text: partialSummary ?? note,
            ts: this.now(),
          },
          MAX_MAILBOX_PER_TASK,
        ),
      });

      const announce = await deliverInternal({
        kind: 'settled',
        task: current,
        summary: partialSummary ?? note,
        createdFilePaths: [],
      }).catch((announceErr) => ({
        status: 'failed' as const,
        detail: announceErr instanceof Error ? announceErr.message : String(announceErr),
      }));

      updateCurrent({
        ...current,
        announceStatus: announce.status,
        announcedAt: this.now(),
        announceDetail: announce.detail,
      });
    } finally {
      clearTimeout(ceilingTimer);
      clearIdleTimer();
      handle.steeringGate.close();
      await this.store.flush();
    }
  }
}
