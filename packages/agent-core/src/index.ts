/**
 * @harness/agent-core — Clean-room, provider-agnostic agent harness contracts.
 */

// Core types & lightweight pure helpers
export * from './types/messages.js';
export * from './types/tools.js';
export * from './types/providers.js';
export * from './types/skills.js';
export * from './types/state.js';
export * from './utils/generators.js';
export * from './utils/imageProcessor.js';
export * from './utils/pdfAndOcr.js';
export * from './utils/timezone.js';
export * from './utils/userLocation.js';

// Phase 5A modular multi-provider layer, registry, SSE parser & live ModelCatalog
export * from './providers/index.js';

// Phase 2 tool layer (registry, orchestrator, validator, environments, primitives)
export * from './tools/index.js';

// Phase 3 prompts & extensibility layer (SystemPromptBuilder, skills, plugins, HTTP MCP, hooks)
export * from './prompts/index.js';
export * from './extensions/index.js';

// Phase 4 compaction & durable memory layer (no manual remember/recall tools)
export * from './memory/index.js';

// Phase 5B TAOR execution loop, AgentEngine facade & checkpoint stores
export * from './loop/index.js';

// Phase 6A coordinator, 3-tier sub-agent registry, 4-layer tool filter & spawn_agent tool
export * from './coordinator/index.js';

// Phase 6C OpenAI-compatible HTTP/SSE API service & docs routes
export * from './api/service/index.js';

// Phase 9B OpenClaw-inspired Agent Gateway, multi-channel adapters & connectors
export * from './gateway/index.js';
