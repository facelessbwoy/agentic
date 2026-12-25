# Parallel & Streaming Tool Execution Architecture

## Overview

The harness previously partitioned tool calls into batches and awaited `Promise.all()` per batch only after the LLM finished emitting `message_complete`. While safe, waiting for the entire LLM response and then waiting for the slowest sibling in each `Promise.all()` batch introduced head-of-line blocking and sluggish SSE feedback.

This document records the blueprint-aligned parallel tool execution architecture implemented directly from `yasasbanukaofficial/claude-code`:

1. **`src/utils/generators.ts` (`all`)** — Mirrors `src/utils/generators.ts`
2. **`src/tools/orchestrator.ts` (`runTools`, `getMaxToolUseConcurrency`)** — Mirrors `src/services/tools/toolOrchestration.ts`
3. **`src/tools/streamingExecutor.ts` (`StreamingToolExecutor`)** — Mirrors `src/services/tools/StreamingToolExecutor.ts`
4. **`src/providers/*` (`ToolCallEndChunk`)** — Emits mid-stream completion events per tool block
5. **`src/loop/queryLoop.ts`** — Mirrors `src/query.ts` mid-stream execution, `Promise.race` completion draining, and `discard()` recovery

---

## Core Components

### 1. Bounded-Concurrency Generator Combinator (`src/utils/generators.ts`)

`all<A>(generators, concurrencyCap)` drives up to `concurrencyCap` active async generators simultaneously using `Promise.race`:

- Yields values **immediately** as any active generator produces a value (zero waiting for slower siblings).
- Pulls the next queued generator from `waiting.shift()` the instant an active slot completes.

### 2. Batch Orchestration (`src/tools/orchestrator.ts`)

- **`DEFAULT_MAX_TOOL_USE_CONCURRENCY = 10`**: Configurable via `HARNESS_MAX_TOOL_USE_CONCURRENCY` or `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY`, bounded by `getMaxToolUseConcurrency()`.
- **`partitionToolCalls()`**: Groups consecutive concurrency-safe read-only calls (`isReadOnly === true` and `isConcurrencySafe(input) !== false`) into parallel batches, isolating mutating or non-safe calls (`write`, `edit`, `bash`) into single-item serial barriers.
- **`runTools()`**: Async generator that runs concurrent batches through `runToolsConcurrently()` (backed by `all(..., getMaxToolUseConcurrency())`) and serial barriers sequentially, yielding `{ type: 'tool_complete', ... }` as each tool finishes.
- **`dispatchToolCalls()`**: Wraps `runTools()` to fire `onToolComplete` incrementally while returning `ToolDispatchRecord[]` in original input declaration order.

### 3. Mid-Stream `StreamingToolExecutor` (`src/tools/streamingExecutor.ts`)

Instantiated once per model turn inside `queryLoop()`:

- **Tool lifecycle states:** `'queued' | 'executing' | 'completed' | 'yielded'`.
- **Synchronous slot reservation:** `executeTool()` sets `tool.status = 'executing'` synchronously before any `await` so `canExecuteTool()` and `processQueue()` never exceed `getMaxToolUseConcurrency()` or bypass serial barriers.
- **Barrier ordering:** When `processQueue()` encounters a queued `!isConcurrencySafe` call while tools are already executing, it breaks out of the scan so later queued calls wait behind the serial barrier.
- **Non-blocking `Promise.race` draining (`getCompletedResults` / `getRemainingResults`):**
  - During model streaming, `tool_call_end` triggers `addTool()` and `getCompletedResults()` immediately drains finished fast tools and live nested subagent events (`subagent_start`, `subagent_event`, `subagent_complete`).
  - Once `message_complete` arrives, any un-queued tool calls are added (deduplicated by `call.id`) and `getRemainingResults()` races `[...executingPromises, notifyPromise]` so fast parallel reads stream to the UI without waiting on slower siblings.
  - Inside `getCompletedResults()`, a currently executing non-concurrency-safe barrier stops later yields, whereas an executing concurrency-safe sibling never blocks faster completed peers.
- **Canonical message ordering (`getOrderedMessages()`):** Returns `role: 'tool'` messages in the exact `addTool` insertion order matching the assistant message's `tool_use` blocks.
- **Sibling `bash` error cancellation:** Uses a per-turn `siblingAbortController` (child of parent `signal`). If a `bash` call returns `isError: true`, `siblingAbortController.abort('sibling_error')` cancels in-flight/queued sibling tools with `Cancelled: parallel tool call bash(...) errored` without aborting the parent turn. Errors in read-only tools do not cancel siblings.
- **Error/fallback cleanup (`discard()`):** Aborts speculative in-flight tool work cleanly if the stream fails, retries, or switches to `fallbackModelTarget`.

### 4. Mid-Stream `ToolCallEndChunk` Emission Across Providers

Added `ToolCallEndChunk` (`{ type: 'tool_call_end', toolCallId, toolName, input, index?, signature? }`) to `StreamChunk` (`src/types/providers.ts`):

- **Anthropic (`src/providers/anthropic/translation.ts`):** Emits `tool_call_end` on `content_block_stop` for `tool_use` blocks.
- **Gemini (`src/providers/gemini/translation.ts`):** Emits `tool_call_end` right after `tool_call_delta` when each `functionCall` part arrives.
- **OpenAI-compatible (`src/providers/openai-compat/helpers.ts`):** Emits `tool_call_end` once balanced JSON arguments complete for a `tool_call` index, when a higher `tc.index` begins, or on `finish_reason`.
- `loopEventToOpenAiChunks()` (`src/api/service/openaiMapper.ts`) ignores `tool_call_end` so downstream OpenAI wire clients receive standard incremental `tool_calls` deltas without duplicate frames, while `agent.tool_result` SSE frames stream live as each tool finishes.
