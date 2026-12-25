import { useState } from 'react';
import { RefreshCw, Square, X } from 'lucide-react';
import { dismissBackgroundTask, stopBackgroundTask } from '../../lib/api.ts';
import type { BackgroundTaskRecord, BackgroundTaskStatus } from '../../lib/types.ts';

export type TaskFilterTab = 'all' | 'active' | 'completed' | 'failed';

export interface BackgroundTasksPanelProps {
  readonly tasks: readonly BackgroundTaskRecord[];
  readonly loading: boolean;
  readonly error?: string;
  readonly onRefresh: () => Promise<void> | void;
}

const STATUS_LABELS: Record<BackgroundTaskStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  timed_out: 'Timed out',
  canceled: 'Canceled',
  interrupted: 'Interrupted',
};

function isTaskActive(status: BackgroundTaskStatus): boolean {
  return status === 'queued' || status === 'running';
}

function isTaskFailedLike(status: BackgroundTaskStatus): boolean {
  return status === 'failed' || status === 'timed_out' || status === 'interrupted';
}

function formatElapsed(startMs: number, endMs: number): string {
  const safe = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (safe < 1) return '<1s';
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function formatOriginLabel(task: BackgroundTaskRecord): string {
  const channel = task.origin.channelId === 'whatsapp' ? 'WhatsApp' : task.origin.channelId;
  if (task.origin.isGroup) {
    return `${channel} · ${task.origin.groupName || 'Group'}`;
  }
  const peer = task.origin.senderName?.trim() || task.origin.chatId.replace(/@.*/, '');
  return `${channel} · ${peer}`;
}

export function BackgroundTasksPanel({
  tasks,
  loading,
  error,
  onRefresh,
}: BackgroundTasksPanelProps) {
  const [filter, setFilter] = useState<TaskFilterTab>('all');
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');

  const activeCount = tasks.filter((t) => isTaskActive(t.status)).length;
  const visibleTasks = tasks.filter((task) => {
    if (filter === 'active') return isTaskActive(task.status);
    if (filter === 'completed') return task.status === 'completed';
    if (filter === 'failed') return isTaskFailedLike(task.status);
    return true;
  });

  const handleStop = async (task: BackgroundTaskRecord) => {
    setBusyTaskId(task.taskId);
    setActionError('');
    try {
      await stopBackgroundTask(task.taskId);
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDismiss = async (task: BackgroundTaskRecord) => {
    setBusyTaskId(task.taskId);
    setActionError('');
    try {
      await dismissBackgroundTask(task.taskId);
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskId(null);
    }
  };

  const now = Date.now();
  const displayError = actionError || error;

  return (
    <section className="bg-tasks-panel" aria-labelledby="bg-tasks-heading">
      <div className="bg-tasks-header">
        <div className="bg-tasks-top">
          <div className="bg-tasks-title-group">
            <h2 id="bg-tasks-heading">Background Tasks</h2>
            <span className="bg-tasks-meta hint tabular-nums">
              {activeCount} running · {tasks.length} total
            </span>
          </div>

          <button
            type="button"
            className="btn bg-tasks-refresh"
            disabled={loading}
            aria-label="Refresh background tasks"
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={13} />
            <span>Refresh</span>
          </button>
        </div>

        <div className="bg-tasks-filter" role="group" aria-label="Filter background tasks">
          {(
            [
              ['all', 'All'],
              ['active', 'Running'],
              ['completed', 'Completed'],
              ['failed', 'Failed'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={filter === key}
              className={`bg-tasks-tab${filter === key ? ' active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {displayError ? (
        <div className="bg-tasks-error" role="alert">
          <span>{displayError}</span>
          <button type="button" className="btn" onClick={() => void onRefresh()}>
            Retry
          </button>
        </div>
      ) : null}

      {loading && tasks.length === 0 ? (
        <div className="bg-tasks-list" aria-busy="true" aria-label="Loading background tasks">
          <div className="bg-tasks-skeleton" />
          <div className="bg-tasks-skeleton" />
        </div>
      ) : visibleTasks.length === 0 ? (
        <div className="bg-tasks-empty">
          <p>
            {filter === 'all'
              ? 'No background tasks yet. Ask Skye to run a big task from WhatsApp or a connected channel and it will appear here.'
              : `No ${filter === 'active' ? 'running' : filter} background tasks right now.`}
          </p>
        </div>
      ) : (
        <div className="bg-tasks-list" role="list">
          {visibleTasks.map((task) => {
            const active = isTaskActive(task.status);
            const failed = isTaskFailedLike(task.status);
            const elapsed = formatElapsed(task.startedAt ?? task.createdAt, task.finishedAt ?? now);
            const detail =
              task.currentAction ||
              task.progressNote ||
              (failed ? task.error : undefined) ||
              task.summary?.slice(0, 120);
            const isBusy = busyTaskId === task.taskId;

            return (
              <div key={task.taskId} className="bg-tasks-row" role="listitem">
                <div className="bg-tasks-row-main">
                  <div className="bg-tasks-row-title">
                    <span className="bg-tasks-id mono tabular-nums">{task.taskId}</span>
                    <span className="bg-tasks-desc">{task.description}</span>
                  </div>
                  <div className="bg-tasks-row-meta hint tabular-nums">
                    <span>{formatOriginLabel(task)}</span>
                    <span aria-hidden="true">·</span>
                    <span>{elapsed}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {task.turnsUsed} step{task.turnsUsed === 1 ? '' : 's'}
                    </span>
                    {detail ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="bg-tasks-detail">{detail}</span>
                      </>
                    ) : null}
                  </div>
                </div>

                <div className="bg-tasks-row-actions">
                  <span
                    className={`bg-tasks-status${active ? ' ok' : failed ? ' bad' : ' muted'}`}
                  >
                    {STATUS_LABELS[task.status]}
                  </span>

                  {active ? (
                    <button
                      type="button"
                      className="btn bg-tasks-action-btn"
                      disabled={isBusy}
                      aria-label={`Stop task "${task.description}"`}
                      onClick={() => void handleStop(task)}
                    >
                      <Square size={12} />
                      <span>{isBusy ? 'Stopping...' : 'Stop'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={isBusy}
                      aria-label={`Dismiss task "${task.description}"`}
                      title="Dismiss"
                      onClick={() => void handleDismiss(task)}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
