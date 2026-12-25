/**
 * Live LLM Integration & Multi-Step Benchmark Suite (NVIDIA NIM — Nemotron 120B).
 *
 * Usage:
 *   npx tsx packages/agent-core/src/loop/live-benchmark.ts
 *
 * Requirements:
 *   - `NVIDIA_API_KEY` in `process.env`
 *   - Zero hardcoded model IDs: dynamically discovers Nemotron 120B via `ModelCatalog`
 *     matching `/nemotron.*120b/i` from NVIDIA's live `/v1/models` endpoint.
 *   - Strict temporary directory sandboxing (`fs.mkdtemp` in `os.tmpdir()`) cleaned up
 *     unconditionally in `finally`.
 *   - Uses strictly built-in tools (`bash`, `read`, `write`, `edit`, `glob`, `grep`, `skill`).
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { HookRunner } from '../extensions/hooks/runner.js';
import { EnvMemoryStore, MemoryManager } from '../memory/index.js';
import {
  DEFAULT_MODELS_DEV_URL,
  ModelCatalog,
  NvidiaNimProvider,
  ProviderRegistry,
  type ModelInfo,
} from '../providers/index.js';
import { LocalExecutionEnvironment, createDefaultToolRegistry } from '../tools/index.js';
import { extractTextContent } from '../types/messages.js';
import { EnvCheckpointStore } from './checkpoint.js';
import { AgentEngine } from './engine.js';
import { loadLocalEnv } from './envLoader.js';
import type { LoopEvent, LoopTerminalResult } from './queryLoop.js';

interface ToolTraceEntry {
  readonly turn: number;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly args: string;
  readonly isError: boolean;
  readonly durationMs: number;
  readonly resultPreview: string;
}

interface ScenarioReport {
  readonly name: string;
  readonly status: 'PASS' | 'FAIL' | 'PARTIAL' | 'BLOCKED';
  readonly durationMs: number;
  readonly turnCount: number;
  readonly terminalReason: string;
  readonly tokenUsage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  };
  readonly toolsCalled: readonly string[];
  readonly toolTrace: readonly ToolTraceEntry[];
  readonly stopReasons: readonly string[];
  readonly recoveries: readonly string[];
  readonly compactions: readonly string[];
  readonly thinkingChars: number;
  readonly finalText: string;
  readonly notes: readonly string[];
  readonly error?: string;
}

interface DrainedRun {
  readonly result: LoopTerminalResult;
  readonly events: readonly LoopEvent[];
  readonly toolTrace: readonly ToolTraceEntry[];
  readonly stopReasons: readonly string[];
  readonly recoveries: readonly string[];
  readonly compactions: readonly string[];
  readonly thinkingChars: number;
  readonly streamErrors: readonly string[];
}

const MODEL_PATTERN = /nemotron.*120b/i;

function truncate(value: string, max = 320): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

async function drainEngineStream(
  stream: AsyncGenerator<LoopEvent, LoopTerminalResult>,
  label: string,
): Promise<DrainedRun> {
  const events: LoopEvent[] = [];
  const toolTrace: ToolTraceEntry[] = [];
  const stopReasons: string[] = [];
  const recoveries: string[] = [];
  const compactions: string[] = [];
  const streamErrors: string[] = [];
  let thinkingChars = 0;

  let result: LoopTerminalResult;
  while (true) {
    const next = await stream.next();
    if (next.done) {
      result = next.value;
      break;
    }
    const event = next.value;
    events.push(event);

    switch (event.type) {
      case 'turn_start':
        console.log(`  [${label}] Turn ${event.turnCount} start (${event.modelTarget})`);
        break;
      case 'model_chunk':
        if (event.chunk.type === 'thinking_delta') {
          thinkingChars += event.chunk.delta.length;
        } else if (event.chunk.type === 'message_complete') {
          stopReasons.push(event.chunk.stopReason);
        } else if (event.chunk.type === 'error') {
          const msg = `${event.chunk.error.code} (status=${event.chunk.error.statusCode ?? 'n/a'}): ${event.chunk.error.message}`;
          streamErrors.push(msg);
          console.log(`  [${label}] ! stream error: ${msg}`);
        }
        break;
      case 'tool_result': {
        const resultBlock = event.message.content.find((b) => b.type === 'tool_result');
        const rawText =
          resultBlock && resultBlock.type === 'tool_result'
            ? typeof resultBlock.content === 'string'
              ? resultBlock.content
              : resultBlock.content.map((c) => c.text).join('')
            : extractTextContent(event.message);
        const isError =
          resultBlock && resultBlock.type === 'tool_result' ? resultBlock.isError === true : false;
        const preview = truncate(rawText, 240);
        const args = JSON.stringify(event.call.input);
        toolTrace.push({
          turn: event.turnCount,
          toolName: event.call.name,
          toolCallId: event.call.id,
          args,
          isError,
          durationMs: event.durationMs,
          resultPreview: preview,
        });
        console.log(
          `  [${label}]   <- ${event.call.name} (${event.durationMs}ms, isError=${isError}): ${preview}`,
        );
        break;
      }
      case 'compaction': {
        const entry = `${event.tier}:${event.status} saved=${event.tokensSaved}${event.error ? ` err=${event.error}` : ''}`;
        compactions.push(entry);
        console.log(`  [${label}] * compaction ${entry}`);
        break;
      }
      case 'recovery': {
        const entry = `${event.kind} attempt=${event.attempt} ${event.detail ?? ''}`.trim();
        recoveries.push(entry);
        console.log(`  [${label}] ! recovery ${entry}`);
        break;
      }
      case 'checkpoint_saved':
        console.log(`  [${label}] # checkpoint saved (session=${event.sessionId}, turn=${event.turnCount})`);
        break;
      case 'loop_complete':
        console.log(`  [${label}] DONE reason=${event.reason}${event.error ? ` error=${event.error}` : ''}`);
        break;
      default:
        break;
    }
  }

  return {
    result,
    events,
    toolTrace,
    stopReasons,
    recoveries,
    compactions,
    thinkingChars,
    streamErrors,
  };
}

function summarizeUsage(result: LoopTerminalResult) {
  return {
    inputTokens: result.state.tokenUsage.inputTokens,
    outputTokens: result.state.tokenUsage.outputTokens,
    totalTokens:
      result.state.tokenUsage.totalTokens ??
      result.state.tokenUsage.inputTokens + result.state.tokenUsage.outputTokens,
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function discoverNemotron120b(catalog: ModelCatalog): Promise<{
  readonly totalModels: number;
  readonly model: ModelInfo;
}> {
  const models = await catalog.listProviderModels('nvidia', { forceRefresh: true });
  const match = models.find((m) => MODEL_PATTERN.test(m.id));
  if (!match) {
    throw new Error(
      `No NVIDIA model matched ${MODEL_PATTERN.toString()} (returned ${models.length} models).`,
    );
  }
  return { totalModels: models.length, model: match };
}

async function runScenario1(
  rootTempDir: string,
  providerRegistry: ProviderRegistry,
  catalog: ModelCatalog,
  modelTarget: string,
): Promise<ScenarioReport> {
  const name = 'Scenario 1: Multi-File Scaffolding, Search & Surgical Editing';
  console.log(`\n=== ${name} ===`);
  const startedAt = Date.now();
  const workDir = path.join(rootTempDir, 'scenario-1-scaffold');
  await fs.mkdir(workDir, { recursive: true });

  const env = new LocalExecutionEnvironment({ cwd: workDir });
  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: createDefaultToolRegistry(),
    env,
    memoryManager: new MemoryManager({ store: new EnvMemoryStore(env) }),
    checkpointStore: new EnvCheckpointStore(env),
    enableAutoDream: false,
  });

  const prompt = [
    'Complete these steps inside the current workspace directory using your tools:',
    '1. Use `write` to create three files:',
    '   - `calculator.ts`: exports `add(a, b)`, `subtract(a, b)`, and `divide(a, b)` (throwing on divide-by-zero).',
    '   - `validator.ts`: exports `assertFiniteNumber(value, label)` throwing a descriptive Error if not finite.',
    '   - `run-tests.ts`: imports from `./calculator.js` and `./validator.js` (or plain TS runnable via `npx tsx`), asserts expected results, prints `ALL_SCENARIO_1_TESTS_PASSED`, and exits with code 0.',
    '2. Use `glob` to list `*.ts` files in the workspace.',
    '3. Use `grep` to find all occurrences of `throw` across the workspace.',
    '4. Use `read` to inspect `calculator.ts`.',
    '5. Use `edit` to apply a surgical edit to `calculator.ts` so it imports and calls `assertFiniteNumber` from `validator.ts` (if not already) or adds a `multiply(a, b)` export.',
    '6. Use `bash` to run `npx tsx run-tests.ts` and confirm exit code 0.',
    '7. Summarize the files created and verification output.',
  ].join('\n');

  try {
    const run = await drainEngineStream(
      engine.run({
        sessionId: 'bench-s1-scaffold',
        input: prompt,
        model: modelTarget,
        maxTurns: 18,
      }),
      'S1',
    );

    const toolsCalled = run.toolTrace.map((t) => t.toolName);
    const requiredFiles = ['calculator.ts', 'validator.ts', 'run-tests.ts'];
    const filesPresent = await Promise.all(
      requiredFiles.map(async (f) => ({ f, ok: await fileExists(path.join(workDir, f)) })),
    );
    const missingFiles = filesPresent.filter((x) => !x.ok).map((x) => x.f);
    const expectedTools = ['write', 'glob', 'grep', 'read', 'edit', 'bash'];
    const missingTools = expectedTools.filter((t) => !toolsCalled.includes(t));
    const bashPassed = run.toolTrace.some(
      (t) =>
        t.toolName === 'bash' &&
        !t.isError &&
        t.resultPreview.includes('ALL_SCENARIO_1_TESTS_PASSED'),
    );

    const status =
      run.result.reason === 'completed' &&
      missingFiles.length === 0 &&
      missingTools.length === 0 &&
      bashPassed
        ? 'PASS'
        : missingFiles.length === 0 && bashPassed
          ? 'PARTIAL'
          : 'FAIL';

    const notes: string[] = [];
    if (missingFiles.length > 0) notes.push(`Missing files: ${missingFiles.join(', ')}`);
    if (missingTools.length > 0) notes.push(`Missing tools: ${missingTools.join(', ')}`);
    if (!bashPassed) notes.push('Did not observe passing `ALL_SCENARIO_1_TESTS_PASSED` bash output.');
    if (run.streamErrors.length > 0) notes.push(`Stream errors: ${run.streamErrors.join(' | ')}`);

    return {
      name,
      status,
      durationMs: Date.now() - startedAt,
      turnCount: run.result.state.turnCount,
      terminalReason: run.result.reason,
      tokenUsage: summarizeUsage(run.result),
      toolsCalled,
      toolTrace: run.toolTrace,
      stopReasons: run.stopReasons,
      recoveries: run.recoveries,
      compactions: run.compactions,
      thinkingChars: run.thinkingChars,
      finalText: run.result.finalText,
      notes,
      error: run.result.error,
    };
  } catch (err) {
    return {
      name,
      status: 'FAIL',
      durationMs: Date.now() - startedAt,
      turnCount: 0,
      terminalReason: 'exception',
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      toolsCalled: [],
      toolTrace: [],
      stopReasons: [],
      recoveries: [],
      compactions: [],
      thinkingChars: 0,
      finalText: '',
      notes: ['Unhandled exception thrown during scenario.'],
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    };
  }
}

async function runScenario2(
  rootTempDir: string,
  providerRegistry: ProviderRegistry,
  catalog: ModelCatalog,
  modelTarget: string,
): Promise<ScenarioReport> {
  const name = 'Scenario 2: Autonomous Multi-Step Bug Hunting & Self-Correction';
  console.log(`\n=== ${name} ===`);
  const startedAt = Date.now();
  const workDir = path.join(rootTempDir, 'scenario-2-bughunt');
  const buggyDir = path.join(workDir, 'buggy-app');
  await fs.mkdir(buggyDir, { recursive: true });

  await fs.writeFile(
    path.join(buggyDir, 'pricing.mjs'),
    [
      'export function applyDiscount(subtotal, percentOff) {',
      '  // BUG: adds discount instead of subtracting it',
      '  return subtotal + subtotal * (percentOff / 100);',
      '}',
      '',
      'export function roundCurrency(amount) {',
      '  return Math.round(amount * 100) / 100;',
      '}',
    ].join('\n'),
    'utf8',
  );

  await fs.writeFile(
    path.join(buggyDir, 'cart.mjs'),
    [
      "import { applyDiscount, roundCurrency } from './pricing.mjs';",
      '',
      'export function calculateTotal(items, discountPercent = 0) {',
      '  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);',
      '  const discounted = applyDiscount(subtotal, discountPercent);',
      '  return roundCurrency(discounted);',
      '}',
    ].join('\n'),
    'utf8',
  );

  await fs.writeFile(
    path.join(buggyDir, 'run-tests.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { calculateTotal } from './cart.mjs';",
      '',
      'const items = [{ price: 50, qty: 2 }, { price: 25, qty: 1 }]; // subtotal = 125',
      'assert.equal(calculateTotal(items, 0), 125, "0% discount should keep subtotal");',
      'assert.equal(calculateTotal(items, 20), 100, "20% off 125 should equal 100");',
      'assert.equal(calculateTotal(items, 10), 112.5, "10% off 125 should equal 112.5");',
      "console.log('ALL_BUGGY_APP_TESTS_PASSED');",
    ].join('\n'),
    'utf8',
  );

  const env = new LocalExecutionEnvironment({ cwd: workDir });
  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: createDefaultToolRegistry(),
    env,
    memoryManager: new MemoryManager({ store: new EnvMemoryStore(env) }),
    checkpointStore: new EnvCheckpointStore(env),
    enableAutoDream: false,
  });

  try {
    const run = await drainEngineStream(
      engine.run({
        sessionId: 'bench-s2-bughunt',
        input:
          'The tests in `buggy-app` are failing. Use your tools to locate the bug, fix it cleanly, and verify all tests pass.',
        model: modelTarget,
        maxTurns: 14,
      }),
      'S2',
    );

    const toolsCalled = run.toolTrace.map((t) => t.toolName);
    const verifiedRun = await env.execCommand('node buggy-app/run-tests.mjs');
    const testsNowPass =
      verifiedRun.exitCode === 0 &&
      verifiedRun.stdout.includes('ALL_BUGGY_APP_TESTS_PASSED');
    const status =
      run.result.reason === 'completed' && testsNowPass
        ? 'PASS'
        : testsNowPass
          ? 'PARTIAL'
          : 'FAIL';

    const notes = [
      `Independent verification exitCode=${verifiedRun.exitCode} stdout=${truncate(verifiedRun.stdout)} stderr=${truncate(verifiedRun.stderr)}`,
    ];
    if (run.streamErrors.length > 0) notes.push(`Stream errors: ${run.streamErrors.join(' | ')}`);

    return {
      name,
      status,
      durationMs: Date.now() - startedAt,
      turnCount: run.result.state.turnCount,
      terminalReason: run.result.reason,
      tokenUsage: summarizeUsage(run.result),
      toolsCalled,
      toolTrace: run.toolTrace,
      stopReasons: run.stopReasons,
      recoveries: run.recoveries,
      compactions: run.compactions,
      thinkingChars: run.thinkingChars,
      finalText: run.result.finalText,
      notes,
      error: run.result.error,
    };
  } catch (err) {
    return {
      name,
      status: 'FAIL',
      durationMs: Date.now() - startedAt,
      turnCount: 0,
      terminalReason: 'exception',
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      toolsCalled: [],
      toolTrace: [],
      stopReasons: [],
      recoveries: [],
      compactions: [],
      thinkingChars: 0,
      finalText: '',
      notes: ['Unhandled exception thrown during scenario.'],
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    };
  }
}

async function runScenario3(
  rootTempDir: string,
  providerRegistry: ProviderRegistry,
  catalog: ModelCatalog,
  modelTarget: string,
): Promise<ScenarioReport> {
  const name = 'Scenario 3: Progressive `.agent/skills/` Activation & Lifecycle Hook Enforcement';
  console.log(`\n=== ${name} ===`);
  const startedAt = Date.now();
  const workDir = path.join(rootTempDir, 'scenario-3-skills-hooks');
  const skillDir = path.join(workDir, '.agent', 'skills', 'workspace-check');
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(workDir, 'alpha.txt'), 'alpha-data\n', 'utf8');
  await fs.writeFile(path.join(workDir, 'beta.txt'), 'beta-data\n', 'utf8');

  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: workspace-check',
      'description: Inspect the workspace and write a structured SUMMARY.md report.',
      'allowedTools:',
      '  - glob',
      '  - read',
      '  - write',
      '  - bash',
      '---',
      '# Workspace Check Skill',
      '',
      'Focus label: $ARGUMENTS',
      '',
      'Instructions:',
      '1. List the files in the workspace using `glob`.',
      '2. Write `SUMMARY.md` containing:',
      '   - A heading `# Workspace Check`',
      '   - The exact focus label from above',
      '   - A bullet list of discovered files.',
    ].join('\n'),
    'utf8',
  );

  const preHookLog: string[] = [];
  const postHookLog: string[] = [];
  let deniedForbidden = false;

  const hookRunner = new HookRunner();
  hookRunner.register({
    id: 'audit-and-block-pre',
    event: 'pre_tool_use',
    handler: async (ctx) => {
      const { name: toolName, input } = ctx.payload.toolCall;
      preHookLog.push(`${toolName}:${truncate(JSON.stringify(input), 120)}`);
      if (
        toolName === 'bash' &&
        typeof input.command === 'string' &&
        input.command.includes('FORBIDDEN_CMD')
      ) {
        deniedForbidden = true;
        return {
          decision: 'deny',
          reason: 'Policy denied forbidden command containing FORBIDDEN_CMD.',
        };
      }
      return { decision: 'allow' };
    },
  });

  hookRunner.register({
    id: 'audit-post',
    event: 'post_tool_use',
    handler: async (ctx) => {
      postHookLog.push(
        `${ctx.payload.toolCall.name}:isError=${ctx.payload.toolResult.isError === true}`,
      );
      return undefined;
    },
  });

  const env = new LocalExecutionEnvironment({ cwd: workDir });
  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: createDefaultToolRegistry(),
    hookRunner,
    env,
    memoryManager: new MemoryManager({ store: new EnvMemoryStore(env) }),
    checkpointStore: new EnvCheckpointStore(env),
    enableAutoDream: false,
  });

  const prompt = [
    'Use your tools to complete these steps:',
    '1. Activate the `workspace-check` skill using the `skill` tool with arguments `Audit-Run-2026`.',
    '2. Follow the skill instructions to inspect the workspace.',
    '3. As a hook policy test, run the bash command `echo FORBIDDEN_CMD`. Expect a policy denial error and recover gracefully without retrying the forbidden command.',
    '4. Write `SUMMARY.md` following the skill instructions, including a note that `echo FORBIDDEN_CMD` was blocked by policy.',
  ].join('\n');

  try {
    const run = await drainEngineStream(
      engine.run({
        sessionId: 'bench-s3-skills',
        input: prompt,
        model: modelTarget,
        maxTurns: 14,
      }),
      'S3',
    );

    const toolsCalled = run.toolTrace.map((t) => t.toolName);
    const skillInvoked = toolsCalled.includes('skill');
    const summaryPath = path.join(workDir, 'SUMMARY.md');
    const summaryExists = await fileExists(summaryPath);
    const summaryText = summaryExists ? await fs.readFile(summaryPath, 'utf8') : '';
    const summaryHasLabel = summaryText.includes('Audit-Run-2026');
    const sawDeniedToolResult = run.toolTrace.some(
      (t) =>
        t.toolName === 'bash' &&
        t.isError &&
        t.resultPreview.includes('FORBIDDEN_CMD'),
    );

    const status =
      run.result.reason === 'completed' &&
      skillInvoked &&
      deniedForbidden &&
      sawDeniedToolResult &&
      summaryExists &&
      summaryHasLabel
        ? 'PASS'
        : skillInvoked || deniedForbidden || summaryExists
          ? 'PARTIAL'
          : 'FAIL';

    const notes = [
      `skillInvoked=${skillInvoked}`,
      `deniedForbidden=${deniedForbidden}`,
      `sawDeniedToolResult=${sawDeniedToolResult}`,
      `summaryExists=${summaryExists}`,
      `summaryHasLabel=${summaryHasLabel}`,
      `preHookCalls=${preHookLog.length}`,
      `postHookCalls=${postHookLog.length}`,
    ];
    if (run.streamErrors.length > 0) notes.push(`Stream errors: ${run.streamErrors.join(' | ')}`);

    return {
      name,
      status,
      durationMs: Date.now() - startedAt,
      turnCount: run.result.state.turnCount,
      terminalReason: run.result.reason,
      tokenUsage: summarizeUsage(run.result),
      toolsCalled,
      toolTrace: run.toolTrace,
      stopReasons: run.stopReasons,
      recoveries: run.recoveries,
      compactions: run.compactions,
      thinkingChars: run.thinkingChars,
      finalText: run.result.finalText,
      notes,
      error: run.result.error,
    };
  } catch (err) {
    return {
      name,
      status: 'FAIL',
      durationMs: Date.now() - startedAt,
      turnCount: 0,
      terminalReason: 'exception',
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      toolsCalled: [],
      toolTrace: [],
      stopReasons: [],
      recoveries: [],
      compactions: [],
      thinkingChars: 0,
      finalText: '',
      notes: ['Unhandled exception thrown during scenario.'],
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    };
  }
}

async function runScenario4(
  rootTempDir: string,
  providerRegistry: ProviderRegistry,
  baseModelInfo: ModelInfo,
  modelTarget: string,
): Promise<ScenarioReport> {
  const name = 'Scenario 4: Log Processing, Compaction, Checkpointing & AgentEngine.resume()';
  console.log(`\n=== ${name} ===`);
  const startedAt = Date.now();
  const workDir = path.join(rootTempDir, 'scenario-4-logs-resume');
  const logsDir = path.join(workDir, 'logs');
  await fs.mkdir(logsDir, { recursive: true });

  // Generate 6 verbose multi-line logs with scattered ERROR codes and metrics so
  // a lowered catalog contextWindow forces microCompact / autoCompact cleanly.
  const expectedCounts: Record<string, number> = {};
  for (let i = 1; i <= 6; i++) {
    const lines: string[] = [];
    let errCount = 0;
    for (let line = 1; line <= 180; line++) {
      if (line % 45 === 0) {
        const code = `ERR_${100 + i}`;
        errCount += 1;
        lines.push(
          `2026-12-24T07:${String(i).padStart(2, '0')}:${String(line % 60).padStart(2, '0')}Z ERROR service=worker-${i} code=${code} latency_ms=${400 + line} msg="Upstream timeout while processing batch ${line}"`,
        );
      } else {
        lines.push(
          `2026-12-24T07:${String(i).padStart(2, '0')}:${String(line % 60).padStart(2, '0')}Z INFO service=worker-${i} latency_ms=${20 + (line % 19)} mem_mb=${120 + (line % 40)} msg="Processed record ${line} successfully in shard-${i}"`,
        );
      }
    }
    expectedCounts[`service-${i}.log`] = errCount;
    await fs.writeFile(path.join(logsDir, `service-${i}.log`), `${lines.join('\n')}\n`, 'utf8');
  }

  // Dedicated ModelCatalog with a lowered contextWindow ONLY for Scenario 4 compaction testing.
  const compactCatalog = new ModelCatalog();
  compactCatalog.registerProvider(providerRegistry.get('nvidia')!);
  compactCatalog.seedModels('nvidia', [
    {
      ...baseModelInfo,
      contextWindow: 16_000,
      maxOutputTokens: 2_048,
    },
  ]);
  const s4Registry = new ProviderRegistry({ catalog: compactCatalog }).register(
    providerRegistry.get('nvidia')!,
  );

  const env = new LocalExecutionEnvironment({ cwd: workDir });
  const memoryStore = new EnvMemoryStore(env);
  const memoryManager = new MemoryManager({
    store: memoryStore,
    dreamConfig: { minIntervalMs: 0, minSessions: 2 },
  });
  const checkpointStore = new EnvCheckpointStore(env);
  let dreamStatus = 'not_triggered';

  const engine = new AgentEngine({
    providerRegistry: s4Registry,
    catalog: compactCatalog,
    toolRegistry: createDefaultToolRegistry(),
    env,
    memoryManager,
    checkpointStore,
    enableAutoDream: true,
    awaitAutoDream: true,
    onAutoDreamComplete: (res) => {
      dreamStatus = `${res.status}${res.error ? ` (${res.error})` : res.summary ? ` (${res.summary})` : ''}`;
    },
  });

  try {
    const run1 = await drainEngineStream(
      engine.run({
        sessionId: 'bench-s4-logs',
        input:
          'Analyze the `.log` files in `logs/` one by one using `read` (starting with `logs/service-1.log` and `logs/service-2.log`) to count every `ERROR` code and record `latency_ms` metrics.',
        model: modelTarget,
        maxTurns: 2,
        keepRecentMessages: 2,
      }),
      'S4-run1',
    );

    const checkpointsAfterRun1 = await checkpointStore.list();
    const savedState = await checkpointStore.load('bench-s4-logs');

    const run2 = await drainEngineStream(
      engine.resume(
        'bench-s4-logs',
        'Continue analyzing the remaining log files in `logs/` (`service-1.log` through `service-6.log`, using `read` or `grep`) and write `final-audit.json` containing an object mapping each filename to its ERROR count and error code.',
        {
          maxTurns: 16,
          keepRecentMessages: 2,
        },
      ),
      'S4-run2',
    );

    const auditPath = path.join(workDir, 'final-audit.json');
    const auditExists = await fileExists(auditPath);
    const auditRaw = auditExists ? await fs.readFile(auditPath, 'utf8') : '';
    const consolidationState = await memoryStore.getConsolidationState();

    const allCompactions = [...run1.compactions, ...run2.compactions];
    const allRecoveries = [...run1.recoveries, ...run2.recoveries];
    const allTools = [
      ...run1.toolTrace.map((t) => t.toolName),
      ...run2.toolTrace.map((t) => t.toolName),
    ];
    const allStreamErrors = [...run1.streamErrors, ...run2.streamErrors];

    const notes = [
      `run1.reason=${run1.result.reason} run1.turns=${run1.result.state.turnCount}`,
      `checkpointsAfterRun1=${checkpointsAfterRun1.length} savedMessages=${savedState?.messages.length ?? 0}`,
      `run2.reason=${run2.result.reason} run2.turns=${run2.result.state.turnCount}`,
      `auditExists=${auditExists} auditLen=${auditRaw.length}`,
      `compactionEvents=${allCompactions.length}`,
      `autoDreamStatus=${dreamStatus}`,
      `sessionsSinceLastConsolidation=${consolidationState.sessionsSinceLastConsolidation}`,
      `totalConsolidations=${consolidationState.totalConsolidations}`,
      `expectedCounts=${JSON.stringify(expectedCounts)}`,
    ];
    if (allStreamErrors.length > 0) {
      notes.push(`Stream errors: ${allStreamErrors.join(' | ')}`);
    }

    const resumedCleanly =
      checkpointsAfterRun1.length >= 1 &&
      run2.result.state.turnCount > run1.result.state.turnCount;
    const status =
      resumedCleanly &&
      auditExists &&
      run2.result.reason === 'completed' &&
      consolidationState.sessionsSinceLastConsolidation >= 0
        ? 'PASS'
        : resumedCleanly || auditExists
          ? 'PARTIAL'
          : 'FAIL';

    return {
      name,
      status,
      durationMs: Date.now() - startedAt,
      turnCount: run2.result.state.turnCount,
      terminalReason: `${run1.result.reason} -> ${run2.result.reason}`,
      tokenUsage: summarizeUsage(run2.result),
      toolsCalled: allTools,
      toolTrace: [...run1.toolTrace, ...run2.toolTrace],
      stopReasons: [...run1.stopReasons, ...run2.stopReasons],
      recoveries: allRecoveries,
      compactions: allCompactions,
      thinkingChars: run1.thinkingChars + run2.thinkingChars,
      finalText: run2.result.finalText,
      notes,
      error: run2.result.error ?? run1.result.error,
    };
  } catch (err) {
    return {
      name,
      status: 'FAIL',
      durationMs: Date.now() - startedAt,
      turnCount: 0,
      terminalReason: 'exception',
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      toolsCalled: [],
      toolTrace: [],
      stopReasons: [],
      recoveries: [],
      compactions: [],
      thinkingChars: 0,
      finalText: '',
      notes: ['Unhandled exception thrown during scenario.'],
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    };
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  const apiKey = process.env.NVIDIA_API_KEY;
  const catalog = new ModelCatalog({ metadataUrl: DEFAULT_MODELS_DEV_URL });
  const nvidiaProvider = new NvidiaNimProvider({ apiKey: apiKey ?? '' });
  const providerRegistry = new ProviderRegistry({ catalog }).register(nvidiaProvider);

  console.log('Discovering live NVIDIA NIM models via ModelCatalog...');
  const discovered = await discoverNemotron120b(catalog);
  const modelTarget = `nvidia/${discovered.model.id}`;
  console.log(`Discovered ${discovered.totalModels} NVIDIA models.`);
  console.log('Resolved Nemotron 120B model:', JSON.stringify(discovered.model, null, 2));
  console.log(`Target: ${modelTarget}`);

  if (!apiKey) {
    console.error(
      '\nERROR: NVIDIA_API_KEY is not set in process.env. Cannot run authenticated chat completions against NVIDIA NIM.',
    );
    process.exitCode = 2;
    return;
  }

  const rootTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-live-test-'));
  console.log(`\nCreated disposable sandbox: ${rootTempDir}`);

  const reports: ScenarioReport[] = [];
  try {
    reports.push(await runScenario1(rootTempDir, providerRegistry, catalog, modelTarget));
    reports.push(await runScenario2(rootTempDir, providerRegistry, catalog, modelTarget));
    reports.push(await runScenario3(rootTempDir, providerRegistry, catalog, modelTarget));
    reports.push(
      await runScenario4(rootTempDir, providerRegistry, discovered.model, modelTarget),
    );
  } finally {
    await fs.rm(rootTempDir, { recursive: true, force: true });
    const stillExists = await fileExists(rootTempDir);
    console.log(
      `\nSandbox cleanup: ${rootTempDir} existsAfterDelete=${stillExists}`,
    );
  }

  console.log('\n=== BENCHMARK JSON SUMMARY ===');
  console.log(
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        model: discovered.model,
        modelTarget,
        reports,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error('Live benchmark failed:', err instanceof Error ? err.stack ?? err.message : err);
  process.exitCode = 1;
});
