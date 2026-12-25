# Phase 4: Context Compaction & Persistent Memory

This document records our blueprint study of `src/services/compact/`, `src/memdir/`, and `src/services/autoDream/` inside `yasasbanukaofficial/claude-code`, followed by the clean-room, provider-agnostic implementation inside `packages/agent-core/src/memory/`.

---

## 1. Reference Blueprint Inspection Notes

All observations below come directly from inspecting the public reference repository before writing code. No proprietary prompts, Anthropic-only branding, or CLI filesystem coupling were copied verbatim.

### 1.1 Two-Tier Context Compaction (`src/services/compact/`)

1. **Tier 1 — Micro-Compaction (`microCompact.ts`)**
   - Zero-LLM pruning pass executed before invoking summarization.
   - Identifies compactable tool outputs, keeps the most recent `keepRecent` tool results (`new Set(compactableIds.slice(-keepRecent))`), and replaces older bulky tool payloads with a placeholder string (`TIME_BASED_MC_CLEARED_MESSAGE = '[Old tool result content cleared]'`).
   - Preserves image/token budget assumptions (`IMAGE_MAX_TOKEN_SIZE = 2000`) and leaves recent tool interactions completely intact.

2. **Tier 2 — Auto-Compaction (`autoCompact.ts`, `compact.ts`, `prompt.ts`)**
   - **Exact constants & threshold formula:**
     - `MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000` (reserved for generating the summary itself)
     - `AUTOCOMPACT_BUFFER_TOKENS = 13_000`
     - `WARNING_THRESHOLD_BUFFER_TOKENS = 20_000`
     - `ERROR_THRESHOLD_BUFFER_TOKENS = 20_000`
     - `MANUAL_COMPACT_BUFFER_TOKENS = 3_000`
     - `effectiveContextWindow = contextWindow - Math.min(maxOutputTokens, MAX_OUTPUT_TOKENS_FOR_SUMMARY)`
     - `autoCompactThreshold = effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS`
   - **Circuit breaker:** `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`. Tracks `consecutiveFailures` (reset to `0` on success, incremented on failure). Once tripped, compaction skips retries so unrecoverable `prompt_too_long` sessions cannot burn runaway API calls.
   - **Pre-compaction hooks & post-compact restoration (`compact.ts`):**
     - Invokes `executePreCompactHooks` before summarizing.
     - Strips reinjected attachments / heavy images when retrying (`MAX_PTL_RETRIES = 3`, `MAX_COMPACT_STREAMING_RETRIES = 2`).
     - Restores bounded post-compact context (`POST_COMPACT_MAX_FILES_TO_RESTORE = 5`, `POST_COMPACT_MAX_TOKENS_PER_FILE = 5_000`, `POST_COMPACT_MAX_TOKENS_PER_SKILL = 5_000`, `POST_COMPACT_TOKEN_BUDGET = 50_000`, `POST_COMPACT_SKILLS_TOKEN_BUDGET = 25_000`).
   - **Structured summarization prompt (`prompt.ts`):**
     - Uses a strict text-only preamble (`NO_TOOLS_PREAMBLE`) forbidding tool calls during compaction.
     - Uses an internal analysis scratchpad block followed by a structured `<summary>` capturing explicit user intent, technical concepts, files/artifacts touched, errors and fixes, problem solving, user messages, pending tasks, current state, and exact next step.

### 1.2 Durable Memory Index & Taxonomy (`src/memdir/`)

- **Index file & caps (`memdir.ts`):**
  - `ENTRYPOINT_NAME = 'MEMORY.md'`
  - `MAX_ENTRYPOINT_LINES = 200`
  - `MAX_ENTRYPOINT_BYTES = 25_000`
  - `truncateEntrypointContent()` trims to both line and byte caps on clean line boundaries (never cutting mid-line) and reports whether truncation occurred.
- **Four-category taxonomy (`memoryTypes.ts`):**
  - `MEMORY_TYPES = ['user', 'feedback', 'project', 'reference']`
  - Restricts durable memory to context *not* derivable from inspecting current project files/git/docs. Invalid or unknown types degrade gracefully.
- **Automatic injection, no manual tools:**
  - `MEMORY.md` acts strictly as a concise pointer index (`- [Title](file.md) — one-line hook`), while details live in topic files. No manual `remember`/`recall` tools are exposed to the model.

### 1.3 Background Memory Consolidation (`src/services/autoDream/`)

- **Cheap-to-expensive 3-gate order (`autoDream.ts`, `consolidationLock.ts`):**
  1. **Time gate:** elapsed time since `lastConsolidatedAt` >= `minHours` (`DEFAULTS.minHours = 24`).
  2. **Activity gate:** sessions modified since `lastConsolidatedAt` >= `minSessions` (`DEFAULTS.minSessions = 5`), with scan throttling (`SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1000`).
  3. **Concurrency lock:** atomic lock acquisition with stale-holder reclamation (`HOLDER_STALE_MS = 60 * 60 * 1000` — 1 hour), rollback on failure, and conflict detection across concurrent workers.
- **4-phase consolidation workflow (`consolidationPrompt.ts`):**
  1. **Phase 1 — Orient:** List memory files, read `MEMORY.md`, skim existing topic files to avoid duplicates.
  2. **Phase 2 — Gather:** Review new session signal, daily/recent notes, and drifted facts (narrowly, without dumping whole histories).
  3. **Phase 3 — Consolidate:** Merge into existing topic files, convert relative dates to absolute dates, delete contradicted facts.
  4. **Phase 4 — Prune and index:** Keep `MEMORY.md` under `200` lines and `25_000` bytes as a terse pointer index with one-line hooks under ~150 characters.

---

## 2. Clean-Room Provider-Agnostic Implementation (`packages/agent-core/src/memory/`)

### 2.1 Token Estimator (`tokenEstimator.ts`)
- Fast, zero-dependency estimator handling canonical `Message[]` (`system`, `user`, `assistant`, `tool`) and multi-part `ContentBlock[]` (`text`, `thinking`, `tool_use`, `tool_result`), plus `ToolDefinition[]` JSON schema overhead and binary/image placeholder budgets (`IMAGE_PLACEHOLDER_TOKENS = 2_000`).

### 2.2 Tier 1 — Micro-Compaction (`compaction/microCompact.ts`)
- Pure, non-mutating pass over canonical `Message[]`.
- Preserves the most recent `keepRecentToolMessages` (default `5`) `role: "tool"` messages untouched.
- Replaces older bulky `tool_result` payloads with `"[Earlier tool output cleared to save context]"` while preserving `toolUseId`, `name`, `isError`, and strict `role: "tool"` separation.
- Returns `{ messages, clearedCount, estimatedTokensBefore, estimatedTokensAfter, tokensSaved }`.

### 2.3 Tier 2 — Auto-Compaction (`compaction/autoCompact.ts` & `compaction/prompt.ts`)
- Computes:
  - `effectiveWindow = contextWindowTokens - Math.min(maxOutputTokens, MAX_OUTPUT_TOKENS_FOR_SUMMARY)`
  - `effectiveLimit = effectiveWindow - bufferTokens` (defaults: `MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000`, `AUTOCOMPACT_BUFFER_TOKENS = 13_000`).
- Enforces the `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` circuit breaker from `CompactionState` — returns `{ status: 'circuit_open' }` without calling `LLMProvider`.
- Invokes `HookRunner` (`pre_compact`) if provided before running summarization.
- Builds a clean-room structured compaction prompt (`prompt.ts`) covering:
  1. Primary User Objective & Constraints
  2. Completed Milestones & Artifacts/Files Touched
  3. Key Decisions & Errors Resolved
  4. Exact Next Steps & Active Context
- Explicitly fences serialized conversation content inside untrusted data tags with an anti-injection directive so prompt injections embedded in tool outputs or web pages cannot override summarization instructions.
- Strips any drafting `<analysis>` block before storing the final `<summary>` text, preserves the most recent boundary turns (`keepRecentMessages`, default `4`), resets `consecutiveFailures = 0` on success, and increments `consecutiveFailures` on error.

### 2.4 Pluggable Durable Memory (`store/`) — Zero Manual Tools
- No `remember` or `recall` `AgentTool` definitions exist anywhere in the codebase.
- `MemoryStore` interface (`store/types.ts`):
  - `readIndex()`, `writeIndex(content)`
  - `listTopics()`, `readTopic(slug)`, `writeTopic(slug, content)`, `deleteTopic(slug)`
  - `getConsolidationState()`, `setConsolidationState(state)`
  - `tryAcquireLock(ownerId, now, ttlMs)`, `releaseLock(ownerId)`
- Enforces the 4-category general-purpose taxonomy (`user`, `feedback`, `project`, `reference`) with slug sanitization preventing path traversal.
- `MAX_INDEX_LINES = 200` and `MAX_INDEX_BYTES = 25_000` enforced on read/write and prompt formatting via `truncateMemoryIndex()` and `formatMemoryPromptSection()`, integrating directly with `SystemPromptBuilder.addSection(...)`.
- Two concrete adapters:
  - `EnvMemoryStore` (`store/envStore.ts`): stores `.agent/memory/MEMORY.md`, `.agent/memory/topics/<slug>.md`, and `.agent/memory/.consolidation.json` via `ExecutionEnvironment`.
  - `InMemoryMemoryStore` (`store/inMemoryStore.ts`): stateless/test store implementing the exact same contract.

### 2.5 Gated Background Consolidation (`dream/autoDream.ts`)
- Enforces the exact cheap-to-expensive 3-gate order before calling `LLMProvider`:
  1. **Time gate:** `now - lastConsolidatedAt >= minIntervalMs` (default `24 * 60 * 60 * 1000`).
  2. **Activity gate:** `sessionsSinceLastConsolidation >= minSessions` (default `5`).
  3. **Concurrency lock:** atomic `store.tryAcquireLock(...)` with stale-lock TTL expiration (default `60 * 60 * 1000` ms).
- Executes the 4-phase consolidation workflow (`Orient` -> `Gather` -> `Consolidate` -> `Prune`) via `LLMProvider`, applies validated topic updates and index pruning capped at `200` lines / `25_000` bytes, resets session counter and updates `lastConsolidatedAt` on success, and always releases the lock on exit (rolling back timestamp on failure).

### 2.6 Unified Facade (`index.ts`)
- `MemoryManager` coordinates token estimation, Tier 1 micro-compaction, Tier 2 auto-compaction, durable memory prompt section generation, session-end activity recording, and gated `autoDream` consolidation.
