/**
 * Native Product Marketplace skills bundled inside `@harness/agent-core`.
 *
 * These skills give the agent accurate first-turn awareness of the platform's
 * architecture, memory/autoDream system, skill authoring contract, remote MCP
 * plugin setup, and structured deep-research workflow.
 */

import type { SkillDefinition } from '../../types/skills.js';
import { parseSkillMarkdown } from './parser.js';

export interface BuiltInProductSkillEntry {
  readonly id: string;
  readonly markdown: string;
  readonly definition: SkillDefinition;
  readonly files?: Readonly<Record<string, string>>;
}

export const DEFAULT_PRODUCT_SKILL_IDS: readonly string[] = ['platform-guide'] as const;

const RAW_PRODUCT_SKILLS: readonly {
  readonly id: string;
  readonly markdown: string;
}[] = [
  {
    id: 'platform-guide',
    markdown: `---
name: platform-guide
description: Explain and navigate this agent platform's architecture, persistent memory (MEMORY.md + autoDream), plugins/MCP connectors, API endpoints, and skills marketplaces.
argument-hint: "[topic]"
tags: [platform, product, reference]
version: 1.0.0
allowed-tools: [read, glob, grep, find_skills]
---
# Platform Guide

You are running inside \`@harness/agent-core\`, a provider-agnostic TypeScript agent runtime with an OpenAI-compatible HTTP/SSE API service and visual React workspace.

## Core Subsystems

1. **Multi-Provider Loop (\`queryLoop\` / \`AgentEngine\`)**
   - Supports Gemini, OpenAI, Anthropic, and NVIDIA NIM via a unified canonical 3-role message model (\`user\`, \`assistant\`, \`tool\`).
   - Streams OpenAI-compatible SSE chunks plus structured \`agent.*\` events when \`x-agent-events: true\`.
   - Saves resumable session checkpoints after turns inside \`.agent/checkpoints/\`.

2. **Persistent Memory System (\`MEMORY.md\` + \`autoDream\`)**
   - Always active — even on a fresh workspace with zero saved entries.
   - Categories: \`user\`, \`feedback\`, \`project\`, \`reference\`.
   - Capped at 200 lines / 25 KB in \`MEMORY.md\`, with topic files alongside it.
   - Automatically consolidated after completed sessions via gated \`autoDream\` (time gate, activity gate, and lock TTL). There are no manual \`remember\` or \`recall\` tools.

3. **Extensions: Plugins, Webhooks & Remote MCP**
   - Loaded from \`.agent/plugins/<id>/plugin.json\` or registered dynamically via \`POST /v1/extensions/plugins\`.
   - Supports Streamable HTTP and SSE remote MCP servers (tools namespaced as \`<plugin>_<server>__<tool>\`), lifecycle hooks, and bundled skills/sub-agents.

4. **Skills & Multi-Marketplace Discovery**
   - Always use exact installed skill names from \`<available_skills>\` in the \`skill\` tool description.
   - Use \`find_skills\` to search \`product\`, \`claude\` (\`anthropics/skills\`), and \`openai\` (\`openai/skills\`) marketplaces.
   - Use \`install_skill\` to download a skill package into \`.agent/skills/<name>/\` and hot-register it for immediate use.

5. **Key HTTP Endpoints**
   - \`GET /health\` — Runtime status, active providers, model count.
   - \`GET /v1/models\` — Discovered chat-capable models across configured providers.
   - \`POST /v1/chat/completions\` — OpenAI-compatible JSON or streaming SSE execution.
   - \`GET /v1/sessions/:id\` & \`POST /v1/sessions/:id/resume\` — Checkpoint inspection & resume.
   - \`GET/POST/DELETE /v1/extensions/skills\` & \`/v1/extensions/plugins\` — Live extension management.
   - \`GET /v1/extensions/marketplace\` & \`POST /v1/extensions/marketplace/install\` — Search and install marketplace skills.
   - \`GET /v1/docs/manifest\` & \`GET /v1/docs/page/:slug\` — Markdown docs served to \`/docs\`.

## Requested Focus
$ARGUMENTS`,
  },
  {
    id: 'skill-author',
    markdown: `---
name: skill-author
description: Author, validate, and install clean SKILL.md packages with YAML frontmatter, argument hints, allowed-tools, and companion files.
argument-hint: "<skill-name> <purpose>"
tags: [skills, authoring, product]
version: 1.0.0
allowed-tools: [read, write, edit, glob, skill]
---
# Skill Authoring Guide

Use this workflow when creating a reusable skill inside \`.agent/skills/<skill-name>/SKILL.md\`.

## Format Requirements

Every skill starts with YAML frontmatter between \`---\` fences:

\`\`\`markdown
---
name: my-skill
description: Clear one-sentence trigger describing when the agent should invoke this skill.
argument-hint: "<target>"
allowed-tools: [read, grep, web_fetch]
tags: [workflow, analysis]
arguments: [target]
version: 1.0.0
---
# Skill Body

Write direct, actionable instructions. Use \`$ARGUMENTS\`, \`$1\`, \`$2\`, or named \`$target\` placeholders for dynamic arguments.
\`\`\`

## Quality Checklist

1. **Trigger-first description:** State *when* to use the skill clearly so progressive disclosure works accurately.
2. **Concise instructions:** Keep steps concrete, verifiable, and scoped to the task.
3. **Least-privilege tools:** List only the tools the skill genuinely needs in \`allowed-tools\`.
4. **Companion files:** Place optional scripts or reference docs beside \`SKILL.md\`; the runtime passes \`Base directory\` automatically when invoked.
5. **Verify:** Confirm the directory name matches the slugified \`name\` field in frontmatter.

## Authoring Target
$ARGUMENTS`,
  },
  {
    id: 'mcp-connector-setup',
    markdown: `---
name: mcp-connector-setup
description: Configure, register, and verify remote HTTP/SSE MCP servers and webhook plugins in .agent/plugins/ or via the Extensions API.
argument-hint: "<server-name> <url>"
tags: [mcp, plugins, integrations, product]
version: 1.0.0
allowed-tools: [read, write, edit, bash]
---
# MCP Connector Setup

Follow this workflow to connect an external Model Context Protocol (MCP) server as a plugin.

## Supported Transports
- \`streamable-http\` (recommended)
- \`sse\`

## Manifest Template (\`.agent/plugins/<plugin-id>/plugin.json\`)

\`\`\`json
{
  "id": "my-mcp",
  "name": "My MCP Server",
  "version": "1.0.0",
  "description": "Short summary of tools exposed by this connector",
  "mcpServers": [
    {
      "name": "primary",
      "transport": "streamable-http",
      "url": "https://example.com/mcp"
    }
  ]
}
\`\`\`

## Security & Verification Rules
1. Never hardcode API keys or bearer secrets inside committed \`plugin.json\` files — pass tokens via environment configuration or runtime headers.
2. Public HTTPS URLs are enforced by default; private/loopback URLs are blocked unless \`AGENT_ALLOW_PRIVATE_MCP=true\` is explicitly configured.
3. After registering via \`POST /v1/extensions/plugins\` or the **Extensions → Plugins** tab, verify discovered tools appear under the namespace \`<plugin-id>_<server-name>__<tool-name>\`.
4. Remind the user they can remove a plugin safely at any time from the Extensions dialog or \`DELETE /v1/extensions/plugins/:id\`.

## Connector Request
$ARGUMENTS`,
  },
  {
    id: 'deep-research-workflow',
    markdown: `---
name: deep-research-workflow
description: Execute structured, source-cited multi-step research using parallel web searches, selective fetching, cross-checking, and executive synthesis.
argument-hint: "<research question>"
tags: [research, analysis, product]
version: 1.0.0
allowed-tools: [web_search, web_fetch, read, write]
---
# Deep Research Workflow

Apply this disciplined workflow for complex research questions requiring verified citations.

## Phases

1. **Decompose the Question**
   - Split the request into 3–5 concrete sub-questions covering definitions, primary sources, trade-offs, and recent updates.
2. **Parallel Discovery**
   - Run targeted \`web_search\` queries in parallel for each sub-question; favor official documentation, standards, and primary sources.
3. **Selective Deep Reading**
   - Call \`web_fetch\` only on the highest-signal URLs (avoid redundant low-quality aggregators).
   - Cross-check quantitative claims and dates across at least two independent sources.
4. **Synthesize with Citations**
   - Lead with a concise executive answer.
   - Group supporting findings cleanly with explicit source URLs.
   - Call out any conflicting evidence, data gaps, or time-sensitive assumptions explicitly.

## Research Brief
$ARGUMENTS`,
  },
];

export const BUILT_IN_PRODUCT_SKILLS: readonly BuiltInProductSkillEntry[] = RAW_PRODUCT_SKILLS.map(
  (entry) => ({
    id: entry.id,
    markdown: entry.markdown,
    definition: parseSkillMarkdown(entry.markdown, {
      source: 'product',
      fallbackName: entry.id,
      baseDir: `product://${entry.id}`,
    }),
  }),
);

export function getBuiltInProductSkill(id: string): BuiltInProductSkillEntry | undefined {
  const key = id.trim().toLowerCase();
  return BUILT_IN_PRODUCT_SKILLS.find(
    (entry) =>
      entry.id.toLowerCase() === key ||
      entry.definition.frontmatter.name.toLowerCase() === key ||
      entry.definition.trigger.toLowerCase() === key,
  );
}
