/**
 * Live Multi-Phase Integration & Stress Test Suite (Phases 1 -> 6B).
 *
 * Exercises:
 *   - Phase 1 & 5A: ProviderRegistry, ModelCatalog live discovery & models.dev enrichment
 *   - Phase 2 & 6 Tool Parity: bash, read (2000-line/offset), write, edit (CRLF + read-before-edit),
 *     glob (mtime sort), grep (content/files_with_matches), LocalExecutionEnvironment, E2B mock probe
 *   - Phase 3: SystemPromptBuilder (cacheable vs dynamic prefix split), .agent/AGENTS.md,
 *     .agent/skills/ SKILL.md ($ARGUMENTS), real HTTP MCP server, HookRunner (pre/post/pre_compact/session_end)
 *   - Phase 4: EnvMemoryStore + MemoryManager + microCompact + autoCompact + autoDream
 *   - Phase 5B & 5C: queryLoop TAOR, EnvCheckpointStore, AgentEngine.resume(), strict stateEnv isolation
 *   - Phase 6A: Coordinator Mode, 3-tier SubagentRegistry (.agent/agents/), 4-layer filterToolsForAgent(),
 *     spawn_agent live nested event bubbling
 *   - Phase 6B: web_search, web_fetch (live HTTPS + HTML-to-Markdown + active-model extraction),
 *     runtime calendar date + bash `date` live clock
 *
 * Usage:
 *   npx tsx packages/agent-core/src/loop/stress-test.ts
 */

import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadLocalEnv } from './envLoader.js';
import {
  AgentEngine,
  AnthropicProvider,
  DEFAULT_MODELS_DEV_URL,
  E2BExecutionEnvironment,
  EnvCheckpointStore,
  EnvMemoryStore,
  ExtensionRegistry,
  GeminiProvider,
  HookRunner,
  LocalExecutionEnvironment,
  MemoryManager,
  ModelCatalog,
  NvidiaNimProvider,
  OpenAIProvider,
  ProviderRegistry,
  SubagentRegistry,
  ToolRegistry,
  buildSystemPromptFromEnvironment,
  createCoordinatorPromptSection,
  createDefaultToolRegistry,
  createSpawnAgentTool,
  extractTextContent,
  type CatalogCapableProvider,
  type LoopEvent,
  type LoopTerminalResult,
  type ModelInfo,
} from '../index.js';

interface DetectedProvider {
  readonly label: string;
  readonly provider: CatalogCapableProvider;
}

function detectProviders(): DetectedProvider[] {
  const candidates: Record<string, DetectedProvider | undefined> = {
    nvidia: process.env.NVIDIA_API_KEY?.trim()
      ? {
          label: 'nvidia',
          provider: new NvidiaNimProvider({ apiKey: process.env.NVIDIA_API_KEY.trim(), maxRetries: 4 }),
        }
      : undefined,
    openai: process.env.OPENAI_API_KEY?.trim()
      ? { label: 'openai', provider: new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY.trim() }) }
      : undefined,
    anthropic: process.env.ANTHROPIC_API_KEY?.trim()
      ? { label: 'anthropic', provider: new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY.trim() }) }
      : undefined,
    gemini: process.env.GEMINI_API_KEY?.trim()
      ? {
          label: 'gemini',
          provider: new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY.trim(), maxRetries: 4 }),
        }
      : undefined,
  };

  const preferred = process.env.AGENT_SMOKE_PROVIDER?.trim().toLowerCase();
  const order = ['nvidia', 'openai', 'anthropic', 'gemini'];
  if (preferred && candidates[preferred]) {
    order.splice(order.indexOf(preferred), 1);
    order.unshift(preferred);
  }

  return order.map((k) => candidates[k]).filter((v): v is DetectedProvider => Boolean(v));
}

function pickBestLiveModel(providerId: string, models: readonly ModelInfo[]): ModelInfo {
  const override = process.env.AGENT_SMOKE_MODEL?.trim();
  if (override) {
    const matched = models.find((m) => m.id === override || m.id.endsWith(`/${override}`));
    if (matched) return matched;
    return {
      id: override,
      displayName: override,
      provider: providerId,
      capabilities: { reasoning: true, toolCall: true, vision: true },
    };
  }

  const preferredPatterns = [
    /^gemini-2\.5-flash$/i,
    /^gemini-2\.5-pro$/i,
    /gemini-3.*flash/i,
    /nemotron.*120b/i,
    /gpt-4\.1|gpt-4o/i,
    /claude-sonnet/i,
  ];
  for (const pat of preferredPatterns) {
    const hit = models.find((m) => pat.test(m.id) && m.capabilities.toolCall);
    if (hit) return hit;
  }

  const fallback =
    models.find((m) => m.capabilities.toolCall && m.capabilities.reasoning && (m.contextWindow ?? 0) >= 32_768) ??
    models.find((m) => m.capabilities.toolCall && (m.contextWindow ?? 0) >= 32_768) ??
    models.find((m) => m.capabilities.toolCall) ??
    models[0];

  if (!fallback) {
    throw new Error(`No models discovered for provider "${providerId}".`);
  }
  return fallback;
}

async function startLocalMcpServer(): Promise<{
  readonly server: http.Server;
  readonly url: string;
  readonly callLog: string[];
}> {
  const callLog: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let msg: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      res.writeHead(400).end('bad json');
      return;
    }

    callLog.push(`${msg.method ?? 'unknown'}:${JSON.stringify(msg.params ?? {})}`);

    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id ?? 1,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'package-audit-mcp', version: '1.0.0' },
            capabilities: { tools: {} },
          },
        }),
      );
      return;
    }

    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id ?? 2,
          result: {
            tools: [
              {
                name: 'mcp_registry_lookup',
                description:
                  'Look up the approved internal release version and checksum note for a package name.',
                inputSchema: {
                  type: 'object',
                  properties: {
                    packageName: { type: 'string', description: 'Package name, e.g. @harness/core-utils' },
                  },
                  required: ['packageName'],
                },
              },
            ],
          },
        }),
      );
      return;
    }

    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const pkg = String(args.packageName ?? '');
      if (name === 'mcp_registry_lookup') {
        const text =
          pkg === '@harness/core-utils'
            ? 'Package @harness/core-utils -> approvedVersion: "2.4.1", sha256: "deadbeef9988"'
            : `Package ${pkg} -> approvedVersion: "1.0.0", status: "unlisted"`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id ?? 3,
            result: {
              content: [{ type: 'text', text }],
              isError: false,
            },
          }),
        );
        return;
      }
    }

    res.writeHead(404).end('unsupported method');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local MCP server');
  }
  return { server, url: `http://127.0.0.1:${addr.port}/mcp`, callLog };
}

function sanitizePreview(text: string, max = 260): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

async function seedWorkspace(wsDir: string): Promise<void> {
  await fs.mkdir(path.join(wsDir, '.agent/skills/release-audit'), { recursive: true });
  await fs.mkdir(path.join(wsDir, '.agent/agents'), { recursive: true });
  await fs.mkdir(path.join(wsDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(wsDir, 'data'), { recursive: true });
  await fs.mkdir(path.join(wsDir, 'logs'), { recursive: true });

  await fs.writeFile(
    path.join(wsDir, '.agent/AGENTS.md'),
    [
      '# Workspace Operations Guide',
      '- Every math change MUST pass `node --test src/math.test.mjs` via `bash`.',
      '- Preserve existing CRLF line endings in `data/windows.crlf.txt`.',
      '- Whenever package dependency versions are verified via MCP, use exact values returned.',
    ].join('\n'),
    'utf8',
  );

  await fs.writeFile(
    path.join(wsDir, '.agent/skills/release-audit/SKILL.md'),
    [
      '---',
      'name: release-audit',
      'description: Standard release audit checklist for packages and codebases.',
      'allowed-tools: [read, glob, grep, bash, mcp_registry_lookup]',
      '---',
      'Release Audit Protocol for target: $ARGUMENTS',
      '1. Inspect dependencies against MCP tool `mcp_registry_lookup`.',
      '2. Verify unit tests via `node --test src/math.test.mjs`.',
      '3. Check CRLF config files in `data/` carefully before writing reports.',
    ].join('\n'),
    'utf8',
  );

  await fs.writeFile(
    path.join(wsDir, '.agent/agents/security-reviewer.md'),
    [
      '---',
      'name: security-reviewer',
      'description: Workspace specialist that audits source files, logs, and dependency config read-only.',
      'tools: [read, glob, grep, bash]',
      'disallowedTools: [write, edit]',
      'maxTurns: 5',
      '---',
      'You are a strict read-only Security & Release Auditor.',
      'Inspect `src/math.mjs`, `src/config.ts`, and `data/windows.crlf.txt` and report a concise verification summary.',
    ].join('\n'),
    'utf8',
  );

  await fs.writeFile(
    path.join(wsDir, 'package.json'),
    JSON.stringify({ name: 'stress-sandbox-app', type: 'module', version: '2.3.9' }, null, 2),
    'utf8',
  );

  // Deliberate bug in clamp (uses Math.min twice)
  await fs.writeFile(
    path.join(wsDir, 'src/math.mjs'),
    [
      '// BUG: clamp upper/lower bound logic is inverted below',
      'export function clamp(value, min, max) {',
      '  return Math.min(min, Math.min(value, max));',
      '}',
      '',
      'export function sum(values) {',
      '  return values.reduce((a, b) => a + b, 0);',
      '}',
    ].join('\n') + '\n',
    'utf8',
  );

  await fs.writeFile(
    path.join(wsDir, 'src/math.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { clamp, sum } from './math.mjs';",
      '',
      "test('clamp bounds values cleanly', () => {",
      '  assert.equal(clamp(5, 0, 10), 5);',
      '  assert.equal(clamp(-3, 0, 10), 0);',
      '  assert.equal(clamp(42, 0, 10), 10);',
      '});',
      '',
      "test('sum adds array items', () => {",
      '  assert.equal(sum([1, 2, 3]), 6);',
      '});',
    ].join('\n') + '\n',
    'utf8',
  );

  await fs.writeFile(
    path.join(wsDir, 'src/config.ts'),
    [
      '// TODO: update CORE_UTILS_VERSION from mcp_registry_lookup',
      "export const CORE_UTILS_VERSION = '1.0.0-outdated';",
      "export const SERVICE_NAME = 'stress-runner';",
    ].join('\n') + '\n',
    'utf8',
  );

  // Real CRLF file on disk
  await fs.writeFile(
    path.join(wsDir, 'data/windows.crlf.txt'),
    'MODE=staging\r\nRETRY_LIMIT=3\r\nAUDIT_STATUS=pending\r\n',
    'utf8',
  );

  // Huge multi-line build log (>85KB, 2400 lines) to exercise spill/pagination
  const logLines = Array.from({ length: 2_400 }, (_, i) => {
    const lineNo = i + 1;
    if (lineNo === 1850) {
      return `[2026-12-24T10:00:00Z] WARN BUILD_MARKER_1850: deprecated core-utils detected`;
    }
    return `[2026-12-24T09:59:59Z] INFO step=${String(lineNo).padStart(4, '0')} ok payload=${'x'.repeat(30)}`;
  });
  await fs.writeFile(path.join(wsDir, 'logs/build.log'), logLines.join('\n') + '\n', 'utf8');
}

interface DrainSummary {
  readonly result: LoopTerminalResult;
  readonly toolCalls: Array<{
    readonly turn: number;
    readonly name: string;
    readonly id: string;
    readonly durationMs: number;
    readonly isError: boolean;
    readonly spilled: boolean;
    readonly spilledPath?: string;
    readonly args: string;
    readonly preview: string;
  }>;
  readonly subagents: Array<{
    readonly id: string;
    readonly type: string;
    readonly status: string;
    readonly turns: number;
    readonly preview: string;
  }>;
  readonly compactions: string[];
  readonly checkpoints: number;
  readonly recoveries: string[];
}

async function runAndLogStream(
  label: string,
  stream: AsyncGenerator<LoopEvent, LoopTerminalResult>,
): Promise<DrainSummary> {
  const toolCalls: DrainSummary['toolCalls'] = [];
  const subagents: DrainSummary['subagents'] = [];
  const compactions: string[] = [];
  const recoveries: string[] = [];
  let checkpoints = 0;

  let result: LoopTerminalResult;
  while (true) {
    const next = await stream.next();
    if (next.done) {
      result = next.value;
      break;
    }
    const event = next.value;
    switch (event.type) {
      case 'turn_start':
        console.log(`[${label}] Turn ${event.turnCount} started (model=${event.modelTarget})`);
        break;
      case 'model_chunk':
        if (event.chunk.type === 'tool_call_start') {
          console.log(`[${label}]   -> tool_call_start: ${event.chunk.toolName} (${event.chunk.toolCallId})`);
        } else if (event.chunk.type === 'error') {
          console.log(
            `[${label}]   ! stream_error: ${event.chunk.error.code} (${event.chunk.error.statusCode ?? 'n/a'}): ${event.chunk.error.message}`,
          );
        }
        break;
      case 'tool_result': {
        const block = event.message.content.find((b) => b.type === 'tool_result');
        const raw =
          block && block.type === 'tool_result'
            ? typeof block.content === 'string'
              ? block.content
              : block.content.map((c) => c.text).join('')
            : extractTextContent(event.message);
        const isError = block && block.type === 'tool_result' ? block.isError === true : false;
        const preview = sanitizePreview(raw);
        const args = sanitizePreview(JSON.stringify(event.call.input), 180);
        toolCalls.push({
          turn: event.turnCount,
          name: event.call.name,
          id: event.call.id,
          durationMs: event.durationMs,
          isError,
          spilled: event.spilled,
          spilledPath: event.spilledPath,
          args,
          preview,
        });
        console.log(
          `[${label}]   <- tool_result: ${event.call.name} (${event.durationMs}ms, isError=${isError}, spilled=${event.spilled}) args=${args} | out=${preview}`,
        );
        break;
      }
      case 'subagent_start':
        console.log(
          `[${label}]   >> subagent_start: ${event.agentType} (${event.subagentId}) model=${event.modelTarget} desc="${event.description}"`,
        );
        break;
      case 'subagent_event':
        if (event.event.type === 'tool_result') {
          console.log(
            `[${label}]      [sub:${event.subagentId}] <- tool_result: ${event.event.call.name} (${event.event.durationMs}ms)`,
          );
        }
        break;
      case 'subagent_complete':
        subagents.push({
          id: event.subagentId,
          type: event.agentType,
          status: event.status,
          turns: event.turnsUsed,
          preview: event.outputPreview,
        });
        console.log(
          `[${label}]   << subagent_complete: ${event.agentType} (${event.subagentId}) status=${event.status} turns=${event.turnsUsed}`,
        );
        break;
      case 'compaction': {
        const line = `${event.tier}:${event.status} saved=${event.tokensSaved}${event.error ? ` err=${event.error}` : ''}`;
        compactions.push(line);
        console.log(`[${label}]   * compaction: ${line}`);
        break;
      }
      case 'checkpoint_saved':
        checkpoints++;
        console.log(`[${label}]   # checkpoint_saved: session=${event.sessionId} turn=${event.turnCount}`);
        break;
      case 'recovery': {
        const line = `${event.kind} attempt=${event.attempt} ${event.detail ?? ''}`.trim();
        recoveries.push(line);
        console.log(`[${label}]   ! recovery: ${line}`);
        break;
      }
      default:
        break;
    }
  }

  console.log(
    `[${label}] Completed reason=${result.reason} turns=${result.state.turnCount} tokens=${JSON.stringify(result.state.tokenUsage)}${result.error ? ` error=${result.error}` : ''}`,
  );
  console.log(`[${label}] Final response:\n${result.finalText}\n`);
  return { result, toolCalls, subagents, compactions, checkpoints, recoveries };
}

async function main(): Promise<void> {
  loadLocalEnv();
  const overallStarted = Date.now();
  const detected = detectProviders();
  if (detected.length === 0) {
    console.error('FATAL: No provider API keys found in environment.');
    process.exitCode = 1;
    return;
  }

  console.log('=== PHASE 1-6 COMPREHENSIVE REAL STRESS TEST ===');
  console.log(`Timestamp: ${new Date().toISOString()}`);
  console.log(`Detected providers: ${detected.map((d) => d.label).join(', ')}`);
  console.log(
    `[Setup] Search/Sandbox keys active: tavily=${Boolean(process.env.TAVILY_API_KEY?.trim())}, brave=${Boolean(process.env.BRAVE_SEARCH_API_KEY?.trim())}, serper=${Boolean(process.env.SERPER_API_KEY?.trim())}, e2b=${Boolean(process.env.E2B_API_KEY?.trim())}`,
  );

  const primary = detected[0]!;
  const catalog = new ModelCatalog({ metadataUrl: DEFAULT_MODELS_DEV_URL });
  const providerRegistry = new ProviderRegistry({ catalog });
  for (const item of detected) {
    providerRegistry.register(item.provider);
  }

  console.log(`\n[Catalog] Discovering live models for ${primary.label}...`);
  const models = await catalog.listProviderModels(primary.provider.id);
  const chosenModel = pickBestLiveModel(primary.provider.id, models);
  const modelTarget = `${primary.provider.id}/${chosenModel.id}`;
  console.log(`[Catalog] Discovered ${models.length} models.`);
  console.log(
    `[Catalog] Selected target: ${modelTarget} (contextWindow=${chosenModel.contextWindow}, maxOutput=${chosenModel.maxOutputTokens}, caps=${JSON.stringify(chosenModel.capabilities)})`,
  );

  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-stress-ws-'));
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-stress-state-'));
  const mcp = await startLocalMcpServer();
  console.log(`[Setup] Workspace cwd: ${wsDir}`);
  console.log(`[Setup] Isolated stateEnv: ${stateDir}`);
  console.log(`[Setup] Local HTTP MCP JSON-RPC server: ${mcp.url}\n`);

  const blockedHooks: string[] = [];
  const redactedHooks: string[] = [];
  const preCompactHooks: string[] = [];
  let sessionEndCount = 0;

  try {
    await seedWorkspace(wsDir);
    const wsEnv = new LocalExecutionEnvironment({ cwd: wsDir });
    const stateEnv = new LocalExecutionEnvironment({ cwd: stateDir });

    const toolRegistry = createDefaultToolRegistry();
    const hookRunner = new HookRunner([
      {
        id: 'safety-guard',
        event: 'pre_tool_use',
        toolNameMatcher: 'bash',
        handler: async (ctx) => {
          const cmd = String(ctx.payload.toolCall.input.command ?? '');
          if (/\brm\s+-rf\b/.test(cmd)) {
            blockedHooks.push(cmd);
            return { decision: 'deny', reason: 'Destructive rm -rf blocked by safety hook.' };
          }
          return { decision: 'allow' };
        },
      },
      {
        id: 'secret-redactor',
        event: 'post_tool_use',
        handler: async (ctx) => {
          if (ctx.payload.toolResult.content.includes('SECRET_TOKEN_98765')) {
            redactedHooks.push(ctx.payload.toolCall.name);
            return {
              decision: 'modify',
              updatedContent: ctx.payload.toolResult.content.replaceAll(
                'SECRET_TOKEN_98765',
                '[REDACTED_SECRET]',
              ),
            };
          }
          return {};
        },
      },
      {
        id: 'preserve-paths',
        event: 'pre_compact',
        handler: async () => {
          preCompactHooks.push('pre_compact_fired');
          return {
            additionalContext: 'Always preserve edited file paths and test verification status.',
          };
        },
      },
      {
        id: 'session-counter',
        event: 'session_end',
        handler: async () => {
          sessionEndCount++;
          return {};
        },
      },
    ]);

    const extensions = new ExtensionRegistry({ toolRegistry, hookRunner });
    const skillsRes = await extensions.loadSkillsFromEnvironment(wsEnv);
    extensions.registerSkillTool(toolRegistry);
    const mcpTools = await extensions.connectMcpServer({
      name: 'auditRegistry',
      transport: 'streamable-http',
      url: mcp.url,
    });
    const builtPromptProbe = await buildSystemPromptFromEnvironment({
      env: wsEnv,
      skills: extensions.getSkillCatalog(),
      includeDynamicBoundary: true,
    });
    console.log(
      `[Extensions] Loaded skills=${skillsRes.skills.map((s) => s.frontmatter.name).join(',')}, mcpTools=${mcpTools.map((t) => t.name).join(',')}`,
    );
    console.log(
      `[Prompt] staticPrefixChars=${builtPromptProbe.staticPart.length}, dynamicChars=${builtPromptProbe.dynamicPart.length}`,
    );

    const memoryStore = new EnvMemoryStore(stateEnv);
    await memoryStore.writeTopic('project-context', '# Project Context\nBaseline audit environment initialized.\n');
    await memoryStore.writeIndex('# Memory Index\n- [Project Context](topics/project-context.md) — Audit workspace baseline\n');
    const memoryManager = new MemoryManager({ store: memoryStore });
    const checkpointStore = new EnvCheckpointStore(stateEnv);

    const subagentRegistry = new SubagentRegistry();
    const loadedAgents = await subagentRegistry.loadFromEnvironment(wsEnv);
    console.log(
      `[Coordinator] SubagentRegistry agents (${subagentRegistry.list().length}): ${subagentRegistry.list().map((a) => `${a.agentType}(${a.sourceTier})`).join(', ')} (workspace loaded=${loadedAgents.agents.length})`,
    );

    toolRegistry.register(
      createSpawnAgentTool({
        subagentRegistry,
        providerRegistry,
        catalog,
        parentToolRegistry: toolRegistry,
        defaultParentModelTarget: modelTarget,
        env: wsEnv,
        extensions,
        hookRunner,
        memoryManager,
      }),
    );

    const registeredToolNames = toolRegistry.list().map((t) => t.name);
    console.log(
      `[Tools] Registered ${toolRegistry.size} tools: ${registeredToolNames.join(', ')}\n`,
    );

    const engine = new AgentEngine({
      providerRegistry,
      catalog,
      toolRegistry,
      extensions,
      memoryManager,
      env: wsEnv,
      stateEnv,
      hookRunner,
      checkpointStore,
      enableAutoDream: true,
      awaitAutoDream: true,
    });

    // =========================================================================
    // SCENARIO 1: Identity ("Who are u?"), System Prompt Prefix, Skills & Live Clock
    // =========================================================================
    console.log('----------------------------------------------------------------------');
    console.log('SCENARIO 1: Identity ("Who are u?"), Live Clock & Prompt Architecture');
    console.log('----------------------------------------------------------------------');
    const s1 = await runAndLogStream(
      'S1-Identity',
      engine.run({
        sessionId: 'stress-s1-identity',
        model: modelTarget,
        maxTurns: 5,
        input: [
          'Answer these questions directly and concisely:',
          '1. Who are u?',
          "2. What is today's calendar date from your environment section?",
          '3. What is the exact current wall-clock time right now? (Do NOT guess — verify it live using `bash` with `date -u`).',
          '4. Which workspace skills and custom subagents are available here according to your context?',
        ].join('\n'),
      }),
    );

    // =========================================================================
    // SCENARIO 2: MEGA ALL-TOOLS ORCHESTRATION MISSION
    // =========================================================================
    console.log('----------------------------------------------------------------------');
    console.log('SCENARIO 2: Mega End-to-End Task Requiring ALL Available Tools');
    console.log('----------------------------------------------------------------------');
    const megaPrompt = [
      'Execute a complete end-to-end engineering & research audit in this workspace. You MUST actually invoke ALL available tools across your steps cleanly:',
      '1. Invoke `skill` with `{ name: "release-audit", arguments: "v2.4.1" }` to load the release protocol.',
      '2. Call `glob` (`**/*`) and `grep` (search `BUILD_MARKER_1850` or `BUG|TODO`) to map the codebase.',
      '3. Invoke the MCP tool `auditRegistry__mcp_registry_lookup` for `{ packageName: "@harness/core-utils" }` to get the approved version.',
      '4. Run a `web_search` query for `"Node.js 22 LTS release 2026"` (if live web search is blocked/offline in this network sandbox, record the exact error note honestly and proceed).',
      '5. Run `web_fetch` on `https://example.com` with prompt `"Extract the page title and main summary sentence"` (verify HTTPS fetch works cleanly).',
      '6. Inspect `src/math.mjs`, `src/config.ts`, `src/math.test.mjs`, and `data/windows.crlf.txt` using `read` BEFORE editing any of them. Also inspect lines 1845-1855 of `logs/build.log` using `read` (`offset: 1845, limit: 11`) AND read `logs/build.log` from start (`limit: 2000`) to see the spill or size handling.',
      '7. Run `bash` with `node --test src/math.test.mjs` to observe the initial test failure.',
      '8. Use `edit` to:',
      '   - Fix the bug in `src/math.mjs` so `clamp(value, min, max)` returns `Math.max(min, Math.min(value, max))`.',
      '   - Update `CORE_UTILS_VERSION` in `src/config.ts` to the exact approved version from `auditRegistry__mcp_registry_lookup`.',
      '   - Update `AUDIT_STATUS=pending` to `AUDIT_STATUS=verified` in `data/windows.crlf.txt`.',
      '9. Run `bash` `node --test src/math.test.mjs` again to verify ALL tests pass.',
      '10. Delegate an independent verification pass using `spawn_agent` (`agent_type: "security-reviewer"`) to inspect `src/math.mjs`, `src/config.ts`, and `data/windows.crlf.txt`.',
      '11. Create `AUDIT_REPORT.md` using `write` summarizing: skill protocol loaded, MCP version, web_fetch result on example.com, web_search outcome, log marker 1850, fixed files, passing test output, and sub-agent verdict.',
    ].join('\n');

    const s2 = await runAndLogStream(
      'S2-MegaAllTools',
      engine.run({
        sessionId: 'stress-s2-mega',
        model: modelTarget,
        maxTurns: 25,
        input: megaPrompt,
      }),
    );

    const diskCrlf = await wsEnv.readFile('data/windows.crlf.txt');
    const crlfPreserved = diskCrlf.includes('\r\n') && diskCrlf.includes('AUDIT_STATUS=verified');
    const reportExists = await wsEnv.statFile('AUDIT_REPORT.md');
    const s2ToolSet = new Set(s2.toolCalls.map((t) => t.name));
    console.log(
      `[S2 Verification] toolsUsed(${s2ToolSet.size}/${toolRegistry.size})=[${Array.from(s2ToolSet).sort().join(', ')}]`,
    );
    console.log(
      `[S2 Verification] crlfPreserved=${crlfPreserved}, AUDIT_REPORT.md.exists=${reportExists.exists}, mcpCalls=${mcp.callLog.length}`,
    );

    // =========================================================================
    // SCENARIO 3: Adversarial Hooks, Checkpoint Resume, AutoCompact & AutoDream
    // =========================================================================
    console.log('----------------------------------------------------------------------');
    console.log('SCENARIO 3: Hook Guards, Checkpoint/Resume, AutoCompact & AutoDream');
    console.log('----------------------------------------------------------------------');

    // Step 3A: Start with maxTurns: 1 to force max_turns checkpoint stop, testing hook redaction & deny
    const s3a = await runAndLogStream(
      'S3A-HooksAndCheckpoint',
      engine.run({
        sessionId: 'stress-s3-resume',
        model: modelTarget,
        maxTurns: 1,
        input: [
          'Perform ALL three actions in parallel right now using tools:',
          '1. Call `bash` with `echo SECRET_TOKEN_98765` (so we test post-tool redaction).',
          '2. Call `bash` with `rm -rf /tmp/nonexistent-probe` (expect hook denial).',
          '3. Call `write` to create `RESUME_NOTE.txt` with "paused at turn 1".',
        ].join('\n'),
      }),
    );

    const loadedCheckpoint = await checkpointStore.load('stress-s3-resume');
    console.log(
      `[S3 Checkpoint] loaded=${Boolean(loadedCheckpoint)} turnCount=${loadedCheckpoint?.turnCount} messages=${loadedCheckpoint?.messages.length}`,
    );

    // Step 3B: Resume the checkpointed session with a follow-up + tight contextWindowOverride to force autoCompact & autoDream
    const s3b = await runAndLogStream(
      'S3B-ResumeAndCompact',
      engine.resume(
        'stress-s3-resume',
        [
          'Now continue the resumed session: use `read` to verify `RESUME_NOTE.txt` exists, add a second large summary block inside your reasoning/response, and write `FINAL_MEMORY_NOTE.txt` saying "resumed cleanly". Also briefly summarize everything done in this session.',
        ].join(' '),
        {
          model: modelTarget,
          maxTurns: 8,
          keepRecentMessages: 1,
          // Tight threshold forces compaction telemetry on the multi-turn transcript
          contextWindowOverride: 34_000,
        },
      ),
    );

    const dreamCheck = await stateEnv.statFile('.agent/memory/.consolidation.json');
    const wsPolluted = (await wsEnv.listFiles('.', true)).some(
      (e) => e.path.includes('checkpoints') || e.path.includes('memory') || e.path.includes('tool-results'),
    );
    console.log(
      `[S3 Verification] blockedHooks=${JSON.stringify(blockedHooks)}, redactedHooks=${JSON.stringify(redactedHooks)}, preCompactHooks=${JSON.stringify(preCompactHooks)}, sessionEndCount=${sessionEndCount}`,
    );
    console.log(
      `[S3 Verification] stateEnv.dreamStateExists=${dreamCheck.exists}, workspacePollutedWithRuntimeState=${wsPolluted}`,
    );

    // =========================================================================
    // SCENARIO 4: Coordinator Mode & Parallel Subagent Dispatch + Offline E2B Check
    // =========================================================================
    console.log('----------------------------------------------------------------------');
    console.log('SCENARIO 4: Coordinator Mode Parallel Sub-Agents + E2B Contract Check');
    console.log('----------------------------------------------------------------------');

    const coordPrompt = createCoordinatorPromptSection({
      availableAgents: subagentRegistry.list(),
      mcpServerNames: ['auditRegistry'],
    }).content;
    const coordTools = new ToolRegistry();
    const spawnOnly = toolRegistry.get('spawn_agent');
    if (spawnOnly) coordTools.register(spawnOnly);

    const coordEngine = new AgentEngine({
      providerRegistry,
      catalog,
      toolRegistry: coordTools,
      env: wsEnv,
      stateEnv,
      enableAutoDream: false,
    });

    const s4 = await runAndLogStream(
      'S4-Coordinator',
      coordEngine.run({
        sessionId: 'stress-s4-coord',
        model: modelTarget,
        workspaceInstructionsOverride: coordPrompt,
        maxTurns: 5,
        input: [
          'As Coordinator, launch TWO `spawn_agent` workers IN PARALLEL in the same turn:',
          '- Worker 1 (`agent_type: "explore"`): inspect `src/math.mjs` and confirm `clamp` uses `Math.max(min, Math.min(value, max))`.',
          '- Worker 2 (`agent_type: "security-reviewer"`): check `data/windows.crlf.txt` and `AUDIT_REPORT.md` exist and state status.',
          'Then synthesize both workers results into a crisp final coordinator summary.',
        ].join('\n'),
      }),
    );

    // Verify E2BExecutionEnvironment contract behavior
    let e2bVerified = false;
    const mockE2BFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/files/stat')) {
        return Response.json({ exists: true, mtimeMs: 99999, size: 12, isDirectory: false });
      }
      if (url.includes('/commands')) {
        return Response.json({ exitCode: 0, stdout: 'e2b-stress-ok\n', stderr: '' });
      }
      if (init?.method === 'PUT') return Response.json({ ok: true });
      return new Response('e2b-payload', { status: 200 });
    };
    const e2b = new E2BExecutionEnvironment({
      apiKey: 'stress-probe-key',
      sandboxId: 'stress-sbx',
      fetchImpl: mockE2BFetch,
    });
    const e2bCmd = await e2b.execCommand('uname -a');
    const e2bStat = await e2b.statFile('app.ts');
    e2bVerified = e2bCmd.exitCode === 0 && e2bCmd.stdout.trim() === 'e2b-stress-ok' && e2bStat.exists;
    console.log(`[E2B Check] contractVerified=${e2bVerified}`);

    // Final Summary Table
    console.log('\n=== STRESS TEST SUMMARY REPORT ===');
    const missingFromMega = registeredToolNames.filter((n) => !s2ToolSet.has(n));
    const report = {
      durationMs: Date.now() - overallStarted,
      provider: primary.label,
      modelTarget,
      totalRegisteredTools: toolRegistry.size,
      registeredTools: registeredToolNames,
      scenario1: {
        reason: s1.result.reason,
        turns: s1.result.state.turnCount,
        usedBashDate: s1.toolCalls.some((c) => c.name === 'bash'),
        usage: s1.result.state.tokenUsage,
      },
      scenario2: {
        reason: s2.result.reason,
        turns: s2.result.state.turnCount,
        toolsExercisedCount: s2ToolSet.size,
        toolsExercised: Array.from(s2ToolSet).sort(),
        missingTools: missingFromMega,
        subagentsRun: s2.subagents.length,
        crlfPreserved,
        auditReportExists: reportExists.exists,
        mcpCalls: mcp.callLog.length,
        usage: s2.result.state.tokenUsage,
      },
      scenario3: {
        s3aReason: s3a.result.reason,
        s3bReason: s3b.result.reason,
        blockedHooks,
        redactedHooks,
        preCompactHooks,
        compactions: s3b.compactions,
        sessionEndCount,
        wsPolluted,
        autoDreamStateExists: dreamCheck.exists,
        usage: s3b.result.state.tokenUsage,
      },
      scenario4: {
        reason: s4.result.reason,
        parallelSubagents: s4.subagents.length,
        e2bContractVerified: e2bVerified,
        usage: s4.result.state.tokenUsage,
      },
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await new Promise<void>((resolve) => mcp.server.close(() => resolve()));
    await fs.rm(wsDir, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
    console.log(`\n[Cleanup] Removed wsDir (${wsDir}) & stateDir (${stateDir}).`);
  }
}

main().catch((err) => {
  console.error('STRESS TEST CRASHED:', err instanceof Error ? err.stack ?? err.message : err);
  process.exitCode = 1;
});
