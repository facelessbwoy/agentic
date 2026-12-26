# Progress

## Done

### Phase 1: Safety
- Added `.agent-state/` to `.gitignore`.
- Removed automatic workspace diffing/attachment (`snapshotWorkspaceFiles` / `collectCreatedWorkspaceFiles` in `router.ts`, `snapshotFiles` / `diffCreatedFiles` in `backgroundTasks.ts`).
- Replaced with explicit `send_file(path, caption?)` tool (`packages/agent-core/src/gateway/sendFile.ts`) enforcing `fs.realpath` symlink-escape checks (skipped for `InMemoryExecutionEnvironment`), workspace confinement, 15 MB per file, 5 files per turn, and denylisting `.git`, `node_modules` at any depth, `.agent`, `.agent-state`, auth directories, `stateEnv.cwd`, `.env*`, keys, certificates, and credential files.
- Verified via `packages/agent-core/src/gateway/sendFile.test.ts`.

### Phase 2: Reliability & Observability
- Added structured, privacy-safe logger (`packages/agent-core/src/gateway/logger.ts`) with correlation IDs, phone/JID redaction, secret sanitization, bounded error ring buffer, timing summaries (`debounce`, `setup`, `ttft`, `tools`, `send`, `total`), and `getHealthSnapshot()`.
- Wired `onTurnError` and shared `GatewayLogger` in `createDefaultGateway()`.
- Added `Promise.race` turn timeout covering model discovery, setup, history, and streaming; added delivery retry with exponential backoff.
- Retained drained steering items in `SteeringGate` and requeued drained `user` messages when a turn fails or times out.
- Added 8-second `"composing"` presence keepalive in WhatsApp adapter.
- Verified via `packages/agent-core/src/gateway/reliability.test.ts`.

### Phase 3: Coordinator Mode & Background Agent
- Added atomic file persistence helper (`packages/agent-core/src/gateway/atomicWrite.ts`).
- Added channel-independent role prompts (`packages/agent-core/src/gateway/coordinatorPrompts.ts`): `CORE_COORDINATOR_PROMPT_TEXT` and `BACKGROUND_WORKER_PROMPT_TEXT`.
- Extended `AgentEngine` (`packages/agent-core/src/loop/engine.ts`) with optional `env` and `excludedToolNames`.
- Upgraded `BackgroundTaskManager` (`packages/agent-core/src/gateway/backgroundTasks.ts`): structured briefs, isolated `tasks/<taskId>/` working directories, two-way persisted mailbox, `report_progress` / `ask_core` worker tools, `start_background_task` / `send_to_task` / `get_task_status` / `list_background_tasks` / `stop_background_task` coordinator tools, checkpoint-based restart recovery with non-idempotent safety notice, `paused_limit` / `continueTask()`, strict per-chat scoping, and `subscribe()` live event stream.
- Restored backward-compatible `status` filter on `listTasks()` and `{ dismissed, reason }` return shape on `dismissTask()`.
- Refactored `AgentGateway` (`packages/agent-core/src/gateway/router.ts`) so Core owns all user-facing messages (`handleInternalBackgroundEvent()` queues milestone/question/settled/interrupted events on the chat lane), with `coreModelTarget` / `workerModelTarget` and `discoverDefaultModelCached()`.

### Phase 4: API & Web UI
- Updated `packages/agent-core/src/api/service/routes/gateway.ts` and `index.ts` (all `/v1/*` Bearer authenticated):
  - Added `health` and `recentErrors` to `GET /v1/gateway/status`.
  - Added `paused_limit` status support.
  - Added `GET /v1/gateway/tasks/stream` (SSE with initial snapshot, live task updates, heartbeat, cleanup on close).
  - Added `GET /v1/gateway/tasks/:taskId`, `POST /v1/gateway/tasks/:taskId/message`, and `POST /v1/gateway/tasks/:taskId/continue`.
- Updated Web UI (`packages/platform/web/src/lib/types.ts`, `lib/api.ts`, `components/apps/backgroundTasksPanel.tsx`, `pages/AppsPage.tsx`, `styles/mobile/apps.css`, `styles/desktop/apps.css`):
  - Fetch-based Bearer-authenticated SSE client (`subscribeBackgroundTasks`) with automatic polling fallback.
  - Gateway Health & Last Error card on Apps page.
  - Background task detail view with structured brief, milestone progress timeline, two-way mailbox thread, send-to-task composer, and Stop/Continue/Dismiss actions.

### Phase 5: Speed
- Lowered `DEFAULT_INBOUND_DEBOUNCE_MS` in `packages/agent-core/src/gateway/channels/inboundDebouncer.ts` from `2000` ms to `800` ms.
- Wired `AGENT_CORE_MODEL` and `AGENT_WORKER_MODEL` env vars in `packages/agent-core/src/api/service/index.ts` and documented them in `.env.example`.
- Benchmarked pre-turn overhead on this 273-file workspace:
  - Workspace scans (2x/turn): **15.34 ms → 0 ms**
  - Inbound debounce wait: **2000 ms → 800 ms** (**1200 ms saved**)
  - Combined pre-turn savings (excl. remote model discovery): **1215.34 ms** per WhatsApp turn.

### Acceptance Tests
- Added `packages/agent-core/src/gateway/acceptance.test.ts` covering coordinator handoff while running, concurrent chat replies, real milestone status without pausing worker, `send_to_task` delivery into final result, single Core completion announcement, hung provider timeout + recovery, checkpoint restart recovery & honest uncheckpointed interruption, strict cross-chat isolation, and `send_file` path rejection.
- Passed **40/40** gateway tests and **23/23** core/loop/coordinator/API/file-security tests (**63/63 total**).

## Next / Manual Follow-ups
- Run `git rm -r --cached .agent-state` in your local git clone (no `.git` directory is present in this container). **Git history still holds old `.agent-state/` files** — rotate any leaked WhatsApp credentials and purge history if sharing the repo.
- Live-test with a real WhatsApp account and LLM provider using the manual test script (could not be tested inside this container without live WhatsApp Baileys network/phone access).

## Open Problems
- Pre-existing occasional `ENOTEMPTY` teardown race on `rm(rootDir)` in `gateway.test.ts` ("WhatsAppChannelAdapter debounces DM bursts...") when fire-and-forget history writes outlive test teardown (did not occur in the final 40/40 pass).
- Real WhatsApp network delivery, pairing QR/code flow, and live LLM tool-calling behavior cannot be verified in this offline container.
