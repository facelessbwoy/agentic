/**
 * Batch-partitioning tool dispatcher.
 *
 * Groups consecutive concurrency-safe read-only tool calls into parallel
 * batches (`Promise.all`), while isolating any mutating or non-safe tool call
 * into its own single-item serial barrier batch so writes and shell commands
 * never race. All validation failures and runtime exceptions are converted
 * into canonical `role: "tool"` messages with `isError: true`.
 */

import type { HookRunner } from '../extensions/hooks/runner.js';
import type { ProviderRegistry } from '../providers/index.js';
import type { Message, ToolCall, ToolResult } from '../types/messages.js';
import type {
  ExecutionEnvironment,
  ReadFileStateMap,
  ToolContext,
} from '../types/tools.js';
import { createToolMessage, formatToolResult } from './formatter.js';
import { spillOversizedOutput, type OutputSpillOptions } from './outputSpill.js';
import type { AnyAgentTool, ToolRegistry } from './registry.js';
import { validateToolInput } from './validator.js';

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
  readonly onBatchStart?: (batch: ToolBatch, batchIndex: number) => void;
  readonly onBatchComplete?: (
    batch: ToolBatch,
    batchIndex: number,
    records: readonly ToolDispatchRecord[],
  ) => void;
  readonly onToolComplete?: (record: ToolDispatchRecord) => void;
}

function isCallConcurrencySafe(tool: AnyAgentTool | undefined, call: ToolCall): boolean {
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

async function executeSingleCall(
  call: ToolCall,
  registry: ToolRegistry,
  dispatchContext: ToolDispatchContext,
  options: ToolDispatchOptions,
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

  const toolContext: ToolContext = {
    sessionId: dispatchContext.sessionId,
    toolUseId: call.id,
    env: dispatchContext.env,
    stateEnv: dispatchContext.stateEnv,
    readFileState: dispatchContext.readFileState,
    activeModelTarget: dispatchContext.activeModelTarget,
    providerRegistry: dispatchContext.providerRegistry,
    now: dispatchContext.now,
    signal: dispatchContext.signal,
    metadata: dispatchContext.metadata,
    onProgress: dispatchContext.onProgress
      ? (msg, fraction) => dispatchContext.onProgress?.(call.id, msg, fraction)
      : undefined,
    emitEvent: dispatchContext.emitEvent,
  };

  try {
    let rawExecution = await tool.execute(effectiveCall.input, toolContext);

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

  const batches = partitionToolCalls(calls, registry);
  const allRecords: ToolDispatchRecord[] = [];

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    if (!batch) continue;

    options.onBatchStart?.(batch, i);

    let batchRecords: ToolDispatchRecord[];
    if (batch.isConcurrencySafe && batch.calls.length > 1) {
      batchRecords = await Promise.all(
        batch.calls.map(async (call) => {
          const record = await executeSingleCall(call, registry, context, options);
          options.onToolComplete?.(record);
          return record;
        }),
      );
    } else {
      batchRecords = [];
      for (const call of batch.calls) {
        const record = await executeSingleCall(call, registry, context, options);
        options.onToolComplete?.(record);
        batchRecords.push(record);
      }
    }

    options.onBatchComplete?.(batch, i, batchRecords);
    allRecords.push(...batchRecords);
  }

  return allRecords;
}
