/**
 * Streaming Tool Executor mirroring the blueprint's
 * `src/services/tools/StreamingToolExecutor.ts`.
 *
 * Enables starting tool execution as soon as complete `tool_call_end` blocks
 * stream from the model (while remaining blocks/text are still streaming),
 * respecting concurrency safety vs serial write barriers, bounding active
 * execution to `getMaxToolUseConcurrency()`, racing completion via
 * `Promise.race` so fast tools yield results immediately without waiting for
 * slower siblings, and cancelling sibling parallel calls via
 * `siblingAbortController` if a `bash` call fails.
 */

import type { Message, ToolCall } from '../types/messages.js';
import { createToolMessage, formatToolResult } from './formatter.js';
import {
  executeSingleCall,
  getMaxToolUseConcurrency,
  isCallConcurrencySafe,
  type ToolDispatchContext,
  type ToolDispatchOptions,
  type ToolDispatchRecord,
} from './orchestrator.js';
import type { ToolRegistry } from './registry.js';

export type StreamingToolStatus = 'queued' | 'executing' | 'completed' | 'yielded';

export type StreamingExecutorItem =
  | { readonly kind: 'nested_event'; readonly event: unknown }
  | { readonly kind: 'tool_result'; readonly record: ToolDispatchRecord };

interface TrackedTool {
  readonly id: string;
  readonly call: ToolCall;
  readonly isConcurrencySafe: boolean;
  readonly isBash: boolean;
  status: StreamingToolStatus;
  promise?: Promise<void>;
  record?: ToolDispatchRecord;
}

function describeToolCallForError(call: ToolCall): string {
  if (call.name === 'bash' && typeof call.input.command === 'string') {
    const cmd = call.input.command.trim().replace(/\s+/g, ' ');
    return `bash(${cmd.length > 60 ? `${cmd.slice(0, 57)}...` : cmd})`;
  }
  return `${call.name}(${call.id})`;
}

export class StreamingToolExecutor {
  private readonly tools: TrackedTool[] = [];
  private readonly seenIds = new Set<string>();
  private readonly siblingAbortController = new AbortController();
  private readonly pendingNestedEvents: unknown[] = [];
  private readonly maxConcurrency: number;

  private hasErrored = false;
  private erroredToolDescription?: string;
  private discarded = false;
  private disposed = false;
  private notifyResolve: (() => void) | null = null;
  private readonly parentAbortListener?: () => void;

  public constructor(
    private readonly registry: ToolRegistry,
    private readonly context: ToolDispatchContext,
    private readonly options: ToolDispatchOptions = {},
  ) {
    this.maxConcurrency = Math.max(
      1,
      options.concurrencyCap ?? getMaxToolUseConcurrency(),
    );

    if (this.context.signal) {
      if (this.context.signal.aborted) {
        this.siblingAbortController.abort(this.context.signal.reason ?? 'parent_aborted');
      } else {
        this.parentAbortListener = () => {
          this.siblingAbortController.abort(
            this.context.signal?.reason ?? 'parent_aborted',
          );
          this.notify();
        };
        this.context.signal.addEventListener('abort', this.parentAbortListener, {
          once: true,
        });
      }
    }
  }

  private notify(): void {
    const resolve = this.notifyResolve;
    this.notifyResolve = null;
    resolve?.();
  }

  /**
   * Queue a complete tool call for immediate execution if concurrency rules
   * permit. Duplicate calls (by `call.id`) are ignored so mid-stream
   * `tool_call_end` + final `message_complete` reconcile cleanly.
   */
  public addTool(call: ToolCall): void {
    if (this.discarded || this.seenIds.has(call.id)) {
      return;
    }
    this.seenIds.add(call.id);

    const toolDef = this.registry.get(call.name);
    const isConcurrencySafe = isCallConcurrencySafe(toolDef, call);

    this.tools.push({
      id: call.id,
      call,
      isConcurrencySafe,
      isBash: call.name === 'bash',
      status: 'queued',
    });

    this.processQueue();
  }

  private canExecuteTool(isConcurrencySafe: boolean): boolean {
    const executing = this.tools.filter((t) => t.status === 'executing');
    if (executing.length === 0) {
      return true;
    }
    if (!isConcurrencySafe) {
      return false;
    }
    if (!executing.every((t) => t.isConcurrencySafe)) {
      return false;
    }
    return executing.length < this.maxConcurrency;
  }

  private processQueue(): void {
    if (this.discarded) {
      return;
    }

    for (const tool of this.tools) {
      if (tool.status !== 'queued') {
        continue;
      }
      if (this.canExecuteTool(tool.isConcurrencySafe)) {
        void this.executeTool(tool);
      } else if (!tool.isConcurrencySafe) {
        // Serial barrier: must wait until prior tools finish, AND block
        // subsequent queued tools from executing out of order.
        break;
      }
    }
  }

  private createSiblingCancelledRecord(call: ToolCall): ToolDispatchRecord {
    const reason = `Cancelled: parallel tool call ${this.erroredToolDescription ?? 'bash'} errored`;
    const result = formatToolResult(call.id, call.name, {
      content: reason,
      isError: true,
      metadata: { cancelledBySiblingError: true },
    });
    const message = createToolMessage(result, { metadata: result.metadata });
    return {
      call,
      result,
      message,
      durationMs: 0,
      spilled: false,
    };
  }

  private async executeTool(tool: TrackedTool): Promise<void> {
    // CRITICAL: mark executing synchronously before any await so queue barrier
    // and concurrency-cap checks see this tool immediately.
    tool.status = 'executing';

    const runPromise = (async () => {
      if (this.discarded) {
        return;
      }

      if (this.hasErrored && !this.context.signal?.aborted) {
        tool.record = this.createSiblingCancelledRecord(tool.call);
        tool.status = 'completed';
        this.options.onToolComplete?.(tool.record);
        this.notify();
        return;
      }

      const childContext: ToolDispatchContext = {
        ...this.context,
        signal: this.siblingAbortController.signal,
        onProgress: (toolCallId: string, message: string, fraction?: number) => {
          if (this.discarded) return;
          this.pendingNestedEvents.push({
            type: 'tool_progress',
            toolCallId,
            message,
            fraction,
          });
          this.context.onProgress?.(toolCallId, message, fraction);
          this.notify();
        },
        emitEvent: (rawEvent: unknown) => {
          if (this.discarded) return;
          this.pendingNestedEvents.push(rawEvent);
          this.context.emitEvent?.(rawEvent);
          this.notify();
        },
      };

      let record = await executeSingleCall(
        tool.call,
        this.registry,
        childContext,
        this.options,
      );

      if (this.discarded) {
        return;
      }

      // If this sibling was aborted mid-flight because another parallel bash call
      // failed, surface the deterministic sibling cancellation reason.
      if (
        this.hasErrored &&
        !this.context.signal?.aborted &&
        this.siblingAbortController.signal.reason === 'sibling_error' &&
        record.result.isError
      ) {
        record = {
          ...this.createSiblingCancelledRecord(tool.call),
          durationMs: record.durationMs,
        };
      }

      if (tool.isBash && record.result.isError && !this.hasErrored) {
        this.hasErrored = true;
        this.erroredToolDescription = describeToolCallForError(tool.call);
        this.siblingAbortController.abort('sibling_error');
      }

      tool.record = record;
      tool.status = 'completed';
      this.options.onToolComplete?.(record);
      this.notify();
    })().finally(() => {
      if (!this.discarded) {
        this.processQueue();
      }
    });

    tool.promise = runPromise;
    await runPromise;
  }

  /**
   * Drain any pending nested events (e.g. subagent updates) and completed tool
   * results without blocking. Concurrency-safe completed tools yield as soon
   * as they finish even if an earlier concurrency-safe sibling is still running;
   * only a currently executing non-concurrency-safe barrier stops later yields.
   */
  public getCompletedResults(): StreamingExecutorItem[] {
    if (this.discarded) {
      return [];
    }

    const items: StreamingExecutorItem[] = [];
    while (this.pendingNestedEvents.length > 0) {
      items.push({ kind: 'nested_event', event: this.pendingNestedEvents.shift()! });
    }

    for (const tool of this.tools) {
      if (tool.status === 'yielded') {
        continue;
      }
      if (tool.status === 'completed' && tool.record) {
        tool.status = 'yielded';
        items.push({ kind: 'tool_result', record: tool.record });
        continue;
      }
      if (tool.status === 'executing' && !tool.isConcurrencySafe) {
        break;
      }
    }

    return items;
  }

  private hasUnfinishedItems(): boolean {
    return (
      this.pendingNestedEvents.length > 0 ||
      this.tools.some((t) => t.status !== 'yielded')
    );
  }

  /**
   * After model streaming ends (or fallback check completes), yield all
   * remaining tool results and live nested events via `Promise.race` immediately
   * as each finishes.
   */
  public async *getRemainingResults(): AsyncGenerator<StreamingExecutorItem, void> {
    try {
      while (!this.discarded && this.hasUnfinishedItems()) {
        this.processQueue();

        const completed = this.getCompletedResults();
        for (const item of completed) {
          yield item;
        }

        if (this.discarded || !this.hasUnfinishedItems()) {
          break;
        }

        // Items may have arrived while `yield item` suspended above; drain
        // them immediately instead of blocking on Promise.race.
        if (
          this.pendingNestedEvents.length > 0 ||
          this.tools.some((t) => t.status === 'completed')
        ) {
          continue;
        }

        const executingPromises = this.tools
          .filter((t) => t.status === 'executing' && t.promise)
          .map((t) => t.promise!);

        if (executingPromises.length === 0) {
          this.processQueue();
          if (
            this.pendingNestedEvents.length > 0 ||
            this.tools.some((t) => t.status === 'completed')
          ) {
            continue;
          }
          await new Promise<void>((resolve) => {
            this.notifyResolve = resolve;
          });
          continue;
        }

        const notifyPromise = new Promise<void>((resolve) => {
          this.notifyResolve = resolve;
        });

        await Promise.race([...executingPromises, notifyPromise]);
      }
    } finally {
      this.dispose();
    }
  }

  /**
   * Return canonical `role: 'tool'` messages in the exact `addTool` insertion
   * order matching the assistant message's `tool_use` blocks.
   */
  public getOrderedMessages(): Message[] {
    const out: Message[] = [];
    for (const tool of this.tools) {
      if (tool.record) {
        out.push(tool.record.message);
      }
    }
    return out;
  }

  public getQueuedCount(): number {
    return this.tools.length;
  }

  /**
   * Abort in-flight speculative executions when the streaming turn fails or
   * switches to a fallback model.
   */
  public discard(): void {
    if (this.discarded) {
      return;
    }
    this.discarded = true;
    this.siblingAbortController.abort('streaming_fallback');
    this.dispose();
    this.notify();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.parentAbortListener && this.context.signal) {
      this.context.signal.removeEventListener('abort', this.parentAbortListener);
    }
  }
}
