import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_TOOL_USE_CONCURRENCY,
  InMemoryExecutionEnvironment,
  ProviderRegistry,
  StreamingToolExecutor,
  ToolRegistry,
  all,
  createDefaultToolRegistry,
  createInitialLoopState,
  createTextMessage,
  dispatchToolCalls,
  getMaxToolUseConcurrency,
  queryLoop,
  runTools,
  type AgentTool,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type LoopEvent,
  type StreamChunk,
} from '../../src/index.js';
import { AnthropicStreamAccumulator } from '../../src/providers/anthropic/translation.js';
import { GeminiStreamAccumulator } from '../../src/providers/gemini/translation.js';
import { OpenAIStreamAccumulator } from '../../src/providers/openai-compat/helpers.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('1. all() caps concurrency and yields results immediately as faster generators complete', async () => {
  let active = 0;
  let peakActive = 0;

  const makeGen = (id: string, ms: number) =>
    (async function* () {
      active++;
      peakActive = Math.max(peakActive, active);
      await delay(ms);
      active--;
      yield id;
    })();

  const yielded: string[] = [];
  for await (const value of all(
    [
      makeGen('slow-1', 90),
      makeGen('fast-2', 5),
      makeGen('fast-3', 10),
      makeGen('mid-4', 35),
      makeGen('fast-5', 2),
    ],
    2,
  )) {
    yielded.push(value);
  }

  assert.equal(peakActive, 2);
  assert.equal(yielded.length, 5);
  // With cap=2, slow-1 and fast-2 start first; fast-2 finishes at 5ms allowing fast-3
  // and mid-4 and fast-5 to all finish well before slow-1 (90ms).
  assert.equal(yielded[0], 'fast-2');
  assert.equal(yielded[yielded.length - 1], 'slow-1');
});

test('2. runTools() & dispatchToolCalls() respect DEFAULT_MAX_TOOL_USE_CONCURRENCY=10 and stream fast reads before slow siblings', async () => {
  assert.equal(DEFAULT_MAX_TOOL_USE_CONCURRENCY, 10);
  assert.equal(getMaxToolUseConcurrency() >= 1, true);

  let active = 0;
  let peakActive = 0;
  const completedOrder: string[] = [];

  const probeTool: AgentTool<{ id: string; ms: number }> = {
    name: 'probe_read',
    description: 'Concurrent probe tool',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ms: { type: 'number' } },
      required: ['id', 'ms'],
    },
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input) {
      active++;
      peakActive = Math.max(peakActive, active);
      await delay(input.ms);
      active--;
      return { content: `ok:${input.id}` };
    },
  };

  const registry = new ToolRegistry([probeTool]);
  const env = new InMemoryExecutionEnvironment();

  const streamedOrder: string[] = [];
  for await (const ev of runTools(
    [
      { id: 'c1', name: 'probe_read', input: { id: 'slow', ms: 70 } },
      { id: 'c2', name: 'probe_read', input: { id: 'fast', ms: 5 } },
      { id: 'c3', name: 'probe_read', input: { id: 'mid', ms: 25 } },
    ],
    registry,
    { sessionId: 'run-tools-test', env },
    { concurrencyCap: 2 },
  )) {
    if (ev.type === 'tool_complete') {
      streamedOrder.push(ev.record.call.id);
    }
  }

  // With cap=2: slow(70) & fast(5) start; fast completes first -> mid(25) completes second -> slow completes last.
  assert.deepEqual(streamedOrder, ['c2', 'c3', 'c1']);
  assert.equal(peakActive, 2);

  // dispatchToolCalls preserves original input ordering while still firing onToolComplete ASAP.
  const orderedRecords = await dispatchToolCalls(
    [
      { id: 'd1', name: 'probe_read', input: { id: 'first-slow', ms: 50 } },
      { id: 'd2', name: 'probe_read', input: { id: 'second-fast', ms: 5 } },
    ],
    registry,
    { sessionId: 'dispatch-order', env },
    {
      onToolComplete(rec) {
        completedOrder.push(rec.call.id);
      },
    },
  );

  assert.deepEqual(completedOrder, ['d2', 'd1']);
  assert.deepEqual(
    orderedRecords.map((r) => r.call.id),
    ['d1', 'd2'],
  );
});

test('3. StreamingToolExecutor yields fast parallel reads ahead of slow siblings, enforces serial barriers, and cancels siblings on bash error', async () => {
  const timeline: string[] = [];
  const abortedTools: string[] = [];

  const timedRead: AgentTool<{ label: string; ms: number; fail?: boolean }> = {
    name: 'timed_read',
    description: 'Timed read probe',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        ms: { type: 'number' },
        fail: { type: 'boolean' },
      },
      required: ['label', 'ms'],
    },
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input, ctx) {
      timeline.push(`start:${input.label}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, input.ms);
        ctx.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            abortedTools.push(input.label);
            resolve();
          },
          { once: true },
        );
      });
      if (ctx.signal?.aborted) {
        timeline.push(`aborted:${input.label}`);
        return { content: 'Aborted', isError: true };
      }
      timeline.push(`end:${input.label}`);
      return { content: `done:${input.label}`, isError: input.fail === true };
    },
  };

  const bashLike: AgentTool<{ command: string; ms: number; fail?: boolean }> = {
    name: 'bash',
    description: 'Simulated bash command',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        ms: { type: 'number' },
        fail: { type: 'boolean' },
      },
      required: ['command', 'ms'],
    },
    isReadOnly: false,
    async execute(input, ctx) {
      timeline.push(`start:bash:${input.command}`);
      await delay(input.ms);
      if (ctx.signal?.aborted) {
        abortedTools.push(`bash:${input.command}`);
        return { content: 'Aborted', isError: true };
      }
      timeline.push(`end:bash:${input.command}`);
      return {
        content: input.fail ? 'Exit code: 1\nfailed' : 'ok',
        isError: input.fail === true,
      };
    },
  };

  const env = new InMemoryExecutionEnvironment();
  const registry = new ToolRegistry([timedRead, bashLike]);

  // A: Slow read + fast read + error read -> non-bash read error must NOT abort siblings, fast read yields first.
  const execA = new StreamingToolExecutor(registry, { sessionId: 'exec-a', env });
  execA.addTool({ id: 'slow', name: 'timed_read', input: { label: 'slow', ms: 60 } });
  execA.addTool({ id: 'err_read', name: 'timed_read', input: { label: 'err_read', ms: 5, fail: true } });
  execA.addTool({ id: 'fast', name: 'timed_read', input: { label: 'fast', ms: 10 } });

  const yieldedA: string[] = [];
  for await (const item of execA.getRemainingResults()) {
    if (item.kind === 'tool_result') {
      yieldedA.push(item.record.call.id);
    }
  }
  assert.deepEqual(yieldedA, ['err_read', 'fast', 'slow']);
  assert.deepEqual(abortedTools, []);
  // Canonical tool message order matches insertion order [slow, err_read, fast].
  assert.deepEqual(
    execA.getOrderedMessages().map((m) => m.content[0]?.type === 'tool_result' ? m.content[0].toolUseId : ''),
    ['slow', 'err_read', 'fast'],
  );

  // B: Serial bash error cancels subsequent queued bash calls via siblingAbortController without aborting parent signal.
  const parentController = new AbortController();
  const execB = new StreamingToolExecutor(
    registry,
    { sessionId: 'exec-b', env, signal: parentController.signal },
  );
  execB.addTool({ id: 'b1', name: 'bash', input: { command: 'npm test', ms: 5, fail: true } });
  execB.addTool({ id: 'b2', name: 'bash', input: { command: 'echo next', ms: 50, fail: false } });

  const resultsB: Array<{ id: string; content: string; isError: boolean }> = [];
  for await (const item of execB.getRemainingResults()) {
    if (item.kind === 'tool_result') {
      resultsB.push({
        id: item.record.call.id,
        content: item.record.result.content,
        isError: item.record.result.isError,
      });
    }
  }

  assert.equal(parentController.signal.aborted, false);
  assert.equal(resultsB.length, 2);
  assert.equal(resultsB[0]?.id, 'b1');
  assert.equal(resultsB[0]?.isError, true);
  assert.equal(resultsB[1]?.id, 'b2');
  assert.equal(resultsB[1]?.isError, true);
  assert.ok(resultsB[1]?.content.includes('Cancelled: parallel tool call bash(npm test) errored'));
});

test('4. Provider stream accumulators emit tool_call_end mid-stream before finalize()', () => {
  // Anthropic: content_block_stop emits tool_call_end
  const anthropic = new AnthropicStreamAccumulator();
  anthropic.ingest('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 'ant_1', name: 'read' },
  });
  anthropic.ingest('content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' },
  });
  const antStop = anthropic.ingest('content_block_stop', {
    type: 'content_block_stop',
    index: 0,
  });
  assert.deepEqual(antStop, [
    {
      type: 'tool_call_end',
      toolCallId: 'ant_1',
      toolName: 'read',
      input: { path: 'a.ts' },
      index: 0,
    },
  ]);

  // Gemini: functionCall emits tool_call_start, tool_call_delta, tool_call_end immediately
  const gemini = new GeminiStreamAccumulator();
  const gemChunks = gemini.ingest({
    candidates: [
      {
        content: {
          parts: [{ functionCall: { name: 'glob', args: { pattern: '*.ts' } } }],
        },
      },
    ],
  });
  assert.deepEqual(
    gemChunks.map((c) => c.type),
    ['tool_call_start', 'tool_call_delta', 'tool_call_end'],
  );
  const gemEnd = gemChunks[2];
  assert.equal(gemEnd?.type, 'tool_call_end');
  if (gemEnd?.type === 'tool_call_end') {
    assert.equal(gemEnd.toolName, 'glob');
    assert.deepEqual(gemEnd.input, { pattern: '*.ts' });
  }

  // OpenAI: emits tool_call_end once balanced JSON object finishes
  const openai = new OpenAIStreamAccumulator();
  const oai1 = openai.ingest({
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 0, id: 'call_oai_1', function: { name: 'read', arguments: '{"path":' } },
          ],
        },
      },
    ],
  });
  assert.equal(oai1.some((c) => c.type === 'tool_call_end'), false);

  const oai2 = openai.ingest({
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, function: { arguments: '"b.ts"}' } }],
        },
      },
    ],
  });
  const oaiEnd = oai2.find((c) => c.type === 'tool_call_end');
  assert.ok(oaiEnd && oaiEnd.type === 'tool_call_end');
  assert.equal(oaiEnd.toolCallId, 'call_oai_1');
  assert.deepEqual(oaiEnd.input, { path: 'b.ts' });
});

test('5. queryLoop executes tool_call_end mid-stream before message_complete and discards speculative work on provider error', async () => {
  const lifecycle: string[] = [];
  let discardAborted = false;

  const probeTool: AgentTool<{ label: string; ms: number }> = {
    name: 'mid_probe',
    description: 'Tracks exact start/end relative to model stream',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' }, ms: { type: 'number' } },
      required: ['label', 'ms'],
    },
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input, ctx) {
      lifecycle.push(`tool_start:${input.label}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, input.ms);
        ctx.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            discardAborted = true;
            lifecycle.push(`tool_aborted:${input.label}`);
            resolve();
          },
          { once: true },
        );
      });
      lifecycle.push(`tool_end:${input.label}`);
      return { content: `result:${input.label}` };
    },
  };

  const registry = new ToolRegistry([...createDefaultToolRegistry().list(), probeTool]);
  const env = new InMemoryExecutionEnvironment();

  let turnIdx = 0;
  const primaryProvider: CatalogCapableProvider = {
    id: 'openai',
    displayName: 'Streaming Probe Provider',
    async listModels() {
      return [
        {
          id: 'stream-model',
          provider: 'openai',
          displayName: 'Stream Model',
          contextWindow: 64_000,
          maxOutputTokens: 4_096,
          capabilities: { reasoning: false, toolCall: true },
        },
      ];
    },
    async *stream(_params: LLMStreamParams): AsyncIterable<StreamChunk> {
      const myTurn = turnIdx++;
      if (myTurn === 0) {
        lifecycle.push('stream_call_1_end');
        yield {
          type: 'tool_call_start',
          toolCallId: 'fast_mid',
          toolName: 'mid_probe',
          index: 0,
        };
        yield {
          type: 'tool_call_end',
          toolCallId: 'fast_mid',
          toolName: 'mid_probe',
          input: { label: 'fast_mid', ms: 5 },
          index: 0,
        };

        // Simulate model continuing to stream a second slow tool call for 40ms
        await delay(40);
        lifecycle.push('stream_call_2_end');
        yield {
          type: 'tool_call_start',
          toolCallId: 'slow_mid',
          toolName: 'mid_probe',
          index: 1,
        };
        yield {
          type: 'tool_call_end',
          toolCallId: 'slow_mid',
          toolName: 'mid_probe',
          input: { label: 'slow_mid', ms: 30 },
          index: 1,
        };

        lifecycle.push('stream_message_complete');
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          content: [
            { type: 'tool_use', id: 'fast_mid', name: 'mid_probe', input: { label: 'fast_mid', ms: 5 } },
            { type: 'tool_use', id: 'slow_mid', name: 'mid_probe', input: { label: 'slow_mid', ms: 30 } },
          ],
        };
        return;
      }

      if (myTurn === 1) {
        // Trigger mid-stream tool call then fail with non-retryable error -> switches to fallback & discards!
        yield {
          type: 'tool_call_end',
          toolCallId: 'speculative_abort',
          toolName: 'mid_probe',
          input: { label: 'speculative_abort', ms: 200 },
          index: 0,
        };
        await delay(10);
        yield {
          type: 'error',
          error: {
            provider: 'openai',
            code: 'server_error',
            message: 'stream interrupted',
            retryable: false,
          },
        };
        return;
      }

      yield { type: 'text_delta', delta: 'Recovered cleanly.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        content: [{ type: 'text', text: 'Recovered cleanly.' }],
      };
    },
  };

  const fallbackProvider: CatalogCapableProvider = {
    id: 'gemini',
    displayName: 'Fallback Provider',
    async listModels() {
      return [
        {
          id: 'fallback-model',
          provider: 'gemini',
          displayName: 'Fallback Model',
          contextWindow: 64_000,
          maxOutputTokens: 4_096,
          capabilities: { reasoning: false, toolCall: true },
        },
      ];
    },
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'text_delta', delta: 'Recovered via fallback.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        content: [{ type: 'text', text: 'Recovered via fallback.' }],
      };
    },
  };

  const providerRegistry = new ProviderRegistry()
    .register(primaryProvider)
    .register(fallbackProvider);

  const events: LoopEvent[] = [];
  const gen = queryLoop({
    initialState: {
      ...createInitialLoopState('sess-mid-stream'),
      messages: [createTextMessage('user', 'Run probes')],
    },
    modelTarget: 'openai/stream-model',
    fallbackModelTarget: 'gemini/fallback-model',
    maxTransientRetries: 0,
    providerRegistry,
    toolRegistry: registry,
    env,
  });

  let finalResult;
  while (true) {
    const step = await gen.next();
    if (step.done) {
      finalResult = step.value;
      break;
    }
    if (step.value.type === 'tool_result') {
      lifecycle.push(`yielded_result:${step.value.call.id}`);
    } else if (step.value.type === 'model_chunk' && step.value.chunk.type === 'message_complete') {
      lifecycle.push(`yielded_msg_complete:${step.value.turnCount}`);
    }
    events.push(step.value);
  }

  assert.equal(finalResult.reason, 'completed');
  assert.equal(finalResult.finalText, 'Recovered via fallback.');

  // Verify fast_mid BOTH started and finished BEFORE message_complete!
  const fastStartIdx = lifecycle.indexOf('tool_start:fast_mid');
  const fastEndIdx = lifecycle.indexOf('tool_end:fast_mid');
  const msgCompleteIdx = lifecycle.indexOf('stream_message_complete');
  assert.ok(fastStartIdx !== -1 && fastStartIdx < msgCompleteIdx);
  assert.ok(fastEndIdx !== -1 && fastEndIdx < msgCompleteIdx);

  // Verify speculative_abort was cancelled via StreamingToolExecutor.discard() on provider error.
  assert.equal(discardAborted, true);
  assert.ok(events.some((e) => e.type === 'recovery' && e.kind === 'model_fallback'));
});
