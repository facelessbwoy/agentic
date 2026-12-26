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

### Phase 1 (WhatsApp Reliability Series): Long Tasks Must Not Die
- Replaced the 180s wall-clock kill timer in `packages/agent-core/src/gateway/router.ts` and 2h wall-clock timer in `packages/agent-core/src/gateway/backgroundTasks.ts` with three separate controls:
  - **Model idle timeout** (`DEFAULT_TASK_IDLE_TIMEOUT_MS = 120s`, configurable via `AGENT_IDLE_TIMEOUT_MS`): stops only silent/unresponsive model requests, resets on `turn_start`, `model_chunk`, `tool_progress`, `tool_result`, `compaction`, `recovery`, `subagent_*`, `checkpoint_saved`, and pauses during active `tool_batch_start`.
  - **Per-tool inactivity timeout** (`DEFAULT_TOOL_TIMEOUT_MS = 120s`, configurable via `AGENT_TOOL_TIMEOUT_MS`) in `packages/agent-core/src/tools/orchestrator.ts` & `streamingExecutor.ts`: aborts hung tools cleanly and resets on `onProgress(...)` callbacks so active slow tools continue and `queryLoop` recovers from hung tools.
  - **Generous 48h ceiling** (`DEFAULT_TASK_TIMEOUT_MS = 48h`, configurable via `AGENT_MAX_TOTAL_TIMEOUT_MS`) and configurable soft foreground promotion budget (`AGENT_FOREGROUND_PROMOTE_MS`, default 90s).
- Implemented automatic foreground-to-background promotion (`BackgroundTaskManager.launchFromForeground` and `router.ts` auto-promotion on `maxTurnsPerTurn` or `foregroundPromoteAfterMs` with activity): preserves checkpoint and extracts completed non-repeatable actions (`extractCompletedNonRepeatableActions`) so workers never redo completed side effects and the core chat lane immediately frees up for follow-ups (`"how far?"`, live messages) without `"timed out"` or `"hit my step limit"` replies.
- Added `continue_background_task` tool (`backgroundTasks.ts`), `/continue [taskId] [note]` chat command (`router.ts`, `inboundDebouncer.ts`), partial-result checkpoint summaries on paused/ceiling tasks (`extractPartialResultsSummary`), checkpoint dangling-tool sanitization (`sanitizeLoopStateForResume`), automatic task restoration in `createDefaultGateway().restoreAll()` (`gateway/index.ts`), and Web UI support (`BackgroundTasksPanel`, `types.ts`).
- Verified with fake `LLMProvider` (tested with fakes; not yet tested on real WhatsApp):
  - **54/54** passed across `phase1-long-tasks.test.ts`, `backgroundTasks.test.ts`, `acceptance.test.ts`, `reliability.test.ts`, `gateway.test.ts`, `streaming-orchestration.test.ts`, and `packages/platform/web/src/lib/api.test.ts`.
  - **143/143** passed in `npm --prefix packages/agent-core test`.
  - **0** new TypeScript errors (`web` `tsc --noEmit` = 0, root `npm run lint` = 0, Vite `npm run build` = 0; only pre-existing `packages/agent-core/src/utils/pdfAndOcr.ts` lines 261-262 canvas types remain for Phase 4).

### Phase 2 (WhatsApp Reliability Series): Groups
- **Fixed real symptom (`"@Skye hi"` getting no reply in a 2-member group)**:
  1. `groupSubjectCache` was populated prematurely by `messaging-history.set` and `groups.update` without loading participants, suppressing `sock.groupMetadata()` in `resolveGroupInfo()`. Split metadata freshness into `groupMetadataLoadedAt` (only set when participant metadata is fetched).
  2. LID-only group participant entries (`{ id: '<lid>:<device>@lid' }` without `phoneNumber`) failed bot alias detection when `sock.user.lid` wasn't set. Added `enrichParticipantsWithLidMappings()` via `historyStore.getPnForLid()` and `sock.signalRepository.lidMapping.getPNForLID()`.
  3. Mention token regexes in `media.ts` and `whatsapp/index.ts` missed `@+<digits>` and `@<digits>:<device>` forms; updated to support phone, `+phone`, LID, and `:device` variants plus standalone `/activation` and quoted-bot-reply detection (both `loopGuard.wasSentByAgent` and persistent `historyStore.wasSentByBot`).
  4. Decoupled group access from DM pairing: added separate `groupAllowFrom` and `groupActivation` (`'mention' | 'always'`, per-channel and per-group) in `PairingStore` (`pairing.ts`) so DM `allowFrom`, `dmPolicy: 'open'`, and DM pairing approvals never authorize groups; added `group_activation`, `group_allow`, and `remove_group_allow` HTTP actions in `routes/gateway.ts`, `/activation mention|always` in `router.ts`/`inboundDebouncer.ts`, and matching Web UI controls in `PairingApprovalList` (`packages/platform/web/src/components/apps/pairingApprovalList.tsx`, `lib/types.ts`, `lib/api.ts`).
- **Context, isolation, attribution, and anti-loop hardening**:
  - Unmentioned group messages are recorded with `wasMentioned: false`, formatted with `- unmentioned` and `[Unmentioned / ... group messages ... (background context only)]:` headers in `router.ts`, and strictly scoped per group session (`gw:whatsapp:<groupJid>`) with zero DM memory (`MEMORY.md`, `topics/`, scoped DM memory) or cross-chat history leakage.
  - Sender names resolve via `pushName -> directory -> groupMetadata.participants` fallback; manual `fromMe` phone-owner messages in groups are stored in `user` role as `[Owner (sent from phone)]` / `Account owner (phone)` and never impersonate `agentName`, nor auto-trigger `'always'` mode (`!key?.fromMe` + `owner_phone_message_not_mentioned`).
  - Dropped group messages now log structured `dropped` reasons via `GatewayLogger` (`broadcast_ignored`, `agent_echo_suppressed`, `self_sender_ignored`, `history_replay_ignored`, `group_disabled`, `group_not_allowlisted`, `group_sender_not_allowlisted`, `not_mentioned`, `owner_phone_message_not_mentioned`, `empty_message`), and early `preAccess` rejection runs before downloading attachments or sending `composing` presence.
  - Persistent bot-sent IDs (`botSentIds`, cap 5,000 in `history.ts`), `5,000`-ID `loopGuard.ts` cache + 20-minute normalized outbound text echo TTL, `@status` broadcast filtering, 60-second `append` replay cutoff, and inbound `messageId` deduplication (`processedInboundIds` + `wasDelivered`) prevent self-replies and post-reconnect spam.
- Verified **with fakes** (not yet tested on real WhatsApp):
  - `packages/agent-core/src/gateway/phase2-groups.test.ts` (written failing-first for each bug, then verified passing): **4/4** passed.
  - Combined `phase2-groups.test.ts` + `gateway.test.ts`: **28/28** passed.
  - `npm --prefix packages/agent-core test`: **147/147** passed (`0` failures).
  - `npx tsc -p packages/platform/web/tsconfig.json --noEmit`: `0` errors; `packages/agent-core/tsconfig.json`: `0` new errors (only pre-existing `pdfAndOcr.ts:261-262`).

### Phase 3 (WhatsApp Reliability Series): View-once, Media, and Files
- **Wrapper, media type, and quoted-reply extraction (`packages/agent-core/src/gateway/channels/whatsapp/media.ts`)**:
  - Unwraps `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage`, `protocolMessage` edits (`type: 14`), `groupStatusMessage` / `V2`, `pollCreationOptionImageMessage`, `botInvokeMessage`, `associatedChildMessage`, `audioStickerMessage`, and `buttonsMessage` / `templateMessage` / `interactiveMessage.header` (preserving header media).
  - Supports image, video (including `ptvMessage`), audio/voice notes (`ptt`), document, sticker (`stickerMessage`, `animated`), contact/location summaries, and recursive quoted message + quoted media extraction (`fromQuoted: true`, preserving `viewOnce`/`ephemeral`).
  - Added `downloadWhatsappAttachmentsDetailed()` with bounded size (`mediaMaxMb`, default 50 MB), 4-minute timeout, `reuploadRequest` (`sock.updateMediaMessage`), non-media URL host guard, direct-to-quoted fallback, and `[whatsapp attachment unavailable: ...]` notice so failed media-only messages are never silently dropped.
  - Added native outbound WhatsApp delivery for `{ sticker }`, `{ audio, ptt }` (with caption sent separately), `{ video }`, `{ image }`, and `{ document }`.
- **Strict view-once privacy**:
  - `whatsapp/index.ts` skips `WhatsappHistoryStore.recordMessages` for all view-once messages (captions and placeholders never persisted).
  - `router.ts` keeps view-once images and (on Gemini, ≤ 20 MiB) view-once audio/video strictly in memory (`ephemeral: true`), never writing to `uploads/`, `uploads-meta.json`, or `uploads/channel-media/`.
  - `scrubEphemeralMediaFromState()` scrubs both view-once `image` blocks and `ephemeral: true` `media` blocks post-turn AND inside `promoteActiveTurnToBackground()` before handing checkpoints to background workers or re-saving foreground state.
  - `sendFile.ts` explicitly refuses view-once filenames (`whatsapp-view-once*`, `view-once`) with a privacy refusal before directory/state checks.
- **Unified uploads & live image-path fixes (post-Phase 3, before Phase 4)**:
  - Retired the separate `packages/agent-core/src/gateway/mediaStaging.ts` (`uploads/channel-media/`) pipeline and routed all non-view-once WhatsApp/gateway uploads directly through **`processAndStageUpload` + `buildAttachmentContext`** in `packages/agent-core/src/api/service/files.ts` → **`uploads/` + `uploads-meta.json`** (same pipeline as Web `/v1/files`).
  - Added opt-in `allowChannelMedia`, `maxBytes`, and `attachmentMeta` (`ptt`, `ptv`, `animated`) to `processAndStageUpload` and `'audio' | 'video' | 'office'` support to `UploadedFileCategory` + `buildAttachmentContext`. Default Web `/v1/files` rejections (`file-security.test.ts`) remain 100% strict and unchanged; executables, double-executable extensions, SQLite blobs, non-Office CFBF, and unsupported archives remain blocked in both modes.
  - When `allowChannelMedia: true`, mismatched image/PDF extensions from WhatsApp (e.g. PNG/WebP bytes named `.jpg`) are rewritten to match detected magic bytes instead of throwing HTTP 415.
  - Fixed a **real crash bug in `gateway/channels/whatsapp/media.ts`**: Baileys calls `ctx.logger.info(...)` before invoking `ctx.reuploadRequest(msg)` on HTTP 404/410 media responses (common for forwarded/expired photos); omitting `logger` caused `TypeError: Cannot read properties of undefined (reading 'info')`. Added `createBaileysDownloadContext()` with a safe pino-compatible no-op `logger` and lowered `DEFAULT_WHATSAPP_DOWNLOAD_TIMEOUT_MS` from 4 minutes to 45 seconds.
  - Reordered `router.ts` content blocks so attached media/images appear **before** user caption text (matching `api/service/routes/chat.ts`), added privacy-safe `visionEnabled` / `imageBlockCount` / `mediaBlockCount` / `attachmentErrorCount` metadata to `model_request` logs, and added concise WhatsApp prompt guidance to answer attached photo questions directly in one reply.
  - View-once media remains strictly in memory (never written to `uploads/` or `uploads-meta.json`, scrubbed from checkpoints and background promotions).
- Verified **with fakes** (not yet tested on real WhatsApp):
  - `packages/agent-core/src/gateway/whatsapp-uploads.test.ts` (new failing-first suite for unified `uploads/` + `uploads-meta.json`, mismatched image ext, 1-turn fresh & resumed image Q&A, strict Web vs channel mode, and Baileys `reuploadRequest` logger safety): **3/3** passed.
  - `packages/agent-core/src/gateway/phase3-media-files.test.ts`: **6/6** passed.
  - `npm --prefix packages/agent-core test`: **156/156** passed (`0` failures).
  - `npx tsc -p packages/platform/web/tsconfig.json --noEmit`: `0` errors; `packages/agent-core/tsconfig.json`: `0` new errors (only pre-existing `memory/tokenEstimator.ts:39` and `utils/pdfAndOcr.ts:261-262`).

### Phase 4: PDFs & Office Documents via Worker + Non-Recoverable Provider Error Steering
- **Blank state reset**: Cleared `.agent-state/.agent/checkpoints`, `.agent-state/.agent/memory`, `.agent-state/.agent-tmp`, `.agent-state/uploads-meta.json`, `.agent-state/gateway/background-tasks.json`, `.agent-state/gateway/whatsapp-history`, and `uploads/*` (kept WhatsApp auth & pairing config intact).
- **Non-recoverable provider & upload error steering (`prompts/attachments.ts`, `loop/queryLoop.ts`, `gateway/router.ts`)**:
  - Added `classifyProviderMediaError()` (`rate_limit`, `safety_blocked`, `unsupported_media`, `payload_too_large`, `invalid_request`, `upstream_error`, `fatal`) and `formatProviderErrorForSteering()` in `queryLoop.ts`. Checks `rate_limit` and `safety_blocked` signals before `authentication` so HTTP 403 safety/policy blocks are recovered properly instead of treated as auth failures.
  - Generalized fallback recovery from images-only to `image`, `document` (PDF), `media` (audio/video), and `tool_result.images`, adding `formatMediaUnavailableReminder()` with explicit steering instructions not to retry blindly or launch background tasks. Skips slow offline OCR on `rate_limit`/`safety_blocked` errors.
  - Exhausted `429` rate limits return a clean steering error message (without spinning on the same rate-limited provider).
  - Wrapped `attachmentErrors` in `router.ts` inside `<system-reminder>` steering instructions.
- **Document worker & Office extraction (`utils/pdfAndOcr.ts`, `utils/documentExtract.ts`, `utils/documentWorkerEntry.ts`, `utils/documentWorker.ts`, `tools/primitives/read/pdfReader.ts`, `api/service/files.ts`)**:
  - Fixed the 2 pre-existing `tsc` errors in `pdfAndOcr.ts(261-262)` (`HTMLCanvasElement`/`CanvasRenderingContext2D`).
  - Added `isEncryptedPdfBuffer()` and bounded `MAX_PDF_EXTRACT_PAGES = 100`; `pdfReader.ts` now returns an explicit encrypted/password-protected message on `/Encrypt` PDFs.
  - Added pure-TS bounded Office OpenXML / OpenDocument text extractor (`documentExtract.ts`) for `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, and `.odp`, reusing `zipReader.ts`.
  - Added dedicated Node.js `worker_threads` document worker (`documentWorkerEntry.ts` + `documentWorker.ts`) with per-job timeouts (`30s` PDF, `15s` Office), hung-worker termination, `1.5s` idle auto-shutdown timer (clean process exit), and `tsx`/compiled `dist/` resolution; wired `pdfReader.ts` and `api/service/files.ts` (`buildAttachmentContext` for `category: 'office'`) to run through the worker off the main event loop.
  - **Large scanned PDFs (`>= 5` pages)**: On initial upload/context build, bypasses `pdftoppm` and bulky multi-page image blocks, runs local OCR in the worker on **page 1 only**, sends text-only OCR output (so text-only models work seamlessly too), and instructs the LLM via `<system-reminder>` to use `read({ path, pages: "2-6" })` (max 10 pages per call) to run local OCR on the remaining pages as needed. Follow-up `read` calls with `pages` ranges on those PDFs also return local OCR text only. Regular image uploads still go directly to vision-capable LLMs (with OCR fallback).
- **Verified with fakes** (Gemini tested live by user for media/uploads; Phase 4 worker/steering/large-scanned-PDF not yet tested on real WhatsApp):
  - `packages/agent-core/src/gateway/phase4-documents-worker.test.ts`: **5/5** passed (including real 6-page scanned PDF OCR on page 1 + follow-up page 2 range read).
  - `npm --prefix packages/agent-core test`: **161/161** passed (`0` failures, clean exit in ~27s).
  - `npx tsc -p packages/agent-core/tsconfig.json --noEmit`: `pdfAndOcr.ts` errors eliminated; only pre-existing `memory/tokenEstimator.ts:39` remains.

### Phase 5 (WhatsApp Reliability Series): Status, Delivery & Progress Drafts
- **OpenClaw reference note**: Raw GitHub files (`extensions/whatsapp/src/auto-reply/deliver-reply.ts`, `auto-reply/monitor/{ack-reaction,status-reaction,process-message}.ts`, `inbound/send-api.ts`, `document-filename.ts`, `docs/concepts/progress-drafts.md`) could not be fetched directly from this offline container; designs follow OpenClaw doc/issue summaries (group reaction `key.participant` preservation, single active emoji reaction replacement, single rolling editable progress draft).
- **Document filename sanitization & quoted reply threading (`packages/agent-core/src/gateway/channels/whatsapp/media.ts`)**:
  - Added `sanitizeWhatsappDocumentFilename(rawFilename, mimeType)`: strips path traversal/control characters, appends default extension from MIME type when missing, and caps length at 120 chars while preserving the extension.
  - Added `sendWithOptionalQuote()` and optional `quotedMessage?: WAMessage` on `sendWhatsappOutbound` so replies quote the triggering message on the first chunk/attachment/poll and cleanly fall back without `{ quoted }` if Baileys rejects quoting.
- **Debounced status reactions & editable progress drafts (`packages/agent-core/src/gateway/channels/whatsapp/status.ts`, `types.ts`, `pairingAuth.ts`, `whatsapp/index.ts`, `router.ts`)**:
  - Added `StatusReactionMode = 'off' | 'ack' | 'status'` (default `'status'`) and `progressDrafts: boolean` (default `true`), persisted in `whatsapp-meta.json`.
  - Added `createWhatsappStatusReactionController()` (default `delayMs = 800`, serialized queue, preserves full `WAMessage['key']` including `participant` for groups, avoids flicker on fast turns) and `createWhatsappProgressDraftController()` (default `delayMs = 4_000`, `minEditIntervalMs = 2_000`, edits one `{ text, edit: draftKey }` message in place, finalizes with final text without duplicates).
  - Bounded `recentInboundMessages` cache (`500` entries) and wired `beginTurnFeedback()` on `AgentGateway` (`onToolStart` using `ToolCallStartChunk.toolName`, `onStage` on `tool_progress`/`compaction`, single-chunk text-only in-place draft edit on `onFinalReply` logged with `editedDraft: true`, and `onComplete` outcome in `finally`).
  - Fixed a real bug caught by `tsc`/`lint_applet` in `router.ts` (`ev.chunk.name` → `ev.chunk.toolName` on `tool_call_start` chunks).
- **API & Web UI (`packages/agent-core/src/api/service/routes/gateway.ts`, `packages/platform/web/src/lib/types.ts`, `components/apps/whatsappPairingCard.tsx`, `components/apps/appDetailView.tsx`)**:
  - `POST /v1/gateway/channels/whatsapp/connect` validates and persists `statusReactions` (`off | ack | status`) and `progressDrafts` (`boolean`) without restarting an active socket on metadata-only updates.
  - Added connected-state Status Reactions and Live Progress Drafts controls in `WhatsappPairingCard` and updated `CHANNEL_CAPABILITIES.whatsapp` in `appDetailView.tsx` to match Phase 1–5 behavior.
- **Verified with fakes** (not yet tested on real WhatsApp):
  - `packages/agent-core/src/gateway/phase5-status-delivery.test.ts` (written failing-first before creating `status.ts`): **5/5** passed (filename sanitization, quoted reply + fallback, group-safe status reactions with `participant`, editable progress draft lifecycle, `AgentGateway` `tool_call_start`→`onToolStart` / `onFinalReply` / `onComplete` + persisted settings round-trip).
  - `npm --prefix packages/agent-core test`: **166/166** passed (`0` failures, exited cleanly in ~25.8s).
  - `npx tsc -p packages/agent-core/tsconfig.json --noEmit`: `0` new errors (only pre-existing `memory/tokenEstimator.ts:39`).
  - `npx tsc -p packages/platform/web/tsconfig.json --noEmit`: `0` errors (`WEB_TSC_OK`).
  - `compile_applet` succeeded (`Build succeeded`).

### Phase 6 (WhatsApp Reliability Series): Repo Cleanup, Scripts & Module Splits
- **Fixed last TypeScript error in repo (`packages/agent-core/src/memory/tokenEstimator.ts`)**:
  - Handled `case 'media':` in `estimateContentBlockTokens()` for audio/video `MediaContentBlock`s (`IMAGE_PLACEHOLDER_TOKENS` for audio, `2x` for video + metadata text), eliminating the pre-existing `TS2366` error so root `lint` and full workspace `typecheck` pass with **0 errors**.
  - Extended `packages/agent-core/src/memory/memory.test.ts` to assert audio and video `media` token estimation.
- **Scripts, gitignore, barrel exports & test hygiene**:
  - Added `uploads/` to `.gitignore` alongside `.agent-state/`.
  - Added `"test"` script to `packages/platform/web/package.json` (`tsx --test src/**/*.test.ts`).
  - Added root `"typecheck"` (`agent-core` + `web` + root `tsc --noEmit`) and `"test"` (`agent-core` + `web`) scripts in `package.json`.
  - Exported `./channels/whatsapp/outbound.js` and `./channels/whatsapp/status.js` from `packages/agent-core/src/gateway/index.ts`.
  - Added `maxRetries: 5, retryDelay: 50` to `rm(..., { recursive: true, force: true })` cleanup calls in `packages/agent-core/src/gateway/gateway.test.ts` to prevent intermittent `ENOTEMPTY` teardown races.
- **Clean zero-regression module splits (100% re-exports preserved)**:
  - Extracted `packages/agent-core/src/gateway/channels/whatsapp/outbound.ts` (mention rewriting, document filename sanitization, quoted reply threading, chunked text/media/poll delivery) from `whatsapp/media.ts` (1,170 → ~790 lines), removing dead duplicate helpers.
  - Extracted `packages/agent-core/src/gateway/backgroundTaskTools.ts` (`createBackgroundTaskTools`, `formatDurationShort`) from `backgroundTasks.ts` (2,319 → ~2,010 lines) with zero circular runtime dependencies.
- **Verification (with fakes; not yet tested on real WhatsApp)**:
  - `npm test`: **169/169** passed (**166/166** `@harness/agent-core` + **3/3** `@harness/platform-web`, `0` failures).
  - `npm run typecheck`: **0 errors** across `agent-core`, `web`, and root.
  - `compile_applet` & `lint_applet`: **0 errors**.

### Phase 0 (Memory & Temporal Upgrade): Foundation & Bug Fixes
- **Timezone validation & helper (`packages/agent-core/src/utils/timezone.ts`)**: Added `DEFAULT_TIMEZONE` (`'Africa/Kampala'`), `getConfiguredDefaultTimezone()` (`AGENT_DEFAULT_TIMEZONE` → `TZ` → `'Africa/Kampala'`), `isValidIanaTimezone()`, `normalizeIanaTimezone()`, `formatLocalDateTimeParts()`, `formatLocalDateYYYYMMDD()`, and `formatLocalDayAndDate()`.
- **System prompt local date (`packages/agent-core/src/prompts/defaults.ts`)**: Fixed the UTC-shift bug by resolving `Today's date` from local calendar parts (`formatLocalDayAndDate`) in the configured/user timezone rather than UTC (`toISOString().slice(0, 10)`), without including exact clock times (preserving prompt-cache prefix stability).
- **`autoDream` local date & consolidation window (`packages/agent-core/src/memory/manager.ts`)**: Fixed `runAutoDream` to compute local `YYYY-MM-DD` dates in `options.timezone` / configured timezone instead of UTC when consolidating sessions.
- **WhatsApp progress-draft race fix (`packages/agent-core/src/gateway/channels/whatsapp/status.ts`)**: Serialized `sendNewDraft` behind a pending promise lock (`draftPromise`) and added `closed` checks after `await sendFn(...)` so slow initial sends cannot race with finalization/updates and emit duplicate bubbles or require extra deletions.
- **Recursive test discovery**: Updated `package.json` test scripts in `packages/agent-core` and `packages/platform/web` to walk subdirectories recursively so nested `tests/**/*.test.ts` suites execute cleanly.

### Phase 0.25 (Memory & Temporal Upgrade): Live `getTime` Tool & Tool Progress UI
- **`getTime` primitive tool (`packages/agent-core/src/tools/primitives/get-time/`)**:
  - Added read-only, concurrency-safe `getTimeTool` (`name: 'getTime'`) supporting structured local/target `ianaTimezone` and Open-Meteo place `location` lookup (`resolveLocationTimezone()`), plus UTC epoch, UNIX timestamp, day-of-week, UTC offset, DST status, and optional target-timezone comparison.
  - Registered `getTime` in `packages/agent-core/src/tools/index.ts`, added per-tool progress labeling (`Checking the time...`, `Fetching live time data...` with Web SSE `agent.tool_progress` dispatch + `ToolCall.tsx` display) and system prompt guidance.
  - **Open-Meteo licensing note**: Place lookup calls Open-Meteo geocoding (`geocoding-api.open-meteo.com`, free non-commercial CC-BY 4.0) unless `OPEN_METEO_API_KEY` is configured (`customer-geocoding-api.open-meteo.com` commercial endpoint).
- **Verified with fakes/mocks** (not tested live against external Open-Meteo network):
  - `packages/agent-core/tests/tools/get-time.test.ts` and `packages/platform/web/src/state/reducer.test.ts` passed.

### Phase 0.5 (Memory & Temporal Upgrade): User Location, Local Dates, Web Search Locale & Settings UI
- **Per-user privacy-preserving location store (`packages/agent-core/src/utils/userLocation.ts`)**:
  - Added `UserLocationStore` persisting per-user records in `.agent-state/user-locations.json` via `atomicWriteJson` (keyed by isolated `user:<id>`, `whatsapp:...`, or `web:owner`), never logging or persisting raw IP addresses.
  - Implemented 5-provider HTTPS GeoIP chain (`freeipapi.com`, `get.geojs.io`, `api.ipapi.is`, `api.ipquery.io`, `api.ip.sb` — substituting `api.ipapi.is`, `api.ipquery.io`, and `api.ip.sb` for `ipwho.is` [non-commercial], `ipapi.co` [non-commercial + key], and `ipinfo.io` [token required; Lite lacks city/currency]), with 3s timeouts, 60-minute HTTP 429 cooldowns, 24h in-memory cache, `isPublicIp()` private/loopback guard, and `AGENT_TRUST_PROXY` / `AGENT_TRUSTED_PROXIES` proxy header verification (`extractClientIp()`).
  - Enforced strict precedence (`user_stated` > `manual_setting` > `ip_lookup` > default timezone only) and explicit `ipLookupOptOut`.
- **Per-turn engine, gateway & location-aware `web_search` (`loop/engine.ts`, `prompts/defaults.ts`, `tools/primitives/web-search/`, `gateway/router.ts`, `gateway/backgroundTasks.ts`)**:
  - Passed per-turn `userTimezone` and `userLocation` into system prompts (`Known user location:` context) and ephemeral per-turn `web_search` descriptions (`buildWebSearchPrompt()`) without mutating shared `AgentEngine` state, enforcing local pricing/currency/unit preference rules when location is known and avoiding invented locations when unknown.
  - Isolated group chats (`isGroup: true`) so DM/owner location never leaks into group turns or background workers, and never inferred location from WhatsApp phone country codes.
- **HTTP `/v1/location` API & Web UI (`api/service/routes/location.ts`, `routes/chat.ts`, `routes/heartbeat.ts`, `SettingsDialog.tsx`)**:
  - Added `GET /v1/location`, `PUT /v1/location`, and `DELETE /v1/location` with IANA timezone, 2-letter country code, 3-letter currency, and `ipLookupOptOut` validation.
  - Added `"Location & Timezone"` section in Web Settings (`packages/platform/web/src/components/SettingsDialog.tsx`) with city, region, country, country code, IANA timezone (`<datalist>`), currency, opt-out toggle, privacy notice, and Save / Clear / Retry actions.
  - Updated `.env.example` with `AGENT_DEFAULT_TIMEZONE=`, `AGENT_TRUST_PROXY=`, `AGENT_TRUSTED_PROXIES=`, and `OPEN_METEO_API_KEY=`.
- **Verification**:
  - **Tested with fakes/mocks (not live GeoIP/Open-Meteo/WhatsApp)**:
    - `packages/agent-core/tests/utils/user-location.test.ts`: **7/7** subtests passed (GeoIP 5-provider chain/cooldown/timeout/cache, private & spoofed `X-Forwarded-For` protection, priority & opt-out, per-user HTTP isolation, WhatsApp group/phone isolation, midnight rollover across `Africa/Kampala` / `America/New_York` / `UTC`, `/v1/location` CRUD + validation).
    - `npm run typecheck` (`0` errors), `npm test` (**212/212** `@harness/agent-core` across 17 suites + **4/4** `@harness/platform-web` across 2 suites), `npm run build` (`vite build` succeeded), `compile_applet` & `lint_applet` (`0` errors).
  - **Tested live in headless Chromium (`playwright-cli` on `http://localhost:3000`)**:
    - Verified Settings `Location & Timezone` save/persist across reopen, invalid timezone validation alert (`400 Bad Request` / `role="alert"`), `ipLookupOptOut` toggle, Clear location, desktop (`1440x900`) layout, and responsive mobile (`390x844`) reflow with zero horizontal overflow.

## Next / Manual Follow-ups
- **Phases 0–0.5 complete.** Stop before Phases 1–4 (memory repository / `USER.md` / `SOUL.md` not started yet).
- No `.git` directory is present in this container; run `git status`, `git add`, `git commit`, and `git push` from your local git checkout outside the container (and run `git rm -r --cached .agent-state uploads` if previously tracked).
- Live-test real GeoIP providers (`GET /v1/location`), Open-Meteo `getTime({ location })`, and real WhatsApp message handling outside the offline test mocks when deploying.

## Open Problems
- Large orchestration modules (`backgroundTasks.ts`, `whatsapp/index.ts`, `router.ts`, `api/service/files.ts`) remain >1,000 lines and can be decomposed further in future focused refactors if desired.
- External network calls (`getTime` Open-Meteo place lookup and 5-provider GeoIP lookup) were verified via mocked `fetch` tests rather than live external traffic inside this container; live WhatsApp message delivery/reactions were not exercised here.


