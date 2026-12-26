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
import type { AgentEngine } from '../loop/engine.js';
import type { LoopEvent } from '../loop/queryLoop.js';
import type { MemoryManager } from '../memory/index.js';
import type { PromptSection } from '../prompts/defaults.js';
import { LocalExecutionEnvironment } from '../tools/environments/local.js';
import { InMemoryExecutionEnvironment } from '../tools/environments/memory.js';
import type { AgentTool, ExecutionEnvironment, ToolExecutionResult } from '../types/tools.js';
import { atomicWriteFile } from './atomicWrite.js';
import { buildBackgroundWorkerPromptSection } from './coordinatorPrompts.js';
import { SteeringGate } from './lanes.js';
import type { ChannelId } from './types.js';

export const BACKGROUND_TASKS_STORE_PATH = 'gateway/background-tasks.json';
export const DEFAULT_MAX_TASKS_PER_CHAT = 3;
export const DEFAULT_MAX_TASKS_GLOBAL = 6;
export const DEFAULT_TASK_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours (configurable, multi-hour supported)
export const DEFAULT_TASK_MAX_TURNS = 60;
export const DEFAULT_PROGRESS_INTERVAL_MS = 120_000; // Max 1 proactive update per 2 minutes
export const MAX_PERSISTED_TASKS = 200;
export const MAX_MILESTONES_PER_TASK = 50;
export const MAX_MAILBOX_PER_TASK = 100;

export const WORKER_EXCLUDED_TOOL_NAMES: readonly string[] = [
  'send_file',
  'start_background_task',
  'send_to_task',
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
  readonly modelTarget?: string;
  readonly maxTurns: number;
  readonly timeoutMs: number;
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
  readonly modelTarget?: string;
  readonly timeoutMs?: number;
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
  readonly defaultMaxTurns?: number;
  readonly progressIntervalMs?: number;
  readonly workdirPrefix?: string;
  readonly resolveModelTarget?: () => Promise<string>;
  readonly resolveFallbackModelTarget?: (primaryTarget: string) => Promise<string | undefined>;
  readonly onProgressUpdate?: (event: BackgroundTaskProgressEvent) => Promise<boolean>;
  readonly onTaskSettled?: (
    task: BackgroundTaskRecord,
    createdFilePaths: readonly string[],
  ) => Promise<BackgroundTaskAnnounceResult>;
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

export function formatDurationShort(ms: number): string {
  const safe = Math.max(0, Math.round(ms / 1000));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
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
    modelTarget: raw.modelTarget,
    maxTurns: raw.maxTurns ?? DEFAULT_TASK_MAX_TURNS,
    timeoutMs: raw.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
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
  cancelReason?: 'canceled' | 'timed_out';
}

export class BackgroundTaskManager {
  public readonly store: BackgroundTaskStore;
  private readonly engine: AgentEngine;
  private readonly maxPerChat: number;
  private readonly maxGlobal: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxTurns: number;
  private readonly progressIntervalMs: number;
  private readonly workdirPrefix: string;
  private readonly resolveModelTarget?: () => Promise<string>;
  private readonly resolveFallbackModelTarget?: (primaryTarget: string) => Promise<string | undefined>;
  private readonly onProgressUpdate?: BackgroundTaskManagerOptions['onProgressUpdate'];
  private readonly onTaskSettled?: BackgroundTaskManagerOptions['onTaskSettled'];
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
    this.defaultMaxTurns = Math.max(1, options.defaultMaxTurns ?? DEFAULT_TASK_MAX_TURNS);
    this.progressIntervalMs = Math.max(100, options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS);
    this.workdirPrefix = (options.workdirPrefix ?? 'tasks').replace(/^\/+|\/+$/g, '');
    this.resolveModelTarget = options.resolveModelTarget;
    this.resolveFallbackModelTarget = options.resolveFallbackModelTarget;
    this.onProgressUpdate = options.onProgressUpdate;
    this.onTaskSettled = options.onTaskSettled;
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

  private async createTaskEnvironment(workingDir: string): Promise<ExecutionEnvironment> {
    if (this.engine.env instanceof InMemoryExecutionEnvironment) {
      return new InMemoryExecutionEnvironment({
        cwd: path.posix.join(this.engine.env.cwd, workingDir),
      });
    }
    const taskAbs = path.resolve(this.engine.env.cwd, workingDir);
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
        const checkpoint = await this.engine.checkpointStore.load(task.bgSessionId).catch(() => undefined);
        if (checkpoint) {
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
        // Redeliver undelivered results after reconnect/restart.
        const deliverFn = this.onInternalEvent
          ? () =>
              this.onInternalEvent!({
                kind: 'settled',
                task,
                summary: task.summary ?? task.error ?? task.progressNote ?? task.status,
                createdFilePaths: task.createdFiles ?? [],
              })
          : this.onTaskSettled
            ? () => this.onTaskSettled!(task, task.createdFiles ?? [])
            : undefined;
        if (deliverFn) {
          void deliverFn()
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

    const record: BackgroundTaskRecord = {
      taskId,
      runId,
      bgSessionId: `bg:${taskId}`,
      workingDir,
      origin: req.origin,
      description: req.description.trim() || brief.goal,
      prompt: formatBriefPrompt(taskId, brief, req.prompt),
      brief,
      modelTarget: req.modelTarget,
      maxTurns,
      timeoutMs,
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
      maxTurns: Math.max(existing.turnsUsed + extraTurns, checkpoint.turnCount + extraTurns),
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
    let current: BackgroundTaskRecord = {
      ...initial,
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

    let rejectTimeout: ((err: Error) => void) | undefined;
    const timeoutErr = new Error(`Background task timed out after ${formatDurationShort(timeoutMs)}.`);
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    timeoutPromise.catch(() => undefined);

    const timer = setTimeout(() => {
      if (!handle.cancelReason) {
        handle.cancelReason = 'timed_out';
        handle.controller.abort(timeoutErr);
        rejectTimeout?.(timeoutErr);
      }
    }, timeoutMs);
    timer.unref?.();

    const recentActions: string[] = [];
    let lastProgressSentAt = startedAt;
    let progressInFlight = false;

    const deliverInternal = async (event: BackgroundTaskInternalEvent): Promise<BackgroundTaskAnnounceResult> => {
      if (this.onInternalEvent) {
        return this.onInternalEvent(event);
      }
      if (event.kind === 'settled' && this.onTaskSettled) {
        return this.onTaskSettled(event.task, event.createdFilePaths ?? []);
      }
      if (event.kind === 'milestone' && this.onProgressUpdate) {
        const sent = await this.onProgressUpdate({
          task: event.task,
          recentActions: [...recentActions],
          milestone: event.milestone,
        });
        return { status: sent ? 'direct' : 'skipped' };
      }
      return { status: 'skipped' };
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
      const fallbackModelTarget =
        modelTarget && this.resolveFallbackModelTarget
          ? await this.resolveFallbackModelTarget(modelTarget).catch(() => undefined)
          : undefined;
      const maxTransientRetries = fallbackModelTarget ? 1 : undefined;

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

      const taskEnv = await this.createTaskEnvironment(initial.workingDir);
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

      const generator = isResume
        ? this.engine.resume(initial.bgSessionId, resumePromptText, {
            model: modelTarget,
            fallbackModel: fallbackModelTarget,
            maxTransientRetries,
            maxTurns: initial.maxTurns,
            signal: handle.controller.signal,
            env: taskEnv,
            memoryManager,
            additionalTools: workerTools,
            excludedToolNames: WORKER_EXCLUDED_TOOL_NAMES,
            steeringGate: handle.steeringGate,
            additionalSystemSections: [workerSection],
          })
        : this.engine.run({
            sessionId: initial.bgSessionId,
            input: initial.prompt,
            model: modelTarget,
            fallbackModel: fallbackModelTarget,
            maxTransientRetries,
            maxTurns: initial.maxTurns,
            signal: handle.controller.signal,
            env: taskEnv,
            memoryManager,
            additionalTools: workerTools,
            excludedToolNames: WORKER_EXCLUDED_TOOL_NAMES,
            steeringGate: handle.steeringGate,
            additionalSystemSections: [workerSection],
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

      while (true) {
        const next = await Promise.race([generator.next(), timeoutPromise]);
        if (next.done) {
          finalText = next.value.finalText;
          terminalReason = next.value.reason;
          terminalError = next.value.error;
          break;
        }
        const ev: LoopEvent = next.value;
        if (ev.type === 'turn_start') {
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
        } else if (ev.type === 'tool_result') {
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
      const timedOut = handle.cancelReason === 'timed_out';
      const hitMaxTurns = !timedOut && terminalReason === 'max_turns';
      const failed = !timedOut && (terminalReason === 'error' || terminalReason === 'budget_exceeded');
      const finalStatus: BackgroundTaskStatus = timedOut
        ? 'timed_out'
        : hitMaxTurns
          ? 'paused_limit'
          : failed
            ? 'failed'
            : 'completed';

      const reportedFiles = extractReportedFiles(finalText);
      const resultSummary = finalText.trim() || undefined;
      const caveats =
        current.nonIdempotentWarning ||
        (hitMaxTurns ? `Reached step limit (${initial.maxTurns} steps). Partial progress saved; you can continue.` : undefined);

      updateCurrent({
        ...current,
        status: finalStatus,
        finishedAt,
        currentAction: undefined,
        pendingQuestion: undefined,
        canContinue: timedOut || hitMaxTurns || failed,
        progressNote:
          finalStatus === 'completed'
            ? 'Finished.'
            : finalStatus === 'paused_limit'
              ? `Reached step limit (${initial.maxTurns}). Ready to continue.`
              : finalStatus === 'timed_out'
                ? `Timed out after ${formatDurationShort(timeoutMs)}.`
                : terminalError || 'Failed before finishing.',
        summary: resultSummary,
        caveats,
        error:
          finalStatus === 'timed_out'
            ? `Timed out after ${formatDurationShort(timeoutMs)}.`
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
      await Promise.race([runBody(), timeoutPromise]);
    } catch (err) {
      if (handle.cancelReason === 'canceled') {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = handle.cancelReason === 'timed_out' || err === timeoutErr;
      updateCurrent({
        ...current,
        status: isTimeout ? 'timed_out' : 'failed',
        finishedAt: this.now(),
        currentAction: undefined,
        canContinue: true,
        progressNote: isTimeout ? `Timed out after ${formatDurationShort(timeoutMs)}.` : message,
        error: message,
        mailbox: appendCapped(
          current.mailbox,
          {
            id: makeEntryId('err'),
            direction: 'worker_to_core',
            kind: 'result',
            text: message,
            ts: this.now(),
          },
          MAX_MAILBOX_PER_TASK,
        ),
      });

      const announce = await deliverInternal({
        kind: 'settled',
        task: current,
        summary: message,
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
      clearTimeout(timer);
      handle.steeringGate.close();
      await this.store.flush();
    }
  }
}

export function createBackgroundTaskTools(params: {
  readonly manager: BackgroundTaskManager;
  readonly origin: BackgroundTaskOrigin;
  readonly memoryManager?: MemoryManager;
}): AgentTool[] {
  const startTool: AgentTool<{
    goal: string;
    requirements: string;
    constraints?: string;
    acceptance_criteria?: string;
    recent_context?: string;
    max_turns?: number;
    timeout_minutes?: number;
  }> = {
    name: 'start_background_task',
    description:
      'Hand off a large, multi-step, or time-consuming request (>30s, building, deep research) to a Background Worker Agent. Returns immediately with `{ status: "accepted", taskId, runId }` or `{ status: "rejected" }`. NEVER claim a task started unless this returned accepted. Reply naturally in your own words once accepted.',
    isReadOnly: false,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'Concise 3-12 word summary of the task outcome.',
        },
        requirements: {
          type: 'string',
          description: 'Full requirements faithfully preserving the user\'s own words.',
        },
        constraints: {
          type: 'string',
          description: 'Optional constraints, preferences, or things to avoid.',
        },
        acceptance_criteria: {
          type: 'string',
          description: 'Optional checklist for verifying the task is truly complete.',
        },
        recent_context: {
          type: 'string',
          description: 'Optional relevant recent turns from THIS originating chat only (never other chats).',
        },
        max_turns: {
          type: 'integer',
          minimum: 5,
          description: 'Optional step budget for the background worker (default 60).',
        },
        timeout_minutes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional wall-clock timeout in minutes (default 120; multi-hour supported).',
        },
      },
      required: ['goal', 'requirements'],
      additionalProperties: false,
    },
    async execute(input): Promise<ToolExecutionResult> {
      const result = await params.manager.launch({
        origin: params.origin,
        description: input.goal,
        prompt: input.requirements,
        brief: {
          goal: input.goal,
          requirements: input.requirements,
          constraints: input.constraints,
          acceptanceCriteria: input.acceptance_criteria,
          recentContext: input.recent_context,
        },
        maxTurns: input.max_turns,
        timeoutMs: input.timeout_minutes ? input.timeout_minutes * 60_000 : undefined,
        memoryManager: params.memoryManager,
      });

      return {
        content: JSON.stringify(result),
        isError: result.status === 'rejected',
        data: result,
      };
    },
  };

  const sendToTaskTool: AgentTool<{ task_id: string; message: string }> = {
    name: 'send_to_task',
    description:
      'Send added requirements, changes, corrections, or answers to a running background task belonging to this chat. Delivered safely between tool batches without interrupting or restarting the current step.',
    isReadOnly: false,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID (for example "task-a1b2").' },
        message: { type: 'string', description: 'Requirement update, answer, or instruction for the worker.' },
      },
      required: ['task_id', 'message'],
      additionalProperties: false,
    },
    async execute(input): Promise<ToolExecutionResult> {
      const res = await params.manager.sendToTask(String(input.task_id ?? '').trim(), String(input.message ?? ''), {
        sessionId: params.origin.sessionId,
      });
      return {
        content: res.reason,
        isError: !res.sent,
        data: res,
      };
    },
  };

  const getStatusTool: AgentTool<{ task_id?: string }> = {
    name: 'get_task_status',
    description:
      'Read live status, latest progress report, recent milestones, elapsed time, and pending questions directly from the store (instant, zero pause to the worker). Scoped strictly to this chat.',
    isReadOnly: true,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Optional specific taskId. Omit to inspect all recent tasks for this chat.' },
      },
      additionalProperties: false,
    },
    async execute(input): Promise<ToolExecutionResult> {
      await params.manager.restore();
      const now = Date.now();
      const formatTask = (t: BackgroundTaskRecord) => ({
        taskId: t.taskId,
        status: t.status,
        goal: t.brief.goal,
        elapsed: formatDurationShort((t.finishedAt ?? now) - (t.startedAt ?? t.createdAt)),
        turnsUsed: t.turnsUsed,
        currentAction: t.currentAction,
        latestMilestone: t.latestMilestone,
        recentMilestones: t.milestones.slice(-5),
        pendingQuestion: t.pendingQuestion,
        workingDir: t.workingDir,
        summary: t.summary?.slice(0, 600),
        caveats: t.caveats,
        error: t.error,
        canContinue: t.canContinue,
        recentMailbox: t.mailbox.slice(-6).map((m) => ({
          direction: m.direction,
          kind: m.kind,
          text: m.text.slice(0, 300),
          ts: m.ts,
          delivered: Boolean(m.deliveredAt),
        })),
      });

      if (input.task_id && input.task_id.trim()) {
        const task = params.manager.getTask(input.task_id.trim(), { sessionId: params.origin.sessionId });
        if (!task) {
          return {
            content: `No task "${input.task_id.trim()}" found for this chat.`,
            isError: true,
          };
        }
        const data = formatTask(task);
        return { content: JSON.stringify(data), isError: false, data };
      }

      const tasks = params.manager.listTasks({ sessionId: params.origin.sessionId }).slice(0, 15).map(formatTask);
      return {
        content: tasks.length === 0 ? 'No background tasks exist for this chat.' : JSON.stringify(tasks),
        isError: false,
        data: tasks,
      };
    },
  };

  const listTool: AgentTool<Record<string, never>> = {
    name: 'list_background_tasks',
    description:
      'List active and recent background tasks scoped strictly to this chat, including elapsed time, step count, and current progress note.',
    isReadOnly: true,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute(): Promise<ToolExecutionResult> {
      await params.manager.restore();
      const tasks = params.manager.listTasks({ sessionId: params.origin.sessionId }).slice(0, 15);
      const now = Date.now();
      const summary = tasks.map((t) => ({
        taskId: t.taskId,
        status: t.status,
        description: t.description,
        turnsUsed: t.turnsUsed,
        elapsed: formatDurationShort((t.finishedAt ?? now) - (t.startedAt ?? t.createdAt)),
        progress: t.latestMilestone
          ? `${t.latestMilestone.stage}: ${t.latestMilestone.doingNow}`
          : t.currentAction || t.progressNote || t.summary?.slice(0, 180) || t.error || '',
      }));
      return {
        content:
          summary.length === 0
            ? 'No background tasks exist for this chat.'
            : JSON.stringify(summary),
        isError: false,
        data: summary,
      };
    },
  };

  const stopTool: AgentTool<{ task_id: string }> = {
    name: 'stop_background_task',
    description: 'Cancel a running or queued background task belonging to this chat by its taskId (e.g. "task-a1b2").',
    isReadOnly: false,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Task ID to cancel (for example "task-a1b2").',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    async execute(input): Promise<ToolExecutionResult> {
      const result = await params.manager.stopTask(input.task_id.trim(), {
        sessionId: params.origin.sessionId,
      });
      return {
        content: result.reason,
        isError: !result.stopped,
        data: result,
      };
    },
  };

  return [startTool, sendToTaskTool, getStatusTool, listTool, stopTool];
}
