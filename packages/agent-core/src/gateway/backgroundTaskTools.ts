/**
 * Coordinator tool factories for managing background tasks scoped strictly
 * to the originating chat session.
 */

import type { UploadedFileRef } from '../api/service/types.js';
import type { MemoryManager } from '../memory/index.js';
import type { AgentTool, ToolExecutionResult } from '../types/tools.js';
import type {
  BackgroundTaskManager,
  BackgroundTaskOrigin,
  BackgroundTaskRecord,
} from './backgroundTasks.js';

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

function mergeRecentContext(
  explicitContext: string | undefined,
  autoChatContext: string | undefined,
): string | undefined {
  const explicit = explicitContext?.trim() || '';
  const auto = autoChatContext?.trim() || '';
  if (!explicit && !auto) return undefined;
  if (!explicit) return auto;
  if (!auto) return explicit;
  if (auto.includes(explicit)) return auto;
  if (explicit.includes(auto)) return explicit;
  return `${auto}\n\nAdditional handoff note:\n${explicit}`;
}

export function createBackgroundTaskTools(params: {
  readonly manager: BackgroundTaskManager;
  readonly origin: BackgroundTaskOrigin;
  readonly memoryManager?: MemoryManager;
  /** Non-view-once staged attachments from the originating turn (view-once MUST never be passed here). */
  readonly attachments?: readonly UploadedFileRef[];
  /** Optional provider/model target inherited by the worker if no dedicated workerModelTarget is set. */
  readonly modelTarget?: string;
  /** When true, workers pinned to `modelTarget` skip fallback models and transient retries. */
  readonly disableFallback?: boolean;
  /** Lazy getter returning a bounded, strictly same-chat recent conversation excerpt (ephemeral media scrubbed). */
  readonly getRecentChatContext?: () => string | undefined;
}): AgentTool[] {
  const startTool: AgentTool<{
    goal: string;
    requirements: string;
    constraints?: string;
    acceptance_criteria?: string;
    recent_context?: string;
    include_attachments?: boolean;
    include_chat_context?: boolean;
    max_turns?: number;
    timeout_minutes?: number;
  }> = {
    name: 'start_background_task',
    description:
      'ONLY use when you judge the task is genuine multi-step or long-running work (>5 steps: building projects, multi-file edits, deep research reports, large multi-page documents, long builds/downloads). Do NOT use for quick questions, casual chat, single-photo questions, or 1-2 tool-call lookups — answer those directly right now. Non-view-once photos/files and recent originating chat context are carried over automatically. Returns immediately with `{ status: "accepted", taskId, runId }` or `{ status: "rejected" }`. NEVER claim a task started unless this returned accepted. Reply naturally like yourself once accepted (e.g., "On it! I handed it over to a background worker so we can keep chatting while it runs.").',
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
          description: "Full requirements faithfully preserving the user's own words.",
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
          description: 'Optional extra notes from THIS originating chat only (recent chat turns are included automatically).',
        },
        include_attachments: {
          type: 'boolean',
          description: 'Forward non-view-once photos/files attached to this turn to the worker (default true). View-once media is never forwarded.',
        },
        include_chat_context: {
          type: 'boolean',
          description: 'Include recent conversation context from THIS originating chat only (default true).',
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
      const includeAttachments = input.include_attachments !== false;
      const includeChatContext = input.include_chat_context !== false;
      const forwardedAttachments =
        includeAttachments && params.attachments && params.attachments.length > 0
          ? params.attachments
          : undefined;
      const autoContext = includeChatContext ? params.getRecentChatContext?.() : undefined;
      const mergedContext = mergeRecentContext(input.recent_context, autoContext);
      const agentName = params.origin.agentName?.trim() || 'Skye';

      const result = await params.manager.launch({
        origin: params.origin,
        description: input.goal,
        prompt: input.requirements,
        brief: {
          goal: input.goal,
          requirements: input.requirements,
          constraints: input.constraints,
          acceptanceCriteria: input.acceptance_criteria,
          recentContext: mergedContext,
        },
        attachments: forwardedAttachments,
        modelTarget: params.modelTarget,
        ...(params.disableFallback ? { disableFallback: true } : {}),
        maxTurns: input.max_turns,
        timeoutMs: input.timeout_minutes ? input.timeout_minutes * 60_000 : undefined,
        memoryManager: params.memoryManager,
      });

      const carriedNote =
        result.status === 'accepted' && forwardedAttachments && forwardedAttachments.length > 0
          ? ` Carried ${forwardedAttachments.length} attachment(s) and chat context along.`
          : result.status === 'accepted' && mergedContext
            ? ' Carried recent chat context along.'
            : '';

      const enriched =
        result.status === 'accepted'
          ? {
              ...result,
              ...(forwardedAttachments
                ? { attachmentsForwarded: forwardedAttachments.map((a) => a.originalName || a.filename) }
                : {}),
              ...(mergedContext ? { chatContextIncluded: true } : {}),
              note: `Task accepted and running in the background.${carriedNote} Reply naturally in ${agentName}'s voice — short, warm, and human, no robotic templates. Mention the short taskId naturally so they can check or stop it.`,
            }
          : result;

      return {
        content: JSON.stringify(enriched),
        isError: enriched.status === 'rejected',
        data: enriched,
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

  const continueTool: AgentTool<{
    task_id: string;
    note?: string;
    extra_turns?: number;
    extra_timeout_minutes?: number;
  }> = {
    name: 'continue_background_task',
    description:
      'Resume a paused, interrupted, timed-out, or failed background task belonging to this chat from its saved checkpoint without repeating completed non-repeatable actions.',
    isReadOnly: false,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Task ID to continue (for example "task-a1b2").',
        },
        note: {
          type: 'string',
          description: 'Optional follow-up note or user answer to pass to the resumed worker.',
        },
        extra_turns: {
          type: 'integer',
          minimum: 5,
          description: 'Optional extra step budget to grant for the continuation.',
        },
        extra_timeout_minutes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional extra ceiling budget in minutes for the continuation.',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    async execute(input): Promise<ToolExecutionResult> {
      const res = await params.manager.continueTask(String(input.task_id ?? '').trim(), input.note, {
        sessionId: params.origin.sessionId,
        extraTurns: input.extra_turns,
        extraTimeoutMs:
          typeof input.extra_timeout_minutes === 'number' && Number.isFinite(input.extra_timeout_minutes)
            ? input.extra_timeout_minutes * 60_000
            : undefined,
      });
      return {
        content: res.continued
          ? JSON.stringify({
              continued: true,
              taskId: res.task?.taskId,
              status: res.task?.status,
              reason: res.reason,
            })
          : res.reason,
        isError: !res.continued,
        data: res,
      };
    },
  };

  return [startTool, sendToTaskTool, getStatusTool, listTool, continueTool, stopTool];
}
