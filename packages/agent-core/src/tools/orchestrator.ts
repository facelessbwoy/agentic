/**
 * Blueprint-aligned tool orchestration engine (`runTools` + `partitionToolCalls`).
 *
 * Groups consecutive concurrency-safe read-only tool calls into concurrent
 * generator pools bounded by `getMaxToolUseConcurrency()` (default `10`, matching
 * the blueprint's `MAX_TOOL_USE_CONCURRENCY`), yielding each tool result via
 * `all()` as soon as it finishes (`Promise.race`) instead of blocking on `Promise.all()`.
 * Non-concurrency-safe calls run as single-item serial barriers.
 */

import type { HookRunner } from '../extensions/hooks/runner.js';
import type { ProviderRegistry } from '../providers/index.js';
import type { Message, ToolCall, ToolResult } from '../types/messages.js';
import type {
  ExecutionEnvironment,
  ReadFileStateMap,
  ToolContext,
} from '../types/tools.js';
import { all } from '../utils/generators.js';
import { createToolMessage, formatToolResult } from './formatter.js';
import { spillOversizedOutput, type OutputSpillOptions } from './outputSpill.js';
import type { AnyAgentTool, ToolRegistry } from './registry.js';
import { validateToolInput } from './validator.js';

export const DEFAULT_MAX_TOOL_USE_CONCURRENCY = 10;
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

export function getDefaultToolTimeoutMs(): number {
  const raw = process.env.AGENT_TOOL_TIMEOUT_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_TOOL_TIMEOUT_MS;
}

export function getMaxToolUseConcurrency(): number {
  const raw =
    process.env.HARNESS_MAX_TOOL_USE_CONCURRENCY ??
    process.env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_TOOL_USE_CONCURRENCY;
}

export interface ToolBatch {
  readonly isConcurrencySafe: boolean;
  readonly calls: readonly ToolCall[];
}

export interface ToolDispatchRecord {
  readonly call: ToolCall;
  readonly result: ToolResult;
  readonly message: Message;
  readonly durationMs: number;
  readonly spilled: boolean;
  readonly spilledPath?: string;
}

export interface ToolDispatchContext {
  readonly sessionId: string;
  readonly env: ExecutionEnvironment;
  /** Optional external execution environment for runtime state and spilled outputs. */
  readonly stateEnv?: ExecutionEnvironment;
  /** Optional per-session file read/mtime tracking map (isolated per loop / sub-agent). */
  readonly readFileState?: ReadFileStateMap;
  /** Exact `providerId/modelId` currently active in the parent or sub-agent turn. */
  readonly activeModelTarget?: string;
  /** Optional provider registry enabling tool-less extraction/synthesis calls on the active model. */
  readonly providerRegistry?: ProviderRegistry;
  /** Injectable clock (ms since epoch) for deterministic date formatting and TTL cache tests. */
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly onProgress?: (toolCallId: string, message: string, fraction?: number) => void;
  /** Optional live event emitter forwarded to orchestration tools (e.g. spawn_agent). */
  readonly emitEvent?: (event: unknown) => void;
}

export interface ToolDispatchOptions {
  readonly spill?: OutputSpillOptions;
  readonly hookRunner?: HookRunner;
  readonly concurrencyCap?: number;
  /** Per-tool inactivity timeout in ms (resets on onProgress; default: 120000). */
  readonly toolTimeoutMs?: number;
  readonly onBatchStart?: (batch: ToolBatch, batchIndex: number) => void;
  readonly onBatchComplete?: (
    batch: ToolBatch,
    batchIndex: number,
    records: readonly ToolDispatchRecord[],
  ) => void;
  readonly onToolComplete?: (record: ToolDispatchRecord) => void;
}

export function isCallConcurrencySafe(
  tool: AnyAgentTool | undefined,
  call: ToolCall,
): boolean {
  if (!tool) {
    // Unknown tools produce immediate error messages with no side effects.
    return true;
  }
  if (!tool.isReadOnly) {
    return false;
  }
  if (typeof tool.isConcurrencySafe === 'function') {
    try {
      return Boolean(tool.isConcurrencySafe(call.input));
    } catch {
      // Fail closed if predicate throws.
      return false;
    }
  }
  return true;
}

/**
 * Partition an ordered list of tool calls into execution batches:
 * - Consecutive concurrency-safe read-only calls share a parallel batch.
 * - Each mutating / non-safe call runs alone in a serial barrier batch.
 */
export function partitionToolCalls(
  calls: readonly ToolCall[],
  registry: ToolRegistry,
): ToolBatch[] {
  const batches: ToolBatch[] = [];

  for (const call of calls) {
    const tool = registry.get(call.name);
    const safe = isCallConcurrencySafe(tool, call);
    const last = batches[batches.length - 1];

    if (safe && last && last.isConcurrencySafe) {
      batches[batches.length - 1] = {
        isConcurrencySafe: true,
        calls: [...last.calls, call],
      };
    } else {
      batches.push({
        isConcurrencySafe: safe,
        calls: [call],
      });
    }
  }

  return batches;
}

export async function executeSingleCall(
  call: ToolCall,
  registry: ToolRegistry,
  dispatchContext: ToolDispatchContext,
  options: ToolDispatchOptions = {},
): Promise<ToolDispatchRecord> {
  const startedAt = Date.now();

  if (dispatchContext.signal?.aborted) {
    const result = formatToolResult(call.id, call.name, {
      content: 'Tool execution aborted.',
      isError: true,
    });
    const message = createToolMessage(result);
    return {
      call,
      result,
      message,
      durationMs: Date.now() - startedAt,
      spilled: false,
    };
  }

  const tool = registry.get(call.name);
  if (!tool) {
    const result = formatToolResult(call.id, call.name, {
      content: `Unknown tool "${call.name}".`,
      isError: true,
    });
    const message = createToolMessage(result);
    return {
      call,
      result,
      message,
      durationMs: Date.now() - startedAt,
      spilled: false,
    };
  }

  let effectiveInput = call.input;
  const hookAdditionalContext: string[] = [];

  if (options.hookRunner) {
    try {
      const preOutcome = await options.hookRunner.runPreToolUse({
        sessionId: dispatchContext.sessionId,
        signal: dispatchContext.signal,
        metadata: dispatchContext.metadata,
        payload: {
          toolCall: call,
          toolIsReadOnly: tool.isReadOnly,
        },
      });
      if (preOutcome.additionalContext) {
        hookAdditionalContext.push(...preOutcome.additionalContext);
      }
      if (preOutcome.decision === 'deny') {
        const result = formatToolResult(call.id, call.name, {
          content: preOutcome.reason ?? `Execution denied by pre_tool_use hook.`,
          isError: true,
          metadata: {
            blockedByHook: true,
            ...(hookAdditionalContext.length > 0 ? { hookContext: hookAdditionalContext } : {}),
          },
        });
        const message = createToolMessage(result);
        return {
          call,
          result,
          message,
          durationMs: Date.now() - startedAt,
          spilled: false,
        };
      }
      if (preOutcome.decision === 'modify' && preOutcome.updatedInput !== undefined) {
        effectiveInput = preOutcome.updatedInput;
      }
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err);
      const result = formatToolResult(call.id, call.name, {
        content: `pre_tool_use hook failed: ${errorText}`,
        isError: true,
      });
      const message = createToolMessage(result);
      return {
        call,
        result,
        message,
        durationMs: Date.now() - startedAt,
        spilled: false,
      };
    }
  }

  const effectiveCall: ToolCall =
    effectiveInput === call.input ? call : { ...call, input: effectiveInput };

  const validation = validateToolInput(tool.name, effectiveCall.input, tool.inputSchema);
  if (!validation.valid) {
    const result = formatToolResult(call.id, call.name, {
      content: validation.message ?? 'Invalid tool arguments.',
      isError: true,
    });
    const message = createToolMessage(result);
    return {
      call: effectiveCall,
      result,
      message,
      durationMs: Date.now() - startedAt,
      spilled: false,
    };
  }

  const effectiveToolTimeoutMs =
    typeof options.toolTimeoutMs === 'number' && Number.isFinite(options.toolTimeoutMs)
      ? Math.max(10, Math.floor(options.toolTimeoutMs))
      : getDefaultToolTimeoutMs();
  const toolAbortController = new AbortController();
  let onParentAbort: (() => void) | undefined;
  if (dispatchContext.signal) {
    if (dispatchContext.signal.aborted) {
      toolAbortController.abort(dispatchContext.signal.reason);
    } else {
      onParentAbort = () => {
        toolAbortController.abort(dispatchContext.signal?.reason);
      };
      dispatchContext.signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  let toolTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectToolTimeout: ((err: Error) => void) | undefined;
  const toolTimeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectToolTimeout = reject;
  });
  toolTimeoutPromise.catch(() => undefined);

  const resetToolTimer = (): void => {
    if (toolTimeoutTimer) {
      clearTimeout(toolTimeoutTimer);
    }
    const label =
      effectiveToolTimeoutMs >= 1000
        ? `${Math.round(effectiveToolTimeoutMs / 1000)}s`
        : `${effectiveToolTimeoutMs}ms`;
    toolTimeoutTimer = setTimeout(() => {
      const timeoutErr = new Error(
        `Tool "${call.name}" timed out after ${label} with no progress.`,
      );
      toolAbortController.abort(timeoutErr);
      rejectToolTimeout?.(timeoutErr);
    }, effectiveToolTimeoutMs);
  };
  resetToolTimer();

  const toolContext: ToolContext = {
    sessionId: dispatchContext.sessionId,
    toolUseId: call.id,
    env: dispatchContext.env,
    stateEnv: dispatchContext.stateEnv,
    readFileState: dispatchContext.readFileState,
    activeModelTarget: dispatchContext.activeModelTarget,
    providerRegistry: dispatchContext.providerRegistry,
    now: dispatchContext.now,
    signal: toolAbortController.signal,
    metadata: dispatchContext.metadata,
    onProgress: (msg, fraction) => {
      resetToolTimer();
      dispatchContext.onProgress?.(call.id, msg, fraction);
    },
    emitEvent: dispatchContext.emitEvent,
  };

  try {
    let rawExecution = await Promise.race([
      tool.execute(effectiveCall.input, toolContext),
      toolTimeoutPromise,
    ]);

    if (options.hookRunner) {
      const preliminaryResult: ToolResult = {
        toolUseId: call.id,
        name: call.name,
        content: rawExecution.content,
        isError: rawExecution.isError === true,
        images: rawExecution.images,
        documents: rawExecution.documents,
        metadata: rawExecution.metadata,
      };
      const postOutcome = await options.hookRunner.runPostToolUse({
        sessionId: dispatchContext.sessionId,
        signal: dispatchContext.signal,
        metadata: dispatchContext.metadata,
        payload: {
          toolCall: effectiveCall,
          toolResult: preliminaryResult,
          durationMs: Date.now() - startedAt,
        },
      });
      if (postOutcome.additionalContext) {
        hookAdditionalContext.push(...postOutcome.additionalContext);
      }
      rawExecution = {
        ...rawExecution,
        content: postOutcome.updatedContent ?? rawExecution.content,
        isError: postOutcome.updatedIsError ?? rawExecution.isError,
        metadata: postOutcome.updatedMetadata ?? rawExecution.metadata,
      };
    }

    const spillResult = await spillOversizedOutput(
      call.id,
      rawExecution.content,
      dispatchContext.stateEnv ?? dispatchContext.env,
      options.spill,
    );

    const metadataBase =
      hookAdditionalContext.length > 0
        ? { ...rawExecution.metadata, hookContext: hookAdditionalContext }
        : rawExecution.metadata;

    const metadata = spillResult.spilled
      ? {
          ...metadataBase,
          spilled: true,
          spilledPath: spillResult.spilledPath,
          originalLength: spillResult.originalLength,
          originalLineCount: spillResult.originalLineCount,
        }
      : metadataBase;

    const result = formatToolResult(call.id, call.name, {
      content: spillResult.content,
      isError: rawExecution.isError,
      images: rawExecution.images,
      documents: rawExecution.documents,
      metadata,
    });
    const message = createToolMessage(result, { metadata });

    return {
      call: effectiveCall,
      result,
      message,
      durationMs: Date.now() - startedAt,
      spilled: spillResult.spilled,
      spilledPath: spillResult.spilledPath,
    };
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    const result = formatToolResult(call.id, call.name, {
      content: errorText,
      isError: true,
    });
    const message = createToolMessage(result);
    return {
      call: effectiveCall,
      result,
      message,
      durationMs: Date.now() - startedAt,
      spilled: false,
    };
  } finally {
    if (toolTimeoutTimer) {
      clearTimeout(toolTimeoutTimer);
    }
    if (onParentAbort && dispatchContext.signal) {
      dispatchContext.signal.removeEventListener('abort', onParentAbort);
    }
  }
}

export type RunToolsEvent =
  | {
      readonly type: 'batch_start';
      readonly batch: ToolBatch;
      readonly batchIndex: number;
    }
  | {
      readonly type: 'tool_complete';
      readonly batchIndex: number;
      readonly callIndex: number;
      readonly record: ToolDispatchRecord;
    }
  | {
      readonly type: 'batch_complete';
      readonly batch: ToolBatch;
      readonly batchIndex: number;
      readonly records: readonly ToolDispatchRecord[];
    };

async function* runToolsConcurrently(
  calls: readonly { readonly call: ToolCall; readonly callIndex: number }[],
  batchIndex: number,
  registry: ToolRegistry,
  context: ToolDispatchContext,
  options: ToolDispatchOptions,
): AsyncGenerator<{ readonly callIndex: number; readonly record: ToolDispatchRecord }, void> {
  const concurrencyCap = options.concurrencyCap ?? getMaxToolUseConcurrency();
  const generators = calls.map(({ call, callIndex }) =>
    (async function* () {
      const record = await executeSingleCall(call, registry, context, options);
      options.onToolComplete?.(record);
      yield { callIndex, record };
    })(),
  );
  yield* all(generators, concurrencyCap);
  void batchIndex;
}

async function* runToolsSerially(
  calls: readonly { readonly call: ToolCall; readonly callIndex: number }[],
  registry: ToolRegistry,
  context: ToolDispatchContext,
  options: ToolDispatchOptions,
): AsyncGenerator<{ readonly callIndex: number; readonly record: ToolDispatchRecord }, void> {
  for (const { call, callIndex } of calls) {
    const record = await executeSingleCall(call, registry, context, options);
    options.onToolComplete?.(record);
    yield { callIndex, record };
  }
}

/**
 * Blueprint-aligned generator orchestrator (`src/services/tools/toolOrchestration.ts`).
 * Executes concurrency-safe batches concurrently up to `getMaxToolUseConcurrency()`
 * using `all()` (`Promise.race`) and isolates mutating calls into serial barriers,
 * yielding every completed tool record immediately without waiting for slow siblings.
 */
export async function* runTools(
  calls: readonly ToolCall[],
  registry: ToolRegistry,
  context: ToolDispatchContext,
  options: ToolDispatchOptions = {},
): AsyncGenerator<RunToolsEvent, void> {
  if (calls.length === 0) {
    return;
  }

  const indexByRef = new Map<ToolCall, number>();
  calls.forEach((c, idx) => indexByRef.set(c, idx));

  const batches = partitionToolCalls(calls, registry);
  let fallbackIdx = 0;

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    if (!batch) continue;

    options.onBatchStart?.(batch, i);
    yield { type: 'batch_start', batch, batchIndex: i };

    const indexedCalls = batch.calls.map((call) => ({
      call,
      callIndex: indexByRef.get(call) ?? fallbackIdx++,
    }));

    const batchRecords: ToolDispatchRecord[] = [];
    const runner =
      batch.isConcurrencySafe && indexedCalls.length > 1
        ? runToolsConcurrently(indexedCalls, i, registry, context, options)
        : runToolsSerially(indexedCalls, registry, context, options);

    for await (const { callIndex, record } of runner) {
      batchRecords.push(record);
      yield { type: 'tool_complete', batchIndex: i, callIndex, record };
    }

    options.onBatchComplete?.(batch, i, batchRecords);
    yield { type: 'batch_complete', batch, batchIndex: i, records: batchRecords };
  }
}

export async function dispatchToolCalls(
  calls: readonly ToolCall[],
  registry: ToolRegistry,
  context: ToolDispatchContext,
  options: ToolDispatchOptions = {},
): Promise<ToolDispatchRecord[]> {
  if (calls.length === 0) {
    return [];
  }

  const ordered = new Array<ToolDispatchRecord>(calls.length);
  for await (const ev of runTools(calls, registry, context, options)) {
    if (ev.type === 'tool_complete') {
      ordered[ev.callIndex] = ev.record;
    }
  }
  return ordered;
}
