import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loopEventToAgentSse } from '../../src/api/service/openaiMapper.js';
import { filterToolsForAgent } from '../../src/coordinator/toolFilter.js';
import { BackgroundTaskManager } from '../../src/gateway/backgroundTasks.js';
import {
  formatToolProgressLabel,
  createWhatsappProgressDraftController,
} from '../../src/gateway/channels/whatsapp/status.js';
import {
  AgentEngine,
  InMemoryExecutionEnvironment,
  ProviderRegistry,
  createDefaultToolRegistry,
  createGetTimeTool,
  getTimeTool,
  validateToolInput,
  type CatalogCapableProvider,
  type StreamChunk,
  type ToolContext,
} from '../../src/index.js';

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'test-gettime-session',
    toolUseId: 'call_gettime_1',
    env: new InMemoryExecutionEnvironment({ cwd: '/work' }),
    ...overrides,
  };
}

describe('getTime primitive tool (Phase 0.25)', () => {
  it('registers getTime in default tool registry and marks it read-only + concurrency-safe', () => {
    const registry = createDefaultToolRegistry();
    assert.equal(registry.has('getTime'), true);
    const registered = registry.get('getTime')!;
    assert.equal(registered.isReadOnly, true);
    assert.equal(registered.isConcurrencySafe?.({ location: 'UTC', description: 'Check UTC' }), true);
    const desc =
      typeof registered.description === 'function'
        ? registered.description()
        : registered.description;
    assert.match(desc, /Wrong: getTime\(\{\}\)/);
    assert.match(desc, /Kampala, Uganda/);
  });

  it('resolves valid city via geocoding and caches subsequent calls', async () => {
    let fetchCalls = 0;
    const fakeFetch = (async (url: string | URL | Request) => {
      fetchCalls += 1;
      const u = String(url);
      if (u.includes('name=Kampala')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                name: 'Kampala',
                admin1: 'Central Region',
                country: 'Uganda',
                country_code: 'UG',
                timezone: 'Africa/Kampala',
                population: 1500000,
                feature_code: 'PPLC',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.includes('name=Tokyo')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                name: 'Tokyo',
                admin1: 'Tokyo',
                country: 'Japan',
                country_code: 'JP',
                timezone: 'Asia/Tokyo',
                population: 9700000,
                feature_code: 'PPLC',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as typeof fetch;

    let currentMs = Date.parse('2026-12-26T10:15:00Z');
    const tool = createGetTimeTool({
      fetchImpl: fakeFetch,
      now: () => currentMs,
    });

    const kampala1 = await tool.execute(
      { location: 'Kampala, Uganda', description: 'Checking your local time' },
      makeContext(),
    );
    assert.equal(kampala1.isError, undefined);
    assert.equal(kampala1.data?.ianaTimezone, 'Africa/Kampala');
    assert.equal(kampala1.data?.utcOffset, 'UTC+03:00');
    assert.equal(kampala1.data?.iso8601WithOffset, '2026-12-26T13:15:00+03:00');
    assert.equal(kampala1.data?.isoDate, '2026-12-26');
    assert.equal(fetchCalls, 1);

    // Advance 30 seconds — should hit cache with 0 additional fetch calls
    currentMs += 30_000;
    const kampala2 = await tool.execute(
      { location: 'Kampala, Uganda', description: 'Checking again' },
      makeContext(),
    );
    assert.equal(kampala2.data?.iso8601WithOffset, '2026-12-26T13:15:30+03:00');
    assert.equal(fetchCalls, 1);

    const tokyo = await tool.execute(
      { location: 'Tokyo, Japan', description: 'Checking the time in Tokyo' },
      makeContext(),
    );
    assert.equal(tokyo.isError, undefined);
    assert.equal(tokyo.data?.ianaTimezone, 'Asia/Tokyo');
    assert.equal(tokyo.data?.utcOffset, 'UTC+09:00');
    assert.equal(tokyo.data?.iso8601WithOffset, '2026-12-26T19:15:30+09:00');
    assert.equal(fetchCalls, 2);
  });

  it('resolves explicit IANA timezone names and UTC/GMT with zero network calls', async () => {
    let fetchCalls = 0;
    const tool = createGetTimeTool({
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('Should not call network for IANA timezone');
      }) as typeof fetch,
      now: () => Date.parse('2026-06-15T12:00:00Z'),
    });

    const london = await tool.execute(
      { location: 'Europe/London', description: 'Checking the time in London' },
      makeContext(),
    );
    assert.equal(london.isError, undefined);
    assert.equal(london.data?.ianaTimezone, 'Europe/London');
    assert.equal(london.data?.source, 'iana');
    assert.equal(london.data?.utcOffset, 'UTC+01:00'); // BST in June
    assert.equal(london.data?.iso8601WithOffset, '2026-06-15T13:00:00+01:00');

    const utc = await tool.execute(
      { location: 'UTC', description: 'Checking UTC time' },
      makeContext(),
    );
    assert.equal(utc.isError, undefined);
    assert.equal(utc.data?.ianaTimezone, 'UTC');
    assert.equal(utc.data?.utcOffset, 'UTC+00:00');
    assert.equal(fetchCalls, 0);
  });

  it('computes accurate daylight-saving offsets across winter and summer', async () => {
    let instant = Date.parse('2026-01-15T17:00:00Z');
    const tool = createGetTimeTool({ now: () => instant });

    const winter = await tool.execute(
      { location: 'America/New_York', description: 'Checking NY winter time' },
      makeContext(),
    );
    assert.equal(winter.data?.utcOffset, 'UTC-05:00');
    assert.equal(winter.data?.iso8601WithOffset, '2026-01-15T12:00:00-05:00');

    instant = Date.parse('2026-07-15T17:00:00Z');
    const summer = await tool.execute(
      { location: 'America/New_York', description: 'Checking NY summer time' },
      makeContext(),
    );
    assert.equal(summer.data?.utcOffset, 'UTC-04:00');
    assert.equal(summer.data?.iso8601WithOffset, '2026-07-15T13:00:00-04:00');
  });

  it('returns candidates for ambiguous places and multi-timezone countries without guessing', async () => {
    const tool = createGetTimeTool({
      now: () => Date.parse('2026-12-26T15:00:00Z'),
      geocode: async (q) => {
        if (q.toLowerCase() === 'springfield') {
          return [
            {
              name: 'Springfield',
              admin1: 'Missouri',
              country: 'United States',
              countryCode: 'US',
              timezone: 'America/Chicago',
              population: 170000,
            },
            {
              name: 'Springfield',
              admin1: 'Massachusetts',
              country: 'United States',
              countryCode: 'US',
              timezone: 'America/New_York',
              population: 155000,
            },
            {
              name: 'Springfield',
              admin1: 'Oregon',
              country: 'United States',
              countryCode: 'US',
              timezone: 'America/Los_Angeles',
              population: 62000,
            },
          ];
        }
        return [];
      },
    });

    const springfield = await tool.execute(
      { location: 'Springfield', description: 'Checking the time in Springfield' },
      makeContext(),
    );
    assert.equal(springfield.isError, undefined);
    assert.equal(springfield.data?.ambiguous, true);
    assert.ok((springfield.data?.candidates?.length ?? 0) >= 3);
    assert.match(springfield.content, /Ask the user/i);

    const usa = await tool.execute(
      { location: 'United States', description: 'Checking the time in the US' },
      makeContext(),
    );
    assert.equal(usa.isError, undefined);
    assert.equal(usa.data?.ambiguous, true);
    assert.equal(usa.data?.source, 'multi-timezone-country');
    assert.ok(usa.data?.candidates?.some((c) => c.ianaTimezone === 'America/New_York'));
    assert.ok(usa.data?.candidates?.some((c) => c.ianaTimezone === 'America/Los_Angeles'));
  });

  it('returns an explicit error on unknown place and never falls back to UTC', async () => {
    const tool = createGetTimeTool({
      geocode: async () => [],
    });

    const res = await tool.execute(
      { location: 'AtlantisNowhereVille', description: 'Checking unknown place' },
      makeContext(),
    );
    assert.equal(res.isError, true);
    assert.match(res.content, /Could not find a timezone/i);
    assert.equal(res.data, undefined);
  });

  it('returns a clear timeout error and never falls back to UTC', async () => {
    const tool = createGetTimeTool({
      timeoutMs: 25,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('Aborted'));
          });
        })) as typeof fetch,
    });

    const res = await tool.execute(
      { location: 'Nairobi, Kenya', description: 'Checking the time in Nairobi' },
      makeContext(),
    );
    assert.equal(res.isError, true);
    assert.match(res.content, /timed out/i);
    assert.match(res.content, /Do not guess or fall back to UTC/i);
  });

  it('enforces strict arguments (rejects missing, empty, >80 char description, extra keys, and vague places)', async () => {
    const schema = getTimeTool.inputSchema;

    assert.equal(validateToolInput('getTime', {}, schema).valid, false);
    assert.equal(validateToolInput('getTime', { location: 'Kampala' }, schema).valid, false);
    assert.equal(
      validateToolInput('getTime', { description: 'Checking time' }, schema).valid,
      false,
    );
    assert.equal(
      validateToolInput(
        'getTime',
        {
          location: 'Kampala, Uganda',
          description: 'a'.repeat(81),
        },
        schema,
      ).valid,
      false,
    );
    assert.equal(
      validateToolInput(
        'getTime',
        {
          location: 'Kampala, Uganda',
          description: 'Checking time',
          format: '12h',
        },
        schema,
      ).valid,
      false,
    );
    assert.equal(
      validateToolInput(
        'getTime',
        {
          location: 'Kampala, Uganda',
          description: 'Checking your local time',
        },
        schema,
      ).valid,
      true,
    );

    const vagueRes = await getTimeTool.execute(
      { location: 'here', description: 'time' },
      makeContext(),
    );
    assert.equal(vagueRes.isError, true);
    assert.match(vagueRes.content, /Invalid location/i);
  });

  it('handles date rollover across midnight between UTC and Africa/Kampala (+03:00)', async () => {
    const rolloverTool = createGetTimeTool({
      now: () => Date.parse('2026-12-26T22:30:00Z'),
    });

    const kla = await rolloverTool.execute(
      { location: 'Africa/Kampala', description: 'Checking Kampala midnight rollover' },
      makeContext(),
    );
    const utc = await rolloverTool.execute(
      { location: 'UTC', description: 'Checking UTC date' },
      makeContext(),
    );

    assert.equal(utc.data?.isoDate, '2026-12-26');
    assert.equal(kla.data?.isoDate, '2026-12-27');
    assert.equal(kla.data?.weekday, 'Sunday');
    assert.equal(kla.data?.iso8601WithOffset, '2026-12-27T01:30:00+03:00');
  });

  it('emits and renders description progress labels on WhatsApp and Web SSE', async () => {
    // 1. Execution triggers onProgress with exact description
    const progressMessages: string[] = [];
    const instantTool = createGetTimeTool({
      now: () => Date.parse('2026-12-26T10:00:00Z'),
    });
    await instantTool.execute(
      { location: 'Africa/Kampala', description: 'Checking the time in Kampala' },
      makeContext({
        onProgress: (msg) => {
          progressMessages.push(msg);
        },
      }),
    );
    assert.deepEqual(progressMessages, ['Checking the time in Kampala']);

    // 2. Web SSE mapper emits agent.tool_progress
    const mapped = loopEventToAgentSse({
      type: 'tool_progress',
      turnCount: 1,
      toolCallId: 'call_1',
      message: 'Checking the time in Tokyo',
    });
    assert.equal(mapped?.event, 'agent.tool_progress');
    assert.deepEqual(mapped?.data, {
      turnCount: 1,
      toolCallId: 'call_1',
      message: 'Checking the time in Tokyo',
    });

    // 3. WhatsApp progress label formatter & draft controller display exact description
    assert.equal(
      formatToolProgressLabel('getTime', {
        location: 'Tokyo, Japan',
        description: 'Checking the time in Tokyo',
      }),
      'Checking the time in Tokyo',
    );

    const sentTexts: string[] = [];
    const draft = createWhatsappProgressDraftController({
      enabled: true,
      chatId: '256700000001@s.whatsapp.net',
      delayMs: 5,
      minEditIntervalMs: 5,
      thinkingIntervalMs: 5_000,
      sendMessage: async (_jid, content) => {
        if ('text' in content && typeof content.text === 'string') {
          sentTexts.push(content.text);
        }
        return { key: { id: 'draft_1', remoteJid: '256700000001@s.whatsapp.net', fromMe: true } } as never;
      },
    });
    draft.start();
    draft.update(
      formatToolProgressLabel('getTime', {
        location: 'Tokyo, Japan',
        description: 'Checking the time in Tokyo',
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    await draft.finalizeWithText('It is 7:00 PM in Tokyo.');
    draft.dispose();

    assert.ok(
      sentTexts.some((t) => t.includes('Checking the time in Tokyo')),
      `Expected WhatsApp draft texts to include description label, got: ${JSON.stringify(sentTexts)}`,
    );
  });

  it('exposes getTime to subagents and background agents / background workers', async () => {
    const parentRegistry = createDefaultToolRegistry();

    const interactiveFiltered = filterToolsForAgent(parentRegistry, {
      sourceTier: 'built-in',
      executionMode: 'interactive',
      tools: ['*'],
    });
    assert.ok(interactiveFiltered.allowed.includes('getTime'));

    const bgFiltered = filterToolsForAgent(parentRegistry, {
      sourceTier: 'built-in',
      executionMode: 'background',
      tools: ['*'],
    });
    assert.ok(bgFiltered.allowed.includes('getTime'));

    // Also verify a live BackgroundTaskManager worker executes getTime successfully
    let modelTurn = 0;
    const provider: CatalogCapableProvider = {
      id: 'anthropic',
      displayName: 'Fake Anthropic',
      async listModels() {
        return [
          {
            id: 'mock-model',
            provider: 'anthropic',
            displayName: 'Mock',
            capabilities: { toolCall: true, vision: false, reasoning: false },
          },
        ];
      },
      async *stream(): AsyncGenerator<StreamChunk> {
        modelTurn += 1;
        if (modelTurn === 1) {
          yield {
            type: 'tool_call_end',
            toolCallId: 'bg_time_call',
            toolName: 'getTime',
            input: {
              location: 'Africa/Kampala',
              description: 'Checking Kampala time from background worker',
            },
          };
          yield {
            type: 'message_complete',
            content: [
              {
                type: 'tool_use',
                id: 'bg_time_call',
                name: 'getTime',
                input: {
                  location: 'Africa/Kampala',
                  description: 'Checking Kampala time from background worker',
                },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        } else {
          yield { type: 'text_delta', delta: 'Background worker checked Africa/Kampala time.' };
          yield {
            type: 'message_complete',
            content: [{ type: 'text', text: 'Background worker checked Africa/Kampala time.' }],
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
      },
    };
    const providerRegistry = new ProviderRegistry();
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env: new InMemoryExecutionEnvironment({ cwd: '/work' }),
      stateEnv: new InMemoryExecutionEnvironment({ cwd: '/state' }),
    });

    const settledSummaries: string[] = [];
    const manager = new BackgroundTaskManager({
      engine,
      resolveModelTarget: async () => 'anthropic/mock-model',
      onInternalEvent: async (ev) => {
        if (ev.kind === 'settled') {
          settledSummaries.push(ev.summary);
        }
        return { status: 'direct' };
      },
    });

    const launch = await manager.launch({
      origin: {
        sessionId: 'sess_bg_gettime',
        channelId: 'web',
        chatId: 'web-chat',
        canonicalChatId: 'web-chat',
        isGroup: false,
        senderId: 'owner',
        agentName: 'Skye',
      },
      description: 'Check time in background',
      prompt: 'Call getTime for Africa/Kampala and report.',
    });
    assert.equal(launch.status, 'accepted');

    for (let i = 0; i < 60; i++) {
      if (manager.getTask(launch.taskId!)?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const record = manager.getTask(launch.taskId!);
    assert.equal(record?.status, 'completed');
    assert.equal(settledSummaries.length, 1);
    assert.match(settledSummaries[0]!, /Background worker checked Africa\/Kampala time/);
  });
});
