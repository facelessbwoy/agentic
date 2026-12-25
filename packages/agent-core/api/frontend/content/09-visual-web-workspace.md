---
title: Visual Agent Web UI
section: User Interfaces
order: 9
description: Real-time visual workspace for multi-turn TAOR execution, tool cards, sub-agent telemetry, and zero-gradient design.
---

# Visual Agent Web UI

The `@harness/platform-web` package (`packages/platform/web/`) provides a clean, Google-inspired visual workspace for interacting with autonomous agents in real time.

:::tip
No authentication is required when opening the visual workspace. It directly mounts into the live agent engine and connects over Server-Sent Events (`POST /v1/chat/completions` with `stream: true` and `X-Agent-Events: true`).
:::

## Key Features

1. **Live Thought Streaming:** Observe internal model reasoning tokens (`delta.reasoning_content`) streamed directly into a collapsible brain card with live word count counters.
2. **Dedicated Tool Cards:** Every tool has its own dedicated visual card:
   - `bash`: Terminal command execution, return code, and stdout/stderr
   - `read` / `write`: File path, line counts, and file content preview
   - `edit`: Side-by-side or stacked old vs new diff view
   - `glob` / `grep`: Path pattern matching and line inspection
   - `webSearch` / `webFetch`: URL extraction, status badges, and source pills
   - `skill`: Loaded domain skill instructions and trigger badges
   - `mcp`: Remote MCP server namespace, tool name, and payload
   - `spawnAgent`: Sub-agent delegations and inner worker event tracking
3. **Compaction & Recovery Notifications:** Micro-compaction and auto-compaction badges show tokens saved; recovery notices surface max_tokens continuations and reactive compactions.
4. **Independent Mobile and Desktop Stylesheets:** Responsive layout rules are cleanly separated into `mobile/*.css` (< 768px) and `desktop/*.css` (>= 768px).
5. **Zero Gradient Aesthetic:** High-contrast, flat surfaces with no CSS gradients anywhere in the codebase.

## Navigating to Docs

Use the navigation header or return banner to switch seamlessly between the **Agent Workspace** at `/` and this **Documentation Portal** at `/docs`.
