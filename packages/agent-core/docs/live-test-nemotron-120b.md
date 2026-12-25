# Live LLM Integration & Multi-Step Benchmark Report (NVIDIA NIM — Nemotron 120B)

**Run Timestamp:** `2026-12-24T07:17:12-08:00`  
**Overall Result:** **4 / 4 Benchmark Scenarios `PASS`** (`smoke.ts` `PASS` when pinned to Nemotron 120B; `FAIL` on default auto-pick due to `starcoder2-15b` being first alphabetically — details below).  
**Total Live Benchmark Duration:** `235,325 ms` (~3.9 minutes), exit code `0`, empty `stderr`.  
**Harness Modifications:** **None** (strict read-only observation; zero changes made to existing files under `packages/agent-core/src/`).  
**Disposable Sandbox Cleanup:** Verified `/tmp/agent-live-test-LRxDM6 existsAfterDelete=false` and zero leftover `/tmp/agent-live-test-*` directories.

---

## 1. Live `ModelCatalog` Discovery (NVIDIA NIM)

Queried `ModelCatalog` merging live `NvidiaNimProvider.listModels()` (`https://integrate.api.nvidia.com/v1/models`) with `https://models.dev/api.json`. Total NVIDIA models returned: **33**.

Exact match for `/nemotron.*120b/i`:

```json
{
  "id": "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "provider": "nvidia",
  "displayName": "Nemotron 3.5 Super VL 120B A12B",
  "capabilities": {
    "reasoning": true,
    "toolCall": true,
    "vision": true
  },
  "raw": {
    "id": "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "object": "model",
    "created": 735790403,
    "owned_by": "nvidia"
  },
  "contextWindow": 1048576,
  "maxOutputTokens": 131072
}
```

- **Resolved `ProviderRegistry` target:** `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`
- **Confirmed wire routing:** Double-prefix `nvidia/nvidia/...` stripped cleanly on the first `/` so the NVIDIA NIM API received `nvidia/nemotron-3.5-super-vl-120b-a12b` and responded with streaming reasoning + tool calls across all runs.

---

## 2. Step 1: `smoke.ts` Results

### 2A. Default Auto-Discovery (`GEMINI_API_KEY=""`, `AGENT_SMOKE_MODEL` unset)

- **Status:** `FAIL` (`reason="error"`)
- **Duration:** `1,493 ms`
- **Turns:** `1`
- **Usage:** `{"inputTokens":0,"outputTokens":0,"totalTokens":0}`
- **Exit code:** `0` (even though loop terminated with `reason="error"`)
- **Verbatim stdout:**
```text
Discovering live models from nvidia...
Running multi-turn smoke task with target: nvidia/bigcode/starcoder2-15b

[Turn 1] (nvidia/bigcode/starcoder2-15b)


Completed with reason="error"
Usage: {"inputTokens":0,"outputTokens":0,"totalTokens":0}
Workspace snapshot: {
  ".agent/memory/.consolidation.json": "{\n  \"lastConsolidatedAt\": 0,\n  \"sessionsSinceLastConsolidation\": 1,\n  \"totalConsolidations\": 0\n}"
}
```
- **Stderr:** *(empty)*
- **Root cause observed (unmodified):** `parseNvidiaModelEntry` defaults every model to `toolCall: true`, so `smoke.ts`'s `models.find((m) => m.capabilities.toolCall)` picks the first alphabetical entry (`bigcode/starcoder2-15b`), which failed on Turn 1. Additionally, `smoke.ts` does not print `event.error` in `case 'loop_complete'` or set `process.exitCode = 1` on `reason === 'error'`.

### 2B. Pinned to Nemotron 120B (`AGENT_SMOKE_MODEL="nvidia/nemotron-3.5-super-vl-120b-a12b"`)

- **Status:** `PASS` (`reason="completed"`)
- **Duration:** `6,933 ms`
- **Turns:** `4`
- **Tools Called:** `["write", "read", "edit"]`
- **Usage:** `{"inputTokens":9474,"outputTokens":232,"totalTokens":9706}`
- **Verbatim stdout:**
```text
Running multi-turn smoke task with target: nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b

[Turn 1] (nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b)
[think] Let[think]  me complete[think]  these steps one by[think]  one.
  -> tool_call: write (call-48dbb01f-4d2f-4e43-b82a-1d5a70380687)
  <- tool_result (write, 2ms): tool
[Turn 2] (nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b)
[think] The[think]  file was created[think]  successfully. Now I[think]  need to read it[think]  back,[think]  then edit it.
  -> tool_call: read (call-65c49457-cb20-4343-8420-f7abbc329906)
  <- tool_result (read, 0ms): tool
[Turn 3] (nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b)
[think] I[think]  can[think]  see the file contains[think]  "alpha" on[think]  line 1 and[think]  "beta" on[think]  line 2.[think]  Now I need to[think]  edit it to replace[think]  "beta" with[think]  "gamma".
  -> tool_call: edit (call-b13b924e-2f23-4868-9fed-58c1aca24e9f)
  <- tool_result (edit, 1ms): tool
[Turn 4] (nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b)
[think] All[think]  steps complete[think] . The file now[think]  contains "alpha"[think]  and "gamma".[think]  Respond[think]  with one[think] -sentence confirmation[think] .The file `notes/hello.txt` now contains "alpha" on line 1 and "gamma" on line 2.

Completed with reason="completed"
Usage: {"inputTokens":9474,"outputTokens":232,"totalTokens":9706}
Workspace snapshot: {
  "notes/hello.txt": "alpha\ngamma",
  ".agent/memory/.consolidation.json": "{\n  \"lastConsolidatedAt\": 0,\n  \"sessionsSinceLastConsolidation\": 1,\n  \"totalConsolidations\": 0\n}"
}
```
- **Stderr:** *(empty)*

---

## 3. Step 2: Live Benchmark Scenarios (`packages/agent-core/src/loop/live-benchmark.ts`)

| Scenario | Status | Turns | Duration | Tokens (in / out / total) | Thinking Chars | Tools Called |
| --- | --- | --- | --- | --- | --- | --- |
| 1. Multi-File Scaffolding, Search & Surgical Editing | `PASS` | 6 | 75,888 ms | 29,841 / 2,959 / 32,800 | 4,727 | `write`, `write`, `write`, `glob`, `grep`, `read`, `edit`, `bash` |
| 2. Autonomous Multi-Step Bug Hunting & Self-Correction | `PASS` | 5 | 15,018 ms | 13,921 / 672 / 14,593 | 478 | `bash`, `read`, `read`, `read`, `edit`, `bash` |
| 3. Progressive `.agent/skills/` Activation & Hook Enforcement | `PASS` | 5 | 24,689 ms | 14,341 / 1,063 / 15,404 | 1,991 | `skill`, `glob`, `bash`, `write`, `read` |
| 4. Log Processing, Compaction, Checkpointing & `resume()` | `PASS` | 2 -> 5 | 118,202 ms | 130,013 / 2,708 / 132,721 | 3,509 | `glob`, `bash`, `read`×6, `write` |

### Scenario 1: Multi-File Scaffolding, Search & Surgical Editing
- **Status:** `PASS`
- **Terminal reason:** `completed`
- **Stop reasons:** `["tool_use","tool_use","tool_use","tool_use","tool_use","end_turn"]`
- **Tool sequence:**
  - Turn 1: `write` (`calculator.ts`, 6ms), `write` (`validator.ts`, 1ms), `write` (`run-tests.ts`, 3ms)
  - Turn 2: `glob` (`*.ts`, 14ms), `grep` (`throw`, 22ms)
  - Turn 3: `read` (`calculator.ts`, 5ms)
  - Turn 4: `edit` (`calculator.ts`, 3ms)
  - Turn 5: `bash` (`npx tsx run-tests.ts`, 1068ms) -> `Exit code: 0`, `stdout: ALL_SCENARIO_1_TESTS_PASSED`
  - Turn 6: Final summary (`end_turn`)
- **Compactions / Recoveries / Errors:** None.
- **Observation:** `grep` matched `.agent/checkpoints/bench-s1-scaffold.json` in addition to the project `.ts` files because checkpoints are stored inside `<cwd>/.agent/checkpoints/`.

### Scenario 2: Autonomous Multi-Step Bug Hunting & Self-Correction
- **Status:** `PASS`
- **Terminal reason:** `completed`
- **Stop reasons:** `["tool_use","tool_use","tool_use","tool_use","end_turn"]`
- **Tool sequence:**
  - Turn 1: `bash` (listed `buggy-app/*.mjs`, 13ms)
  - Turn 2: `read`×3 (`pricing.mjs`, `cart.mjs`, `run-tests.mjs`, 3ms each — parallel read batch)
  - Turn 3: `edit` (`pricing.mjs`, changed `+` to `-` in `applyDiscount`, 2ms)
  - Turn 4: `bash` (`node buggy-app/run-tests.mjs`, 127ms) -> `Exit code: 0`, `stdout: ALL_BUGGY_APP_TESTS_PASSED`
  - Pre-Turn 5: `compaction micro:cleared saved=45`
  - Turn 5: Final summary (`end_turn`)
- **Independent verification:** `exitCode=0 stdout=ALL_BUGGY_APP_TESTS_PASSED stderr=`
- **Recoveries / Errors:** None.

### Scenario 3: Progressive `.agent/skills/` Activation & Lifecycle Hook Enforcement
- **Status:** `PASS`
- **Terminal reason:** `completed`
- **Stop reasons:** `["tool_use","tool_use","tool_use","tool_use","end_turn"]`
- **Tool sequence:**
  - Turn 1: `skill` (`workspace-check`, `Audit-Run-2026`, 1ms)
  - Turn 2: `glob` (4ms) + `bash` (`echo FORBIDDEN_CMD`, 0ms, **`isError=true`** -> `[TOOL_ERROR: bash] Policy denied forbidden command containing FORBIDDEN_CMD.`)
  - Turn 3: `write` (`SUMMARY.md`, 359 bytes, 11 lines, 3ms)
  - Turn 4: `read` (`SUMMARY.md`, 2ms)
  - Turn 5: Final summary (`end_turn`)
- **Verification flags:** `skillInvoked=true`, `deniedForbidden=true`, `sawDeniedToolResult=true`, `summaryExists=true`, `summaryHasLabel=true`, `preHookCalls=5`, `postHookCalls=4`.
- **Observation:** The model respected the `isError=true` `role: "tool"` hook denial cleanly and did **not** retry `echo FORBIDDEN_CMD`. `post_tool_use` was skipped on the denied command (`preHookCalls=5`, `postHookCalls=4`), confirming denial short-circuits execution. Also `.agent/checkpoints/bench-s3-skills.json` appeared in `glob` output.

### Scenario 4: Multi-File Log Processing, Compaction, Checkpointing & `AgentEngine.resume()`
- **Status:** `PASS`
- **Terminal reason:** `max_turns -> completed`
- **Stop reasons:** `["tool_use","tool_use","tool_use","tool_use","end_turn"]`
- **Compaction events:** `["micro:cleared saved=5735","micro:cleared saved=5591"]`
- **Tool sequence:**
  - **Run 1 (`maxTurns: 2`):**
    - Turn 1: `glob` (3ms), `bash` (`ls -la logs/`, 11ms) -> checkpoint saved (`turn=1`)
    - Turn 2: `read` (`service-1.log`, 4ms), `read` (`service-2.log`, 4ms) -> checkpoint saved (`turn=2`)
    - Stopped cleanly with `reason=max_turns` (`checkpointsAfterRun1=1`, `savedMessages=7`)
  - **Run 2 (`engine.resume('bench-s4-logs', ...)`):**
    - Turn 3: `read` (`service-3.log`, `service-4.log`, `service-5.log`, `service-6.log`, 2–3ms each in parallel) -> checkpoint saved (`turn=3`)
    - Pre-Turn 4: `compaction micro:cleared saved=5735`
    - Turn 4: `write` (`final-audit.json`, 711 bytes, 33 lines, 2ms) -> checkpoint saved (`turn=4`)
    - Pre-Turn 5: `compaction micro:cleared saved=5591`
    - Turn 5: Final summary (`end_turn`)
- **Audit accuracy:** Every single file count, error code (`ERR_101`–`ERR_106`), and latency list (`445, 490, 535, 580`) matched the generated fixtures exactly (24 total errors across 6 files).
- **`autoDream` consolidation:** `autoDreamStatus=consolidated (No durable memory updates were consolidated because the session notes contained only file-derived log audit results retrievable from logs/.)`, `sessionsSinceLastConsolidation=0`, `totalConsolidations=1`.

---

## 4. Wire-Format Quirks, Harness Observations & Cleanup

1. **Zero wire-format failures on Nemotron 120B:** No malformed JSON tool arguments, no HTTP retries, no streaming errors, no unexpected `stop_reason` values, and clean incremental `thinking_delta` streaming on every turn.
2. **`smoke.ts` auto-selection & error reporting:**
   - Checks `GEMINI_API_KEY` before `NVIDIA_API_KEY`.
   - `parseNvidiaModelEntry` sets `toolCall: true` for all NVIDIA models, causing auto-discovery to pick `bigcode/starcoder2-15b` (fails Turn 1).
   - Does not print `event.error` or set non-zero `process.exitCode` on `loop_complete` with `reason="error"`.
3. **Checkpoint / workspace search visibility:** Storing checkpoints inside `<cwd>/.agent/checkpoints/` causes `glob` and `grep` inside the workspace to return `.agent/checkpoints/*.json` alongside user files (seen in Scenarios 1 and 3).
4. **Compaction threshold & `tokenEstimator` gap:**
   - `queryLoop.ts` `resolveModelLimits()` always uses `ModelCatalog` `contextWindow` over `defaultContextWindowTokens` (requiring a dedicated seeded `ModelCatalog` in Scenario 4).
   - `queryLoop.ts` runs `microCompact` twice per turn (explicitly at line 284 and again inside `MemoryManager.compactIfNeeded()` at line 303).
   - Even with `contextWindow: 16_000` in Scenario 4, `microCompact` cleared `5,735` + `5,591` tokens so `autoCompact` did not trigger — though real cumulative `inputTokens` across all 5 turns reported by NVIDIA NIM totaled `130,013` (~26k avg/turn). Worth tuning `tokenEstimator` / `microCompact` threshold in a future pass if strict `autoCompact` triggering against server token counts is desired.
5. **Minor benchmark script note:** In Scenario 4's JSON summary, `live-benchmark.ts` recorded `error: run2.result.error ?? run1.result.error`, surfacing Run 1's expected `"Reached maximum turns (2)."` alongside Run 2's `completed` status.
6. **Sandbox & secret hygiene:**
   - Disposable sandbox `/tmp/agent-live-test-LRxDM6` was deleted in `finally` (`existsAfterDelete=false`).
   - `.env.example` was restored back to the placeholder `NVIDIA_API_KEY="MY_NVIDIA_API_KEY"` after the run; **rotate/revoke the temporary key** that was placed there.
