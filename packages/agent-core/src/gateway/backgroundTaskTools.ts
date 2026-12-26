/**
 * Coordinator tool factories for managing background tasks scoped strictly
 * to the originating chat session.
 */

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
