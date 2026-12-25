# Phase 6A: Sub-Agent Coordinator, 3-Tier Agent Definitions & 4-Layer Tool Filtering

Architectural reconnaissance from `https://github.com/yasasbanukaofficial/claude-code` (`src/tools/AgentTool/*`, `src/coordinator/coordinatorMode.ts`, `src/constants/tools.ts`) and clean-room multi-provider design for `packages/agent-core/src/coordinator/`.

*(Temporary sparse clone `/tmp/ref-study-p6a` was deleted immediately after inspection.)*

---

## 1. Reference Blueprint Findings

### 1.1 Unified 3-Tier Agent Definitions (`loadAgentsDir.ts` & `builtInAgents.ts`)
- The reference normalizes every sub-agent source into a discriminated union (`BuiltInAgentDefinition | CustomAgentDefinition | PluginAgentDefinition`) sharing `BaseAgentDefinition`:
  - `agentType`, `whenToUse`, `tools?: string[]`, `disallowedTools?: string[]`, `skills?: string[]`, `model?: string`, `effort`, `maxTurns?: number`, `permissionMode`, `background?: boolean`, `omitClaudeMd?: boolean`.
- Built-in workers (`builtInAgents.ts`) are assembled dynamically via `getBuiltInAgents()`:
  - `general-purpose`: full execution toolset.
  - `Explore`: read-only discovery specialist (no write/edit/mutating actions).
  - `Plan`: read-only analysis and architectural planning.
  - `verification`: adversarial verifier whose job is to try to break an implementation by executing builds/tests/probes via read + bash while strictly prohibited from modifying project files.
- Custom markdown definitions (`loadAgentsDir.ts`) parse YAML frontmatter (`description`, `tools`, `disallowedTools`, `model`, `effort`, `maxTurns`, `skills`) alongside the markdown body as the agent's system prompt.
- Plugin agents reuse the exact same shape tagged with `source: 'plugin'` and owning plugin name.

### 1.2 The 4-Layer `filterToolsForAgent()` Defense-in-Depth Pipeline (`agentToolUtils.ts` & `src/constants/tools.ts`)
Before any child worker runs, tools pass through sequential filtering layers:
1. **Layer 1 — Global Meta-Tool Blocklist (`ALL_AGENT_DISALLOWED_TOOLS`):** Strips parent-only orchestration/control tools (e.g., `Agent`, `EnterPlanMode`, `ExitPlanMode`, `AskUserQuestion`, `TaskStop`, `TaskOutput`, `Workflow`). In the reference, nested `Agent` spawning is gated off by default unless explicitly permitted.
2. **Layer 2 — Custom / External Agent Guardrail (`CUSTOM_AGENT_DISALLOWED_TOOLS`):** Applies baseline restrictions whenever `source !== 'built-in'` so untrusted workspace/plugin/API definitions cannot escalate beyond safe tool boundaries.
3. **Layer 3 — Execution Mode Filter (`isAsync` / `ASYNC_AGENT_ALLOWED_TOOLS`):** Strips interactive-only tools when workers run asynchronously / in the background / headless.
4. **Layer 4 — Per-Agent Allowlist / Denylist (`resolveAgentTools`):** Resolves `tools: ['*']` vs. explicit tool names, tracks valid vs. invalid specs, and subtracts `disallowedTools`. MCP tools (`mcp__*`) remain allowed when matched.

### 1.3 Isolated vs. Forked Context Rules (`runAgent.ts` & `forkSubagent.ts`)
- **Default isolated worker (`runAgent.ts`):** Starts with a fresh message array containing only the delegated task prompt (`[{ role: 'user', content: taskPrompt }]`), its own `maxTurns`, optional `model` / `effort` override, preloaded `skills` rendered into context, and its own abort handling — preventing parent credential/context bleed and keeping child token budgets small.
- **Forked sub-agent (`forkSubagent.ts`):** Inherits the parent's full conversation and exact system prompt/tool pool for prefix-cache reuse; explicitly mutually exclusive with coordinator mode.
- **Our clean-room choice:** Isolated fresh context is the strict default (`parentMessages` never leaked into child workers).

### 1.4 Coordinator Mode (`coordinatorMode.ts`)
- Separates orchestration from execution: the parent acts as a **coordinator** that decomposes complex multi-part tasks, spawns independent read-only workers in parallel, delegates implementation to scoped specialists, runs an independent `verifier` worker, and synthesizes results for the caller.
- Explicitly forbids delegating trivial single-file reads, forbids using one worker to check on another, and forbids fabricating/predicting worker outcomes before tool results arrive.
- `getCoordinatorUserContext()` informs the parent about worker tool capabilities and connected MCP servers.

---

## 2. Clean-Room Design (`packages/agent-core/src/coordinator/`)

All APIs are 100% programmatic, runtime-agnostic (zero direct `node:fs` imports, zero terminal UI, zero Claude branding), and ready to wrap in an HTTP/SSE service.

### Module Layout
- `types.ts` — `AgentDefinition`, `SubagentSourceTier` (`'built-in' | 'workspace' | 'plugin' | 'api'`), `ToolFilterPolicy`, `SubagentExecutionMode` (`'interactive' | 'background'`), `SubagentRunOptions`, `SubagentRunResult`, and `SubagentEventEmitter`.
- `builtInAgents.ts` — Tier 1 specialists:
  - `general-purpose` (`tools: ['*']`)
  - `explore` (`tools: ['read', 'glob', 'grep']`, `disallowedTools: ['write', 'edit', 'bash']`)
  - `plan` (`tools: ['read', 'glob', 'grep', 'skill']`, `disallowedTools: ['write', 'edit', 'bash']`)
  - `verifier` (`tools: ['read', 'glob', 'grep', 'bash']`, `disallowedTools: ['write', 'edit']`)
- `loader.ts` — Tier 2 workspace loader discovering `.agent/agents/*.md` strictly via `ExecutionEnvironment` (YAML frontmatter parser + markdown system prompt body) and Tier 3 plugin helper extracting agent definitions from `PluginManifest` (extended with optional `agents?: readonly string[]` / programmatic registration).
- `toolFilter.ts` — Exact 4-layer `filterToolsForAgent()` pipeline returning a scoped `ToolRegistry` plus diagnostics (`allowed`, `blockedByLayer1`, `blockedByLayer2`, `blockedByLayer3`, `blockedByLayer4`, `unknownRequested`).
- `runSubagent.ts` — Isolated child `queryLoop()` runner starting from a fresh single-user-message context, applying `filterToolsForAgent()`, supporting per-agent `model` / `reasoningEffort` / `maxTurns` overrides, preloading declared `skills` via `ExtensionRegistry`, using separate `stateEnv` isolation, and emitting real-time nested events:
  - `subagent_start`: `{ subagentId, parentToolCallId, agentType, description, modelTarget }`
  - `subagent_event`: `{ subagentId, parentToolCallId, event: LoopEvent }`
  - `subagent_complete`: `{ subagentId, parentToolCallId, agentType, status, turnsUsed, usage, outputPreview }`
- `coordinatorMode.ts` — Composable `PromptSection` (`createCoordinatorPromptSection`) for `SystemPromptBuilder` plus `formatWorkerCapabilitiesContext()` helper.
- `spawnTool.ts` — `spawn_agent` `AgentTool` (`isReadOnly: true`, `isConcurrencySafe: true`) dynamically embedding all registered `AgentDefinition` types and `whenToUse` descriptions into its tool description so the parent model emits multiple concurrent `spawn_agent` calls executed in parallel via Phase 2's `Promise.all` batching. Returns structured synthesis output inside canonical `role: "tool"`:
  ```text
  [Subagent <agentType> (<subagentId>) | status=<status> | turns=<n>]
  <finalResponse>
  ```
- `index.ts` — `SubagentRegistry` facade unifying Tier 1 built-ins, Tier 2 `.agent/agents/*.md` workspace discovery, Tier 3 plugin agent loading, and programmatic `registerAgent(def)` injection.

### Live Nested Event Bubbling Through Parent `queryLoop()`
Because `dispatchToolCalls()` executes parallel read-only `spawn_agent` calls inside `Promise.all`, child events cannot wait until `dispatchToolCalls()` returns to be yielded. `queryLoop()` creates an async push-queue merged with `dispatchToolCalls()` so `subagent_start`, `subagent_event`, and `subagent_complete` bubble into the parent's `AsyncGenerator<LoopEvent>` **in real time** while parallel workers execute concurrently.
