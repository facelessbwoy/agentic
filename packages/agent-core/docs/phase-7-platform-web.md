# Phase 7: Visual Agent Web UI (`packages/platform/web/`)

## 1. Overview & Objective

Phase 7 introduces the production-grade, Google-styled visual web interface for `@harness/agent-core`. The platform allows users and developers to observe every step of the autonomous Thought-Action-Observation loop in real time over Server-Sent Events (`POST /v1/chat/completions` with `stream: true` and `X-Agent-Events: true`).

### Core Capabilities
1. **`/` (Main Agent Workspace):** No authentication gates. Instant interactive workspace to send instructions, switch models and reasoning effort, observe internal reasoning tokens (`delta.reasoning_content`), inspect tool calls with dedicated cards, watch sub-agent delegations, and track micro/auto compactions and checkpoints.
2. **`/docs` (Documentation Route):** Direct zero-duplication mount of the Google-styled documentation portal (`packages/agent-core/api/frontend/`) with live markdown loading, client-side frontmatter parsing, interactive table of contents, and search.
3. **Decoupled Responsive Stylesheets:** Mobile (`< 768px`) and Desktop (`>= 768px`) layout rules are maintained in distinct CSS files (`src/styles/mobile/` and `src/styles/desktop/`).
4. **Strict Google Minimalist Aesthetic:** Clean flat surfaces (`#FFFFFF` / `#F8F9FA` light; `#131314` / `#1E1F20` dark), `1px solid` borders (`#DADCE0` light; `#3C4043` dark), Google Blue (`#1A73E8` / `#8AB4F8`) accents, and **strictly zero CSS gradients** (`linear-gradient`, `radial-gradient`, and `conic-gradient` are prohibited).

---

## 2. Architecture & File Structure

```text
packages/platform/web/
├── package.json                       # Dependencies: react, react-dom, lucide-react
├── tsconfig.json                      # Strict TypeScript + @docs/* alias
├── vite.config.ts                     # Proxies /v1/* to local API service + resolves @docs alias
├── index.html                         # Standalone HTML entrypoint
└── src/
    ├── main.tsx                       # React DOM entrypoint
    ├── App.tsx                        # Client router: / -> AgentPage, /docs -> mounted Docs portal
    ├── styles/
    │   ├── index.css                  # Barrel stylesheet loading tokens, base, mobile, and desktop
    │   ├── tokens.css                 # Flat Google design tokens (ZERO gradients)
    │   ├── base.css                   # Typography, buttons, pills, custom scrollbars
    │   ├── mobile/
    │   │   ├── layout.css             # < 768px: slide-over drawer sidebar, safe-area composer
    │   │   ├── timeline.css           # < 768px: compact touch-friendly turns
    │   │   └── toolCards.css          # < 768px: horizontally scrollable code/diff blocks
    │   └── desktop/
    │       ├── layout.css             # >= 768px: 3-column workspace (260px sidebar | fluid feed | 320px inspector)
    │       ├── timeline.css           # >= 768px: centered 860px column
    │       └── toolCards.css          # >= 768px: side-by-side edit diff view, inline status pills
    ├── types/
    │   └── agent.ts                   # UI state types for models, turns, tools, subagents, and sessions
    ├── lib/
    │   ├── stream.ts                  # SSE stream parser for chat.completion.chunk + agent.* events
    │   ├── api.ts                     # Fetch helpers for /v1/models, /v1/sessions, /v1/extensions
    │   └── storage.ts                 # LocalStorage persistence for sessions, theme, model preferences
    ├── pages/
    │   └── AgentPage.tsx              # Main visual agent workspace rendered at /
    └── components/
        ├── header.tsx                 # Top bar: mobile menu, app title, route links, telemetry toggle
        ├── sidebar.tsx                # Session list, New Session, delete session, extensions button
        ├── timeline.tsx               # Feed of user messages, turns, final answers, and starter prompts
        ├── turn.tsx                   # Turn wrapper: turn number, model, thinking, tools, subagents
        ├── thinking.tsx               # Collapsible live-streaming reasoning block (brain icon + counter)
        ├── composer.tsx               # Auto-grow input, ModelPicker, ReasoningPicker, Run/Stop button
        ├── modelPicker.tsx            # Dropdown with live models, context size, and capabilities
        ├── reasoningPicker.tsx        # Reasoning effort selector (none | low | medium | high | auto)
        ├── inspector.tsx              # Telemetry: context fill bar, token breakdown, engine config
        ├── extensionsModal.tsx        # Modal to register/manage domain skills and remote MCP plugins
        ├── subagent.tsx               # Worker card showing parallel sub-agents and inner events
        ├── compaction.tsx             # Inline notification pill for micro/auto compaction savings
        ├── recovery.tsx               # Inline notice for max_tokens continuation or reactive compact
        ├── checkpoint.tsx             # Checkpoint status card with Resume action
        └── toolCards/
            ├── index.tsx              # Dispatcher matching tool call names to cards
            ├── bash.tsx               # Terminal commands, exit code, stdout/stderr
            ├── read.tsx               # File path, line range, spilled indicator, code preview
            ├── write.tsx              # File path, line/byte count, written content
            ├── edit.tsx               # File path, old vs new unified diff view
            ├── glob.tsx               # File pattern, matched count, and file listing
            ├── grep.tsx               # Regex pattern, search path, matching lines
            ├── webSearch.tsx          # Search query, extracted result URLs, source pills
            ├── webFetch.tsx           # Target URL, status code, extracted content
            ├── skill.tsx              # Domain skill activation and instructions
            ├── mcp.tsx                # MCP server name, tool name, input arguments
            ├── spawnAgent.tsx         # Parent delegation card embedding worker subagents
            └── default.tsx            # Generic fallback card for arbitrary tools
```

---

## 3. Real-Time SSE Protocol & Event Handling

The visual interface communicates with the backend via the unified SSE protocol (`POST /v1/chat/completions`):

```http
POST /v1/chat/completions HTTP/1.1
Content-Type: application/json
X-Agent-Events: true
X-Session-Id: sess_1740398000_abcde

{
  "model": "gpt-4o",
  "messages": [{ "role": "user", "content": "Inspect git status and list files" }],
  "stream": true,
  "include_agent_events": true,
  "reasoning_effort": "medium"
}
```

### Event Stream Dispatching (`src/lib/stream.ts`)
- **`delta.reasoning_content`:** Live thought tokens stream directly into `<Thinking />` without re-rendering the full message.
- **`delta.tool_calls`:** Parses partial tool function names and incremental argument JSON fragments, updating tool card input blocks live.
- **`event: agent.tool_result`:** Emitted when tool execution concludes; sets tool card status (`done`, `error`, or `spilled`), records duration in ms, and attaches outputs.
- **`event: agent.subagent_start` / `event: agent.subagent_event` / `event: agent.subagent_complete`:** Renders nested sub-agent cards showing sub-agent type, goal, turn budget, and inner progress.
- **`event: agent.compaction`:** Displays an inline compaction badge detailing whether micro-compaction or auto-compaction pruned history and how many tokens were saved.
- **`event: agent.checkpoint_saved`:** Displays a saved checkpoint badge and turn counter.
- **`delta.content`:** Final assistant synthesis text.
- **`usage`:** Updates prompt, completion, and total tokens in the telemetry inspector.

---

## 4. Documentation Mounting (`/docs`)

To adhere to strict zero-duplication rules:
- `packages/platform/web/vite.config.ts` configures `@docs` pointing to `packages/agent-core/api/frontend/src`.
- In `App.tsx`, navigating to `/docs` mounts `import { App as DocsApp } from '@docs/App.tsx'`.
- The user can switch back to `/` at any point using the top banner or unified navigation.
