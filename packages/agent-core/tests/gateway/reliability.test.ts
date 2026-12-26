import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentEngine,
  AgentGateway,
  GatewayLogger,
  InMemoryExecutionEnvironment,
  ModelCatalog,
  PairingStore,
  ProviderRegistry,
  createDefaultToolRegistry,
  redactIdentifier,
  selectFallbackModel,
  selectPreferredModel,
  type CatalogCapableProvider,
  type GatewayLogEntry,
  type LLMStreamParams,
  type OutboundMessage,
  type StreamChunk,
} from '../../src/index.js';

function createSetup(streamFn: (params: LLMStreamParams) => AsyncIterable<StreamChunk>) {
  const env = new InMemoryExecutionEnvironment({ cwd: '/virtual-ws' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/virtual-state' });
  const provider: CatalogCapableProvider = {
    id: 'openai',
    displayName: 'Fake OpenAI',
    async listModels() {
      return [
        {
          provider: 'openai',
          id: 'fake-model',
          displayName: 'Fake Model',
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
    defaultModelTarget: 'openai/fake-model',
    enableAutoDream: false,
  });
  return { engine, env, stateEnv };
}

test('reliability: hung provider ignoring AbortSignal times out via Promise.race and unblocks subsequent messages', async () => {
  let callCount = 0;
  const { engine } = createSetup(async function* (): AsyncGenerator<StreamChunk> {
    callCount++;
    if (callCount === 1) {
      // Completely ignores AbortSignal — without Promise.race this hangs the lane forever!
      await new Promise(() => {});
    }
    yield { type: 'text_delta', delta: 'Second message worked!' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 4 },
      content: [{ type: 'text', text: 'Second message worked!' }],
    };
  });

  const logs: GatewayLogEntry[] = [];
  const logger = new GatewayLogger({ sink: (e) => logs.push(e) });
  const onErrors: unknown[] = [];
  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');

  const gateway = new AgentGateway({
    engine,
    pairing,
    logger,
    turnTimeoutMs: 120,
    onTurnError: (err) => onErrors.push(err),
  });

  const replies1: OutboundMessage[] = [];
  const replies2: OutboundMessage[] = [];

  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256787400229@s.whatsapp.net',
    senderId: '256787400229',
    text: 'SECRET_BODY_SHOULD_NEVER_BE_LOGGED',
    reply: async (m) => {
      replies1.push(m);
    },
  });

  assert.equal(replies1.length, 1);
  assert.match(replies1[0]!.text, /timed out/i);
  assert.equal(onErrors.length, 1);

  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256787400229@s.whatsapp.net',
    senderId: '256787400229',
    text: 'Are you still alive?',
    reply: async (m) => {
      replies2.push(m);
    },
  });

  assert.equal(replies2.length, 1);
  assert.equal(replies2[0]!.text, 'Second message worked!');

  // Verify privacy & correlation IDs in structured logs
  const serialized = JSON.stringify(logs);
  assert.ok(!serialized.includes('SECRET_BODY_SHOULD_NEVER_BE_LOGGED'));
  assert.ok(!serialized.includes('256787400229'));
  assert.ok(logs.some((e) => e.event === 'received'));
  assert.ok(logs.some((e) => e.event === 'access_decision'));
  assert.ok(logs.some((e) => e.event === 'turn_start'));
  assert.ok(logs.some((e) => e.event === 'turn_timeout'));
  assert.ok(logs.some((e) => e.event === 'first_token'));
  assert.ok(logs.some((e) => e.event === 'reply_send'));
  assert.equal(redactIdentifier('256787400229@s.whatsapp.net'), '256***229@s.whatsapp.net');

  const health = gateway.getHealthSnapshot();
  assert.equal(health.timedOutTurns, 1);
  assert.equal(health.totalTurns, 2);
});

test('reliability: drained steered user message is requeued and answered if active turn fails', async () => {
  let streamCall = 0;
  let releaseFirstTool: (() => void) | undefined;
  const firstToolStarted = new Promise<void>((resolve) => {
    releaseFirstTool = resolve;
  });

  const { engine } = createSetup(async function* (params): AsyncGenerator<StreamChunk> {
    streamCall++;
    const allText = params.messages
      .map((m) =>
        typeof m.content === 'string'
          ? m.content
          : m.content.map((b) => (b.type === 'text' ? b.text : '')).join(' '),
      )
      .join('\n');

    if (streamCall === 1) {
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 5, outputTokens: 4 },
        content: [{ type: 'tool_use', id: 'tu_wait', name: 'wait_tool', input: {} }],
      };
      return;
    }

    if (streamCall === 2) {
      // Fail AFTER steeringGate.drain() already consumed the steered message into this turn!
      assert.ok(allText.includes('steered-follow-up'));
      throw new Error('boom mid-turn');
    }

    // Requeued steered message MUST arrive on the recovery turn!
    yield { type: 'text_delta', delta: `Recovered: ${allText.includes('steered-follow-up') ? 'got-steer' : 'missing'}` };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 4 },
      content: [
        {
          type: 'text',
          text: `Recovered: ${allText.includes('steered-follow-up') ? 'got-steer' : 'missing'}`,
        },
      ],
    };
  });

  let unblockTool!: () => void;
  engine.toolRegistry.register({
    name: 'wait_tool',
    description: 'waits until released',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      releaseFirstTool?.();
      await new Promise<void>((resolve) => {
        unblockTool = resolve;
      });
      return { content: 'done' };
    },
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({ engine, pairing });
  const replies: OutboundMessage[] = [];

  const firstPromise = gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'steer-chat',
    senderId: 'u1',
    messageId: 'm1',
    text: 'first turn',
    reply: async (m) => {
      replies.push(m);
    },
  });

  await firstToolStarted;
  // Steer while tool is running -> admitted into SteeringGate!
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'steer-chat',
    senderId: 'u1',
    messageId: 'm2',
    text: 'steered-follow-up',
    reply: async (m) => {
      replies.push(m);
    },
  });
  unblockTool();
  await firstPromise;
  // Wait for requeued turn on lane scheduler
  await new Promise((r) => setTimeout(r, 80));

  assert.ok(replies.some((r) => /ran into an error|something went wrong/i.test(r.text)));
  assert.ok(replies.some((r) => r.text === 'Recovered: got-steer'));
});

test('reliability: reply delivery retries with backoff on transient send failure', async () => {
  const { engine } = createSetup(async function* (): AsyncGenerator<StreamChunk> {
    yield { type: 'text_delta', delta: 'Hello after retry' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 4, outputTokens: 4 },
      content: [{ type: 'text', text: 'Hello after retry' }],
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({
    engine,
    pairing,
    deliveryRetries: 3,
    deliveryRetryBaseMs: 5,
  });

  let attempts = 0;
  const replies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'retry-chat',
    senderId: 'u1',
    text: 'hi',
    reply: async (m) => {
      attempts++;
      if (attempts < 3) {
        throw new Error('transient network blip');
      }
      replies.push(m);
    },
  });

  assert.equal(attempts, 3);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.text, 'Hello after retry');
});

test('reliability: resumed gateway turn error never re-sends stale previous reply', async () => {
  let call = 0;
  const { engine } = createSetup(async function* (): AsyncGenerator<StreamChunk> {
    call++;
    if (call === 1) {
      yield { type: 'text_delta', delta: 'Stale reply from an hour ago' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 4, outputTokens: 6 },
        content: [{ type: 'text', text: 'Stale reply from an hour ago' }],
      };
      return;
    }
    yield {
      type: 'error',
      error: {
        provider: 'openai',
        code: 'server_error',
        message: 'Upstream 503 high demand',
        statusCode: 503,
        retryable: false,
      },
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');
  const gateway = new AgentGateway({ engine, pairing });

  const replies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256700000001@s.whatsapp.net',
    senderId: '256700000001',
    text: 'first message',
    reply: async (m) => {
      replies.push(m);
    },
  });
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256700000001@s.whatsapp.net',
    senderId: '256700000001',
    text: 'Hi',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(replies.length, 2);
  assert.equal(replies[0]!.text, 'Stale reply from an hour ago');
  assert.ok(!replies[1]!.text.includes('Stale reply from an hour ago'));
  assert.match(replies[1]!.text, /ran into an error.*503 high demand/i);
});

test('reliability: gateway fails over to backup catalog model when primary hits 503 high demand', async () => {
  const env = new InMemoryExecutionEnvironment({ cwd: '/failover-ws' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/failover-state' });
  const calledModels: string[] = [];

  const geminiProvider: CatalogCapableProvider = {
    id: 'gemini',
    displayName: 'Mock Gemini',
    async listModels() {
      return [
        {
          provider: 'gemini',
          id: 'gemini-3.5-flash',
          displayName: 'Gemini 3.5 Flash',
          contextWindow: 1_000_000,
          maxOutputTokens: 8_192,
          capabilities: { toolCall: true, vision: true, reasoning: true },
        },
        {
          provider: 'gemini',
          id: 'gemini-flash-lite-latest',
          displayName: 'Gemini Flash Lite',
          contextWindow: 1_000_000,
          maxOutputTokens: 8_192,
          capabilities: { toolCall: true, vision: true, reasoning: false },
        },
      ];
    },
    async *stream(params): AsyncGenerator<StreamChunk> {
      calledModels.push(`${params.config.provider}/${params.config.model}`);
      if (params.config.model === 'gemini-3.5-flash') {
        yield {
          type: 'error',
          error: {
            provider: 'gemini',
            code: 'server_error',
            message: 'This model is currently experiencing high demand.',
            statusCode: 503,
            retryable: true,
          },
        };
        return;
      }
      yield { type: 'text_delta', delta: 'Recovered seamlessly on backup model!' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 8, outputTokens: 6 },
        content: [{ type: 'text', text: 'Recovered seamlessly on backup model!' }],
      };
    },
  };

  const catalog = new ModelCatalog();
  const providerRegistry = new ProviderRegistry({ catalog }).register(geminiProvider);
  const models = await catalog.listAllModels();
  const preferred = selectPreferredModel(models);
  assert.equal(preferred?.id, 'gemini-3.5-flash');
  const fallback = selectFallbackModel(models, 'gemini/gemini-3.5-flash');
  assert.equal(fallback?.id, 'gemini-flash-lite-latest');

  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: createDefaultToolRegistry(),
    env,
    stateEnv,
    defaultModelTarget: 'gemini/gemini-3.5-flash',
    enableAutoDream: false,
  });

  const pairing = new PairingStore(stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');
  const logs: GatewayLogEntry[] = [];
  const gateway = new AgentGateway({
    engine,
    pairing,
    logger: new GatewayLogger({ sink: (e) => logs.push(e) }),
  });

  const replies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256700000002@s.whatsapp.net',
    senderId: '256700000002',
    text: 'Hi Skye',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.text, 'Recovered seamlessly on backup model!');
  assert.ok(calledModels.includes('gemini/gemini-3.5-flash'));
  assert.ok(calledModels.includes('gemini/gemini-flash-lite-latest'));
  assert.ok(
    logs.some((e) => e.event === 'turn_complete' && e.data?.succeeded === true),
  );
});

test('selectPreferredModel avoids deprecated gemini-2.5 models and selectFallbackModel chooses healthy backup', () => {
  const models = [
    {
      provider: 'gemini' as const,
      id: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      capabilities: { reasoning: true, toolCall: true, vision: true },
    },
    {
      provider: 'gemini' as const,
      id: 'gemini-3.5-flash',
      displayName: 'Gemini 3.5 Flash',
      capabilities: { reasoning: true, toolCall: true, vision: true },
    },
    {
      provider: 'gemini' as const,
      id: 'gemini-flash-lite-latest',
      displayName: 'Gemini Flash Lite Latest',
      capabilities: { reasoning: false, toolCall: true, vision: true },
    },
  ];
  assert.equal(selectPreferredModel(models)?.id, 'gemini-3.5-flash');
  assert.equal(selectFallbackModel(models, 'gemini/gemini-3.5-flash')?.id, 'gemini-flash-lite-latest');
  assert.equal(selectFallbackModel(models, 'gemini/gemini-flash-latest')?.id, 'gemini-flash-lite-latest');

  const withNvidia = [
    ...models,
    {
      provider: 'nvidia' as const,
      id: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      displayName: 'Nemotron 3.5 Super VL 120B',
      capabilities: { reasoning: true, toolCall: true, vision: true },
    },
  ];
  assert.equal(
    selectFallbackModel(withNvidia, 'gemini/gemini-3-flash-preview')?.id,
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
  );
  assert.equal(
    selectFallbackModel(withNvidia, 'gemini/gemini-3.5-flash')?.id,
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
  );
});

