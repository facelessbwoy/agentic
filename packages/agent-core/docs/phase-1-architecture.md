# Architecture Notes — Clean-Room Reference Study

These notes summarize the high-level architectural patterns observed while inspecting the `src/` directory layout (~1,900 files) of the public reference repository (`yasasbanukaofficial/claude-code`), strictly to inform our clean-room, provider-agnostic TypeScript design in `@harness/agent-core`. No source code, proprietary prompts, or terminal UI dependencies were copied.

---

## 1. Execution Loop vs. Terminal UI (`QueryEngine.ts` / `query.ts` vs. `main.tsx`)

- **Layered separation:**
  - The interactive shell (`main.tsx`, `screens/`, `components/`, `ink/`) owns rendering, keyboard input, and terminal state.
  - `QueryEngine.ts` acts as a stateful session facade exposing an async-generator entrypoint (`submitMessage(...)` and standalone `ask(...)`). It assembles system prompt parts, permission rules, file-history snapshots, and coordinator context, then yields normalized SDK/stream events without rendering anything directly.
  - `query.ts` implements the headless turn loop. It accepts explicit I/O dependencies via `src/query/deps.ts` (`QueryDeps`: `callModel`, `microcompact`, `autocompact`, `uuid`) so the orchestration loop can be exercised in unit tests by injecting fakes instead of mocking module imports.
  - Turn concerns are split into focused helpers under `src/query/`:
    - `config.ts` — immutable per-turn configuration snapshot.
    - `tokenBudget.ts` — budget tracking and continuation checks.
    - `stopHooks.ts` — post-turn hook evaluation deciding whether to halt or continue.
    - `deps.ts` — dependency injection seam for model streaming, compaction, and platform utilities.
- **How our package adopts this:**
  - `@harness/agent-core` contains **zero** UI, terminal (`ink`/`react`), or analytics dependencies.
  - Our future `src/loop/` module will operate purely over `LoopState`, `LLMProvider`, `AgentTool[]`, `HookHandler[]`, and an injectable `CheckpointStore`, yielding normalized events suitable for CLI, web SSE, or serverless runtimes alike.

---

## 2. Base Tool Interface & Concurrency Safety (`Tool.ts` & `tools/`)

- **Self-contained tool modules:** Each tool lives in its own directory under `src/tools/` (e.g., file read/edit/write, glob, grep, shell execution, MCP wrappers, skill runner, sub-agent launcher), keeping schemas, constants, and execution isolated.
- **Uniform contract (`src/Tool.ts`):**
  - Declares an input schema (`inputSchema` — originally Zod-backed with JSON Schema projection), permission/validation helpers, and an async `call(...)` execution method receiving a `ToolUseContext`.
  - Exposes explicit safety predicates:
    - `isReadOnly(input)` — signals whether the invocation mutates external state.
    - `isConcurrencySafe(input)` — signals whether multiple invocations can execute concurrently.
    - Safe-by-default factory defaults return `false` for both predicates so newly authored tools fail closed until explicitly marked safe.
- **Batch partitioning (`src/services/tools/toolOrchestration.ts`):**
  - Tool call requests from a single assistant turn are partitioned into ordered batches: consecutive concurrency-safe/read-only calls run in parallel, while any non-safe/mutating call runs serially in its own barrier batch.
  - Context mutations produced by concurrent tools are queued per `toolUseID` and applied deterministically after the batch settles.
- **How our package adopts this:**
  - `AgentTool<TInput>` uses standard JSON Schema (`JsonSchemaObject`) instead of coupling to a runtime validation library, declares `isReadOnly: boolean` (plus optional `isConcurrencySafe` override defaulting to `isReadOnly` when omitted or strictly `false`), and receives a `ToolContext` containing a pluggable `ExecutionEnvironment` (`execCommand`, `readFile`, `writeFile`, `listFiles`).
  - That abstraction lets the exact same tool definitions execute against a local filesystem, an in-memory test harness, or a remote sandbox (such as E2B) without modification.

---

## 3. Decoupled Services: Prompts, Skills, Plugins/MCP, Hooks & Memory

The reference repository keeps cross-cutting capabilities outside the core turn loop in dedicated directories:

- **Skills / Slash Commands (`src/skills/`, `src/commands/`):**
  - `loadSkillsDir.ts` discovers markdown-defined skills with YAML frontmatter (trigger name, description, effort level, allowed tools, path filters, and inline shell/argument substitution) separate from the hardcoded CLI command registry.
- **Plugins & MCP Servers (`src/plugins/`, `src/utils/plugins/`, `src/services/mcp/`):**
  - Plugins are loaded via manifests that bundle external agents, commands/skills, hooks, output styles, LSP definitions, and MCP server configs.
  - MCP transports (`InProcessTransport`, `SdkControlTransport`, HTTP/stdio clients) normalize remote tool descriptors into the same `Tool` contract used by built-in tools.
- **Lifecycle Hooks (`src/utils/hooks/`):**
  - Hook execution is isolated into typed lifecycle events (`hookEvents.ts`, `postSamplingHooks.ts`, `sessionHooks.ts`, `registerSkillHooks.ts`, `registerFrontmatterHooks.ts`) with SSRF guards and async registries so external policies can inspect, allow, deny, or mutate tool calls and turn boundaries without polluting loop logic.
- **Context Compaction & Memory Consolidation (`src/services/compact/`, `src/memdir/`, `src/services/autoDream/`):**
  - **Compaction** (`autoCompact.ts`, `microCompact.ts`, `sessionMemoryCompact.ts`, `compact.ts`) computes effective context windows minus reserved summary output tokens (`MAX_OUTPUT_TOKENS_FOR_SUMMARY`), triggers proactively at a buffer threshold, and includes a **circuit breaker** (`MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`) so unrecoverable `prompt_too_long` states do not retry indefinitely.
  - **Persistent Memory Taxonomy** (`src/memdir/memoryTypes.ts`) constrains long-term memory to four non-derivable categories (`user`, `feedback`, `project`, `reference`) distinct from codebase facts retrievable on demand.
  - **Background Consolidation** (`src/services/autoDream/autoDream.ts`) gates periodic memory merging cheaply in order: (1) elapsed time since last consolidation, (2) count of modified sessions since that timestamp, and (3) a concurrency lock preventing overlapping consolidation runs.
- **Coordinator Mode (`src/coordinator/coordinatorMode.ts`):**
  - Multi-agent orchestration is isolated as a mode layer injecting coordinator context and restricted worker tool sets via dependency injection from `QueryEngine`, avoiding circular imports.
- **How our package adopts this:**
  - `src/types/skills.ts` captures `SkillDefinition`, `PluginManifest`, `McpServerConfig`, and `HookHandler` lifecycle hooks (`pre_tool_use`, `post_tool_use`, `pre_compact`, `session_end`) without tying them to filesystem paths or CLI flags.
  - `src/types/state.ts` models `LoopState` (including `compactionFailures` for the circuit breaker), `CompactionState`, `MemoryEntry` categories, and the `CheckpointStore` interface for stateless/serverless resumption.
  - Future phases populate `src/prompts/`, `src/extensions/`, `src/memory/`, `src/tools/`, and `src/loop/` strictly against these shared contracts.

---

## 4. Intentional Clean-Room Departures

1. **Provider-agnostic core:** Instead of importing `@anthropic-ai/sdk` types directly into `query.ts` and `Message`, all messages, content blocks, thinking deltas, tool calls, and usage metrics are normalized behind `LLMProvider` and `StreamChunk` so Anthropic, Gemini, and OpenAI-compatible APIs (OpenAI, NVIDIA NIM, OpenRouter) are interchangeable.
2. **Zero framework / UI / telemetry bloat:** No `react`, `ink`, analytics SDKs, GrowthBook feature gates, or `bun:bundle` conditional requires inside `agent-core`.
3. **Environment abstraction:** File and shell access flow exclusively through `ExecutionEnvironment` rather than direct `node:fs` / `child_process` calls inside core contracts.
4. **Stateless checkpointing:** `CheckpointStore` is a first-class interface so sessions can pause and resume cleanly in serverless or multi-worker deployments.
