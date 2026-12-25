/**
 * OpenClaw-inspired Background Task Registry, Scoped Runner, and Tools.
 *
 * Key properties:
 * - Non-blocking `start_background_task` returns `{ status: "accepted", taskId, runId }`
 *   immediately so the LLM replies naturally in its own words and frees the chat lane.
 * - Persists records durably in `stateEnv` (`gateway/background-tasks.json`); on restart,
 *   any orphaned `queued`/`running` records transition cleanly to `interrupted`.
 * - Enforces strict per-chat isolation (DM vs. authorized groups), per-chat concurrency
 *   cap (`DEFAULT_MAX_TASKS_PER_CHAT = 3`), global cap (`DEFAULT_MAX_TASKS_GLOBAL = 6`),
 *   and hard task deadlines (`DEFAULT_TASK_TIMEOUT_MS = 15 * 60 * 1000`).
 * - Tracks real live execution milestones (`turnsUsed`, `currentAction`, `progressNote`)
 *   and invokes throttled progress & 3-phase completion announcement callbacks so Skye
 *   writes real natural-text updates (never emoji ack reactions).
 */

import * as crypto from 'node:crypto';
import type { AgentEngine } from '../loop/engine.js';
import type { LoopEvent } from '../loop/queryLoop.js';
import type { MemoryManager } from '../memory/index.js';
import type { PromptSection } from '../prompts/defaults.js';
import type { AgentTool, ExecutionEnvironment, ToolExecutionResult } from '../types/tools.js';
import type { ChannelId } from './types.js';

export const BACKGROUND_TASKS_STORE_PATH = 'gateway/background-tasks.json';
export const DEFAULT_MAX_TASKS_PER_CHAT = 3;
export const DEFAULT_MAX_TASKS_GLOBAL = 6;
export const DEFAULT_TASK_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_TASK_MAX_TURNS = 40;
export const DEFAULT_PROGRESS_INTERVAL_MS = 40_000;
export const MAX_PERSISTED_TASKS = 200;

export type BackgroundTaskStatus =
  | 'queued'
  | 'running'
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

export interface BackgroundTaskRecord {
  readonly taskId: string;
  readonly runId: string;
  readonly origin: BackgroundTaskOrigin;
  readonly description: string;
  readonly prompt: string;
  readonly modelTarget?: string;
  readonly maxTurns: number;
  readonly status: BackgroundTaskStatus;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly deadlineAt: number;
  readonly turnsUsed: number;
  readonly currentAction?: string;
  readonly progressNote?: string;
  readonly progressUpdatesSent: number;
  readonly lastProgressSentAt?: number;
  readonly summary?: string;
  readonly error?: string;
  readonly createdFiles?: readonly string[];
  readonly announceStatus: BackgroundTaskAnnounceStatus;
  readonly announcedAt?: number;
  readonly announceDetail?: string;
}

export interface BackgroundTaskLaunchRequest {
  readonly origin: BackgroundTaskOrigin;
  readonly description: string;
  readonly prompt: string;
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
}

export interface BackgroundTaskManagerOptions {
  readonly engine: AgentEngine;
  readonly stateEnv?: ExecutionEnvironment;
  readonly maxPerChat?: number;
  readonly maxGlobal?: number;
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxTurns?: number;
  readonly progressIntervalMs?: number;
  readonly resolveModelTarget?: () => Promise<string>;
  readonly snapshotFiles?: () => Promise<Map<string, number>>;
  readonly diffCreatedFiles?: (
    before: ReadonlyMap<string, number>,
    after: ReadonlyMap<string, number>,
  ) => Promise<string[]>;
  readonly onProgressUpdate?: (event: BackgroundTaskProgressEvent) => Promise<boolean>;
  readonly onTaskSettled?: (
    task: BackgroundTaskRecord,
    createdFilePaths: readonly string[],
  ) => Promise<BackgroundTaskAnnounceResult>;
  readonly now?: () => number;
}

interface PersistedTasksPayload {
  readonly version: 1;
  readonly tasks: BackgroundTaskRecord[];
}

export function isTerminalTaskStatus(status: BackgroundTaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'timed_out' ||
    status === 'canceled' ||
    status === 'interrupted'
  );
}

export function isActiveTaskStatus(status: BackgroundTaskStatus): boolean {
  return status === 'queued' || status === 'running';
}

export function formatDurationShort(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  if (safeMs < 1000) return '<1s';
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

/**
 * Formats a concise OpenClaw-style pending-tasks awareness notice injected
 * into the parent session's dynamic system prompt section.
 */
export function formatPendingTasksNotice(
  tasks: readonly BackgroundTaskRecord[],
  nowMs = Date.now(),
): string | undefined {
  const active = tasks.filter((t) => isActiveTaskStatus(t.status));
  const recentFailed = tasks.filter(
    (t) =>
      (t.status === 'failed' || t.status === 'timed_out' || t.status === 'interrupted') &&
      nowMs - (t.finishedAt ?? t.createdAt) < 30 * 60 * 1000,
  );
  const pendingAnnounce = tasks.filter(
    (t) => isTerminalTaskStatus(t.status) && t.announceStatus === 'pending',
  );

  if (active.length === 0 && recentFailed.length === 0 && pendingAnnounce.length === 0) {
    return undefined;
  }

  const lines: string[] = [];
  if (active.length > 0) {
    lines.push('Active background tasks running for this chat right now:');
    for (const task of active.slice(0, 6)) {
      const elapsed = formatDurationShort(nowMs - (task.startedAt ?? task.createdAt));
      const detail = task.currentAction || task.progressNote || task.status;
      lines.push(
        `- \`${task.taskId}\` (${task.status}, ${elapsed}, ${task.turnsUsed} step${task.turnsUsed === 1 ? '' : 's'}): ${task.description} — ${detail}`,
      );
    }
    lines.push(
      'You can answer the user normally while these run. Do not re-run them or poll them unless asked; call `list_background_tasks` only if the user asks for fresh details.',
    );
  }
  if (pendingAnnounce.length > 0) {
    lines.push(
      `${pendingAnnounce.length} finished background task result(s) are queued for delivery into this chat.`,
    );
  }
  if (recentFailed.length > 0) {
    lines.push('Recently failed/interrupted tasks in this chat:');
    for (const task of recentFailed.slice(0, 3)) {
      lines.push(
        `- \`${task.taskId}\` (${task.status}): ${task.description}${task.error ? ` — ${task.error}` : ''}`,
      );
    }
  }
  return lines.join('\n');
}

function describeToolAction(toolName: string): string {
  switch (toolName) {
    case 'read_file':
      return 'reading files';
    case 'write_file':
      return 'writing output files';
    case 'edit_file':
      return 'updating files';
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
    default:
      return `using ${toolName.replaceAll('_', ' ')}`;
  }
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
      const parsed = JSON.parse(raw) as Partial<PersistedTasksPayload>;
      if (parsed && Array.isArray(parsed.tasks)) {
        for (const item of parsed.tasks) {
          if (item && typeof item.taskId === 'string' && item.origin?.sessionId) {
            this.tasks.set(item.taskId, item);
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
          version: 1,
          tasks: this.listAll(),
        };
        await this.env.writeFile(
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
  private readonly resolveModelTarget?: () => Promise<string>;
  private readonly snapshotFiles?: () => Promise<Map<string, number>>;
  private readonly diffCreatedFiles?: BackgroundTaskManagerOptions['diffCreatedFiles'];
  private readonly onProgressUpdate?: BackgroundTaskManagerOptions['onProgressUpdate'];
  private readonly onTaskSettled?: BackgroundTaskManagerOptions['onTaskSettled'];
  private readonly now: () => number;
  private readonly workers = new Map<string, ActiveWorkerHandle>();
  private restored = false;

  public constructor(options: BackgroundTaskManagerOptions) {
    this.engine = options.engine;
    this.store = new BackgroundTaskStore(options.stateEnv ?? options.engine.stateEnv);
    this.maxPerChat = Math.max(1, options.maxPerChat ?? DEFAULT_MAX_TASKS_PER_CHAT);
    this.maxGlobal = Math.max(this.maxPerChat, options.maxGlobal ?? DEFAULT_MAX_TASKS_GLOBAL);
    this.defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS);
    this.defaultMaxTurns = Math.max(1, options.defaultMaxTurns ?? DEFAULT_TASK_MAX_TURNS);
    this.progressIntervalMs = Math.max(100, options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS);
    this.resolveModelTarget = options.resolveModelTarget;
    this.snapshotFiles = options.snapshotFiles;
    this.diffCreatedFiles = options.diffCreatedFiles;
    this.onProgressUpdate = options.onProgressUpdate;
    this.onTaskSettled = options.onTaskSettled;
    this.now = options.now ?? (() => Date.now());
  }

  public async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    await this.store.load();
    const ts = this.now();
    for (const task of this.store.listAll()) {
      if (isActiveTaskStatus(task.status) && !this.workers.has(task.taskId)) {
        this.store.upsert({
          ...task,
          status: 'interrupted',
          finishedAt: ts,
          error: 'Gateway restarted while this background task was active.',
          announceStatus: task.announceStatus === 'pending' ? 'skipped' : task.announceStatus,
        });
      }
    }
    await this.store.flush();
  }

  public getActiveCount(sessionId?: string): number {
    let count = 0;
    for (const task of this.store.listAll()) {
      if (!isActiveTaskStatus(task.status)) continue;
      if (sessionId && task.origin.sessionId !== sessionId) continue;
      count += 1;
    }
    return count;
  }

  public listTasks(filter?: {
    readonly status?: BackgroundTaskStatus;
    readonly sessionId?: string;
  }): BackgroundTaskRecord[] {
    return this.store.listAll().filter((task) => {
      if (filter?.sessionId && task.origin.sessionId !== filter.sessionId) return false;
      if (filter?.status && task.status !== filter.status) return false;
      return true;
    });
  }

  public buildPendingPromptSection(sessionId: string): PromptSection | undefined {
    const notice = formatPendingTasksNotice(this.store.listBySession(sessionId), this.now());
    if (!notice) return undefined;
    return {
      id: 'gateway_background_tasks_status',
      title: 'Background Tasks in This Chat',
      cacheable: false,
      order: 65,
      content: notice,
    };
  }

  public async launch(request: BackgroundTaskLaunchRequest): Promise<BackgroundTaskLaunchResult> {
    await this.restore();

    const activeForChat = this.getActiveCount(request.origin.sessionId);
    if (activeForChat >= this.maxPerChat) {
      return {
        status: 'rejected',
        error: `This chat already has ${activeForChat} active background task(s) (limit: ${this.maxPerChat}).`,
        note: `Cannot start another background task until one finishes or is stopped (limit ${this.maxPerChat} per chat).`,
      };
    }

    const activeGlobal = this.getActiveCount();
    if (activeGlobal >= this.maxGlobal) {
      return {
        status: 'rejected',
        error: `System is already running ${activeGlobal} background task(s) (limit: ${this.maxGlobal}).`,
        note: `Too many background tasks are running globally (${activeGlobal}/${this.maxGlobal}). Wait for one to finish or stop one first.`,
      };
    }

    const shortId = crypto.randomBytes(2).toString('hex');
    const taskId = `task-${shortId}`;
    const runId = crypto.randomUUID();
    const createdAt = this.now();
    const timeoutMs = Math.max(100, Math.min(request.timeoutMs ?? this.defaultTimeoutMs, 60 * 60 * 1000));
    const maxTurns = Math.max(1, Math.min(request.maxTurns ?? this.defaultMaxTurns, 80));

    const record: BackgroundTaskRecord = {
      taskId,
      runId,
      origin: request.origin,
      description: request.description.trim().slice(0, 140),
      prompt: request.prompt.trim(),
      modelTarget: request.modelTarget,
      maxTurns,
      status: 'queued',
      createdAt,
      deadlineAt: createdAt + timeoutMs,
      turnsUsed: 0,
      progressUpdatesSent: 0,
      announceStatus: 'pending',
    };

    this.store.upsert(record);

    const controller = new AbortController();
    const handle: ActiveWorkerHandle = {
      controller,
      promise: Promise.resolve(),
    };
    this.workers.set(taskId, handle);

    // Detach immediately so the parent chat turn returns right away.
    handle.promise = this.runWorker(record, handle, timeoutMs, request.memoryManager).finally(() => {
      if (this.workers.get(taskId) === handle) {
        this.workers.delete(taskId);
      }
    });

    return {
      status: 'accepted',
      taskId,
      runId,
      description: record.description,
      note: `Accepted into the background lane as "${taskId}". Tell the user right now in your own natural voice (no emojis) that you've handed this big task over to the backend so you two can keep chatting, mention "${taskId}" briefly so they can check or stop it, and end this turn immediately instead of trying to execute the task inline.`,
    };
  }

  public async stopTask(
    taskId: string,
    opts?: { readonly sessionId?: string },
  ): Promise<{ readonly stopped: boolean; readonly task?: BackgroundTaskRecord; readonly reason: string }> {
    await this.restore();
    const task = this.store.get(taskId);
    if (!task) {
      return { stopped: false, reason: `No background task found with ID "${taskId}".` };
    }
    if (opts?.sessionId && task.origin.sessionId !== opts.sessionId) {
      return { stopped: false, reason: `No background task found with ID "${taskId}" in this chat.` };
    }
    if (isTerminalTaskStatus(task.status)) {
      return {
        stopped: false,
        task,
        reason: `Task "${taskId}" already finished with status "${task.status}".`,
      };
    }

    const handle = this.workers.get(taskId);
    if (handle) {
      handle.cancelReason = 'canceled';
      handle.controller.abort(new Error(`Background task "${taskId}" canceled by user.`));
    }

    const updated: BackgroundTaskRecord = {
      ...task,
      status: 'canceled',
      finishedAt: this.now(),
      currentAction: undefined,
      progressNote: 'Canceled by user.',
      announceStatus: 'skipped',
    };
    this.store.upsert(updated);
    await this.store.flush();
    return { stopped: true, task: updated, reason: `Canceled task "${taskId}".` };
  }

  public async dismissTask(taskId: string): Promise<{ readonly dismissed: boolean; readonly reason: string }> {
    await this.restore();
    const task = this.store.get(taskId);
    if (!task) {
      return { dismissed: false, reason: `Task "${taskId}" not found.` };
    }
    if (isActiveTaskStatus(task.status)) {
      return { dismissed: false, reason: `Stop task "${taskId}" before dismissing it.` };
    }
    this.store.delete(taskId);
    await this.store.flush();
    return { dismissed: true, reason: `Dismissed task "${taskId}".` };
  }

  public async stopAll(): Promise<void> {
    for (const [taskId, handle] of this.workers.entries()) {
      if (!handle.cancelReason) {
        handle.cancelReason = 'canceled';
        handle.controller.abort(new Error(`Gateway stopping; canceling background task "${taskId}".`));
      }
    }
    await Promise.allSettled(Array.from(this.workers.values(), (h) => h.promise));
    await this.store.flush();
  }

  private async runWorker(
    initial: BackgroundTaskRecord,
    handle: ActiveWorkerHandle,
    timeoutMs: number,
    memoryManager?: MemoryManager,
  ): Promise<void> {
    const startedAt = this.now();
    let current: BackgroundTaskRecord = {
      ...initial,
      status: 'running',
      startedAt,
      progressNote: 'Starting task...',
    };
    this.store.upsert(current);

    const timer = setTimeout(() => {
      if (!handle.cancelReason) {
        handle.cancelReason = 'timed_out';
        handle.controller.abort(
          new Error(`Background task timed out after ${formatDurationShort(timeoutMs)}.`),
        );
      }
    }, timeoutMs);
    timer.unref?.();

    const beforeFiles = this.snapshotFiles ? await this.snapshotFiles().catch(() => new Map<string, number>()) : new Map<string, number>();
    const recentActions: string[] = [];
    let lastProgressSentAt = startedAt;
    let progressInFlight = false;

    const maybeEmitProgress = (force = false): void => {
      if (!this.onProgressUpdate || progressInFlight || handle.cancelReason) return;
      if (recentActions.length === 0 && !force) return;
      const elapsedSinceLast = this.now() - lastProgressSentAt;
      if (!force && elapsedSinceLast < this.progressIntervalMs) return;

      progressInFlight = true;
      lastProgressSentAt = this.now();
      const snapshotActions = [...recentActions];
      const snapshotTask = current;
      void this.onProgressUpdate({ task: snapshotTask, recentActions: snapshotActions })
        .then((sent) => {
          if (sent && !handle.cancelReason && this.store.get(current.taskId)?.status === 'running') {
            current = {
              ...current,
              progressUpdatesSent: current.progressUpdatesSent + 1,
              lastProgressSentAt: this.now(),
            };
            this.store.upsert(current);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          progressInFlight = false;
        });
    };

    try {
      const modelTarget =
        initial.modelTarget ??
        (this.resolveModelTarget ? await this.resolveModelTarget() : undefined);
      const bgSessionId = `bg:${initial.taskId}`;

      const generator = this.engine.run({
        sessionId: bgSessionId,
        input: initial.prompt,
        model: modelTarget,
        maxTurns: initial.maxTurns,
        signal: handle.controller.signal,
        memoryManager,
        additionalSystemSections: [
          {
            id: 'background_worker_role',
            title: 'Background Task Execution Mode',
            cacheable: true,
            order: 55,
            content: [
              `You are executing a detached background task (\`${initial.taskId}\`) for ${initial.origin.agentName}.`,
              `- Task goal: ${initial.description}`,
              '- The user is continuing a separate live conversation in the foreground, so do not ask clarifying questions mid-run unless genuinely impossible to proceed.',
              '- Work methodically to completion, verify concrete results, and produce a crisp final summary (plain text, no emojis) that the foreground chat agent can relay naturally back to the user.',
            ].join('\n'),
          },
        ],
        metadata: {
          backgroundTask: true,
          taskId: initial.taskId,
          runId: initial.runId,
          originSessionId: initial.origin.sessionId,
          channelId: initial.origin.channelId,
          chatId: initial.origin.chatId,
          isGroup: initial.origin.isGroup,
        },
      });

      let finalText = '';
      let terminalReason: string | undefined;
      let terminalError: string | undefined;

      while (true) {
        const next = await generator.next();
        if (next.done) {
          finalText = next.value.finalText;
          terminalReason = next.value.reason;
          terminalError = next.value.error;
          break;
        }
        const ev: LoopEvent = next.value;
        if (ev.type === 'turn_start') {
          current = {
            ...current,
            turnsUsed: ev.turnCount,
            progressNote: `Step ${ev.turnCount} in progress`,
          };
          this.store.upsert(current);
        } else if (ev.type === 'tool_batch_start') {
          current = {
            ...current,
            progressNote: `Step ${current.turnsUsed}: running ${ev.callCount} action${ev.callCount === 1 ? '' : 's'}`,
          };
          this.store.upsert(current);
        } else if (ev.type === 'tool_result') {
          const action = describeToolAction(ev.call.name);
          if (recentActions[recentActions.length - 1] !== action) {
            recentActions.push(action);
            if (recentActions.length > 6) recentActions.shift();
          }
          current = {
            ...current,
            currentAction: action,
            progressNote: `Step ${current.turnsUsed}: ${action}`,
          };
          this.store.upsert(current);
          maybeEmitProgress();
        }
      }

      if (handle.cancelReason === 'canceled') {
        return;
      }

      const afterFiles = this.snapshotFiles ? await this.snapshotFiles().catch(() => new Map<string, number>()) : new Map<string, number>();
      const createdFiles = this.diffCreatedFiles
        ? await this.diffCreatedFiles(beforeFiles, afterFiles).catch(() => [])
        : [];

      const finishedAt = this.now();
      const timedOut = handle.cancelReason === 'timed_out';
      const failed = !timedOut && (terminalReason === 'error' || terminalReason === 'budget_exceeded');
      const finalStatus: BackgroundTaskStatus = timedOut
        ? 'timed_out'
        : failed
          ? 'failed'
          : 'completed';

      current = {
        ...current,
        status: finalStatus,
        finishedAt,
        currentAction: undefined,
        progressNote:
          finalStatus === 'completed'
            ? 'Finished.'
            : finalStatus === 'timed_out'
              ? `Timed out after ${formatDurationShort(timeoutMs)}.`
              : terminalError || 'Failed before finishing.',
        summary: finalText.trim() || undefined,
        error:
          finalStatus === 'timed_out'
            ? `Timed out after ${formatDurationShort(timeoutMs)}.`
            : failed
              ? terminalError || 'Task encountered an error.'
              : undefined,
        createdFiles: createdFiles.length > 0 ? createdFiles : undefined,
      };
      this.store.upsert(current);

      // Clean up background checkpoint to avoid state bloat.
      await this.engine.checkpointStore.delete?.(bgSessionId).catch(() => undefined);

      if (this.onTaskSettled) {
        const announce = await this.onTaskSettled(current, createdFiles).catch((err) => ({
          status: 'failed' as const,
          detail: err instanceof Error ? err.message : String(err),
        }));
        current = {
          ...current,
          announceStatus: announce.status,
          announcedAt: this.now(),
          announceDetail: announce.detail,
        };
        this.store.upsert(current);
      }
    } catch (err) {
      if (handle.cancelReason === 'canceled') {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = handle.cancelReason === 'timed_out';
      current = {
        ...current,
        status: isTimeout ? 'timed_out' : 'failed',
        finishedAt: this.now(),
        currentAction: undefined,
        progressNote: isTimeout
          ? `Timed out after ${formatDurationShort(timeoutMs)}.`
          : message,
        error: message,
      };
      this.store.upsert(current);

      if (this.onTaskSettled) {
        const announce = await this.onTaskSettled(current, []).catch((announceErr) => ({
          status: 'failed' as const,
          detail: announceErr instanceof Error ? announceErr.message : String(announceErr),
        }));
        current = {
          ...current,
          announceStatus: announce.status,
          announcedAt: this.now(),
          announceDetail: announce.detail,
        };
        this.store.upsert(current);
      }
    } finally {
      clearTimeout(timer);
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
    description: string;
    prompt: string;
    max_turns?: number;
    timeout_minutes?: number;
  }> = {
    name: 'start_background_task',
    description:
      'Hand off a large, multi-step, or time-consuming request to run asynchronously in the background so you can reply to the user right away and keep chatting normally. Returns immediately with `{ status: "accepted", taskId, runId }`. After calling this, reply naturally in your own words (no emojis) letting the user know you handed it to the backend and will keep them updated.',
    isReadOnly: false,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'Short plain-text summary (3-10 words) of the task being handed to the background.',
        },
        prompt: {
          type: 'string',
          description: 'Complete self-contained instructions so the background worker has everything it needs without asking follow-up questions.',
        },
        max_turns: {
          type: 'integer',
          minimum: 5,
          maximum: 80,
          description: 'Optional step budget for the background worker (default 40).',
        },
        timeout_minutes: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          description: 'Optional wall-clock timeout in minutes (default 15).',
        },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
    },
    async execute(input): Promise<ToolExecutionResult> {
      const result = await params.manager.launch({
        origin: params.origin,
        description: input.description,
        prompt: input.prompt,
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
        progress: t.currentAction || t.progressNote || t.summary?.slice(0, 180) || t.error || '',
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

  return [startTool, listTool, stopTool];
}
