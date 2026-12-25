# Phase 5B: `queryLoop` Engine, Recovery Paths & Checkpointing

This document records the blueprint findings from `src/query.ts`, `src/QueryEngine.ts`, `src/query/deps.ts`, `src/query/tokenBudget.ts`, and `src/query/stopHooks.ts` inside `yasasbanukaofficial/claude-code`, followed by our clean-room, provider-blind loop engine and `AgentEngine` facade in `packages/agent-core/src/loop/`.

---

## 1. Reference Blueprint Inspection Notes

Inspecting the reference repository (removing the temporary clone immediately afterward) highlighted four core orchestration patterns:

1. **Dependency Injection Seam (`src/query/deps.ts`)**
   - `QueryDeps` passes I/O boundaries (`callModel`, `microcompact`, `autocompact`, `uuid`) explicitly into the loop so unit tests can inject deterministic fakes directly without monkey-patching module imports.
   - Our `LoopDeps` generalizes this to `now`, `uuid`, `sleep`, `logger`, and `providerCall`.

2. **Explicit `while (true)` TAOR Async Generator (`src/query.ts`)**
   - Runs a clean Think -> Act -> Observe -> Repeat loop yielding typed lifecycle events while keeping terminal UI completely separate.
   - Checks tool-use **by inspecting actual `tool_use` content blocks**, explicitly noting that provider `stop_reason === 'tool_use'` flags can be inconsistent across models/backends.
   - Resets recovery counters (`maxOutputTokensRecoveryCount = 0`, `hasAttemptedReactiveCompact = false`) once a turn progresses normally into tool execution so recoveries remain scoped per stall.

3. **Targeted Recovery Paths (`src/query.ts`)**
   - **`max_tokens` auto-continuation:** Bounded by `MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3`. When output truncates mid-response, appends a concise continuation nudge and re-enters the loop rather than returning a broken response.
   - **Reactive `prompt_too_long` compaction:** Guarded by `hasAttemptedReactiveCompact`. On a context-length error, flips the guard, forces compaction, and retries once before failing (while respecting the 3-failure `autoCompact` circuit breaker).
   - **Transient retries & model fallback:** Retries retryable provider errors (`rate_limit`, `timeout`, `network`, `server_error`) with exponential backoff, and optionally switches to a configured `fallbackModelTarget` when retries exhaust.

4. **Budget Tracking & Post-Turn Stop Hooks (`src/query/tokenBudget.ts`, `src/query/stopHooks.ts`)**
   - Enforces explicit turn and token caps cleanly between turns (`maxTurns`, `maxTotalTokens`).
   - Runs post-completion lifecycle hooks (`session_end`) and background memory consolidation (`autoDream`) outside the hot turn loop.

---

## 2. Clean-Room Implementation (`packages/agent-core/src/loop/`)

```text
packages/agent-core/src/loop/
├── index.ts         # Public loop exports
├── deps.ts          # Injectable LoopDeps (now, uuid, sleep, logger, providerCall)
├── checkpoint.ts    # InMemoryCheckpointStore & EnvCheckpointStore (.agent/checkpoints/)
├── queryLoop.ts     # Core async-generator TAOR state machine + recovery paths
├── engine.ts        # High-level AgentEngine facade (run, resume, prompt assembly, autoDream)
├── smoke.ts         # Runnable real-LLM smoke test (auto-detects env API key)
└── loop.test.ts     # Comprehensive end-to-end tests across all recovery & lifecycle paths
```

### Lifecycle Events (`LoopEvent`)
- `turn_start` — `{ turnCount, modelTarget }`
- `model_chunk` — forwarded normalized `StreamChunk`
- `compaction` — `{ tier: 'micro' | 'auto', tokensSaved, status, summaryText?, error? }`
- `tool_batch_start` — `{ turnCount, callCount, batchCount }`
- `tool_result` — `{ turnCount, call, message, durationMs, spilled, spilledPath? }`
- `recovery` — `{ kind: 'max_tokens' | 'reactive_compact' | 'model_fallback', attempt, detail? }`
- `checkpoint_saved` — `{ sessionId, turnCount }`
- `loop_complete` — `{ reason: 'completed' | 'max_turns' | 'budget_exceeded' | 'aborted' | 'error', state, error? }`

### Key Guarantees
- **Provider-blind:** `queryLoop` delegates every model call to `ProviderRegistry.stream(modelTarget, ...)` and reads `contextWindow` / `maxOutputTokens` dynamically from `ModelCatalog` (with safe fallback defaults if a model is unlisted).
- **Strict 3-role canonical history:** `user`, `assistant`, and `tool` messages remain cleanly separated end-to-end.
- **Stateless resumption:** `CheckpointStore` persists `LoopState` (plus active target/compaction metadata) after every tool round and on terminal exit, enabling `AgentEngine.resume(sessionId, overrideInput?)`.
- **Safe smoke test:** `smoke.ts` detects `GEMINI_API_KEY`, `NVIDIA_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` from `process.env`, discovers live models through `ModelCatalog`, runs a real multi-turn create/read/edit task inside `InMemoryExecutionEnvironment`, and prints streaming deltas, tool calls, and token usage.

---

## 3. Verification

Unit and end-to-end tests in `packages/agent-core/src/loop/loop.test.ts` verify:
1. Multi-turn tool execution loop (`user` -> `assistant` tool_use -> canonical `role: "tool"` result -> `assistant` final answer).
2. `max_tokens` recovery auto-continuation up to `MAX_OUTPUT_TOKENS_RECOVERY_LIMIT`.
3. Reactive `context_length_exceeded` compaction recovery and the 3-failure circuit breaker.
4. Transient retryable error exponential backoff + fallback model target switching.
5. Mid-run checkpoint persistence (`EnvCheckpointStore` & `InMemoryCheckpointStore`) and `AgentEngine.resume(sessionId)`.
6. `session_end` hook firing, session activity recording, and `autoDream` consolidation triggering after a completed run.
