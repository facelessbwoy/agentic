import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AnthropicProvider,
  GeminiProvider,
  GenericOpenAICompatProvider,
  NvidiaNimProvider,
  OpenAIProvider,
  PollinationsProvider,
  accumulateUsage,
  classifyStatusCode,
  createInitialLoopState,
  createTextMessage,
  extractTextContent,
  extractToolCalls,
  normalizeProviderError,
  toToolDefinition,
  type AgentTool,
  type CheckpointStore,
  type ExecutionEnvironment,
  type LLMProvider,
  type LoopState,
  type StreamChunk,
} from '../src/index.js';

async function collectChunks(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of iterable) {
    chunks.push(chunk);
  }
  return chunks;
}

test('message helpers create and extract text and tool calls cleanly', () => {
  const msg = createTextMessage('user', 'Inspect workspace');
  assert.equal(msg.role, 'user');
  assert.equal(extractTextContent(msg), 'Inspect workspace');
  assert.deepEqual(extractToolCalls(msg), []);

  const assistantMsg = {
    role: 'assistant' as const,
    content: [
      { type: 'thinking' as const, thinking: 'Need to list files.' },
      { type: 'text' as const, text: 'Checking files now.' },
      {
        type: 'tool_use' as const,
        id: 'call_1',
        name: 'list_files',
        input: { path: '.' },
      },
    ],
  };

  assert.equal(extractTextContent(assistantMsg), 'Checking files now.');
  assert.deepEqual(extractToolCalls(assistantMsg), [
    { id: 'call_1', name: 'list_files', input: { path: '.' } },
  ]);
});

test('error normalization classifies status codes, context errors, and aborts', () => {
  assert.equal(classifyStatusCode(401), 'authentication');
  assert.equal(classifyStatusCode(429), 'rate_limit');
  assert.equal(classifyStatusCode(503), 'server_error');

  const rateLimit = normalizeProviderError(
    'anthropic',
    Object.assign(new Error('Too many requests'), { status: 429 }),
  );
  assert.equal(rateLimit.code, 'rate_limit');
  assert.equal(rateLimit.retryable, true);

  const ctxErr = normalizeProviderError(
    'openai-compat',
    new Error('prompt is too long: maximum context length exceeded'),
  );
  assert.equal(ctxErr.code, 'context_length_exceeded');
  assert.equal(ctxErr.retryable, false);

  const abortErr = new Error('Cancelled');
  abortErr.name = 'AbortError';
  const normalizedAbort = normalizeProviderError('gemini', abortErr);
  assert.equal(normalizedAbort.code, 'aborted');
  assert.equal(normalizedAbort.retryable, false);
});

test('usage accumulation and initial loop state initialize accurately', () => {
  const state = createInitialLoopState('sess-1', { source: 'unit-test' });
  assert.equal(state.sessionId, 'sess-1');
  assert.equal(state.turnCount, 0);
  assert.equal(state.compactionFailures, 0);
  assert.equal(state.compaction?.maxConsecutiveFailures, 3);

  const combined = accumulateUsage(
    { inputTokens: 100, outputTokens: 25, cacheReadTokens: 10 },
    { inputTokens: 50, outputTokens: 75, thinkingTokens: 20 },
  );
  assert.deepEqual(combined, {
    inputTokens: 150,
    outputTokens: 100,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
    thinkingTokens: 20,
    totalTokens: 250,
  });
});

test('all providers implement LLMProvider and honor AbortSignal before network IO', async () => {
  const providers: LLMProvider[] = [
    new AnthropicProvider(),
    new OpenAIProvider(),
    new NvidiaNimProvider(),
    new GenericOpenAICompatProvider({
      id: 'openrouter',
      displayName: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
    }),
    new PollinationsProvider(),
    new PollinationsProvider({ id: 'pollinations-api', mode: 'api', apiKey: 'sk_test' }),
    new GeminiProvider(),
  ];

  for (const provider of providers) {
    const controller = new AbortController();
    controller.abort();
    const abortedChunks = await collectChunks(
      provider.stream({
        messages: [createTextMessage('user', 'ping')],
        config: { provider: provider.id, model: 'test-model' },
        signal: controller.signal,
      }),
    );
    assert.equal(abortedChunks.length, 1);
    const aborted = abortedChunks[0];
    assert.ok(aborted && aborted.type === 'error');
    assert.equal(aborted.error.code, 'aborted');
    assert.equal(aborted.error.provider, provider.id);
  }
});

test('AgentTool strips execute when projected to ToolDefinition and works with ExecutionEnvironment', async () => {
  const fakeEnv: ExecutionEnvironment = {
    cwd: '/workspace',
    async execCommand() {
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async readFile(path: string) {
      return `content:${path}`;
    },
    async writeFile() {},
    async listFiles() {
      return [{ path: '/workspace/a.ts', name: 'a.ts', isDirectory: false }];
    },
  };

  const readTool: AgentTool<{ path: string }, { bytes: number }> = {
    name: 'read_file',
    description: 'Read a file from the execution environment.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    isReadOnly: true,
    async execute(input, context) {
      const content = await context.env.readFile(input.path);
      return { content, data: { bytes: content.length } };
    },
  };

  const def = toToolDefinition(readTool as AgentTool<Record<string, unknown>, unknown>);
  assert.equal('execute' in def, false);
  assert.equal(def.isReadOnly, true);

  const result = await readTool.execute(
    { path: 'README.md' },
    { sessionId: 's1', toolUseId: 't1', env: fakeEnv },
  );
  assert.equal(result.content, 'content:README.md');
  assert.equal(result.data?.bytes, 17);

  const store = new Map<string, LoopState>();
  const checkpointStore: CheckpointStore = {
    async save(sessionId, state) {
      store.set(sessionId, state);
    },
    async load(sessionId) {
      return store.get(sessionId) ?? null;
    },
  };
  const initial = createInitialLoopState('s1');
  await checkpointStore.save('s1', initial);
  assert.deepEqual(await checkpointStore.load('s1'), initial);
});
