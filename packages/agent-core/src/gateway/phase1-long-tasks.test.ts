import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentEngine,
  AgentGateway,
  InMemoryExecutionEnvironment,
  ModelCatalog,
  PairingStore,
  ProviderRegistry,
  createBackgroundTaskTools,
  createDefaultGateway,
  createDefaultToolRegistry,
  createInitialLoopState,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type OutboundMessage,
  type StreamChunk,
} from '../index.js';

function flattenMessages(params: LLMStreamParams): string {
  return params.messages
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : m.content
            .map((b) => {
              if (b.type === 'text') return b.text;
              if (b.type === 'tool_use') return `[tool_use:${b.name}:${JSON.stringify(b.input)}]`;
              if (b.type === 'tool_result') {
                return typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
              }
              return '';
            })
            .join(' '),
    )
    .join('\n');
}

function lastUserMessage(params: LLMStreamParams): string {
  for (let i = params.messages.length - 1; i >= 0; i--) {
    const m = params.messages[i]!;
    if (m.role !== 'user') continue;
    const raw =
      typeof m.content === 'string'
        ? m.content
        : m.content
            .map((b) => (b.type === 'text' ? b.text : ''))
            .filter(Boolean)
            .join(' ');
    if (raw.trim()) return raw;
  }
  return '';
}

function createFakeSetup(streamFn: (params: LLMStreamParams) => AsyncIterable<StreamChunk>) {
  const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
  const provider: CatalogCapableProvider = {
    id: 'openai',
    displayName: 'Fake OpenAI',
    async listModels() {
      return [
        {
          provider: 'openai',
          id: 'fake-core',
          displayName: 'Fake Core',
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          capabilities: { toolCall: true, vision: false, reasoning: false },
        },
      ];
    },
    stream: streamFn,
  };
  const catalog = new ModelCatalog();
  const providerRegistry = new ProviderRegistry({ catalog });
  providerRegistry.register(provider);
  const engine = new AgentEngine({
    providerRegistry,
    toolRegistry: createDefaultToolRegistry(),
    env,
    stateEnv,
    defaultModelTarget: 'openai/fake-core',
    enableAutoDream: false,
  });
  return { engine, env, stateEnv };
}

test('Phase 1.1: long active multi-step task finishes cleanly past idleTimeoutMs while silent provider stops on idle timeout', async () => {
  let activeCalls = 0;
  const { engine } = createFakeSetup(async function* (params): AsyncGenerator<StreamChunk> {
    const latest = lastUserMessage(params);
    if (latest.includes('hang silently')) {
      // Never yields tokens or chunks
      await new Promise(() => {});
    }

    activeCalls++;
    if (activeCalls === 1) {
      // Emit active chunks every 25ms across 120ms (total > 80ms idle timeout, but never idle > 30ms)
      for (const delta of ['Working', ' steadily', ' step 1']) {
        await new Promise((r) => setTimeout(r, 25));
        yield { type: 'text_delta', delta };
      }
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'tool_use', id: 'tu_active_1', name: 'active_work_tool', input: {} }],
      };
      return;
    }

    await new Promise((r) => setTimeout(r, 25));
    yield { type: 'text_delta', delta: 'Finished long active task cleanly.' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 8 },
      content: [{ type: 'text', text: 'Finished long active task cleanly.' }],
    };
  });

  engine.toolRegistry.register({
    name: 'active_work_tool',
    description: 'Reports progress repeatedly past idleTimeoutMs',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute(_input, ctx) {
      await new Promise((r) => setTimeout(r, 35));
      ctx.onProgress?.('50% done', 0.5);
      await new Promise((r) => setTimeout(r, 35));
      ctx.onProgress?.('100% done', 1);
      return { content: 'active_work_done' };
    },
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');
  const gateway = new AgentGateway({
    engine,
    pairing,
    idleTimeoutMs: 80,
    toolTimeoutMs: 250,
    maxTotalTimeoutMs: 5_000,
    maxTurnsPerTurn: 6,
  });

  const replies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '15550001111@s.whatsapp.net',
    senderId: '15550001111',
    text: 'run active slow task',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.text, 'Finished long active task cleanly.');

  // Now silent provider must hit idleTimeoutMs quickly and leave lane unblocked
  const silentStart = Date.now();
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '15550001111@s.whatsapp.net',
    senderId: '15550001111',
    text: 'hang silently',
    reply: async (m) => {
      replies.push(m);
    },
  });
  const silentElapsedMs = Date.now() - silentStart;

  assert.equal(replies.length, 2);
  assert.ok(silentElapsedMs < 1500, `Expected fast idle timeout (<1500ms), got ${silentElapsedMs}ms`);
  assert.match(replies[1]!.text, /timed out|idle|stopped responding/i);
});

test('Phase 1.2: separate per-tool timeout stops a hung tool cleanly while letting loop recover', async () => {
  let step = 0;
  const { engine } = createFakeSetup(async function* (params): AsyncGenerator<StreamChunk> {
    step++;
    const all = flattenMessages(params);
    if (step === 1) {
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'tool_use', id: 'tu_hung', name: 'hung_tool', input: {} }],
      };
      return;
    }
    const sawToolTimeout = /timed out/i.test(all);
    const reply = sawToolTimeout
      ? 'Recovered after tool timed out cleanly.'
      : 'Did not receive tool timeout.';
    yield { type: 'text_delta', delta: reply };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 8, outputTokens: 8 },
      content: [{ type: 'text', text: reply }],
    };
  });

  engine.toolRegistry.register({
    name: 'hung_tool',
    description: 'Never resolves',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      await new Promise(() => {});
      return { content: 'unreachable' };
    },
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');
  const gateway = new AgentGateway({
    engine,
    pairing,
    idleTimeoutMs: 2_000,
    toolTimeoutMs: 60,
    maxTotalTimeoutMs: 5_000,
  });

  const replies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '15550002222@s.whatsapp.net',
    senderId: '15550002222',
    text: 'run hung tool',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.text, 'Recovered after tool timed out cleanly.');
});

test('Phase 1.3: foreground turn exceeding maxTurnsPerTurn auto-promotes with context, does not redo non-repeatable tools, and completes', async () => {
  let chargeCardCalls = 0;
  let workerSawPriorCharge = false;

  const { engine } = createFakeSetup(async function* (params): AsyncGenerator<StreamChunk> {
    const systemText = `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`;
    const isWorker = systemText.includes('Background Worker');
    const all = flattenMessages(params);
    const latest = lastUserMessage(params);

    if (isWorker) {
      workerSawPriorCharge = all.includes('receipt-9001') && /non-repeatable|already|do not redo/i.test(all);
      if (!all.includes('finalize_ok')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 8 },
          content: [{ type: 'tool_use', id: 'tu_fin', name: 'finalize_report', input: {} }],
        };
        return;
      }
      const doneText = 'All finished without repeating receipt-9001.';
      yield { type: 'text_delta', delta: doneText };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 8 },
        content: [{ type: 'text', text: doneText }],
      };
      return;
    }

    if (latest.includes('Internal background event')) {
      yield { type: 'text_delta', delta: 'Promoted task done: All finished without repeating receipt-9001.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 8 },
        content: [{ type: 'text', text: 'Promoted task done: All finished without repeating receipt-9001.' }],
      };
      return;
    }

    // Foreground steps: turn 1 -> charge_card (non-repeatable), turn 2 -> inspect_step, then exhausted (maxTurnsPerTurn=2)!
    if (!all.includes('receipt-9001')) {
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'tool_use', id: 'tu_charge', name: 'charge_card', input: { amount: 42 } }],
      };
      return;
    }

    if (!all.includes('inspect_ok')) {
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'tool_use', id: 'tu_inspect', name: 'inspect_step', input: {} }],
      };
      return;
    }

    yield {
      type: 'message_complete',
      stopReason: 'tool_use',
      usage: { inputTokens: 8, outputTokens: 8 },
      content: [{ type: 'tool_use', id: 'tu_extra', name: 'finalize_report', input: {} }],
    };
  });

  engine.toolRegistry.register({
    name: 'charge_card',
    description: 'Non-repeatable payment action',
    isReadOnly: false,
    inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
    async execute() {
      chargeCardCalls++;
      return { content: 'receipt-9001' };
    },
  });
  engine.toolRegistry.register({
    name: 'inspect_step',
    description: 'Second foreground step',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      return { content: 'inspect_ok' };
    },
  });
  engine.toolRegistry.register({
    name: 'finalize_report',
    description: 'Third step finished by background worker',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      return { content: 'finalize_ok' };
    },
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({
    engine,
    pairing,
    maxTurnsPerTurn: 2,
    idleTimeoutMs: 2_000,
  });

  const replies: OutboundMessage[] = [];
  gateway.registerAdapter({
    id: 'telegram',
    name: 'Fake Telegram',
    start: async () => undefined,
    stop: async () => undefined,
    getStatus: () => ({
      channelId: 'telegram',
      name: 'Fake Telegram',
      status: 'connected',
      dmPolicy: 'open',
      configured: true,
    }),
    send: async (m) => {
      replies.push(m);
    },
  });

  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'promo-chat',
    senderId: 'u1',
    text: 'Run billing batch and finalize report',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(replies.length >= 1, true);
  assert.doesNotMatch(replies[0]!.text, /timed out|hit my step limit/i);
  assert.match(replies[0]!.text, /background|continuing|working/i);

  await gateway.backgroundTasks.waitForAll();
  await new Promise((r) => setTimeout(r, 80));

  const tasks = gateway.backgroundTasks.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.status, 'completed');
  assert.equal(chargeCardCalls, 1, 'non-repeatable action must run only once');
  assert.equal(workerSawPriorCharge, true, 'promoted worker must receive checkpoint & non-idempotent guard');
  assert.ok(replies.some((r) => /Promoted task done/i.test(r.text)));
});

test('Phase 1.4: foregroundPromoteAfterMs promotes long active work while core chat and "how far?" respond immediately', async () => {
  let releaseWorkerGate!: () => void;
  const workerGate = new Promise<void>((resolve) => {
    releaseWorkerGate = resolve;
  });
  let workerReachedGate!: () => void;
  const gateReached = new Promise<void>((resolve) => {
    workerReachedGate = resolve;
  });

  const { engine } = createFakeSetup(async function* (params): AsyncGenerator<StreamChunk> {
    const systemText = `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`;
    const isWorker = systemText.includes('Background Worker');
    const all = flattenMessages(params);
    const latest = lastUserMessage(params);

    if (isWorker) {
      if (!all.includes('gate_released')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 8, outputTokens: 8 },
          content: [{ type: 'tool_use', id: 'tu_wgate', name: 'worker_gate', input: {} }],
        };
        return;
      }
      yield { type: 'text_delta', delta: 'Time-promoted task complete.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'text', text: 'Time-promoted task complete.' }],
      };
      return;
    }

    if (latest.includes('Internal background event')) {
      yield { type: 'text_delta', delta: 'All done: Time-promoted task complete.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'text', text: 'All done: Time-promoted task complete.' }],
      };
      return;
    }

    if (latest.includes('how far')) {
      const tasks = flattenMessages(params);
      if (!tasks.includes('Active Background Tasks')) {
        yield { type: 'text_delta', delta: 'No active tasks seen.' };
      } else {
        yield { type: 'text_delta', delta: 'Still running in the background — at worker gate.' };
      }
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'text', text: 'Still running in the background — at worker gate.' }],
      };
      return;
    }

    // Slow foreground tool exceeds foregroundPromoteAfterMs=60ms
    if (!all.includes('fg_step_done')) {
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'tool_use', id: 'tu_fg_slow', name: 'fg_slow_step', input: {} }],
      };
      return;
    }

    yield { type: 'text_delta', delta: 'Should have promoted before here.' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 8, outputTokens: 8 },
      content: [{ type: 'text', text: 'Should have promoted before here.' }],
    };
  });

  engine.toolRegistry.register({
    name: 'fg_slow_step',
    description: 'Exceeds soft foreground time budget while active',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute(_input, ctx) {
      await new Promise((r) => setTimeout(r, 90));
      ctx.onProgress?.('done slow step', 1);
      return { content: 'fg_step_done' };
    },
  });

  engine.toolRegistry.register({
    name: 'worker_gate',
    description: 'Holds background worker open',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      workerReachedGate();
      await workerGate;
      return { content: 'gate_released' };
    },
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({
    engine,
    pairing,
    maxTurnsPerTurn: 10,
    foregroundPromoteAfterMs: 60,
    idleTimeoutMs: 2_000,
    toolTimeoutMs: 2_000,
  });

  const replies: OutboundMessage[] = [];
  gateway.registerAdapter({
    id: 'telegram',
    name: 'Fake Telegram',
    start: async () => undefined,
    stop: async () => undefined,
    getStatus: () => ({
      channelId: 'telegram',
      name: 'Fake Telegram',
      status: 'connected',
      dmPolicy: 'open',
      configured: true,
    }),
    send: async (m) => {
      replies.push(m);
    },
  });

  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'time-promo',
    senderId: 'u1',
    text: 'Do slow research job',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.doesNotMatch(replies[0]!.text, /timed out/i);
  await gateReached;

  // Core stays free for "how far?" while worker is running
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'time-promo',
    senderId: 'u1',
    text: 'how far is it?',
    reply: async (m) => {
      replies.push(m);
    },
  });
  assert.match(replies[1]!.text, /Still running in the background/i);

  releaseWorkerGate();
  await gateway.backgroundTasks.waitForAll();
  await new Promise((r) => setTimeout(r, 80));

  assert.ok(replies.some((r) => /Time-promoted task complete/i.test(r.text)));
});

test('Phase 1.5: background task checkpoints partial results on limit, continues via continue_background_task, and restores dangling tasks on startup', async () => {
  let stepCounter = 0;
  let restoredCall = false;

  const { engine } = createFakeSetup(async function* (params): AsyncGenerator<StreamChunk> {
    const systemText = `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`;
    const isWorker = systemText.includes('Background Worker');
    const all = flattenMessages(params);
    const latest = lastUserMessage(params);

    if (params.messages.some((m) => flattenMessages({ ...params, messages: [m] }).includes('dangling-restart-task'))) {
      restoredCall = true;
      const done = 'Resumed dangling task after restart cleanly.';
      yield { type: 'text_delta', delta: done };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 6, outputTokens: 6 },
        content: [{ type: 'text', text: done }],
      };
      return;
    }

    if (isWorker) {
      stepCounter++;
      if (!all.includes('Partial scan collected 12 items')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 8, outputTokens: 8 },
          content: [
            {
              type: 'tool_use',
              id: 'w_ms_1',
              name: 'report_progress',
              input: {
                stage: 'Initial scan',
                done: 'Partial scan collected 12 items',
                doing_now: 'Scanning second half',
                next: 'Compile summary',
                percent: 50,
              },
            },
          ],
        };
        return;
      }

      if (stepCounter <= 2) {
        // Second turn still working with a tool call -> hits maxTurns=2!
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 8, outputTokens: 8 },
          content: [{ type: 'tool_use', id: 'w_work_2', name: 'stage_two_tool', input: {} }],
        };
        return;
      }

      const finalMsg = 'Continued from checkpoint and completed all 24 items.';
      yield { type: 'text_delta', delta: finalMsg };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'text', text: finalMsg }],
      };
      return;
    }

    if (latest.includes('continue that task')) {
      const taskIdMatch = all.match(/task-[a-f0-9]{4}/);
      if (!all.includes('"continued":true') && !all.includes('resumed')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 8, outputTokens: 8 },
          content: [
            {
              type: 'tool_use',
              id: 'c_cont_1',
              name: 'continue_background_task',
              input: { task_id: taskIdMatch?.[0] ?? '', note: 'Finish second half' },
            },
          ],
        };
        return;
      }
      yield { type: 'text_delta', delta: 'Resumed your paused background task.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'text', text: 'Resumed your paused background task.' }],
      };
      return;
    }

    yield { type: 'text_delta', delta: 'Notified user.' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 6, outputTokens: 4 },
      content: [{ type: 'text', text: 'Notified user.' }],
    };
  });

  engine.toolRegistry.register({
    name: 'stage_two_tool',
    description: 'Worker step 2',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      return { content: 'stage_two_ok' };
    },
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({ engine, pairing });
  const replies: OutboundMessage[] = [];
  gateway.registerAdapter({
    id: 'telegram',
    name: 'Fake Telegram',
    start: async () => undefined,
    stop: async () => undefined,
    getStatus: () => ({
      channelId: 'telegram',
      name: 'Fake Telegram',
      status: 'connected',
      dmPolicy: 'open',
      configured: true,
    }),
    send: async (m) => {
      replies.push(m);
    },
  });

  // Verify continue_background_task tool exists in createBackgroundTaskTools
  const tools = createBackgroundTaskTools({
    manager: gateway.backgroundTasks,
    origin: {
      sessionId: 'gw:telegram:cont-chat',
      channelId: 'telegram',
      chatId: 'cont-chat',
      canonicalChatId: 'cont-chat',
      isGroup: false,
      senderId: 'u1',
      agentName: 'Skye',
    },
  });
  assert.ok(tools.some((t) => t.name === 'continue_background_task'));

  const launched = await gateway.backgroundTasks.launch({
    origin: {
      sessionId: 'gw:telegram:cont-chat',
      channelId: 'telegram',
      chatId: 'cont-chat',
      canonicalChatId: 'cont-chat',
      isGroup: false,
      senderId: 'u1',
      agentName: 'Skye',
    },
    description: 'Scan 24 items',
    prompt: 'Scan all 24 items',
    maxTurns: 2,
  });
  assert.equal(launched.status, 'accepted');
  const taskId = launched.taskId!;

  await gateway.backgroundTasks.waitForAll();
  await new Promise((r) => setTimeout(r, 80));

  const paused = gateway.backgroundTasks.getTask(taskId);
  assert.equal(paused?.status, 'paused_limit');
  assert.equal(paused?.canContinue, true);
  assert.match(paused?.summary ?? '', /Partial scan collected 12 items/i);

  // User requests continuation through chat
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'cont-chat',
    senderId: 'u1',
    text: `Please continue that task ${taskId}`,
    reply: async (m) => {
      replies.push(m);
    },
  });

  await gateway.backgroundTasks.waitForAll();
  await new Promise((r) => setTimeout(r, 80));

  const finished = gateway.backgroundTasks.getTask(taskId);
  assert.equal(finished?.status, 'completed');
  assert.match(finished?.summary ?? '', /completed all 24 items/i);

  // Seed a crashed active task with dangling tool_use checkpoint and verify createDefaultGateway().restoreAll() resumes it cleanly
  const { engine: engine2 } = createFakeSetup(async function* (params): AsyncGenerator<StreamChunk> {
    const all = flattenMessages(params);
    // Dangling tool_use MUST have been sanitized with a synthetic tool_result + assistant before user resume prompt
    const lastToolUseIdx = params.messages.findIndex(
      (m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool_use'),
    );
    const hasToolAfter = lastToolUseIdx >= 0 && params.messages[lastToolUseIdx + 1]?.role === 'tool';
    if (all.includes('dangling-restart-task') && hasToolAfter) {
      restoredCall = true;
    }
    yield { type: 'text_delta', delta: 'Recovered cleanly.' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 4, outputTokens: 4 },
      content: [{ type: 'text', text: 'Recovered cleanly.' }],
    };
  });

  await engine2.checkpointStore.save('bg:task-rst1', {
    ...createInitialLoopState('bg:task-rst1'),
    turnCount: 1,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'dangling-restart-task' }], timestamp: 10 },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_crash', name: 'bash', input: { command: 'ls' } }],
        timestamp: 20,
      },
    ],
  });
  await engine2.stateEnv.writeFile(
    'gateway/background-tasks.json',
    JSON.stringify({
      version: 2,
      tasks: [
        {
          taskId: 'task-rst1',
          runId: 'run-rst1',
          bgSessionId: 'bg:task-rst1',
          workingDir: 'tasks/task-rst1',
          origin: {
            sessionId: 'gw:telegram:rst-chat',
            channelId: 'telegram',
            chatId: 'rst-chat',
            canonicalChatId: 'rst-chat',
            isGroup: false,
            senderId: 'u1',
            agentName: 'Skye',
          },
          description: 'Restart recovery task',
          prompt: 'dangling-restart-task',
          brief: { goal: 'Restart recovery task', requirements: 'dangling-restart-task' },
          status: 'running',
          createdAt: Date.now() - 5000,
          startedAt: Date.now() - 4000,
          deadlineAt: Date.now() + 60_000,
          turnsUsed: 1,
          milestones: [],
          mailbox: [],
          progressUpdatesSent: 0,
          canContinue: false,
          resumedCount: 0,
          announceStatus: 'pending',
        },
      ],
    }),
  );

  const bundle2 = createDefaultGateway({ engine: engine2 });
  await bundle2.restoreAll();
  await bundle2.gateway.backgroundTasks.waitForAll();

  assert.equal(restoredCall, true, 'restoreAll() must resume checkpointed active background tasks cleanly');
  assert.equal(bundle2.gateway.backgroundTasks.getTask('task-rst1')?.status, 'completed');
});
