# Phase 8: Memory/Plugin Awareness, Dynamic `SkillTool` & Multi-Marketplace Skills System

## Overview

Phase 8 removes model blind spots on fresh workspaces, prevents skill-name hallucinations using dynamic per-turn `<available_skills>` injection inside `SkillTool`, and introduces an autonomous multi-marketplace discovery/install engine spanning three sources:

1. **`product`** — Built-in `@harness/agent-core` skills (`platform-guide`, `skill-author`, `mcp-connector-setup`, `deep-research-workflow`) plus optional `PRODUCT_SKILLS_MARKETPLACE_URL` HTTP feed (SSRF-guarded).
2. **`claude`** — Public Anthropic skills repository (`anthropics/skills`, branch `main`) via GitHub recursive git tree API + raw file fetch.
3. **`openai`** — Public OpenAI Codex/ChatGPT skills repository (`openai/skills`, branch `main`) supporting `skills/.curated/<name>/SKILL.md` layout.

## Key Changes

### 1. Always-Present Memory, Plugins & Skills Prompt Awareness
- **`src/memory/store/types.ts` (`formatMemoryPromptSection`)** — Always returns a `PromptSection` (`id: 'durable_memory'`, `title: 'Persistent Memory System'`, `cacheable: false`, `order: 25`), explicitly stating active status even when `MEMORY.md` is empty and describing `user`, `feedback`, `project`, `reference` categories consolidated automatically via `autoDream`.
- **`src/prompts/defaults.ts`**
  - Upgraded `skills_disclosure_guidance` with strict anti-hallucination rules referencing `skill`, `find_skills`, and `install_skill`.
  - Added `formatPluginsStatusSection()` (`id: 'plugins_status'`, always injected even when 0 plugins/MCP servers are connected).
  - Updated `formatSkillsCatalogSection()` to accept optional `argumentHint` / `source` and emit an explicit empty-state block instead of hiding the section.
- **`src/prompts/builder.ts`** — Added `setPluginsStatus()` and kept `setSkillsCatalog()` always emitted.
- **`src/loop/engine.ts`** — Always injects memory, plugins status, and skills catalog on every run.

### 2. Zero-Hallucination Dynamic `SkillTool`
- **`src/types/tools.ts`** — Widened `AgentTool.description` to `string | (() => string)` while keeping `ToolDefinition.description` as `string`. Added `resolveToolDescription()` evaluated inside `toToolDefinition()` / `ToolRegistry.listSchemas()` on every loop turn.
- **`src/types/skills.ts` / `parser.ts` / `loader.ts`** — Added `argumentHint` (`argument-hint` frontmatter) and `baseDir` (directory containing `SKILL.md` for companion scripts/resources).
- **`src/extensions/skills/skillTool.ts`**
  - Dynamic `description: () => buildSkillToolDescription(lookup.listSkills())` formatting `<available_skills>` XML entries with `name`, `source`, and `argument_hint`.
  - Returns `isError: true` on unknown skill names with exact valid installed alternatives and a `find_skills` / `install_skill` recovery hint.
  - Emits `Base directory:` in the output header and structured metadata when present.
- **`src/loop/engine.ts` (`initializeWorkspace`)** — Pre-installs `platform-guide` by default (`installDefaultProductSkills !== false`) and **always** registers `skill`, `find_skills`, and `install_skill` even if zero skills are installed.

### 3. Multi-Marketplace Engine & Tools
- **`src/extensions/skills/productSkills.ts`** — Bundles 4 native `SKILL.md` definitions (`platform-guide`, `skill-author`, `mcp-connector-setup`, `deep-research-workflow`).
- **`src/extensions/skills/marketplace.ts`**
  - `SkillMarketplaceRegistry`, `BuiltInProductMarketplaceSource`, `HttpMarketplaceSource` (SSRF-guarded), and `GitHubSkillsMarketplaceSource`.
  - 15-minute TTL recursive git tree cache, bounded concurrency (6) for raw summary fetches, optional `GITHUB_TOKEN` bearer auth.
  - Hardened package installation (`installSkillFromMarketplace`): slug sanitization, path-traversal rejection, file count cap (25), per-file (256 KB) and total package (1 MB) caps, and immediate hot-registration in `ExtensionRegistry`.
- **`src/extensions/skills/marketplaceTools.ts`** — `find_skills` (read-only, concurrency-safe) and `install_skill` (mutating, writes `.agent/skills/<skillId>/`).

### 4. API Service & Web UI
- **`src/api/service/routes/extensions.ts` & `index.ts`**
  - `GET /v1/extensions/marketplace?q=<query>&source=<all|product|claude|openai>&limit=<n>`
  - `POST /v1/extensions/marketplace/install` (`{ skillId, source }`)
  - `GET /v1/extensions/skills` initializes the workspace lazily and returns `argumentHint` and `baseDir`.
- **`packages/platform/web/src/`** (updated in place with zero CSS gradients):
  - `lib/types.ts` & `lib/api.ts`: Marketplace types and API helpers.
  - `components/ExtensionsDialog.tsx`: Added **Marketplace** tab with source filters (`All`, `Product`, `Claude`, `OpenAI`), search, warnings, and one-click Install.
  - `components/Composer.tsx`: Displays `source` tag and `argumentHint` in `/` slash-skill autocomplete.
  - `components/ToolCall.tsx`: Dedicated icons/labels for `find_skills` and `install_skill`.
  - `styles/app.css`: Minimal flat styles matching existing theme tokens.

## Verification
- Unit & HTTP integration suite: `src/extensions/skills/marketplace.test.ts` (plus all existing `@harness/agent-core` tests).
- Strict TypeScript checks across `packages/agent-core`, `packages/platform/web`, and root app build/lint.
- Zero CSS gradient check across `packages/platform/web/src/`.
