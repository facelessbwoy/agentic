# `@harness/agent-core` Project Documentation Index

Clean-room, provider-agnostic TypeScript agent harness architecture and phase engineering records.

## Architecture & Phase Docs

| Document | Scope |
| --- | --- |
| [Phase 1: Core Architecture](./phase-1-architecture.md) | Canonical 3-role messages, provider interfaces, tool & state contracts |
| [Phase 2: Tool Layer](./phase-2-tools.md) | Tool registry, read/write batch orchestrator, schema validator, execution environments, primitives |
| [Phase 3: Prompts & Extensions](./phase-3-prompts-extensions.md) | `SystemPromptBuilder`, markdown skills, plugins, remote HTTP MCP, lifecycle hooks |
| [Phase 4: Compaction & Memory](./phase-4-compaction-memory.md) | Tier 1 `microCompact`, Tier 2 `autoCompact`, durable `MemoryStore`, gated `autoDream` |
| [Phase 5A: Providers & Catalog](./phase-5a-providers-catalog.md) | Multi-provider adapters (`Anthropic`, `Gemini`, `OpenAI`, `NVIDIA NIM`), SSE parser, `ModelCatalog` |
| [Phase 5B: Loop & Engine](./phase-5b-loop-engine.md) | `queryLoop` TAOR engine, `AgentEngine` facade, recovery cascades, `CheckpointStore` |
| [Phase 5C: Hardening & Polish](./phase-5c-polish.md) | Regression fixes, edge-case hardening, strict type compliance |
| [Phase 6: Tool Parity](./phase-6-tool-parity.md) | File-state freshness checks, CRLF-preserving edits, grep/glob/bash parity |
| [Phase 6A: Coordinator & Sub-Agents](./phase-6a-coordinator-subagents.md) | 3-tier `SubagentRegistry`, 4-layer tool filtering, parallel `spawn_agent`, live event bubbling |
| [Phase 6B: Web & Sandbox](./phase-6b-web-and-sandbox.md) | SSRF-guarded `web_fetch`, date-aware `web_search`, remote `E2BExecutionEnvironment` |
| [Phase 6C: API Service & Docs Portal](./phase-6c-api-service.md) | Blueprint 200-turn sub-agent ceiling, OpenAI-compatible HTTP/SSE service, Google-styled `.md` docs UI & AI Studio root mounting |
| [Phase 7: Visual Agent Web UI](./phase-7-platform-web.md) | Visual agent workspace (`packages/platform/web/`), live TAOR SSE streaming, dedicated tool cards, decoupled responsive styles, mounted docs portal |
| [Phase 8: Memory/Plugin Awareness & Multi-Marketplace Skills](./phase-8-skills-marketplace.md) | Always-present memory/plugins prompt blocks, dynamic zero-hallucination `SkillTool`, `product`/`claude`/`openai` skill marketplaces, `find_skills`/`install_skill` tools, web UI Marketplace tab |
| [Phase 9A: Multimodal File Uploads & PDF Pipeline](./phase-9a-file-uploads.md) | Blueprint-aligned 3-pathway PDF/scanned reader (`pdftoppm` + fallback), format-specific `/v1/files` upload pipeline, safe ZIP extraction, multimodal provider mappers, token estimator, Web UI chips & dropzone |
| [Phase 9B: Gateway & Multi-Channel Adapters](./phase-9b-gateway-channels.md) | OpenClaw-inspired `AgentGateway`, pairing/allowlist security, WhatsApp Baileys adapter, history sync, group transcript tools, Telegram/Discord/webhook adapters |
| [Phase 9C: Background Tasks, Priority Lanes & Steering](./phase-9c-background-tasks-steering.md) | 3-tier priority lanes (15s head start), cap-20 summarize overflow, mid-run `SteeringGate`, persisted `BackgroundTaskManager`, 3-phase announce, LLM progress updates, `/tasks` + `/stop <id>`, dashboard panel |
| [Live Stress Test Log Notes](./live-test-nemotron-120b.md) | End-to-end live verification against NVIDIA NIM + Tavily |

## User-Facing API Reference Pages

All user-facing API documentation pages live as standalone Markdown sources inside `packages/agent-core/api/frontend/content/` (`01-quickstart.md` through `08-heartbeat-and-memory.md`) and are rendered both by the root AI Studio web app (`src/App.tsx`) and the standalone documentation portal (`packages/agent-core/api/frontend/`).
