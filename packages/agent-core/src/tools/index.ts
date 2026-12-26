/**
 * Tool Registry, Batch Orchestrator, neutral `role: "tool"` formatter,
 * oversized output spilling, JSON Schema validator, execution environments
 * (`Local`, `InMemory`, `E2B`), and core primitives (including `web_fetch` and
 * `web_search`).
 */

export const TOOLS_MODULE_PHASE = 2 as const;

export * from './registry.js';
export * from './orchestrator.js';
export * from './streamingExecutor.js';
export * from './formatter.js';
export * from './outputSpill.js';
export * from './validator.js';

export * from './environments/local.js';
export * from './environments/memory.js';
export * from './environments/e2b.js';

export * from './primitives/bash/index.js';
export * from './primitives/read/index.js';
export * from './primitives/write/index.js';
export * from './primitives/edit/index.js';
export * from './primitives/glob/index.js';
export * from './primitives/grep/index.js';
export * from './primitives/web-fetch/index.js';
export * from './primitives/web-search/index.js';
export * from './primitives/get-time/index.js';

import { ToolRegistry } from './registry.js';
import { bashTool } from './primitives/bash/index.js';
import { readTool } from './primitives/read/index.js';
import { writeTool } from './primitives/write/index.js';
import { editTool } from './primitives/edit/index.js';
import { globTool } from './primitives/glob/index.js';
import { grepTool } from './primitives/grep/index.js';
import { webFetchTool } from './primitives/web-fetch/index.js';
import { webSearchTool } from './primitives/web-search/index.js';
import { getTimeTool } from './primitives/get-time/index.js';

export function createDefaultToolRegistry(): ToolRegistry {
  return new ToolRegistry([
    bashTool,
    readTool,
    writeTool,
    editTool,
    globTool,
    grepTool,
    webFetchTool,
    webSearchTool,
    getTimeTool,
  ]);
}
