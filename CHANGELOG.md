# Changelog

All notable changes for the WhatsApp Gateway Reliability & Cleanup overhaul are recorded here.

## Phase 1 — Long Tasks Must Not Die (Tested with fakes)

### Added
- `packages/agent-core/src/gateway/phase1-long-tasks.test.ts`: Reproducible failing-first tests covering idle vs. active long turns, per-tool timeouts, auto-promotion on step limits without redoing non-repeatable actions, time-based auto-promotion keeping core chat & `"how far?"` free, and partial-progress checkpoint + `continue_background_task` + restart restoration.
- Configurable gateway & background task timeout environment variables in `packages/agent-core/src/api/service/index.ts` and `.env.example`:
  - `AGENT_IDLE_TIMEOUT_MS` (default `120000`)
  - `AGENT_TOOL_TIMEOUT_MS` (default `120000`)
  - `AGENT_MAX_TOTAL_TIMEOUT_MS` (default `172800000` / 48h)
  - `AGENT_FOREGROUND_PROMOTE_MS` (default `90000`)
  - `AGENT_FOREGROUND_MAX_TURNS` (default `6`)
- `continue_background_task` coordinator tool (`packages/agent-core/src/gateway/backgroundTasks.ts`) and `/continue [taskId] [note]` chat control command (`packages/agent-core/src/gateway/router.ts`, `inboundDebouncer.ts`).
- `BackgroundTaskManager.launchFromForeground()`, `extractCompletedNonRepeatableActions()`, `extractPartialResultsSummary()`, and `sanitizeLoopStateForResume()`.
- Web UI updates in `packages/platform/web/src/components/apps/backgroundTasksPanel.tsx` and `packages/platform/web/src/lib/types.ts` for `"Auto-promoted"` flags, quick list-row `Continue` buttons, and guarded non-repeatable action display.

### Changed
- `packages/agent-core/src/tools/orchestrator.ts`, `streamingExecutor.ts`, `loop/queryLoop.ts`, `loop/engine.ts`: Added per-tool inactivity timeout (`toolTimeoutMs`) that resets on `onProgress` callbacks and aborts hung tools cleanly.
- `packages/agent-core/src/gateway/router.ts` & `backgroundTasks.ts`: Replaced wall-clock kill timers with idle timers, paused model idle timers during tool batches, added 48h ceilings, auto-promoted active long/multi-step foreground turns to background without `"timed out"` or `"hit my step limit"` replies, and restored background tasks automatically in `createDefaultGateway().restoreAll()`.
- `packages/agent-core/src/gateway/coordinatorPrompts.ts`: Documented `continue_background_task` and partial-result checkpoint reporting.

## Phase 2 — WhatsApp Groups (Tested with fakes)

### Added
- `packages/agent-core/src/gateway/phase2-groups.test.ts`: Reproducible failing-first integration tests covering `@Skye hi` in a 2-member group with LID-only participants and HTTP group-policy actions, decoupled `groupAllowFrom` + `groupActivation` (`mention` | `always`), unmentioned history markers + sender attribution + group/DM isolation, and self-reply / broadcast / offline-replay / duplicate suppression + dropped-message logging.
- `GroupActivation` (`'mention' | 'always'`), `InboundHistoryMessage.wasMentioned`, `AllowedGroupEntry.activation`, and `ChannelPairingSummary.{groupActivation, groupAllowFrom}` (`packages/agent-core/src/gateway/types.ts`, `packages/platform/web/src/lib/types.ts`).
- Separate `groupAllowFrom` and per-channel / per-group `groupActivation` persistence & API actions (`group_activation`, `group_allow`, `remove_group_allow`, including `'default'` reset) in `packages/agent-core/src/gateway/pairing.ts` and `packages/agent-core/src/api/service/routes/gateway.ts`.
- `/activation mention|always` chat command (`packages/agent-core/src/gateway/channels/inboundDebouncer.ts`, `router.ts`, `whatsapp/index.ts`).
- Web UI controls in `packages/platform/web/src/components/apps/pairingApprovalList.tsx` (`Default Group Activation`, `Approved Group Senders`, per-group activation selector, explicit 1-to-1 DM vs Group separation).

### Changed
- `packages/agent-core/src/gateway/channels/whatsapp/index.ts`: Split `groupMetadataLoadedAt` from `groupSubjectCache`; added `enrichParticipantsWithLidMappings`; normalized PN/LID + `:device` mention and quoted-reply resolution; added persistent `wasSentByBot` + `wasDelivered` duplicate/self-reply checks; enforced `fromMe: false` self-sender spoof protection and 60s offline `append` replay guard; added structured `GatewayLogger.log('dropped', ...)` logging and early pre-access gating before media downloads or `composing` presence.
- `packages/agent-core/src/gateway/channels/whatsapp/loopGuard.ts` & `history.ts` & `media.ts`: Raised bot ID tracking to `5,000` persisted/in-memory IDs, 20m normalized outbound echo TTL, `@status` broadcast filtering, and `@+<digits>` / `@<digits>:<device>` mention token normalization.
- `packages/agent-core/src/gateway/router.ts`: Clearly labeled unmentioned group context lines (`- unmentioned` and `[Unmentioned / ... (background context only)]:`), preserved manual phone-owner messages as `[Owner (sent from phone)]`, and kept group sessions strictly isolated from DM memory.

## Phase 3 — View-Once, Media, and Files (Tested with fakes)

### Added
- `packages/agent-core/src/gateway/phase3-media-files.test.ts`: Failing-first tests covering wrapper unwrapping (`ptvMessage`, `stickerMessage`, `groupStatusMessageV2`, `protocolMessage` edit, `interactiveMessage.header`, contact/location), quoted messages & quoted view-once media download fallback, attachment-unavailable notices on download failure, strict view-once history/disk/checkpoint scrubbing (including background promotion checkpoints), `send_file` view-once refusal, safe channel media staging without HTTP 415, executable rejection, native outbound WhatsApp media, and `<file>` / `</system-reminder>` delimiter escaping.
- `packages/agent-core/src/gateway/mediaStaging.ts`: Bounded, magic-byte-verified channel media staging (`uploads/channel-media/`, configurable `AGENT_MEDIA_MAX_MB`, default `50`) separate from Web `/v1/files` so `file-security.test.ts` stays strict while WhatsApp voice notes, audio, video, stickers, PDFs, Office OpenXML, legacy Office (by extension), ZIPs, and text/code/notebooks succeed without HTTP 415.
- `MediaContentBlock` (`type: 'media'`) in `packages/agent-core/src/types/messages.ts` with native Gemini `inlineData` translation and graceful text reminders for OpenAI-compatible and Anthropic providers.
- `InboundReplyContext` (`packages/agent-core/src/gateway/types.ts`) and `scrubEphemeralMediaFromState()` (`packages/agent-core/src/gateway/router.ts`).
- `AGENT_MEDIA_MAX_MB` configuration in `packages/agent-core/src/api/service/index.ts`, `gateway/index.ts`, and `.env.example`.

### Changed
- `packages/agent-core/src/gateway/channels/whatsapp/media.ts`: Added full wrapper unwrapping, `ptvMessage`, `stickerMessage`, contact/location summaries, broad `contextInfo` & recursive quoted media extraction, `downloadWhatsappAttachmentsDetailed()` (bounded size, 4m timeout, `reuploadRequest`, non-media URL host guard, unavailable notices), and native outbound `{ sticker }`, `{ audio, ptt }`, `{ video }`, `{ image }`, `{ document }` delivery.
- `packages/agent-core/src/gateway/channels/whatsapp/index.ts`: Blocked all view-once messages/captions/placeholders from `WhatsappHistoryStore`, wired `downloadWhatsappAttachmentsDetailed` and `replyContext`, and fixed `contactDirectory[qDigits]` lookup.
- `packages/agent-core/src/gateway/router.ts`: Switched inbound channel attachments to `mediaStaging.ts`, passed view-once audio/video in memory for Gemini (`≤ 20 MiB`), scrubbed ephemeral image/media blocks post-turn and on background promotion, sanitized `replyContext`, and kept `"could not be processed"` wording on attachment rejections.
- `packages/agent-core/src/prompts/attachments.ts`: Added `escapeXmlAttr`, `sanitizeUntrustedDisplayName`, `escapeDelimiterTags`, `renderSafeFileContextBlock`, and `formatMediaUnsupportedModelReminder`.
- `packages/agent-core/src/gateway/sendFile.ts`: Added audio/video MIME types and `isAudio`/`isVideo`/`ptt` flags, and explicitly refused view-once filenames before state-directory checks.

## Memory & Temporal Upgrade: Phase 0 — Foundation & Bug Fixes (Tested with fakes)

### Added
- `packages/agent-core/src/utils/timezone.ts`: `DEFAULT_TIMEZONE` (`'Africa/Kampala'`), `getConfiguredDefaultTimezone()`, `isValidIanaTimezone()`, `normalizeIanaTimezone()`, `formatLocalDateTimeParts()`, `formatLocalDateYYYYMMDD()`, and `formatLocalDayAndDate()`.
- Recursive `tests/**/*.test.ts` runner scripts in `packages/agent-core/package.json` and `packages/platform/web/package.json`.

### Changed
- `packages/agent-core/src/prompts/defaults.ts`: Switched `Today's date` from UTC `toISOString().slice(0, 10)` to local calendar formatting in the effective timezone (preserving prompt-cache prefix stability without wall-clock timestamps).
- `packages/agent-core/src/memory/manager.ts`: `runAutoDream()` now resolves local `YYYY-MM-DD` date windows using `options.timezone` / configured timezone instead of UTC.
- `packages/agent-core/src/gateway/channels/whatsapp/status.ts`: Serialized `sendNewDraft` creation behind a pending promise lock (`draftPromise`) with `closed` checks after `await sendFn(...)` to eliminate duplicate progress-draft race bubbles.

## Memory & Temporal Upgrade: Phase 0.25 — Live `getTime` Tool & Progress Labels (Tested with mocks/unit tests)

### Added
- `packages/agent-core/src/tools/primitives/get-time/` (`getTime.ts`, `index.ts`): Added read-only `getTime` primitive tool returning local/target time, UTC/UNIX timestamps, day of week, UTC offset, DST status, and optional Open-Meteo place timezone lookup (`OPEN_METEO_API_KEY` commercial vs CC-BY 4.0 free non-commercial endpoint).
- `packages/agent-core/tests/tools/get-time.test.ts` & `packages/platform/web/src/state/reducer.test.ts`: Unit tests for `getTime` (IANA conversion, mock Open-Meteo lookup, invalid timezone error handling) and Web SSE `agent.tool_progress` labels.

### Changed
- Registered `getTime` in `packages/agent-core/src/tools/index.ts`, added progress labels (`Checking the time...`, `Fetching live time data...`), updated system prompt guidance, wired SSE `tool_progress` -> `ToolCall.tsx` in Web UI.

## Memory & Temporal Upgrade: Phase 0.5 — User Location, Local Dates, Web Search Locale & Settings UI (Tested with mocks + local Chromium)

### Added
- `packages/agent-core/src/utils/userLocation.ts`: `UserLocationStore` (atomic persistence in `.agent-state/user-locations.json`), 5-provider keyless HTTPS GeoIP chain (`freeipapi.com`, `get.geojs.io`, `api.ipapi.is`, `api.ipquery.io`, `api.ip.sb` — substituting `api.ipapi.is`, `api.ipquery.io`, and `api.ip.sb` for `ipwho.is`/`ipapi.co`/`ipinfo.io`), HTTP 429 cooldowns, 3s timeouts, 24h in-memory cache, `isPublicIp()` private/loopback guard, `AGENT_TRUST_PROXY`/`AGENT_TRUSTED_PROXIES` header verification (`extractClientIp()`), precedence (`user_stated > manual_setting > ip_lookup > none`), and explicit `ipLookupOptOut`.
- `packages/agent-core/src/api/service/routes/location.ts`: `GET /v1/location`, `PUT /v1/location`, and `DELETE /v1/location` endpoints with IANA timezone, 2-letter country code, 3-letter currency, and opt-out validation.
- `packages/agent-core/tests/utils/user-location.test.ts`: 7 integration subtests covering GeoIP failover/cooldowns, anti-spoofing/private-IP guards, precedence/opt-out, per-user HTTP isolation, WhatsApp group/phone isolation, midnight rollovers, and `/v1/location` CRUD.
- `.env.example`: Documented `AGENT_DEFAULT_TIMEZONE`, `AGENT_TRUST_PROXY`, `AGENT_TRUSTED_PROXIES`, and `OPEN_METEO_API_KEY`.

### Changed
- `packages/agent-core/src/loop/engine.ts`, `prompts/defaults.ts`, `tools/primitives/web-search/`, `gateway/router.ts`, `gateway/backgroundTasks.ts`, `api/service/routes/chat.ts`, `api/service/routes/heartbeat.ts`: Threaded per-turn `userTimezone` and `userLocation` into prompts, `autoDream`, and ephemeral per-turn `web_search` descriptions (preference-aware local results/pricing/units without mutating shared state, leaking across users, leaking into group chats, or inferring from phone numbers).
- `packages/platform/web/src/components/SettingsDialog.tsx`, `lib/api.ts`, `lib/types.ts`, `styles/app.css`: Added responsive `"Location & Timezone"` configuration panel, Save/Clear/opt-out controls, and privacy notice (verified live in headless Chromium on `http://localhost:3000`).

