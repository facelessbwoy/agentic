# Phase 2: Tool Registry, Batch Orchestrator, `role: "tool"` Separation & Core Primitives

This document records what was implemented in Phase 2 inside `packages/agent-core/src/tools/`.

---

## Key Architectural Decisions

1. **Strict three-role conversation separation (`formatter.ts`)**
   - Canonical tool results are emitted exclusively as `role: "tool"` messages containing `ToolResultBlock` payloads (`toolUseId`, `name`, `content`, `isError`).
   - Tool results are never wrapped inside `role: "user"` messages and never inject Anthropic-specific `<system-reminder>` or XML wrapper tags.
   - Tool failures are normalized with a neutral prefix: `[TOOL_ERROR: <toolName>] <details>`.
   - Downstream provider adapters (Phase 5 / provider wiring) can map these canonical messages cleanly to OpenAI/NIM native `role: "tool"`, Gemini `functionResponse`, or Anthropic grouped `tool_result` blocks.

2. **Concurrency-safe batch partitioning (`orchestrator.ts`)**
   - `partitionToolCalls()` groups consecutive calls where `tool.isReadOnly === true` and `isConcurrencySafe(input) !== false` into parallel batches executed via `Promise.all`.
   - Any mutating or non-safe tool (`isReadOnly === false`, or `isConcurrencySafe()` returning `false` or throwing) runs alone as a single-item serial barrier batch so writes and shell commands never race.
   - Missing tools, schema validation failures, aborted signals, and runtime exceptions inside `execute()` are all caught and returned as `isError: true` canonical `role: "tool"` messages so a single failing call never crashes the turn loop.
   - Result records preserve exact input order and report duration, spill status, and optional lifecycle callbacks (`onBatchStart`, `onBatchComplete`, `onToolComplete`).

3. **Zero-dependency input validation (`validator.ts`)**
   - Validates tool arguments against each tool's JSON Schema before execution: object/primitive/integer types, `required` properties, `enum` membership, string length bounds, numeric min/max bounds, nested objects, array `items`, and `additionalProperties`.
   - Returns structured error details instead of throwing so the LLM receives actionable feedback to self-correct.

4. **Oversized output spilling (`outputSpill.ts`)**
   - Intercepts tool output exceeding `30_000` characters (configurable) and writes the full text to `.agent-tmp/tool-results/<sanitizedToolCallId>.txt` through `context.env.writeFile(...)`.
   - Returns a compact preview containing the first `1_500` chars, last `1_500` chars, total character and line counts, omitted character count, and the saved path so the model can inspect slices via `read`.
   - Sanitizes `toolCallId` before building the spill path and falls back cleanly to a truncated preview if spilling fails.

5. **Environment isolation (`environments/`)**
   - `LocalExecutionEnvironment` (`local.ts`): backed by `node:fs/promises` and `node:child_process.spawn` with working-directory boundary enforcement (lexical check plus `realpath` ancestor check to block symlink escapes) unless `allowOutsideCwd: true`, default `30_000 ms` command timeout, abort signal handling, and automatic parent directory creation on `writeFile`.
   - `InMemoryExecutionEnvironment` (`memory.ts`): virtual POSIX filesystem with `snapshot()` / `hasFile()` helpers and a pluggable mock command handler for deterministic unit testing.

---

## Directory Layout Delivered

```text
packages/agent-core/src/tools/
├── index.ts                 # Public exports & createDefaultToolRegistry()
├── registry.ts              # ToolRegistry (register, unregister, has, get, list, listSchemas, filter)
├── orchestrator.ts          # partitionToolCalls() & dispatchToolCalls()
├── formatter.ts             # formatToolError(), formatToolResult(), createToolMessage(), buildToolErrorMessage()
├── outputSpill.ts           # spillOversizedOutput()
├── validator.ts             # validateToolInput()
├── environments/
│   ├── local.ts             # LocalExecutionEnvironment
│   └── memory.ts            # InMemoryExecutionEnvironment
├── primitives/
│   ├── bash/                # isReadOnly: false (timeout-aware shell execution)
│   │   ├── index.ts
│   │   ├── prompt.ts
│   │   └── schema.ts
│   ├── read/                # isReadOnly: true (1-based offset/limit line numbering)
│   │   ├── index.ts
│   │   ├── prompt.ts
│   │   └── schema.ts
│   ├── write/               # isReadOnly: false (UTF-8 write with parent dir creation)
│   │   ├── index.ts
│   │   ├── prompt.ts
│   │   └── schema.ts
│   ├── edit/                # isReadOnly: false (exact replace with uniqueness guard & replace_all)
│   │   ├── index.ts
│   │   ├── prompt.ts
│   │   └── schema.ts
│   ├── glob/                # isReadOnly: true (zero-dep *, **, ?, [], {} matcher; ignores .git & node_modules)
│   │   ├── index.ts
│   │   ├── prompt.ts
│   │   └── schema.ts
│   └── grep/                # isReadOnly: true (regex search with path/glob filters & match cap)
│       ├── index.ts
│       ├── prompt.ts
│       └── schema.ts
└── tools.test.ts            # Unit tests covering batching, barriers, validation, spilling & environments
```

All six primitives depend exclusively on `context.env` (`ExecutionEnvironment`) and contain zero direct `node:fs` or `node:child_process` imports.

---

## Verification

Unit tests in `packages/agent-core/src/tools/tools.test.ts` cover:
- Strict `role: "tool"` message formatting and neutral `[TOOL_ERROR: ...]` prefixing (no `role: "user"` wrapping or XML tags).
- JSON Schema validation error reporting without throwing (`required`, types, `enum`, nested objects/arrays, `additionalProperties`).
- `partitionToolCalls()` grouping consecutive reads into parallel batches and isolating mutating tools as single-item serial barriers.
- Runtime concurrency proof verifying overlapping execution for parallel reads and non-overlapping execution across a write barrier.
- Runtime exception containment and unknown-tool error conversion.
- Oversized output spilling to `.agent-tmp/tool-results/<id>.txt` with head/tail preview and subsequent slice inspection via `read`.
- All six primitives (`bash`, `read`, `write`, `edit`, `glob`, `grep`) running against `InMemoryExecutionEnvironment`.
- `LocalExecutionEnvironment` read/write/list/exec behavior and path-traversal blocking outside `cwd`.
- Zero direct `node:fs` / `node:child_process` imports inside `src/tools/primitives/`.

Commands verified:
- `npx tsc -p packages/agent-core/tsconfig.json --noEmit`
- `npx --yes tsx --test packages/agent-core/src/contracts.test.ts packages/agent-core/src/tools/tools.test.ts`
- `compile_applet` & `lint_applet`
