# Phase 3: System Prompts, Skills, Plugins, Remote MCP & Lifecycle Hooks

This document records the blueprint findings from the reference repository (`yasasbanukaofficial/claude-code`) and the clean-room, general-purpose implementation built in `packages/agent-core/src/prompts/` and `packages/agent-core/src/extensions/`.

---

## 1. Reference Blueprint Study Findings

Inspecting the reference repository's `src/` architecture (without copying proprietary prompts, branding, or CLI code) highlighted four core mechanics:

1. **Prompt Caching Boundary (`src/constants/prompts.ts`)**
   - Uses an explicit `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` marker separating stable static prefix sections from volatile per-session/per-workspace sections.
   - Placing immutable persona/rules/tool guidelines ahead of environment metadata and workspace instructions maximizes provider prompt-cache hit rates.

2. **Progressive Skill Disclosure (`src/skills/`, `src/tools/SkillTool/`, `src/utils/argumentSubstitution.ts`)**
   - Markdown skills (`SKILL.md`) carry YAML frontmatter (`name`, `description`, `allowedTools`, `tags`, `arguments`) and a prompt template body.
   - Only a lightweight catalog (`name` + `description`) is injected into the system prompt; the full rendered body and `allowedTools` metadata are fetched on demand when the model invokes the `skill` tool.
   - Argument substitution supports `$ARGUMENTS`, indexed `$ARGUMENTS[i]`, positional shorthand, and named frontmatter arguments with quoted-token parsing.

3. **Plugin Bundling & MCP Tool Namespacing (`src/plugins/`, `src/services/mcp/mcpStringUtils.ts`)**
   - Plugin manifests group external tools, skills, hooks, and MCP server descriptors under a single unit.
   - Remote MCP tool descriptors are normalized into the core tool contract and namespaced with `__` (`<namespace>__<toolName>`) after sanitizing segment characters so colliding tool names across servers stay distinct.

4. **Lifecycle Hook Interception (`src/utils/hooks/`)**
   - Typed hook events (`pre_tool_use`, `post_tool_use`, `pre_compact`, `session_end`) decouple policy enforcement, input sanitization, output redaction, and telemetry from the core turn loop.

---

## 2. General-Purpose, Non-CLI Adaptation

To support autonomous agents operating across web, worker, and sandbox runtimes (research, analysis, operations, document work, and coding):

- Default prompt sections (`src/prompts/defaults.ts`) describe domain-agnostic agent behavior rather than terminal-only coding CLI assumptions.
- Discovery loaders (`.agent/AGENTS.md`, `.agent/skills/**/SKILL.md`, `.agent/plugins/*/plugin.json`) read exclusively through `ExecutionEnvironment` — zero direct `node:fs` calls.
- Every extension surface supports programmatic/API registration (`ExtensionRegistry.registerSkill`, `registerPlugin`, `registerHook`, `registerWebhook`, `connectMcpServer`) without relying on local filesystem paths or CLI flags.
- Remote MCP and webhook hooks use standard `fetch` (`http:` / `https:` validated, timeout-guarded) instead of spawning stdio subprocesses.

---

## 3. Directory Layout Delivered

```text
packages/agent-core/
├── docs/
│   ├── phase-1-architecture.md
│   ├── phase-2-tools.md
│   └── phase-3-prompts-extensions.md
└── src/
    ├── prompts/
    │   ├── index.ts             # Public exports
    │   ├── builder.ts           # SystemPromptBuilder & buildSystemPromptFromEnvironment()
    │   └── defaults.ts          # General-purpose static sections & dynamic formatters
    └── extensions/
        ├── index.ts             # Unified ExtensionRegistry
        ├── skills/
        │   ├── parser.ts        # Zero-dep YAML frontmatter & $ARGUMENTS/$1/$2 interpolation
        │   ├── loader.ts        # .agent/skills/**/SKILL.md discovery via ExecutionEnvironment
        │   └── skillTool.ts     # Built-in read-only `skill` AgentTool
        ├── plugins/
        │   ├── loader.ts        # .agent/plugins/*/plugin.json & programmatic manifest normalizer
        │   └── mcpHttp.ts       # Zero-dep HTTP JSON-RPC 2.0 MCP client & AgentTool adapter
        ├── hooks/
        │   └── runner.ts        # Typed HookRunner (in-process TS handlers + HTTP webhooks)
        └── extensions.test.ts   # Real unit + local HTTP integration tests
```

---

## 4. Orchestrator Integration

`packages/agent-core/src/tools/orchestrator.ts` accepts an optional `hookRunner?: HookRunner` in `ToolDispatchOptions`:

- **`pre_tool_use`:** Runs before input validation and `execute()`.
  - `decision: "deny"` short-circuits execution and emits a canonical `role: "tool"` message with `isError: true` and the denial reason (`[TOOL_ERROR: <toolName>] <reason>`).
  - `decision: "modify"` replaces `input` with `updatedInput`, which is then re-validated against the tool's JSON Schema before execution.
- **`post_tool_use`:** Runs after `execute()` and before oversized output spilling / canonical formatting, allowing hooks to inspect or redact `content`, override `isError`, or update `metadata`.
- Any unexpected error thrown by a hook is caught and returned as a canonical `isError: true` tool message rather than crashing the loop.

---

## 5. Verification

Real unit and local HTTP integration tests in `packages/agent-core/src/extensions/extensions.test.ts` verify:
1. `SystemPromptBuilder` static-before-dynamic ordering, explicit boundary token, `.agent/AGENTS.md` loading from `ExecutionEnvironment`, and programmatic overrides.
2. `SKILL.md` frontmatter parsing (inline arrays, block lists, quoted strings, `allowed-tools` alias), `$ARGUMENTS` / `$ARGUMENTS[0]` / positional `$1`, `$2` / named argument substitution, `.agent/skills/` discovery, and progressive loading via `SkillTool` inside `dispatchToolCalls()`.
3. Programmatic + `.agent/plugins/*/plugin.json` manifest loading, `HttpMcpClient` JSON-RPC 2.0 `tools/list` + `tools/call` against both a mocked `fetch` and a real local `node:http` JSON-RPC server, bearer auth header forwarding, protocol validation, and namespaced `<namespace>__<toolName>` registration in `ToolRegistry`.
4. `HookRunner` blocking (`deny`), rewriting inputs (`modify` + `updatedInput`), redacting outputs (`post_tool_use` `updatedContent`), running `pre_compact` and `session_end`, and firing real HTTP POST webhook hooks inside `dispatchToolCalls()`.
