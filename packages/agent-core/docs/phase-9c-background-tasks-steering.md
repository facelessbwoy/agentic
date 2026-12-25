# Phase 9C: Non-Blocking Background Tasks, Priority Lanes & Mid-Run Steering

Clean-room implementation aligned with OpenClaw's `openclaw/openclaw` execution-lane, sub-agent spawn/announce, and steering-admission architecture, adapted to `@harness/agent-core`'s gateway and WhatsApp behavioral contract.

## 1. Design Goals & Product Contract

- **Keep Live Chat Instant**: Large, multi-step jobs run asynchronously on detached background sessions (`bg:<taskId>`) so the originating DM or authorized group stays unblocked while the user continues chatting.
- **Natural LLM-Driven Updates (No Emoji Ack Spam)**:
  - Calling `start_background_task` returns `{ status: "accepted", taskId, runId, description, note }` immediately so the **LLM itself** writes a natural, human-sounding reply (for example: *"On it — this one's a big one, so I handed it over to the backend (`task-a1b2`) while we keep talking. I'll drop real updates here as it moves along."*).
  - While the task executes, real execution milestones (`turnsUsed`, `currentAction`, `progressNote`) drive throttled, plain-text progress updates (default interval: `40s`).
  - When a task finishes, fails, or times out, Skye delivers a natural, LLM-authored completion update (plus any newly created workspace files) back into the originating chat.
- **Strict Isolation**: Both 1-to-1 DMs and authorized groups may launch background tasks. Every task carries an immutable origin scope (`sessionId`, `channelId`, `chatId`, `canonicalChatId`, `isGroup`, `senderId`, `isSelfChat`, `agentName`). DM-to-group boundaries, pairing security, and scoped memory isolation remain unchanged.

## 2. OpenClaw Alignment Map

| Mechanism | OpenClaw Reference | `@harness/agent-core` Implementation |
| --- | --- | --- |
| 3-tier priority FIFOs + anti-starvation | `src/process/command-queue.state.ts` (`PRIORITY_HEAD_START_MS = 15_000`) | `packages/agent-core/src/gateway/lanes.ts` (`PriorityLaneScheduler`, `compareLaneEntries`) |
| Queue cap + overflow summarization | `src/auto-reply/reply/queue/state.ts` & `enqueue.ts` (`DEFAULT_QUEUE_CAP = 20`) | `PriorityLaneScheduler` (`applyOverflowSummarize`, `protectFromQueueOverflow`, `summarySources`) |
| Mid-run steering admission gate | `src/agents/embedded-agent-runner/run/attempt-steering-admission.ts` | `SteeringGate` (`accepting` → `paused` → `closed` + `withdrawnMail`) + safe-boundary drain in `queryLoop.ts` |
| Non-blocking sub-agent launch | `src/agents/tools/sessions-spawn-tool.ts` (`{ status: "accepted", ... }`) | `start_background_task` in `packages/agent-core/src/gateway/backgroundTasks.ts` |
| Durable task registry & restart recovery | `src/agents/subagents/registry/subagent-registry-lifecycle-persistence.ts` | `BackgroundTaskStore` (`stateEnv`: `gateway/background-tasks.json`; orphaned active tasks become `interrupted` on restore) |
| Pending-work prompt notice | `src/agents/subagents/registry/subagent-pending-notice.ts` | `formatPendingTasksNotice()` injected as dynamic `PromptSection` (`order: 65`) |
| 3-phase completion announce | `src/agents/subagents/announce/subagent-announce-dispatch.ts` | `announceBackgroundTaskResult()`: `steer-primary` → `direct-primary` → `background` queue fallback |

## 3. Priority Lane Math (`lanes.ts`)

Each session lane maintains three FIFO buckets:

- `PRIORITY_FOREGROUND = 1` (live user messages)
- `PRIORITY_NORMAL = 0` (standard work)
- `PRIORITY_BACKGROUND = -1` (background task completion announcements)

Heads of all three buckets are compared using OpenClaw's exact comparator:

```ts
left.enqueuedAt - right.enqueuedAt + (right.priority - left.priority) * 15_000
  || left.sequence - right.sequence
```

A newly arrived foreground message jumps ahead of a background announcement that has been waiting less than 15 seconds. Once a background item waits 15 seconds longer than a newer foreground item, it executes next so background work never starves.

### Overflow Summarization

- Default queue cap per session lane: `DEFAULT_QUEUE_CAP = 20`.
- When full, unprotected entries are evicted first (`background` → `normal` → `foreground`).
- Evicted message previews are appended to `summarySources` and prepended to the next normal/foreground turn as a compact `[Summary of N earlier queued message(s) condensed due to backlog]` block so context is not silently lost.

## 4. Mid-Run Steering Gate (`lanes.ts`, `queryLoop.ts`, `router.ts`)

When a plain-text user message (no attachments, not a control command) arrives while the session has an active turn:

1. `AgentGateway` attempts `activeTurn.steeringGate.tryAdmit(...)`.
2. Inside `queryLoop`:
   - After each tool batch executes, admitted items are drained and appended as `user` messages before the next model turn.
   - Right before returning `completed`, if the gate is still `accepting`, any newly arrived steering items are drained and processed inside the active turn.
3. In `finally`, `steeringGate.close()` permanently seals the gate and returns any unconsumed `withdrawnMail`. Unless the session was `/reset`, `AgentGateway.requeueWithdrawnMail(...)` immediately falls back by enqueueing those messages on the `foreground` priority lane.

## 5. Background Task Lifecycle & Limits (`backgroundTasks.ts`)

- **States**: `queued` → `running` → `completed` | `failed` | `timed_out` | `canceled` | `interrupted`.
- **Persistence**: `gateway/background-tasks.json` inside `stateEnv` (pruned to `MAX_PERSISTED_TASKS = 200`, always keeping active tasks).
- **Restart Recovery**: On `restore()`, any persisted `queued` or `running` task without a live worker transitions to `interrupted` with a timestamped error reason.
- **Safety Limits**:
  - `DEFAULT_MAX_TASKS_PER_CHAT = 3`
  - `DEFAULT_MAX_TASKS_GLOBAL = 6`
  - `DEFAULT_TASK_TIMEOUT_MS = 15 * 60 * 1000` (configurable 1–60 minutes per task)
  - `DEFAULT_TASK_MAX_TURNS = 40` (configurable 5–80 turns per task)
  - `DEFAULT_PROGRESS_INTERVAL_MS = 40_000` (throttles live milestone updates)
- **Per-Turn Tools**:
  - `start_background_task(description, prompt, max_turns?, timeout_minutes?)` — returns `{ status: "accepted", taskId, runId, description, note }` immediately.
  - `list_background_tasks()` — returns active/recent tasks scoped strictly to the current chat.
  - `stop_background_task(task_id)` — cancels an active/queued task scoped strictly to the current chat.

## 6. 3-Phase Completion Announcement (`router.ts`)

When a background task settles:

1. **`steer-primary`**: If the originating chat has an active turn whose `SteeringGate` is `accepting` and there are no attached workspace files requiring direct delivery, the result is injected directly into the active turn so Skye weaves it naturally into her ongoing reply.
2. **`direct-primary`**: If the chat is idle with no pending queue items, Skye composes a concise, plain-text LLM update and sends it directly (with any newly created workspace files attached).
3. **`queued` (background fallback)**: Otherwise, the announcement is enqueued at `PRIORITY_BACKGROUND` behind live foreground messages, guaranteeing delivery without blocking active conversation.

## 7. WhatsApp & Gateway Control Commands

All control commands bypass inbound debouncing and session queues immediately:

| Command | Behavior |
| --- | --- |
| `/tasks` | Lists active and recent background tasks for the current chat only (`taskId`, status, description, elapsed time, step count, progress note). |
| `/stop <taskId>` | Cancels a specific active/queued background task belonging to the current chat. |
| `/stop` | Stops the active foreground reply turn; if background tasks are still running, reports their IDs so the user can cancel any individually. |
| `/reset` / `/new` | Increments the session reset generation, clears pending queued items, aborts any active foreground turn, closes its steering gate without re-queueing, and deletes the checkpoint. |

## 8. HTTP API Endpoints

- `GET /v1/gateway/status` — now includes `activeBackgroundTasksCount`.
- `GET /v1/gateway/tasks` — returns `{ object: "list", data: BackgroundTaskRecord[], activeCount: number }`. Supports optional `?status=` (`all`, `queued`, `running`, `completed`, `failed`, `timed_out`, `canceled`, `interrupted`) and `?sessionId=`.
- `POST /v1/gateway/tasks/:taskId/stop` — cancels a running/queued task (`404` if not found).
- `DELETE /v1/gateway/tasks/:taskId` — dismisses a terminal task record (`404` if not found, `409` if still active).

## 9. Dashboard Panel

The **Apps & Plugins** page includes a single-elevation **Background Tasks** panel using the existing theme tokens (`--bg`, `--panel`, `--raised`, `--hover`, `--line`, `--text`, `--muted`, `--accent`, `--bad`, `--mono` with `tabular-nums`):

- Segmented interactive status filter (`All`, `Running`, `Completed`, `Failed`).
- Compact hairline-divided rows showing monospace task ID, description, unboxed origin/elapsed/steps/progress metadata, explicit text status label, and `Stop` (active) or `Dismiss` (terminal) buttons.
- Polls every `4s` only while at least one task is `queued` or `running`.
- Includes empty, loading skeleton, and inline error-retry states.
