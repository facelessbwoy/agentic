# Phase 9B: OpenClaw-Inspired Agent Gateway, Multi-Channel Adapters & Apps UI

## 1. Purpose & Design Goals

Phase 9B turns `@harness/agent-core` into a multi-channel conversational daemon accessible directly from **WhatsApp**, **Telegram**, **Discord**, and **Generic HMAC Webhooks**, configured completely through a rich **Apps & Plugins** web experience (`/apps`) with **zero** `localhost` CLI OAuth redirects.

Every inbound channel message shares the same agent runtime guarantees as the web UI:
- Full Phase 9A multimodal file security & staging (magic-byte sniffing, <=1000 ZIP file verification, PDF/scanned rasterization, image base64 limits, UTF-8 text previews).
- Persistent checkpoints (`stateEnv`) and workspace file access (`env`), plus delivery of generated workspace artifacts back to the messaging channel.
- Extensible 1-click **App & Plugin Connectors** (OpenAPI 3.x Auto-Connector, GitHub, Notion, Custom Remote MCP).

---

## 2. OpenClaw Blueprint Inspection Findings

Prior to implementation, a temporary shallow clone of `https://github.com/openclaw/openclaw` (`/tmp/ref-study-openclaw`, deleted immediately after review) was inspected across `src/pairing/`, `src/gateway/agent-turn/`, `src/channels/turn/`, `extensions/whatsapp/`, `extensions/telegram/`, and `extensions/discord/`.

### 2.1 Pairing Store & DM Access Policies (`src/pairing/`, `inbound/admission.ts`)
- Direct-message admission is governed by three explicit policies:
  1. **`pairing`** *(default)*: Unrecognized senders receive a one-time pairing challenge code (6 uppercase alphanumeric characters, e.g., `PAIR-8429` or `K7M9Q2`) and are held in a pending approval queue until an operator approves them in the Web UI.
  2. **`allowlist`**: Unrecognized senders outside the explicit allowlist are silently ignored or rejected without issuing pairing challenges.
  3. **`open`**: Any direct message sender is admitted immediately.
- Once approved, `(channelId, senderId)` is persisted to `stateEnv` so authorization survives server restarts.
- When linking WhatsApp with the user's own phone number, the linked owner's normalized phone/JID can also be auto-allowed for private "Message Yourself" self-chat while third-party senders still obey `dmPolicy`.

### 2.2 Gateway Session Routing & Per-Session Serialization (`src/gateway/agent-turn/`)
- Every external conversation maps deterministically to a canonical session key: `gw:<channelId>:<chatId>`.
- Rapid concurrent bursts from the same chat are serialized on a per-session FIFO execution chain (`Map<string, Promise<void>>`). Message B waits for Message A's `AgentEngine.run()` / `resume()` and checkpoint commit to finish before loading state, preventing interleaved or lost conversation history. Distinct chats still run concurrently.

### 2.3 WhatsApp Baileys Lifecycle, Loop Guard & Media (`extensions/whatsapp/`)
- **Dual Pairing Code + QR Login Flow (Zero-Terminal Setup)**:
  - Uses `@whiskeysockets/baileys` `makeWASocket` paired with persistent multi-file auth state stored under `stateEnv` (`whatsapp-auth/default/`).
  - Sets `browser: Browsers.ubuntu('Chrome')` (`CompanionWebClientType.CHROME`) rather than `Desktop` (`ELECTRON`), because WhatsApp's `WASmaxMdCompanionHelloRPC` rejects `Desktop` with `400 bad-request` on `requestPairingCode`.
  - Normalizes phone numbers to digits-only international format (stripping `+`, spaces, dashes, parentheses; e.g., `+256 760 997 092` -> `256760997092`), waits for Noise handshake readiness (`update.qr` / `connection === 'open'`), calls `sock.requestPairingCode(cleanNumber)`, and formats the 8-character code as `XXXX-XXXX` while simultaneously rendering `update.qr` as a PNG `qrDataUrl` (and exposing a direct OpenClaw-style QR login mode).
- **Self-Chat & Infinite Echo Loop Prevention (`src/channels/turn/bot-loop-protection.ts`)**:
  - Every message ID returned by `sock.sendMessage(...)` is stored in a bounded `sentMessageIds` cache (`max 2,000` IDs).
  - In `messages.upsert`:
    - Status broadcasts (`status@broadcast`) and protocol stubs are ignored.
    - Any message whose `key.id` matches `sentMessageIds` is immediately dropped (preventing bot echo loops on `fromMe: true`).
    - Self-chat messages authored manually by the user on the linked device have fresh IDs absent from `sentMessageIds`, allowing safe "Message Yourself" interaction.
- **Queued Creds Persistence & `515 restartRequired` Recovery (`creds-persistence.ts`, `connection-controller.ts`)**:
  - All `creds.update` writes are serialized in an async `credsSaveQueue` and drained before opening any replacement socket so `DisconnectReason.restartRequired` (`515`) immediately after phone-side approval never races stale unregistered `creds.json`.
  - Recoverable closes (`515 restartRequired`, transient socket drops) automatically reconnect cleanly while preserving pairing handshake progress; errors reset cleanly to `error` rather than leaving stale `pairing` state.
  - Terminal `DisconnectReason.loggedOut` (`401`) stops reconnect loops, clears cached `whatsapp-auth/default/` credentials, and marks the adapter disconnected so the user can pair again cleanly.

### 2.4 Telegram, Discord & Platform Chunking (`extensions/telegram/`, `extensions/discord/`)
- **Telegram (`Bot Token`)**: Zero-dependency Bot API `fetch` client supporting `getMe` validation, `getUpdates` long-polling or inbound `/v1/gateway/webhooks/telegram` updates, `getFile` media download into Phase 9A upload staging, `sendChatAction` (`typing`), `4,096`-character paragraph chunking, and multipart `sendDocument`/`sendPhoto`.
- **Discord (`Bot Token` + Gateway WebSocket)**: Connects via Discord Gateway v10 WebSocket (`OP 10 Hello` -> heartbeat loop + `OP 2 Identify` -> `MESSAGE_CREATE` ignoring `author.bot`), stages Discord attachments through Phase 9A, chunks text at `2,000` characters, and posts replies/files via REST `/channels/:channelId/messages` (JSON or multipart `FormData`).
- **Generic Webhook (`HMAC-SHA256`)**: Verifies `X-Webhook-Signature` using `crypto.timingSafeEqual` against configured webhook secrets and delivers structured JSON replies (+ optional SSRF-validated callback URL POST).

---

## 3. Clean-Room Module Architecture

### 3.1 `packages/agent-core/src/gateway/`
```
packages/agent-core/src/gateway/
├── types.ts                     # InboundEnvelope, OutboundMessage, ChannelAdapter, DmPolicy, PairingRequest, ConnectorConfig
├── pairing.ts                   # PairingStore persisted to stateEnv (pairing/allowlist/open policies, codes, allowlists)
├── router.ts                    # AgentGateway: deterministic routing, per-session FIFO queue, Phase 9A media staging & outbound file tracking
├── connectors.ts                # OpenAPI 3.x Auto-Connector, GitHub, Notion, Custom Remote MCP (persisted & token-masked)
├── channels/
│   ├── chunker.ts               # Paragraph-safe message splitter per channel limit
│   ├── inboundDebouncer.ts      # OpenClaw-style createInboundDebouncer (batching, maxWaitMs, command/media bypass)
│   ├── whatsapp/
│   │   ├── index.ts             # WhatsAppChannelAdapter (debouncer, group mention chaining, history sync, LID translation)
│   │   ├── pairingAuth.ts       # StateEnv-backed Baileys auth directory + agentName meta + requestPairingCode(digits)
│   │   ├── loopGuard.ts         # Bounded SentMessageIdSet + fromMe/self-chat guard
│   │   ├── history.ts           # Full/on-demand chat history archive, LID↔PN directory, shared groups & transcript query
│   │   ├── tools.ts             # Scoped read-only whatsapp_list_groups & whatsapp_read_group_transcript tools
│   │   ├── format.ts            # WHATSAPP_FORMATTING_PROMPT + deterministic Markdown/LaTeX-to-WhatsApp sanitizer
│   │   ├── prompts.ts           # Structured PromptSection[] (cacheable rules + dynamic chat context + examples)
│   │   ├── polls.ts             # [[POLL]] parser + AES-GCM poll vote decryption & tallies
│   │   └── media.ts             # Inbound/outbound @mention translation, media download, chunked send & sentByBot hook
│   ├── telegram/
│   │   ├── index.ts             # TelegramChannelAdapter (getMe, getUpdates long-polling, webhook handler, send)
│   │   └── media.ts             # Telegram file download + 4096-char split + sendDocument/sendPhoto
│   ├── discord/
│   │   ├── index.ts             # DiscordChannelAdapter (Gateway WebSocket listener + REST send)
│   │   └── media.ts             # Discord attachment download + 2000-char split + multipart upload
│   └── webhook/
│       └── index.ts             # GenericWebhookChannel (timing-safe HMAC verification + SSRF-checked callback)
├── index.ts                     # Public exports & createDefaultGateway()
└── gateway.test.ts              # Unit + integration tests across routing, concurrency, pairing, media, adapters & OpenAPI connector
```

### 3.2 Inbound/Outbound Execution Flow
```
  Inbound Platform Event (WhatsApp / Telegram / Discord / Webhook)
       │
       ▼
  ChannelAdapter normalizes -> InboundEnvelope { channelId, chatId, senderId, text, attachments[] }
       │
       ▼
  AgentGateway.handleInbound(envelope)
       ├─► Self/Loop Check (channel guard)
       ├─► DmPolicy Gate (PairingStore):
       │      ├── open / in allowlist -> continue
       │      ├── allowlist miss -> ignore + emit notice
       │      └── pairing miss -> create 6-char code, send challenge reply, wait for /apps approval
       │
       ├─► Stage inbound attachments via Phase 9A `processAndStageUpload()` -> `uploads/...`
       ├─► Build multimodal attachment context via `buildAttachmentContext()`
       └─► Enqueue on `sessionQueues.get("gw:<channelId>:<chatId>")` FIFO chain:
              ├─ Snapshot workspace file mtimes before turn
              ├─ Run `AgentEngine.run()` or `resume(sessionId)`
              ├─ Diff workspace created/modified files in `env` -> `OutboundAttachment[]`
              └─ Deliver chunked text + outbound files via `adapter.send(outbound)`
```

### 3.3 HTTP API Surface (`packages/agent-core/src/api/service/routes/gateway.ts`)
- `GET /v1/gateway/status` — live status of all channels (`whatsapp`, `telegram`, `discord`, `webhook`), active sessions count, and masked config flags (never returning raw bot tokens or secrets).
- `POST /v1/gateway/whatsapp/pair` — `{ phoneNumber, dmPolicy? }` -> initiates Baileys pairing flow and returns `{ status, pairingCode: "XXXX-XXXX", phoneNumber }`.
- `POST /v1/gateway/channels/:channelId/connect` — validates config (and SSRF for webhook URLs), starts the adapter, and persists non-secret/secret config in `stateEnv`.
- `POST /v1/gateway/channels/:channelId/disconnect` — stops adapter cleanly and marks disconnected.
- `GET /v1/gateway/pairing` — lists `dmPolicy` per channel, approved allowlists, and pending pairing requests.
- `POST /v1/gateway/pairing/approve` — `{ channelId, code?, senderId?, action?: 'approve' | 'reject' | 'policy', dmPolicy? }` -> approves/rejects senders or updates DM policy.
- `GET /v1/gateway/connectors` — lists built-in & custom connectors (`openapi`, `github`, `notion`, `mcp`) with active status, registered tool names, and masked credential hints.
- `POST /v1/gateway/connectors/connect` — connects an OpenAPI URL, GitHub PAT, Notion Integration Token, or Custom Remote MCP URL (SSRF-checked) and registers live `AgentTool`s on `AgentEngine.toolRegistry`.
- `DELETE /v1/gateway/connectors/:connectorId` — disconnects and unregisters connector tools cleanly.
- `POST /v1/gateway/webhooks/:channelId` — public webhook receiver authenticated via channel-specific HMAC-SHA256 (`X-Webhook-Signature`) or Telegram secret header (`X-Telegram-Bot-Api-Secret-Token`).

### 3.4 Apps & Plugins Web UI (`packages/platform/web/src/`)
- Dedicated route `/apps` (`src/pages/AppsPage.tsx`) alongside shared header navigation `src/components/header.tsx` (`Agent` `/`, `Apps & Plugins` `/apps`, `Docs` `/docs`).
- Modular UI under `src/components/apps/`:
  - `appCatalog.tsx` — searchable, category-filterable directory (`All`, `Messaging Channels`, `App Connectors`, `Skills Marketplace`).
  - `appDetailView.tsx` — slide/inline configuration view with capabilities/tools list, `dmPolicy` control, and direct inline connect forms (zero CLI OAuth popups).
  - `whatsappPairingCard.tsx` — international phone input -> Generate Pairing Code -> high-contrast monospace `XXXX-XXXX` code + copy button + step-by-step phone instructions + live status polling.
  - `channelTokenForm.tsx` — reusable token/URL configuration for Telegram, Discord, Webhook, GitHub, Notion, OpenAPI Auto-Connector, and Custom Remote MCP.
  - `pairingApprovalList.tsx` — live pending pairing queue with 1-click **Approve** / **Reject**.
- Dedicated responsive stylesheets (`src/styles/mobile/apps.css` and `src/styles/desktop/apps.css`) inheriting dark/light theme CSS variables (`--bg`, `--panel`, `--raised`, `--line`, `--text`, `--accent`) with strictly **zero** CSS gradients and zero static pill badge clutter.

---

## 4. WhatsApp Context, Inbound Batching, Mentions & Prompt Caching

### 4.1 OpenClaw Inbound Message Debouncing (`channels/inboundDebouncer.ts`)
Aligned with OpenClaw's `createInboundDebouncer` (`messages.inbound.debounceMs` / `byChannel.whatsapp`), consecutive WhatsApp messages sent in rapid bursts are coalesced into a single agent turn before hitting `AgentGateway.handleInbound`:
- **Defaults**: `debounceMs = 2000` (set `0` to disable in deterministic tests), `maxWaitMs = 8000` total ceiling so continuous typing still flushes, and `maxTrackedKeys = 2048` (oldest key flushes first when full).
- **Batching Keys**:
  - 1-to-1 DMs: `whatsapp:<canonicalChatId>`
  - Group Chats: `whatsapp:<canonicalChatId>:<senderId>` (keeps different speakers strictly distinct).
- **Immediate Bypass**: Media/attachment messages and control commands (`/stop`, `/reset`, `/new`, `/status`, `/clear`, `/help`) flush any pending buffer for that key first and then dispatch immediately to preserve arrival order.
- **Group Mention Chaining**: If a sender mentions `@<agentName>` (opening a pending buffer for `whatsapp:<groupJid>:<senderId>`) and immediately sends a follow-up text message without repeating `@<agentName>` within `debounceMs`, the follow-up joins the active turn automatically. Unmentioned chatter without an open buffer is archived silently as before.
- **History Hygiene**: Flushed messages combine with `\n`, thread replies against the latest `messageId`, exclude *all* batched message IDs from `syncedHistory` / `undeliveredHistory` catch-up so nothing duplicates, and mark all batched IDs delivered once the turn completes.
- **Graceful Shutdown**: `adapter.stop()` calls `debouncer.dispose()` to clear pending timers cleanly.

### 4.2 Structured `SystemPromptBuilder` Integration (`whatsapp/prompts.ts`)
`AgentEngine` accepts `additionalSystemSections?: readonly PromptSection[]` alongside `additionalSystemPrompt?: string`. WhatsApp turns emit structured sections via `buildWhatsappPromptSections(ctx)` so prompt caching works end-to-end:
- **`cacheable: true` (stable prefix, orders 70–90)**:
  - `whatsapp_behavior_style`: Human-like DM or group persona, progressive disclosure, strict boundaries, and concrete `<example>` demonstrations.
  - `whatsapp_mentions_polls`: Native `@Name`/`@<digits>` mention syntax and `[[POLL]]...[[/POLL]]` creation/reading rules.
  - `whatsapp_formatting`: WhatsApp's 8 supported formatting styles (no raw Markdown tables or LaTeX).
- **`cacheable: false` (volatile per-turn suffix, orders 60–90)**:
  - `whatsapp_channel_context`: Agent display name plus exact linked phone & LID tags, chat type, active speaker, participants list, shared/accessible groups, and DM-to-group action boundary.
  - `whatsapp_group_transcripts_guidance`: On-demand instructions for `whatsapp_read_group_transcript` / `whatsapp_list_groups` (including proactive lookup for unfamiliar names/topics mentioned in a DM).
  - `whatsapp_synced_history_digest`: Overflow digest of older synced WhatsApp messages.
  - `whatsapp_active_polls`: Live decrypted vote tallies for active polls in the chat.

### 4.3 Strict 1-to-1 DM vs. Group Boundaries & Cross-Chat Transcripts
- **1-to-1 DM Boundary**: The agent is explicitly instructed that from a 1-to-1 DM it can **never** send, post, reply, or act inside any WhatsApp group. When asked to interact in a group, it directs the user casually in one short line to go to that group and tag `@<agentName>` there.
- **On-Demand Group Transcript Tools (`whatsapp/tools.ts`)**: `whatsapp_list_groups` and `whatsapp_read_group_transcript` are attached per-turn only (never polluting global `engine.toolRegistry`) with strict closure-enforced isolation:
  - **1-to-1 DM**: Read-only access to groups shared in common with that specific contact.
  - **Owner Self-Chat**: Read-only access to all participating groups on the linked account.
  - **Group Chat**: Read-only access strictly to the current group only.
- **Bot vs. Phone Owner Attribution (`sentByBot`)**: Outbound bot replies sent via `sendWhatsappOutbound` are recorded in `WhatsappHistoryStore` with `fromMe: true, sentByBot: true`, whereas manual messages typed on the linked phone record `fromMe: true, sentByBot: false`. Transcripts clearly distinguish `<agentName> (bot)` from `Account owner / <agentName> (sent from phone)` (or `You (phone)` in self-chat).

### 4.4 Inbound & Outbound `@Mention` LID Translation (`whatsapp/media.ts`)
WhatsApp natively sends raw `@<lid>` digits (e.g., `@180737374449833` for the bot or `@59331483574354` for a member) inside `messages.upsert` text.
- `resolveInboundWhatsappMentions()` rewrites known bot phone/LID digits to `@<agentName>` and known contact/participant phone/LID digits to `@<Name>` while preserving inline and fenced code blocks.
- Translation runs on live inbound messages, `syncedHistory` / `undeliveredHistory` catch-up, and archived `whatsapp_read_group_transcript` results so the LLM never sees confusing raw LID digits.
- On outbound delivery, `resolveWhatsappOutboundMentions()` performs the inverse mapping from `@Name` / `@<digits>` back into Baileys native `mentions` JIDs.
