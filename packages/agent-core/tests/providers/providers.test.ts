import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AnthropicProvider,
  GeminiProvider,
  ModelCatalog,
  NvidiaNimProvider,
  OpenAIProvider,
  ProviderRegistry,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  buildAnthropicRequestBody,
  buildGeminiRequestBody,
  createTextMessage,
  enrichModelWithMetadata,
  parseNvidiaModelEntry,
  parseSseStream,
  type Message,
  type ModelsDevCatalogData,
  type StreamChunk,
} from '../../src/index.js';

function createSseResponse(rawChunks: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of rawChunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const SAMPLE_CONVERSATION: Message[] = [
  createTextMessage('user', 'Read a.ts and b.ts'),
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Reading both files.' },
      { type: 'tool_use', id: 'tc1', name: 'read', input: { path: 'a.ts' } },
      { type: 'tool_use', id: 'tc2', name: 'read', input: { path: 'b.ts' } },
    ],
  },
  {
    role: 'tool',
    name: 'read',
    content: [{ type: 'tool_result', toolUseId: 'tc1', name: 'read', content: 'alpha' }],
  },
  {
    role: 'tool',
    name: 'read',
    content: [{ type: 'tool_result', toolUseId: 'tc2', name: 'read', content: 'beta', isError: true }],
  },
];

test('parseSseStream handles fragmented chunks, comments, event names, and multi-line data', async () => {
  const resp = createSseResponse([
    ': keepalive\r\n\r\n',
    'event: message_start\ndata: {"a":',
    '1}\n\ndata: line1\ndata: line2\n\ndata: [DONE]\n\n',
  ]);
  const events: { event?: string; data: string }[] = [];
  for await (const evt of parseSseStream(resp.body!)) {
    events.push({ event: evt.event, data: evt.data });
  }
  assert.deepEqual(events, [
    { event: 'message_start', data: '{"a":1}' },
    { event: undefined, data: 'line1\nline2' },
    { event: undefined, data: '[DONE]' },
  ]);
});

test('ProviderRegistry routes anthropic, openai, nvidia, and gemini uniformly without vendor branching', async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (method === 'POST') requests.push({ url, body });

    if (url.includes('anthropic.com/v1/messages')) {
      return createSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-x","usage":{"input_tokens":10}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"from-anthropic"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      ]);
    }

    if (url.includes('generativelanguage.googleapis.com')) {
      return createSseResponse([
        'data: {"modelVersion":"gemini-x","candidates":[{"content":{"parts":[{"text":"from-gemini"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4,"totalTokenCount":12}}\n\n',
      ]);
    }

    if (url.includes('integrate.api.nvidia.com')) {
      return createSseResponse([
        'data: {"model":"nim-x","choices":[{"delta":{"reasoning_content":"step1 ","content":"from-nvidia"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":6,"total_tokens":15}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }

    return createSseResponse([
      'data: {"model":"oai-x","choices":[{"delta":{"content":"from-openai"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}\n\n',
      'data: [DONE]\n\n',
    ]);
  };

  const registry = new ProviderRegistry()
    .register(new AnthropicProvider({ apiKey: 'ak', fetchImpl: mockFetch }))
    .register(new OpenAIProvider({ apiKey: 'ok', fetchImpl: mockFetch }))
    .register(new NvidiaNimProvider({ apiKey: 'nk', fetchImpl: mockFetch }))
    .register(new GeminiProvider({ apiKey: 'gk', fetchImpl: mockFetch }));

  const targets = [
    ['anthropic/claude-x', 'from-anthropic'],
    ['openai/oai-x', 'from-openai'],
    ['nvidia/nim-x', 'from-nvidia'],
    ['gemini/gemini-x', 'from-gemini'],
  ] as const;

  for (const [target, expectedText] of targets) {
    const chunks = await collect(
      registry.stream(target, {
        messages: [createTextMessage('user', 'hi')],
        config: {},
      }),
    );
    const final = chunks.find((c) => c.type === 'message_complete');
    assert.ok(final && final.type === 'message_complete');
    const textBlock = final.content.find((b) => b.type === 'text');
    assert.ok(textBlock && textBlock.type === 'text');
    assert.equal(textBlock.text, expectedText);
  }

  assert.equal(requests.length, 4);
});

test('OpenAI and NVIDIA inherit shared base plumbing and gate reasoning parameters on capabilities', async () => {
  const capturedBodies: { url: string; body: Record<string, unknown> }[] = [];
  let failOnce = true;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    capturedBodies.push({ url, body });

    // Exercise retry on transient 429 on first OpenAI request.
    if (url.includes('api.openai.com') && failOnce) {
      failOnce = false;
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'retry-after': '0' },
      });
    }

    return createSseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"pondering...","tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };

  const openai = new OpenAIProvider({ apiKey: 'k', fetchImpl: mockFetch, baseRetryDelayMs: 1 });
  const nvidia = new NvidiaNimProvider({ apiKey: 'k', fetchImpl: mockFetch, baseRetryDelayMs: 1 });

  // OpenAI WITH reasoning enabled -> sets reasoning_effort & max_completion_tokens
  const oaiChunks = await collect(
    openai.stream({
      messages: SAMPLE_CONVERSATION,
      config: {
        provider: 'openai',
        model: 'o-reason',
        maxOutputTokens: 1024,
        reasoningEffort: 'high',
        capabilities: { reasoning: true },
      },
    }),
  );
  assert.equal(oaiChunks.some((c) => c.type === 'thinking_delta' && c.delta === 'pondering...'), true);
  const oaiComplete = oaiChunks.find((c) => c.type === 'message_complete');
  assert.ok(oaiComplete && oaiComplete.type === 'message_complete');
  assert.equal(oaiComplete.stopReason, 'tool_use');
  const tc = oaiComplete.content.find((b) => b.type === 'tool_use');
  assert.ok(tc && tc.type === 'tool_use');
  assert.deepEqual(tc.input, { path: 'a.ts' });

  const oaiBody = capturedBodies[0]!.body;
  assert.equal(oaiBody.reasoning_effort, 'high');
  assert.equal(oaiBody.max_completion_tokens, 1024);
  assert.equal('max_tokens' in oaiBody, false);

  // Confirm canonical role:"tool" stayed native role:"tool" on OpenAI wire format.
  const wireMessages = oaiBody.messages as { role: string; tool_call_id?: string }[];
  assert.equal(wireMessages.filter((m) => m.role === 'tool').length, 2);
  assert.equal(wireMessages.find((m) => m.tool_call_id === 'tc1')?.role, 'tool');

  // OpenAI WITHOUT reasoning capability -> omits reasoning_effort cleanly.
  await collect(
    openai.stream({
      messages: [createTextMessage('user', 'hi')],
      config: {
        provider: 'openai',
        model: 'plain-model',
        reasoningEffort: 'high',
        capabilities: { reasoning: false },
      },
    }),
  );
  assert.equal('reasoning_effort' in capturedBodies[2]!.body, false);

  // NVIDIA WITH reasoning enabled -> sets chat_template_kwargs + reasoning_effort
  await collect(
    nvidia.stream({
      messages: [createTextMessage('user', 'hi')],
      config: {
        provider: 'nvidia',
        model: 'vendor/reason-model',
        reasoningEffort: 'medium',
        capabilities: { reasoning: true },
      },
    }),
  );
  const nvBody = capturedBodies[3]!.body;
  assert.deepEqual(nvBody.chat_template_kwargs, { thinking: true, enable_thinking: true });
  assert.equal(nvBody.reasoning_effort, 'medium');

  // NVIDIA WITHOUT reasoning capability -> omits both chat_template_kwargs & reasoning_effort
  await collect(
    nvidia.stream({
      messages: [createTextMessage('user', 'hi')],
      config: {
        provider: 'nvidia',
        model: 'vendor/plain-model',
        reasoningEffort: 'high',
        capabilities: { reasoning: false },
      },
    }),
  );
  assert.equal('chat_template_kwargs' in capturedBodies[4]!.body, false);
  assert.equal('reasoning_effort' in capturedBodies[4]!.body, false);
});

test('anthropic/translation.ts groups consecutive role:"tool" messages, caches static system prompt, and gates thinking', () => {
  const params = {
    systemPrompt: `STATIC RULES${SYSTEM_PROMPT_DYNAMIC_BOUNDARY}DYNAMIC DATE 2026-12-24`,
    messages: SAMPLE_CONVERSATION,
    config: {
      provider: 'anthropic' as const,
      model: 'claude-test',
      reasoningEffort: 'high' as const,
      capabilities: { reasoning: true },
    },
  };

  const withThinking = buildAnthropicRequestBody(params, true);
  assert.deepEqual(withThinking.system, [
    { type: 'text', text: 'STATIC RULES', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'DYNAMIC DATE 2026-12-24' },
  ]);

  // Two consecutive role:"tool" messages MUST be merged into ONE role:"user" message with 2 tool_result blocks.
  const toolUserMsg = withThinking.messages[2];
  assert.ok(toolUserMsg);
  assert.equal(toolUserMsg.role, 'user');
  assert.equal(toolUserMsg.content.length, 2);
  assert.equal(toolUserMsg.content[0]?.type, 'tool_result');
  assert.equal(toolUserMsg.content[1]?.type, 'tool_result');
  assert.equal(withThinking.thinking?.type, 'enabled');
  assert.deepEqual(withThinking.output_config, { effort: 'high' });

  // Without reasoning capability -> omits thinking and output_config.
  const withoutThinking = buildAnthropicRequestBody(params, false);
  assert.equal('thinking' in withoutThinking, false);
  assert.equal('output_config' in withoutThinking, false);
});

test('gemini/translation.ts maps systemInstruction, model role, functionCall/functionResponse, and thinkingConfig', () => {
  const params = {
    cacheableSystemPrompt: 'Be accurate.',
    systemPrompt: 'Current date: 2026-12-24',
    messages: SAMPLE_CONVERSATION,
    config: {
      provider: 'gemini' as const,
      model: 'gemini-test',
      reasoningEffort: 'medium' as const,
      capabilities: { reasoning: true },
    },
  };

  const withThinking = buildGeminiRequestBody(params, true);
  assert.deepEqual(withThinking.systemInstruction, {
    parts: [{ text: 'Be accurate.' }, { text: 'Current date: 2026-12-24' }],
  });
  assert.equal(withThinking.contents[1]?.role, 'model');
  assert.ok(withThinking.contents[1]?.parts.some((p) => 'functionCall' in p));
  assert.equal(withThinking.contents[2]?.role, 'user');
  assert.equal(
    withThinking.contents[2]?.parts.filter((p) => 'functionResponse' in p).length,
    2,
  );
  assert.deepEqual(withThinking.generationConfig?.thinkingConfig, {
    thinkingBudget: 4_096,
    includeThoughts: true,
  });

  const withoutThinking = buildGeminiRequestBody(params, false);
  assert.equal(withoutThinking.generationConfig?.thinkingConfig, undefined);

  const withTools = buildGeminiRequestBody(
    {
      ...params,
      tools: [
        {
          name: 'read',
          description: 'Read a file',
          isReadOnly: true,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: ['string', 'null'], minLength: 1, description: 'File path' },
              limit: { type: 'integer', minimum: 1, default: 100 },
              nested: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  flag: { type: 'boolean' },
                },
              },
            },
            required: ['path'],
          } as unknown as import('../../src/types/tools.js').ToolDefinition['inputSchema'],
        },
      ],
    },
    false,
  );
  const decl = withTools.tools?.[0]?.functionDeclarations[0];
  assert.ok(decl);
  const declParams = decl.parameters as Record<string, unknown>;
  assert.equal('additionalProperties' in declParams, false);
  const props = declParams.properties as Record<string, Record<string, unknown>>;
  assert.equal(props.path?.type, 'string');
  assert.equal(props.path?.nullable, true);
  assert.equal('minLength' in (props.path ?? {}), false);
  assert.equal('minimum' in (props.limit ?? {}), false);
  assert.equal('default' in (props.limit ?? {}), false);
  assert.equal('additionalProperties' in (props.nested ?? {}), false);
});

test('GeminiProvider preserves and replays thoughtSignature on functionCall parts across turns', async () => {
  const capturedBodies: Record<string, unknown>[] = [];
  let turn = 0;

  const mockFetch: typeof fetch = async (_input, init) => {
    turn++;
    capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);

    if (turn === 1) {
      return createSseResponse([
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'checking clock', thought: true, thoughtSignature: 'sig-thought-1' },
                  {
                    functionCall: { name: 'bash', args: { command: 'date -u' } },
                    thoughtSignature: 'sig-fc-1',
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        })}\n\n`,
      ]);
    }

    return createSseResponse([
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 5, totalTokenCount: 155 },
      })}\n\n`,
    ]);
  };

  const gemini = new GeminiProvider({ apiKey: 'gk', fetchImpl: mockFetch, baseRetryDelayMs: 1 });
  const turn1Chunks = await collect(
    gemini.stream({
      messages: [createTextMessage('user', 'Check the time')],
      config: { provider: 'gemini', model: 'gemini-2.5-flash', capabilities: { reasoning: true } },
    }),
  );
  const complete = turn1Chunks.find((c) => c.type === 'message_complete');
  assert.ok(complete && complete.type === 'message_complete');

  const toolUseBlock = complete.content.find((b) => b.type === 'tool_use');
  assert.ok(toolUseBlock && toolUseBlock.type === 'tool_use');
  assert.equal(toolUseBlock.signature, 'sig-fc-1');

  await collect(
    gemini.stream({
      messages: [
        createTextMessage('user', 'Check the time'),
        { role: 'assistant', content: complete.content },
        {
          role: 'tool',
          name: 'bash',
          content: [{ type: 'tool_result', toolUseId: toolUseBlock.id, name: 'bash', content: 'UTC' }],
        },
      ],
      config: { provider: 'gemini', model: 'gemini-2.5-flash', capabilities: { reasoning: true } },
    }),
  );

  const contents = capturedBodies[1]?.contents as { role: string; parts: Record<string, unknown>[] }[];
  const modelParts = contents[1]?.parts ?? [];
  const fcPart = modelParts.find((p) => 'functionCall' in p);
  assert.equal(fcPart?.thoughtSignature, 'sig-fc-1');
  const thoughtPart = modelParts.find((p) => p.thought === true);
  assert.equal(thoughtPart?.thoughtSignature, 'sig-thought-1');
});

test('ModelCatalog merges live provider listModels() with models.dev metadata and caches by TTL', async () => {
  let openaiListCalls = 0;
  let nvidiaListCalls = 0;

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('api.openai.com/v1/models')) {
      openaiListCalls++;
      return new Response(JSON.stringify({ data: [{ id: 'acme-reasoner' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('integrate.api.nvidia.com/v1/models')) {
      nvidiaListCalls++;
      return new Response(JSON.stringify({ data: [{ id: 'org/nim-fast' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  const modelsDevData: ModelsDevCatalogData = {
    openai: {
      id: 'openai',
      models: {
        'acme-reasoner': {
          name: 'Acme Reasoner',
          reasoning: true,
          tool_call: true,
          attachment: true,
          limit: { context: 200_000, output: 16_384 },
        },
      },
    },
    nvidia: {
      id: 'nvidia',
      models: {
        'nim-fast': {
          name: 'NIM Fast',
          reasoning: false,
          tool_call: true,
          limit: { context: 128_000, output: 8_192 },
        },
      },
    },
  };

  const catalog = new ModelCatalog({
    ttlMs: 5 * 60 * 1000,
    metadata: modelsDevData,
    fetchImpl: mockFetch,
  });

  catalog
    .registerProvider(new OpenAIProvider({ apiKey: 'ok', fetchImpl: mockFetch }))
    .registerProvider(new NvidiaNimProvider({ apiKey: 'nk', fetchImpl: mockFetch }));

  const firstFetch = await catalog.listAllModels({ now: 1_000 });
  assert.equal(firstFetch.length, 2);
  assert.equal(openaiListCalls, 1);
  assert.equal(nvidiaListCalls, 1);

  const reasoner = catalog.getModel('openai', 'acme-reasoner');
  assert.equal(reasoner?.displayName, 'Acme Reasoner');
  assert.equal(reasoner?.contextWindow, 200_000);
  assert.equal(reasoner?.maxOutputTokens, 16_384);
  assert.equal(reasoner?.capabilities.reasoning, true);
  assert.equal(reasoner?.capabilities.vision, true);

  const nimFast = catalog.getModel('nvidia', 'org/nim-fast');
  assert.equal(nimFast?.displayName, 'NIM Fast');
  assert.equal(nimFast?.contextWindow, 128_000);
  assert.equal(nimFast?.capabilities.reasoning, false);

  // Within TTL window -> returns cached models without hitting fetch again.
  await catalog.listAllModels({ now: 2_000 });
  assert.equal(openaiListCalls, 1);
  assert.equal(nvidiaListCalls, 1);

  // Past TTL window -> refreshes live lists.
  await catalog.listAllModels({ now: 1_000 + 6 * 60 * 1000 });
  assert.equal(openaiListCalls, 2);
  assert.equal(nvidiaListCalls, 2);
});

test('parseNvidiaModelEntry defaults toolCall and reasoning to false until enriched by models.dev', () => {
  const rawModel = parseNvidiaModelEntry({ id: 'bigcode/starcoder2-15b' });
  assert.equal(rawModel.capabilities.toolCall, false);
  assert.equal(rawModel.capabilities.reasoning, false);

  const enriched = enrichModelWithMetadata(rawModel, {
    nvidia: {
      id: 'nvidia',
      models: {
        'bigcode/starcoder2-15b': {
          name: 'StarCoder2 15B',
          tool_call: false,
          reasoning: false,
        },
        'nvidia/nemotron-3.5-super-vl-120b-a12b': {
          name: 'Nemotron 3.5 Super VL 120B A12B',
          tool_call: true,
          reasoning: true,
          limit: { context: 1_048_576, output: 131_072 },
        },
      },
    },
  });
  assert.equal(enriched.capabilities.toolCall, false);

  const rawNemotron = parseNvidiaModelEntry({ id: 'nvidia/nemotron-3.5-super-vl-120b-a12b' });
  assert.equal(rawNemotron.capabilities.toolCall, false);
  const enrichedNemotron = enrichModelWithMetadata(rawNemotron, {
    nvidia: {
      id: 'nvidia',
      models: {
        'nvidia/nemotron-3.5-super-vl-120b-a12b': {
          name: 'Nemotron 3.5 Super VL 120B A12B',
          tool_call: true,
          reasoning: true,
          limit: { context: 1_048_576, output: 131_072 },
        },
      },
    },
  });
  assert.equal(enrichedNemotron.capabilities.toolCall, true);
  assert.equal(enrichedNemotron.capabilities.reasoning, true);
  assert.equal(enrichedNemotron.contextWindow, 1_048_576);
});

