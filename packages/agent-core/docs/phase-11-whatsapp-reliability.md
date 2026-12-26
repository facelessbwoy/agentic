# Phase 11 — WhatsApp Gateway Reliability & Clean Architecture

## Phase 1: Long Tasks Must Not Die

### Problem Summary
Previously, foreground gateway turns enforced a hard `180s` wall-clock timeout (`turnTimeoutMs`) and `6`-step cap (`maxTurnsPerTurn`) in `packages/agent-core/src/gateway/router.ts`, returning `"timed out"` or `"I hit my step limit on that task before finishing"` even when the model or tools were making active progress. Similarly, `ToolOrchestrator` lacked a per-tool inactivity timeout, `BackgroundTaskManager` enforced a hard `2h` wall-clock timeout without idle detection or checkpoint-based continuation tools, and `createDefaultGateway().restoreAll()` did not invoke `backgroundTasks.restore()`.

### Design Implemented
1. **Three Distinct Timeouts (OpenClaw-inspired)**:
   - **Model Idle Timeout (`idleTimeoutMs`, default `120s`)**: Stops only silent/hung LLM calls. Resets on `turn_start`, `model_chunk`, `tool_progress`, `tool_result`, `compaction`, `recovery`, `subagent_*`, and `checkpoint_saved`, and pauses during `tool_batch_start` while `ToolOrchestrator` monitors tools.
   - **Per-Tool Inactivity Timeout (`toolTimeoutMs`, default `120s`)**: Enforced per tool execution inside `orchestrator.ts` via an `AbortController` and timer reset on `ctx.onProgress(...)`, emitted cleanly as `tool_progress` LoopEvents. Hung tools fail with an error tool result so the loop can recover.
   - **Generous Total Ceiling (`maxTotalTimeoutMs`, default `48h`)**: Prevents runaway processes; triggers clean pause/promotion with saved partial progress instead of losing work.
2. **Automatic Foreground-to-Background Promotion**:
   - When a foreground user turn hits `maxTurnsPerTurn` or remains active past `foregroundPromoteAfterMs` (default `90s`), `AgentGateway` captures the latest checkpoint, extracts completed non-read-only tool calls via `extractCompletedNonRepeatableActions()`, promotes the session to `BackgroundTaskManager.launchFromForeground()`, and places the foreground chat session back onto a clean assistant turn.
   - The foreground chat lane stays immediately responsive for `"how far?"` status checks and concurrent messages.
3. **Checkpoint Partial Results, `/continue`, and Restart Restoration**:
   - Background tasks pausing on step budget (`paused_limit`) or ceiling extract partial progress summaries (`extractPartialResultsSummary`) and sanitize dangling checkpoints (`sanitizeLoopStateForResume`).
   - Users and the Coordinator can resume paused/timed-out/failed tasks via `continue_background_task` or `/continue [taskId] [note]`.
   - `createDefaultGateway().restoreAll()` now calls `gateway.backgroundTasks.restore()` so interrupted active workers resume cleanly on server startup with non-idempotent safety warnings.

### Verification (Fakes Only — Not Yet Tested on Real WhatsApp)
- `packages/agent-core/src/gateway/phase1-long-tasks.test.ts`: 5/5 tests passing.
- Combined Phase 1 + Gateway + Streaming Tool + Web API tests: 54/54 passing.
- `packages/agent-core` test suite: 143/143 passing.
- Web `tsc --noEmit`, root `npm run lint`, and Vite `npm run build` all pass with exit code `0`. (`packages/agent-core/tsconfig.json` has 0 new errors; pre-existing `pdfAndOcr.ts` canvas type errors remain scheduled for Phase 4.)

---

## Phase 2: WhatsApp Groups

### Comparison & Root Cause Summary

| Behaviour | Before (Ours) | OpenClaw Reference | Root Cause & Fix Implemented | File(s) |
|---|---|---|---|---|
| 2-member group `@Skye hi` (`group_metadata` & allowlist) | `groups.update` / `messaging-history.set` warmed `groupSubjectCache` without participants, suppressing `sock.groupMetadata()`; default `groupPolicy: 'allowlist'` lacked separate `groupAllowFrom` and had empty `allowedGroups` | Metadata cache tracks participant freshness separately; group access separates group allowlist from sender allowlist and DM pairing | Split `groupMetadataLoadedAt` from `groupSubjectCache`; added `enrichParticipantsWithLidMappings()`; added HTTP/UI group allowlist + `groupAllowFrom` + `groupActivation` | `whatsapp/index.ts`, `pairing.ts`, `routes/gateway.ts`, `pairingApprovalList.tsx` |
| Mention & reply detection (PN, LID, `:device`) | Missed `@+<digits>`, `:device` suffixes on LID/PN tokens, and failed when bot LID/PN alias wasn't resolved | Normalizes PN/LID + `:device` tokens, resolves LID↔PN mappings, checks `mentionedJid` + quoted bot replies | Normalized `@+?<id>(:\d+)?`, resolved LID↔PN via `historyStore` & `lidMapping.getPNForLID`, checked `loopGuard` + `historyStore.wasSentByBot` for quoted bot messages | `whatsapp/index.ts`, `whatsapp/media.ts`, `whatsapp/history.ts` |
| Group allowlist vs DM pairing | `checkAccess` fell back to DM `allowFrom` / `dmPolicy: 'open'` for group senders | Strictly independent `groupAllowFrom` and `groupPolicy`; DM pairing never authorizes groups | Decoupled `checkAccess(isGroup: true)` in `PairingStore` to evaluate only `groupPolicy`, `allowedGroups`, and `groupAllowFrom` | `pairing.ts`, `pairingApprovalList.tsx` |
| Group activation (`mention` vs `always`) & owner `fromMe` | Fixed mention-only mode; manual owner phone messages could impersonate `agentName` | Per-group & default activation modes (`mention` \| `always`), `/activation` command, manual owner messages never treated as agent self-messages | Added `groupActivation` (`mention` \| `always`), `/activation`, `!key?.fromMe` guard on `'always'`, and `[Owner (sent from phone)]` labeling in `user` role | `types.ts`, `pairing.ts`, `inboundDebouncer.ts`, `router.ts`, `whatsapp/index.ts` |
| Unmentioned context & session/memory isolation | Unmentioned lines lacked explicit per-line markers | Clear unmentioned background context wrappers, accurate sender names, `gw:<channel>:<groupJid>` isolation, no DM memory | Added `wasMentioned` + `- unmentioned` markers and `[Unmentioned / ... (background context only)]:` headers; preserved group-scoped session & skipped DM memory | `whatsapp/index.ts`, `router.ts`, `types.ts` |
| Self-reply, broadcast, offline replay, duplicates & drop logging | In-memory 2,000 IDs lost on restart; short echo TTL; `fromMe` quotes allowed; early silent drops unlogged & ran media downloads first | Persistent self-ID + delivery dedupe, normalized outbound text echo matching, broadcast/status ignore, replay timestamp floor, pre-media gating, explicit drop reasons | Added persisted `botSentIds` (`5,000`), `wasDelivered` / `processedInboundIds`, `@status` filter, 20m normalized echo TTL, 60s `append` floor, `fromMe: false` spoof block, pre-access gate before downloads/composing, and `GatewayLogger.log('dropped', ...)` on every group drop | `whatsapp/loopGuard.ts`, `whatsapp/history.ts`, `whatsapp/index.ts` |

### OpenClaw Reference Note (404s)
The following exact paths from the prompt returned HTTP 404 on `openclaw/openclaw` `main` (never guessed):
- `src/auto-reply/mentions.ts`, `src/auto-reply/monitor/{group-activation,group-members,inbound-context}.ts`, `extensions/whatsapp/src/auto-reply/monitor/group-gating.ts`, and `extensions/whatsapp/src/inbound/access-control.ts` (instead inspected `extensions/whatsapp/src/inbound/{admission,group-conversation,group-metadata-cache}.ts`, `extensions/whatsapp/src/{group-policy,group-session-key,inbound-policy,identity,phone-identity}.ts`, and `extensions/whatsapp/src/auto-reply/...` equivalents).

### Verification (Fakes Only — Not Yet Tested on Real WhatsApp)
- `packages/agent-core/src/gateway/phase2-groups.test.ts` (failing-first before fixes, passing after): **4/4** passing.
- `phase2-groups.test.ts` + `gateway.test.ts`: **28/28** passing.
- `npm --prefix packages/agent-core test`: **147/147** passing (`0` failures).
- Web `tsc --noEmit` (`0` errors), root `npm run lint` (`0` errors), and Vite `npm run build` (`0` errors). (`packages/agent-core/tsconfig.json` has `0` new errors; pre-existing `pdfAndOcr.ts` canvas errors remain for Phase 4.)

---

## Phase 3: View-Once, Media, and Files

### Summary of Fixes
1. **Wrapper, Media & Quoted Extraction (`whatsapp/media.ts`, `whatsapp/index.ts`)**:
   - Unwraps `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage`, `protocolMessage` edits (`type: 14`), `groupStatusMessage` / `V2`, `pollCreationOptionImageMessage`, `botInvokeMessage`, `associatedChildMessage`, `audioStickerMessage`, and `buttonsMessage` / `templateMessage` / `interactiveMessage.header` (keeping header media).
   - Handles image, video (`ptvMessage`), audio/voice notes (`ptt`), document, sticker (`stickerMessage`, `animated`), contact/location text, and recursive quoted messages & quoted media (`fromQuoted: true`, preserving `viewOnce`/`ephemeral`).
   - Added `downloadWhatsappAttachmentsDetailed()` with `reuploadRequest` (`sock.updateMediaMessage`), bounded `mediaMaxMb` (default `50`), 4-minute timeout, non-media URL host guard, direct-to-quoted fallback, and `[whatsapp attachment unavailable: ...]` notice so download failures never silently drop media-only messages.
   - Native outbound WhatsApp delivery for `{ sticker }`, `{ audio, ptt }`, `{ video }`, `{ image }`, and `{ document }`.
   - Fixed `contactDirectory.get(qDigits)` → `contactDirectory[qDigits]` when resolving quoted sender display names.
2. **Strict View-Once Privacy (`whatsapp/index.ts`, `router.ts`, `sendFile.ts`)**:
   - View-once messages, captions, and placeholders are never written to `WhatsappHistoryStore`, `uploads/`, `uploads-meta.json`, or `uploads/channel-media/`.
   - View-once images and (for Gemini, ≤ 20 MiB) view-once audio/video are kept strictly in memory (`ephemeral: true`) and scrubbed via `scrubEphemeralMediaFromState()` both post-turn and before background-promotion checkpoints are persisted or handed to workers.
   - `sendFile.ts` explicitly refuses view-once filenames (`whatsapp-view-once*`, `view-once`) with a privacy refusal before directory/state checks.
3. **Channel Media Staging & Delimiter Escaping (`mediaStaging.ts`, `prompts/attachments.ts`, `providers/*`)**:
   - Isolated safe channel media staging in `gateway/mediaStaging.ts` (preserving strict Web `/v1/files` security rules tested by `file-security.test.ts`), eliminating HTTP 415 on WhatsApp voice notes, audio, video, stickers, PDFs, Office OpenXML, legacy Office CFBF (extension-gated), ZIPs, and text/code/notebooks while blocking executables, double-executable extensions, SQLite blobs, and unsupported archives.
   - Added `MediaContentBlock` (`type: 'media'`) with native Gemini `inlineData` emission and graceful text reminders on OpenAI-compatible and Anthropic providers.
   - Escaped XML attributes, filenames, and `<file>` / `</file>` / `<system-reminder>` tags via `escapeXmlAttr`, `sanitizeUntrustedDisplayName`, `escapeDelimiterTags`, and `renderSafeFileContextBlock`.
   - Added `AGENT_MEDIA_MAX_MB` config wiring across `api/service/index.ts`, `gateway/index.ts`, and `.env.example`.

### OpenClaw Reference Note (404)
- `extensions/whatsapp/src/inbound/quoted-message.ts` returned HTTP 404 on `openclaw/openclaw` `main` (real path inspected: `extensions/whatsapp/src/quoted-message.ts`).

### Verification (Fakes Only — Not Yet Tested on Real WhatsApp)
- `packages/agent-core/src/gateway/phase3-media-files.test.ts`: **6/6** passing (written failing-first before fixes).
- Targeted media/privacy/security/gateway suite: **42/42** passing.
- `npm --prefix packages/agent-core test`: **153/153** passing (`0` failures).
- Web `tsc --noEmit`: `0` errors. `packages/agent-core/tsconfig.json`: `0` new errors (only pre-existing `memory/tokenEstimator.ts:39` and `utils/pdfAndOcr.ts:261-262`).
