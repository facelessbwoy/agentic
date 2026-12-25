# Phase 6C (Extended): Sub-Agent Turn Alignment, OpenAI-Compatible API Service & Documentation Frontend

## Overview

Phase 6C extends `@harness/agent-core` with three cohesive components:

1. **Claude Code Sub-Agent `maxTurns` Alignment (`src/coordinator/`):** Eliminates premature 5–12 turn worker cutoffs while preserving explicit definition and runtime overrides.
2. **Zero-Bloat OpenAI-Compatible HTTP/SSE Service (`src/api/service/`):** Exposes `AgentEngine`, `ModelCatalog`, `CheckpointStore`, `ExtensionRegistry`, `MemoryManager.runAutoDream()`, and dynamic Markdown docs over standard OpenAI SDK contracts plus structured `agent.*` SSE telemetry.
3. **Google-Styled Markdown Documentation Frontend (`api/frontend/`):** Minimalist flat Vite + React + TypeScript documentation portal powered cleanly by `.md` files with YAML frontmatter, directive containers, copyable syntax-highlighted code groups, `Cmd+K` search, and scroll-synced anchor TOCs.

---

## 1. Blueprint Sub-Agent `maxTurns` Alignment

Inspection of the Claude Code reference implementation (`src/tools/AgentTool/runAgent.ts` and `src/tools/AgentTool/builtInAgents.ts`) confirmed:

- `runAgent.ts` resolves the sub-agent turn limit via `maxTurns ?? agentDefinition.maxTurns`, and `forkSubagent.ts` defaults forked background workers to `maxTurns: 200`.
- Built-in Tier 1 specialist workers (`general-purpose`, `explore`, `plan`, `verifier`) intentionally omit tight `maxTurns` clamps so multi-step verification and exploration tasks complete reliably.

### Implementation in `@harness/agent-core`

- Updated `DEFAULT_SUBAGENT_MAX_TURNS` in `src/coordinator/runSubagent.ts` from `12` to `200`.
- Preserved strict override precedence:
  ```ts
  const maxTurns =
    options.maxTurnsOverride ?? options.agent.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS;
  ```
- Kept all Tier 1 agents in `src/coordinator/builtInAgents.ts` free of restrictive `maxTurns` defaults.

---

## 2. OpenAI-Compatible API Service (`packages/agent-core/src/api/service/`)

Built directly on Node's built-in `node:http` module without third-party framework bloat:

```text
packages/agent-core/src/api/service/
├── index.ts             # createAgentApiService(), handleRequest(), standalone server CLI
├── types.ts             # OpenAI Chat Completions & Model schemas + Agent SSE extension types
├── middleware.ts        # Timing-safe Bearer auth, origin CORS, size-limited JSON parser, OpenAI errors
├── openaiMapper.ts      # Bidirectional mapping: OpenAI messages/tools <-> canonical LoopState & SSE frames
├── routes/
│   ├── chat.ts          # POST /v1/chat/completions (streaming SSE + non-streaming JSON + abort propagation)
│   ├── models.ts        # GET /v1/models (live ModelCatalog -> OpenAI list + capabilities)
│   ├── sessions.ts      # GET /v1/sessions/:sessionId & POST /v1/sessions/:sessionId/resume
│   ├── extensions.ts    # GET / POST / DELETE /v1/extensions/plugins & /v1/extensions/skills
│   ├── docs.ts          # GET /v1/docs/manifest & GET /v1/docs/page/:slug (confined .md serving)
│   └── heartbeat.ts     # POST /v1/heartbeat (gated autoDream) & GET /health
└── service.test.ts      # Full local HTTP + SSE integration suite
```

### Security & Streaming Safeguards

- **Authentication (`middleware.ts`):** When `apiKeys` are configured, validates `Authorization: Bearer <token>` using constant-time hashing/comparison (`crypto.timingSafeEqual`).
- **CORS & Body Caps:** Configures explicit allowed origins cleanly without reflecting arbitrary origins alongside credentials, and enforces configurable `maxBodyBytes` (default 2 MiB, returning `413`).
- **Client Disconnect Propagation:** Binds `req.on('close')` during streaming responses to an `AbortController` so cancelled HTTP streams immediately halt upstream provider requests and tool loops.
- **SSRF & Path Traversal Protections:** Rejects non-HTTP(S) and private/loopback webhook/MCP URLs on dynamic HTTP registration unless explicitly permitted (`allowPrivateExtensionUrls`), and confines `/v1/docs/page/:slug` strictly to `[a-zA-Z0-9_-]+` slugs inside the resolved docs directory boundary (`path.resolve` + trailing `path.sep` check).

### SSE Multiplexing (`stream: true`)

Standard OpenAI SDKs consume standard unnamed `data: {"object":"chat.completion.chunk",...}` frames containing `delta.content`, `delta.reasoning_content`, `delta.tool_calls`, `finish_reason`, and optional `usage`, terminated cleanly by `data: [DONE]`.

When `include_agent_events: true` (body) or `x-agent-events: true` (header) is sent, the same SSE stream emits named frames for custom frontends:

- `event: agent.tool_result`
- `event: agent.subagent_start`
- `event: agent.subagent_event`
- `event: agent.subagent_complete`
- `event: agent.compaction`
- `event: agent.checkpoint_saved`

---

## 3. Markdown-Driven Documentation Portal (`packages/agent-core/api/frontend/`)

A standalone Vite + React + TypeScript documentation site adhering strictly to a flat, zero-gradient light/dark aesthetic (`#FFFFFF` / `#F8F9FA` light surfaces, `#202124` / `#292A2D` dark surfaces, `#DADCE0` / `#3C4043` `1px` borders, `#1A73E8` / `#8AB4F8` Google Blue accents):

- **Pure Markdown Source of Truth (`content/*.md`):** 8 pages covering Quickstart, Authentication, Chat Completions, Streaming & Events, Models & Reasoning, Sessions & Resume, Skills & Plugins, and Heartbeat & Memory.
- **Live Server Loading + Static Build Fallback (`src/lib/docsLoader.ts`):** Queries `GET /v1/docs/manifest` and `GET /v1/docs/page/:slug` when running against the API service or Vite dev middleware, and falls back seamlessly to static Vite raw imports (`import.meta.glob`) so production static builds work offline too.
- **Safe Native Rendering (`src/lib/markdownRenderer.tsx`):** Parses YAML frontmatter, `:::note` / `:::tip` / `:::warning` callouts, `:::code-group` multi-language switcher tabs, GFM tables, HTTP method badges (`GET`, `POST`, `DELETE`), and heading anchors purely into React elements without `dangerouslySetInnerHTML`, blocking unsafe URL schemes (`javascript:`, `data:`).
- **Google-Styled Flat Aesthetic (`src/styles/theme.css`):** Implements crisp light (`#FFFFFF` / `#F8F9FA`, `#DADCE0` hairline borders, `#1A73E8` Google Blue) and dark (`#202124` / `#292A2D`, `#3C4043` borders, `#8AB4F8` accent) surfaces with zero CSS gradients, responsive mobile TopNav & drawer layout, `Cmd+K` / `Ctrl+K` quick-search modal, syntax highlighting, copy buttons with `"Copied"` feedback, and scroll-synced anchor TOCs.

---

## 4. AI Studio Preview Integration (Root Entrypoint)

To display the documentation UI directly inside the AI Studio preview on port `3000`:

- **`src/App.tsx` & `src/main.tsx`:** Re-export and mount `packages/agent-core/api/frontend/src/App.tsx` along with `packages/agent-core/api/frontend/src/styles/theme.css` at the root application entrypoint so preview and production builds render the interactive API documentation immediately without duplicating components.
- **`index.html`:** Loads `Plus Jakarta Sans` and `JetBrains Mono` typography cleanly.
- **`vite.config.ts`:** Registers a lightweight `serve-markdown-docs-dev` Vite dev middleware serving `GET /v1/docs/manifest` and `GET /v1/docs/page/:slug` directly from `packages/agent-core/api/frontend/content/` (with the same `^[a-zA-Z0-9_-]+$` slug validation and `path.resolve` confinement), enabling live `.md` edits inside AI Studio preview while keeping production builds self-contained via Vite raw asset bundling.

