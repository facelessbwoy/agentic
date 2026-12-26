import { useState, type FormEvent } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Play,
  RefreshCw,
  Send,
  Square,
  X,
} from 'lucide-react';
import {
  continueBackgroundTask,
  dismissBackgroundTask,
  getBackgroundTask,
  sendBackgroundTaskMessage,
  stopBackgroundTask,
} from '../../lib/api.ts';
import type { BackgroundTaskRecord, BackgroundTaskStatus } from '../../lib/types.ts';

export type TaskFilterTab = 'all' | 'active' | 'paused' | 'completed' | 'failed';

export interface BackgroundTasksPanelProps {
  readonly tasks: readonly BackgroundTaskRecord[];
  readonly loading: boolean;
  readonly error?: string;
  readonly liveConnected?: boolean;
  readonly onRefresh: () => Promise<void> | void;
  readonly onTaskUpdated?: (task: BackgroundTaskRecord) => void;
}

const STATUS_LABELS: Record<BackgroundTaskStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  paused_limit: 'Paused',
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

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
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
  onTaskUpdated,
}: BackgroundTasksPanelProps) {
  const [filter, setFilter] = useState<TaskFilterTab>('all');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [messageText, setMessageText] = useState('');
  const [sendingMsg, setSendingMsg] = useState(false);

  const selectedTask = selectedTaskId
    ? tasks.find((t) => t.taskId === selectedTaskId) ?? null
    : null;

  const activeCount = tasks.filter((t) => isTaskActive(t.status)).length;
  const visibleTasks = tasks.filter((task) => {
    if (filter === 'active') return isTaskActive(task.status);
    if (filter === 'paused') return task.status === 'paused_limit';
    if (filter === 'completed') return task.status === 'completed';
    if (filter === 'failed') return isTaskFailedLike(task.status);
    return true;
  });

  const handleSelectTask = async (taskId: string) => {
    setSelectedTaskId(taskId);
    setActionError('');
    setActionNotice('');
    setDetailLoading(true);
    try {
      const res = await getBackgroundTask(taskId);
      onTaskUpdated?.(res.task);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(false);
    }
  };

  const handleStop = async (task: BackgroundTaskRecord) => {
    setBusyTaskId(task.taskId);
    setActionError('');
    setActionNotice('');
    try {
      const res = await stopBackgroundTask(task.taskId);
      if (res.task) onTaskUpdated?.(res.task);
      setActionNotice(res.reason);
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleContinue = async (task: BackgroundTaskRecord) => {
    setBusyTaskId(task.taskId);
    setActionError('');
    setActionNotice('');
    try {
      const res = await continueBackgroundTask(task.taskId);
      if (res.task) onTaskUpdated?.(res.task);
      setActionNotice(res.reason);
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
    setActionNotice('');
    try {
      await dismissBackgroundTask(task.taskId);
      if (selectedTaskId === task.taskId) {
        setSelectedTaskId(null);
      }
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleSendMessage = async (e: FormEvent, task: BackgroundTaskRecord) => {
    e.preventDefault();
    const trimmed = messageText.trim();
    if (!trimmed) return;
    setSendingMsg(true);
    setActionError('');
    setActionNotice('');
    try {
      const res = await sendBackgroundTaskMessage(task.taskId, trimmed);
      setMessageText('');
      if (res.task) onTaskUpdated?.(res.task);
      setActionNotice(res.reason);
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingMsg(false);
    }
  };

  const now = Date.now();
  const displayError = actionError || error;

  if (selectedTask) {
    const active = isTaskActive(selectedTask.status);
    const failed = isTaskFailedLike(selectedTask.status);
    const isBusy = busyTaskId === selectedTask.taskId;
    const elapsed = formatElapsed(
      selectedTask.startedAt ?? selectedTask.createdAt,
      selectedTask.finishedAt ?? now,
    );
    const canResume =
      !active &&
      (Boolean(selectedTask.canContinue) ||
        selectedTask.status === 'paused_limit' ||
        selectedTask.status === 'interrupted' ||
        selectedTask.status === 'canceled' ||
        selectedTask.status === 'timed_out' ||
        selectedTask.status === 'failed');
    const milestones = selectedTask.milestones ?? [];
    const mailbox = selectedTask.mailbox ?? [];

    return (
      <section className="bg-tasks-panel" aria-labelledby="bg-task-detail-heading">
        <div className="bg-tasks-header">
          <div className="bg-tasks-top">
            <div className="bg-tasks-title-group">
              <button
                type="button"
                className="btn bg-tasks-action-btn"
                onClick={() => {
                  setSelectedTaskId(null);
                  setActionError('');
                  setActionNotice('');
                }}
              >
                <ChevronLeft size={13} />
                <span>All tasks</span>
              </button>
              <h2 id="bg-task-detail-heading" className="bg-task-detail-title">
                {selectedTask.description}
              </h2>
              <span className="bg-tasks-id mono tabular-nums">{selectedTask.taskId}</span>
            </div>

            <div className="bg-tasks-row-actions">
              <span
                className={`bg-tasks-status${active ? ' ok' : failed ? ' bad' : ' muted'}`}
              >
                {STATUS_LABELS[selectedTask.status]}
              </span>
              {active ? (
                <button
                  type="button"
                  className="btn bg-tasks-action-btn"
                  disabled={isBusy}
                  onClick={() => void handleStop(selectedTask)}
                >
                  <Square size={12} />
                  <span>{isBusy ? 'Stopping...' : 'Stop'}</span>
                </button>
              ) : (
                <>
                  {canResume ? (
                    <button
                      type="button"
                      className="btn bg-tasks-action-btn"
                      disabled={isBusy}
                      onClick={() => void handleContinue(selectedTask)}
                    >
                      <Play size={12} />
                      <span>{isBusy ? 'Starting...' : 'Continue'}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn bg-tasks-action-btn"
                    disabled={isBusy}
                    onClick={() => void handleDismiss(selectedTask)}
                  >
                    <X size={12} />
                    <span>Dismiss</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {displayError ? (
          <div className="bg-tasks-error" role="alert">
            <span>{displayError}</span>
          </div>
        ) : null}
        {actionNotice ? (
          <div className="bg-task-notice" role="status">
            <span>{actionNotice}</span>
          </div>
        ) : null}

        <div className="bg-task-detail">
          <div className="bg-task-meta-grid hint tabular-nums">
            <div>
              <strong>Channel:</strong> {formatOriginLabel(selectedTask)}
            </div>
            <div>
              <strong>Elapsed:</strong> {elapsed}
            </div>
            <div>
              <strong>Steps:</strong> {selectedTask.turnsUsed}
              {selectedTask.maxTurns ? ` / ${selectedTask.maxTurns}` : ''}
            </div>
            {selectedTask.workingDir ? (
              <div>
                <strong>Folder:</strong> <span className="mono">{selectedTask.workingDir}</span>
              </div>
            ) : null}
            {typeof selectedTask.resumedCount === 'number' && selectedTask.resumedCount > 0 ? (
              <div>
                <strong>Resumed:</strong> {selectedTask.resumedCount}x
              </div>
            ) : null}
          </div>

          {selectedTask.promotedFromForeground ? (
            <div className="bg-task-callout warn">
              <strong>Auto-promoted from foreground chat:</strong> Context and checkpoint were preserved automatically so long work finishes without timing out or repeating finished actions.
            </div>
          ) : null}

          {selectedTask.completedNonRepeatableActions && selectedTask.completedNonRepeatableActions.length > 0 ? (
            <div className="bg-task-section">
              <h3>Completed non-repeatable actions (guarded)</h3>
              <ul className="hint mono">
                {selectedTask.completedNonRepeatableActions.map((act) => (
                  <li key={act}>{act}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {selectedTask.nonIdempotentWarning ? (
            <div className="bg-task-callout warn">
              <strong>Recovery notice:</strong> {selectedTask.nonIdempotentWarning}
            </div>
          ) : null}

          {selectedTask.pendingQuestion ? (
            <div className="bg-task-callout question">
              <strong>Question from worker:</strong> {selectedTask.pendingQuestion}
            </div>
          ) : null}

          {selectedTask.error ? (
            <div className="bg-task-callout bad">
              <strong>Error:</strong> {selectedTask.error}
            </div>
          ) : null}

          {detailLoading ? (
            <p className="hint">Loading latest task details...</p>
          ) : null}

          <div className="bg-task-section">
            <h3>Brief</h3>
            <dl className="apps-kv-list">
              <div className="apps-kv-row">
                <dt>Goal</dt>
                <dd>{selectedTask.brief?.goal ?? selectedTask.description}</dd>
              </div>
              <div className="apps-kv-row">
                <dt>Requirements</dt>
                <dd className="bg-task-pre">{selectedTask.brief?.requirements ?? selectedTask.prompt}</dd>
              </div>
              {selectedTask.brief?.constraints ? (
                <div className="apps-kv-row">
                  <dt>Constraints</dt>
                  <dd className="bg-task-pre">{selectedTask.brief.constraints}</dd>
                </div>
              ) : null}
              {selectedTask.brief?.acceptanceCriteria ? (
                <div className="apps-kv-row">
                  <dt>Acceptance</dt>
                  <dd className="bg-task-pre">{selectedTask.brief.acceptanceCriteria}</dd>
                </div>
              ) : null}
              {selectedTask.brief?.recentContext ? (
                <div className="apps-kv-row">
                  <dt>Chat context</dt>
                  <dd className="bg-task-pre">{selectedTask.brief.recentContext}</dd>
                </div>
              ) : null}
            </dl>
          </div>

          {selectedTask.summary || selectedTask.caveats ? (
            <div className="bg-task-section">
              <h3>Result</h3>
              {selectedTask.summary ? (
                <p className="bg-task-pre">{selectedTask.summary}</p>
              ) : null}
              {selectedTask.caveats ? (
                <p className="hint bg-task-pre">Caveats: {selectedTask.caveats}</p>
              ) : null}
              {selectedTask.createdFiles && selectedTask.createdFiles.length > 0 ? (
                <p className="hint mono">Files: {selectedTask.createdFiles.join(', ')}</p>
              ) : null}
            </div>
          ) : null}

          <div className="bg-task-section">
            <h3>Progress timeline ({milestones.length})</h3>
            {milestones.length === 0 ? (
              <p className="hint">
                {selectedTask.currentAction || selectedTask.progressNote || 'No milestones reported yet.'}
              </p>
            ) : (
              <ol className="bg-task-timeline">
                {milestones.map((m) => (
                  <li key={m.id} className="bg-task-milestone">
                    <div className="bg-task-milestone-head">
                      <strong>
                        {m.stage}
                        {typeof m.percent === 'number' ? ` · ${m.percent}%` : ''}
                      </strong>
                      <span className="hint mono tabular-nums">{formatTime(m.ts)}</span>
                    </div>
                    <div className="bg-task-milestone-body">
                      <span>Done: {m.done}</span>
                      <span>Doing: {m.doingNow}</span>
                      <span>Next: {m.next}</span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="bg-task-section">
            <h3>Mailbox ({mailbox.length})</h3>
            {mailbox.length === 0 ? (
              <p className="hint">No mailbox messages yet.</p>
            ) : (
              <ul className="bg-task-mailbox">
                {mailbox.map((msg) => (
                  <li
                    key={msg.id}
                    className={`bg-task-mail-item ${msg.direction}`}
                  >
                    <div className="bg-task-mail-head">
                      <span className="mono">
                        {msg.direction === 'core_to_worker' ? 'Coordinator -> Worker' : 'Worker -> Coordinator'}
                        {' · '}
                        {msg.kind}
                      </span>
                      <span className="hint mono tabular-nums">{formatTime(msg.ts)}</span>
                    </div>
                    <p className="bg-task-pre">{msg.text}</p>
                  </li>
                ))}
              </ul>
            )}

            <form
              className="bg-task-msg-form"
              onSubmit={(e) => void handleSendMessage(e, selectedTask)}
            >
              <textarea
                rows={2}
                value={messageText}
                onChange={(e) => setMessageText(e.target.value)}
                placeholder={
                  active
                    ? 'Send an update, extra requirement, or answer to this running task...'
                    : 'Leave a note in this task mailbox before continuing...'
                }
                disabled={sendingMsg}
                aria-label="Send message to background task"
              />
              <button
                type="submit"
                className="btn primary"
                disabled={sendingMsg || !messageText.trim()}
              >
                <Send size={13} />
                <span>{sendingMsg ? 'Sending...' : 'Send to task'}</span>
              </button>
            </form>
          </div>
        </div>
      </section>
    );
  }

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
              ['paused', 'Paused'],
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
              ? 'No background tasks yet. Ask your agent to handle a large task from WhatsApp or another connected channel and it will appear here.'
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
              task.latestMilestone
                ? `${task.latestMilestone.stage}${typeof task.latestMilestone.percent === 'number' ? ` (${task.latestMilestone.percent}%)` : ''}: ${task.latestMilestone.doingNow}`
                : task.currentAction ||
                  task.progressNote ||
                  (failed ? task.error : undefined) ||
                  task.summary?.slice(0, 120);
            const isBusy = busyTaskId === task.taskId;

            return (
              <div key={task.taskId} className="bg-tasks-row" role="listitem">
                <button
                  type="button"
                  className="bg-tasks-row-main bg-tasks-row-btn"
                  onClick={() => void handleSelectTask(task.taskId)}
                >
                  <div className="bg-tasks-row-title">
                    <span className="bg-tasks-id mono tabular-nums">{task.taskId}</span>
                    <span className="bg-tasks-desc">{task.description}</span>
                    {task.promotedFromForeground ? (
                      <span className="bg-task-flag">Auto-promoted</span>
                    ) : null}
                    {task.pendingQuestion ? (
                      <span className="bg-task-flag">Needs answer</span>
                    ) : null}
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
                </button>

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
                    <>
                      {task.canContinue ||
                      task.status === 'paused_limit' ||
                      task.status === 'timed_out' ||
                      task.status === 'failed' ||
                      task.status === 'interrupted' ? (
                        <button
                          type="button"
                          className="btn bg-tasks-action-btn"
                          disabled={isBusy}
                          aria-label={`Continue task "${task.description}"`}
                          onClick={() => void handleContinue(task)}
                        >
                          <Play size={12} />
                          <span>{isBusy ? 'Starting...' : 'Continue'}</span>
                        </button>
                      ) : null}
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
                    </>
                  )}

                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Open task "${task.description}"`}
                    title="View details"
                    onClick={() => void handleSelectTask(task.taskId)}
                  >
                    <ChevronRight size={15} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
