import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_POLLINATIONS_API_BASE_URL,
  DEFAULT_POLLINATIONS_KEYLESS_BASE_URL,
  DEFAULT_POLLINATIONS_KEYLESS_MODELS_URL,
  ModelCatalog,
  PollinationsProvider,
  ProviderRegistry,
  classifyPollinationsError,
  createTextMessage,
  isPollinationsChatModel,
  parsePollinationsModelEntry,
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

test('PollinationsProvider keyless mode uses text.pollinations.ai/openai without Authorization and merges rich /models metadata', async () => {
  const seenRequests: { url: string; auth?: string; body?: Record<string, unknown> }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') ?? undefined;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    seenRequests.push({ url, auth, body });

    if (url === `${DEFAULT_POLLINATIONS_KEYLESS_BASE_URL}/models`) {
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'openai-fast', object: 'model', owned_by: 'openai' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url === DEFAULT_POLLINATIONS_KEYLESS_MODELS_URL) {
      return new Response(
        JSON.stringify([
          {
            name: 'openai-fast',
            description: 'Nemotron 3.5 Lightning (Azure)',
            reasoning: true,
            tools: true,
            vision: false,
            input_modalities: ['text'],
            output_modalities: ['text'],
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url === `${DEFAULT_POLLINATIONS_KEYLESS_BASE_URL}/chat/completions`) {
      return createSseResponse([
        'data: {"model":"openai-fast","choices":[{"delta":{"content":"Keyless "}}]}\n\n',
        'data: {"model":"openai-fast","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","function":{"name":"read","arguments":"{\\"path\\":\\"README.md\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }

    return new Response('Not Found', { status: 404 });
  };

  const provider = new PollinationsProvider({ fetchImpl: mockFetch });
  assert.equal(provider.resolveEndpointMode(), 'keyless');

  const models = await provider.listModels();
  assert.equal(models.length, 1);
  assert.equal(models[0]?.id, 'openai-fast');
  assert.equal(models[0]?.provider, 'pollinations');
  assert.equal(models[0]?.description, 'Nemotron 3.5 Lightning (Azure)');
  assert.equal(models[0]?.capabilities.reasoning, true);
  assert.equal(models[0]?.capabilities.toolCall, true);
  assert.equal(models[0]?.capabilities.vision, false);

  const chunks = await collect(
    provider.stream({
      messages: [createTextMessage('user', 'Read README.md')],
      config: {
        provider: 'pollinations',
        model: 'openai-fast',
        reasoningEffort: 'low',
        capabilities: { reasoning: true },
      },
    }),
  );

  const complete = chunks.find((c) => c.type === 'message_complete');
  assert.ok(complete && complete.type === 'message_complete');
  assert.equal(complete.stopReason, 'tool_use');
  assert.equal(complete.content[0]?.type, 'text');
  assert.equal(complete.content[1]?.type, 'tool_use');

  assert.equal(seenRequests.every((r) => r.auth === undefined), true);
  const postReq = seenRequests.find((r) => r.url.endsWith('/chat/completions'));
  assert.equal(postReq?.url, 'https://text.pollinations.ai/openai/chat/completions');
  assert.equal(postReq?.body?.reasoning_effort, 'low');
});

test('PollinationsProvider API mode uses gen.pollinations.ai/v1 with Bearer auth and filters chat models accurately', async () => {
  const seenRequests: { url: string; auth?: string; body?: Record<string, unknown> }[] = [];

  const sampleApiCatalog = {
    object: 'list',
    data: [
      {
        id: 'openai/gpt-5.4-nano',
        name: 'openai/gpt-5.4-nano',
        title: 'GPT-5.4 Nano',
        category: 'text',
        community: false,
        capabilities: ['tool_calling', 'reasoning'],
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        supported_endpoints: ['/v1/chat/completions'],
        tools: true,
        reasoning: true,
        vision: true,
        context_length: 400_000,
        top_provider: { context_length: 400_000, max_completion_tokens: 128_000 },
      },
      {
        // Media model that still lists /v1/chat/completions in supported_endpoints — must be excluded!
        id: 'elevenlabs/music',
        title: 'ElevenLabs Music',
        category: 'audio',
        community: false,
        output_modalities: ['audio'],
        supported_endpoints: ['/v1/chat/completions', '/v1/audio/speech'],
      },
      {
        // Community model — excluded unless includeCommunityModels: true
        id: 'community/custom-llm',
        title: 'Community LLM',
        category: 'text',
        community: true,
        output_modalities: ['text'],
        supported_endpoints: ['/v1/chat/completions'],
        tools: true,
      },
    ],
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') ?? undefined;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    seenRequests.push({ url, auth, body });

    if (url === `${DEFAULT_POLLINATIONS_API_BASE_URL}/models`) {
      return new Response(JSON.stringify(sampleApiCatalog), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url === `${DEFAULT_POLLINATIONS_API_BASE_URL}/chat/completions`) {
      return createSseResponse([
        'data: {"model":"openai/gpt-5.4-nano","choices":[{"delta":{"reasoning":"thinking...","content":"Hello API!"}}]}\n\n',
        'data: {"model":"openai/gpt-5.4-nano","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":10,"total_tokens":30}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }

    return new Response('Not Found', { status: 404 });
  };

  const provider = new PollinationsProvider({
    apiKey: 'sk_live_test_123',
    fetchImpl: mockFetch,
  });
  assert.equal(provider.resolveEndpointMode(), 'api');

  const models = await provider.listModels();
  assert.equal(models.length, 1);
  assert.equal(models[0]?.id, 'openai/gpt-5.4-nano');
  assert.equal(models[0]?.displayName, 'GPT-5.4 Nano');
  assert.equal(models[0]?.contextWindow, 400_000);
  assert.equal(models[0]?.maxOutputTokens, 128_000);
  assert.equal(models[0]?.capabilities.reasoning, true);
  assert.equal(models[0]?.capabilities.toolCall, true);
  assert.equal(models[0]?.capabilities.vision, true);

  const communityProvider = new PollinationsProvider({
    apiKey: 'sk_live_test_123',
    includeCommunityModels: true,
    fetchImpl: mockFetch,
  });
  const withCommunity = await communityProvider.listModels();
  assert.equal(withCommunity.length, 2);

  // ProviderRegistry routes multi-slash target "pollinations/openai/gpt-5.4-nano"
  const catalog = new ModelCatalog({ fetchImpl: mockFetch });
  const registry = new ProviderRegistry({ catalog }).register(provider);
  await catalog.listAllModels();

  const chunks = await collect(
    registry.stream('pollinations/openai/gpt-5.4-nano', {
      messages: [createTextMessage('user', 'Say hi')],
      config: { reasoningEffort: 'high' },
    }),
  );
  const complete = chunks.find((c) => c.type === 'message_complete');
  assert.ok(complete && complete.type === 'message_complete');
  assert.equal(
    complete.content.find((b) => b.type === 'text')?.type === 'text' &&
      (complete.content.find((b) => b.type === 'text') as { text: string }).text,
    'Hello API!',
  );

  const chatReq = seenRequests.find((r) => r.url.endsWith('/v1/chat/completions'));
  assert.equal(chatReq?.auth, 'Bearer sk_live_test_123');
  assert.equal(chatReq?.body?.model, 'openai/gpt-5.4-nano');
  assert.equal(chatReq?.body?.reasoning_effort, 'high');
});

test('PollinationsProvider supports per-request switching between keyless and API endpoints and gates reasoning_effort', async () => {
  const calls: { url: string; auth?: string; body: Record<string, unknown> }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, auth: headers.get('authorization') ?? undefined, body });
    return createSseResponse([
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };

  const provider = new PollinationsProvider({
    apiKey: 'sk_configured',
    fetchImpl: mockFetch,
  });

  // Explicit keyless switch drops Authorization header and hits text.pollinations.ai/openai
  await collect(
    provider.stream({
      messages: [createTextMessage('user', 'hi')],
      config: {
        provider: 'pollinations',
        model: 'openai-fast',
        reasoningEffort: 'medium',
        capabilities: { reasoning: false },
        providerOptions: { pollinationsEndpoint: 'keyless' },
      },
    }),
  );

  assert.equal(calls[0]?.url, 'https://text.pollinations.ai/openai/chat/completions');
  assert.equal(calls[0]?.auth, undefined);
  assert.equal('pollinationsEndpoint' in calls[0]!.body, false);
  assert.equal('reasoning_effort' in calls[0]!.body, false);

  // Per-request API key on an unconfigured auto instance upgrades to gen.pollinations.ai/v1
  const autoNoKey = new PollinationsProvider({ fetchImpl: mockFetch });
  await collect(
    autoNoKey.stream({
      messages: [createTextMessage('user', 'hi')],
      config: {
        provider: 'pollinations',
        model: 'openai/gpt-5.4-nano',
        providerOptions: { apiKey: 'pk_request_key' },
      },
    }),
  );

  assert.equal(calls[1]?.url, 'https://gen.pollinations.ai/v1/chat/completions');
  assert.equal(calls[1]?.auth, 'Bearer pk_request_key');
});

test('isPollinationsChatModel, parsePollinationsModelEntry, and classifyPollinationsError handle edge cases cleanly', () => {
  assert.equal(
    isPollinationsChatModel({ id: 'flux', category: 'image', supported_endpoints: ['/v1/chat/completions'] }),
    false,
  );
  assert.equal(
    isPollinationsChatModel({ id: 'veo', category: 'video', output_modalities: ['video'] }),
    false,
  );
  assert.equal(
    isPollinationsChatModel({
      id: 'deepseek/deepseek-v4',
      category: 'text',
      supported_endpoints: ['/v1/chat/completions'],
      output_modalities: ['text'],
    }),
    true,
  );

  const parsed = parsePollinationsModelEntry({
    name: 'deepseek-test',
    title: 'DeepSeek Test',
    capabilities: ['tool_calling', 'reasoning'],
    input_modalities: ['text', 'image'],
    context_length: 65_536,
  });
  assert.equal(parsed.id, 'deepseek-test');
  assert.equal(parsed.displayName, 'DeepSeek Test');
  assert.equal(parsed.contextWindow, 65_536);
  assert.equal(parsed.capabilities.toolCall, true);
  assert.equal(parsed.capabilities.reasoning, true);
  assert.equal(parsed.capabilities.vision, true);

  const err402 = classifyPollinationsError(
    402,
    JSON.stringify({ error: { message: 'Insufficient pollen balance' } }),
  );
  assert.equal(err402.code, 'authentication');
  assert.equal(err402.statusCode, 402);
  assert.equal(err402.retryable, false);
  assert.equal(err402.message, 'Insufficient pollen balance');

  const err429 = classifyPollinationsError(429, 'Rate limit exceeded');
  assert.equal(err429.code, 'rate_limit');
  assert.equal(err429.retryable, true);
});
