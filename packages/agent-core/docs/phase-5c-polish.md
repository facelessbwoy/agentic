# Phase 5C: Runtime State Separation & Live-Test Reliability Polish

Four surgical, non-breaking refinements applied to `packages/agent-core/` based on the live NVIDIA NIM (`nvidia/nemotron-3.5-super-vl-120b-a12b`) benchmark findings documented in `docs/live-test-nemotron-120b.md`.

---

## 1. Runtime State Separation (`stateEnv` vs. Workspace `cwd`)

- Declarative project configuration (`.agent/AGENTS.md`, `.agent/skills/`, `.agent/plugins/`) stays inside the workspace `ExecutionEnvironment` (`env`).
- Workspace `glob` and `grep` remain completely honest (no `.agent` ignore hacks).
- Runtime artifacts are now isolated in `stateEnv?: ExecutionEnvironment`:
  - **`src/types/tools.ts`:** Added optional `stateEnv?: ExecutionEnvironment` to `ToolContext`.
  - **`src/tools/orchestrator.ts`:** Added `stateEnv?: ExecutionEnvironment` to `ToolDispatchContext`, forwarded it into `ToolContext`, and routed `spillOversizedOutput(...)` to `dispatchContext.stateEnv ?? dispatchContext.env`.
  - **`src/loop/queryLoop.ts`:** Added `stateEnv?: ExecutionEnvironment` to `QueryLoopParams` and passed it to `dispatchToolCalls(...)`.
  - **`src/loop/engine.ts`:** Added `stateEnv?: ExecutionEnvironment` to `AgentEngineOptions` (defaulting to an isolated `InMemoryExecutionEnvironment({ cwd: '/harness-state' })` to keep `engine.ts` runtime-agnostic and avoid polluting user `cwd`). Default `memoryManager` (`EnvMemoryStore`) and default `checkpointStore` (`EnvCheckpointStore`) both bind to `this.stateEnv`.

## 2. Compaction Synced With Real Provider Token Usage & Single `microCompact` Pass

- **`src/loop/queryLoop.ts`:** Removed the redundant standalone `microCompact()` call prior to `MemoryManager.compactIfNeeded()` so Tier 1 `microCompact` runs **once** per turn inside the compaction pipeline. Removed the now-unused `estimateConversationTokens` import.
- **`src/types/state.ts`:** Added `lastReportedInputTokens?: number` to `LoopState`.
- **`src/memory/compaction/autoCompact.ts`:** Added `lastReportedInputTokens?: number` and `prunedTokensSinceReport?: number` to `AutoCompactOptions`. Evaluates thresholds using `Math.max(estimatedTokensBefore, Math.max(0, lastReportedInputTokens - prunedTokensSinceReport))` and reports that value as `estimatedTokensBefore` across hook payloads and return objects.
- **`src/memory/index.ts`:** Forwarded `lastReportedInputTokens` and `prunedTokensSinceReport: micro.tokensSaved` from `compactIfNeeded()` into `autoCompactMessages()`.
- **`src/loop/queryLoop.ts` & `src/loop/engine.ts`:**
  - Updated `lastReportedInputTokens` whenever `message_complete` reports `usage.inputTokens > 0`.
  - Reset `lastReportedInputTokens` to `undefined` whenever pre-flight or reactive `autoCompact` succeeds (`status === 'compacted'`), preventing immediate re-compaction against a stale pre-compaction count.
  - Added optional `contextWindowOverride?: number` to `AgentRunParams` (inherited by `AgentResumeParams`) and `QueryLoopParams`, taking precedence over `ModelCatalog`'s `contextWindow` in `resolveModelLimits()`.

## 3. NVIDIA Default Capability Metadata & `smoke.ts` Diagnostics

- **`src/providers/nvidia/models.ts`:** Changed `parseNvidiaModelEntry()` defaults to `capabilities: { reasoning: false, toolCall: false }` so raw unenriched `/v1/models` entries (such as `bigcode/starcoder2-15b`) are never falsely treated as tool-capable before `ModelCatalog` merges `models.dev` metadata.
- **`src/loop/smoke.ts`:**
  - Separated `stateEnv` (`InMemoryExecutionEnvironment({ cwd: '/smoke-state' })`) from workspace `env`.
  - Auto-selection now prefers models with `capabilities.toolCall === true && (m.contextWindow ?? 0) >= 32_768` (falling back to `toolCall === true`, or throwing a descriptive error if none match).
  - Logs `event.error` to `console.error` and sets `process.exitCode = 1` when `loop_complete` emits `reason === 'error'`.

## 4. Verification & New Unit Tests

Added tests covering every Phase 5C requirement:
1. **`loop.test.ts` Test 7:** Verifies checkpoints, `.agent/memory/.consolidation.json`, and spilled oversized tool outputs (`tool-results/big-read.txt`) write exclusively to `stateEnv` with zero runtime pollution inside workspace `cwd`.
2. **`loop.test.ts` Test 8:** Verifies `lastReportedInputTokens` triggers `autoCompact` when real provider input tokens exceed the effective threshold even with tiny character-estimated messages, and verifies `contextWindowOverride` overrides a 1M `ModelCatalog` window.
3. **`providers.test.ts`:** Verifies `parseNvidiaModelEntry()` defaults `toolCall: false` and `reasoning: false` until enriched by `models.dev` metadata.
