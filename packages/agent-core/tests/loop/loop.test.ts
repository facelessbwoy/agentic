import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentEngine,
  DEFAULT_MAX_TURNS,
  EnvCheckpointStore,
  ExtensionRegistry,
  HookRunner,
  InMemoryCheckpointStore,
  InMemoryExecutionEnvironment,
  InMemoryMemoryStore,
  MAX_TOKENS_CONTINUATION_NUDGE,
  MemoryManager,
  ModelCatalog,
  ProviderRegistry,
  createDefaultToolRegistry,
  createInitialLoopState,
  createTextMessage,
  extractTextContent,
  queryLoop,
  sanitizeSessionId,
  type AutoDreamResult,
  type CatalogCapableProvider,
  type ContentBlock,
  type LLMStreamParams,
  type LoopEvent,
  type LoopTerminalResult,
  type ProviderId,
  type StopReason,
  type StreamChunk,
} from '../../src/index.js';

interface ScriptedReply {
  readonly content?: ContentBlock[];
  readonly stopReason?: StopReason;
  readonly usage?: { inputTokens: number; outputTokens: number; totalTokens?: number };
  readonly error?: {
    code: 'rate_limit' | 'context_length_exceeded' | 'server_error' | 'invalid_request' | 'aborted';
    message: string;
    retryable: boolean;
  };
  readonly throwError?: Error;
}

function createScriptedProvider(
  id: ProviderId,
  script: (callIndex: number, params: LLMStreamParams) => ScriptedReply,
): { provider: CatalogCapableProvider; calls: LLMStreamParams[] } {
  const calls: LLMStreamParams[] = [];
  let idx = 0;

  const provider: CatalogCapableProvider = {
    id,
    displayName: `Scripted ${id}`,
    async listModels() {
      return [
        {
          id: 'main-model',
          provider: id,
          displayName: 'Main Model',
          contextWindow: 40_000,
          maxOutputTokens: 4_000,
          capabilities: { reasoning: true, toolCall: true },
        },
      ];
    },
    async *stream(params): AsyncIterable<StreamChunk> {
      calls.push(params);
      const reply = script(idx++, params);
      if (reply.throwError) {
        throw reply.throwError;
      }
      if (reply.error) {
        yield {
          type: 'error',
          error: {
            provider: id,
            code: reply.error.code,
            message: reply.error.message,
            retryable: reply.error.retryable,
          },
        };
        return;
      }
      const content = reply.content ?? [{ type: 'text', text: 'done' }];
      for (const block of content) {
        if (block.type === 'text') {
          yield { type: 'text_delta', delta: block.text };
        }
      }
      yield {
        type: 'message_complete',
        stopReason: reply.stopReason ?? 'end_turn',
        usage: reply.usage ?? { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        content,
      };
    },
  };

  return { provider, calls };
}

async function drainLoop(
  gen: AsyncGenerator<LoopEvent, LoopTerminalResult>,
): Promise<{ events: LoopEvent[]; result: LoopTerminalResult }> {
  const events: LoopEvent[] = [];
  while (true) {
    const step = await gen.next();
    if (step.done) {
      return { events, result: step.value };
    }
    events.push(step.value);
  }
}

test('1. Multi-turn tool execution loop preserves strict user -> assistant -> tool -> assistant history', async () => {
  const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
  const toolRegistry = createDefaultToolRegistry();
  const { provider, calls } = createScriptedProvider('openai', (idx) => {
    if (idx === 0) {
      // Intentionally set stopReason="end_turn" even with tool_use block to verify block inspection.
      return {
        stopReason: 'end_turn',
        content: [
          { type: 'text', text: 'Creating file.' },
          { type: 'tool_use', id: 'tu_1', name: 'write', input: { path: 'hello.txt', content: 'hi there' } },
        ],
      };
    }
    if (idx === 1) {
      return {
        stopReason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'tu_2', name: 'read', input: { path: 'hello.txt' } },
        ],
      };
    }
    return {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'Verified hello.txt contains "hi there".' }],
    };
  });

  const providerRegistry = new ProviderRegistry().register(provider);
  const checkpointStore = new InMemoryCheckpointStore();

  const { events, result } = await drainLoop(
    queryLoop({
      initialState: {
        ...createInitialLoopState('s-multi'),
        messages: [createTextMessage('user', 'Create hello.txt and verify it')],
      },
      modelTarget: 'openai/main-model',
      providerRegistry,
      toolRegistry,
      env,
      checkpointStore,
    }),
  );

  assert.equal(result.reason, 'completed');
  assert.equal(calls.length, 3);
  assert.equal(result.state.turnCount, 3);
  assert.equal(result.finalText, 'Verified hello.txt contains "hi there".');
  assert.deepEqual(
    result.state.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant'],
  );
  assert.equal(result.state.tokenUsage.totalTokens, 450);
  assert.equal(events.filter((e) => e.type === 'tool_result').length, 2);
  assert.ok(events.some((e) => e.type === 'checkpoint_saved'));
  assert.equal(await env.readFile('hello.txt'), 'hi there');
});

test('2. max_tokens recovery auto-continues until completion within recovery cap', async () => {
  const { provider, calls } = createScriptedProvider('anthropic', (idx) => {
    if (idx === 0) {
      return {
        stopReason: 'max_tokens',
        content: [{ type: 'text', text: 'Part 1...' }],
      };
    }
    if (idx === 1) {
      return {
        stopReason: 'max_tokens',
        content: [{ type: 'text', text: 'Part 2...' }],
      };
    }
    return {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'Part 3 (complete).' }],
    };
  });

  const providerRegistry = new ProviderRegistry().register(provider);
  const { events, result } = await drainLoop(
    queryLoop({
      initialState: {
        ...createInitialLoopState('s-max'),
        messages: [createTextMessage('user', 'Write a long analysis')],
      },
      modelTarget: 'anthropic/main-model',
      maxOutputTokensRecoveries: 3,
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env: new InMemoryExecutionEnvironment(),
    }),
  );

  assert.equal(result.reason, 'completed');
  assert.equal(calls.length, 3);
  assert.equal(result.finalText, 'Part 3 (complete).');

  const recoveries = events.filter((e) => e.type === 'recovery' && e.kind === 'max_tokens');
  assert.equal(recoveries.length, 2);
  assert.equal(
    result.state.messages.some(
      (m) =>
        m.role === 'user' &&
        m.content[0]?.type === 'text' &&
        m.content[0].text === MAX_TOKENS_CONTINUATION_NUDGE,
    ),
    true,
  );
});

test('3. Reactive context_length_exceeded compaction recovers once and respects 3-failure circuit breaker', async () => {
  const env = new InMemoryExecutionEnvironment();
  const memoryManager = new MemoryManager({ store: new InMemoryMemoryStore() });

  // Case A: provider hits context_length_exceeded -> autoCompact summarizes -> retry succeeds.
  const { provider: recoverProvider } = createScriptedProvider('openai', (idx, params) => {
    if (idx === 0) {
      return {
        error: {
          code: 'context_length_exceeded',
          message: 'prompt is too long',
          retryable: false,
        },
      };
    }
    if (idx === 1) {
      // Compaction summarization call.
      assert.ok(params.systemPrompt?.includes('context summarization engine'));
      return {
        content: [{ type: 'text', text: '<summary>Compact state: goal preserved.</summary>' }],
      };
    }
    return {
      content: [{ type: 'text', text: 'Recovered after reactive compaction!' }],
    };
  });

  const recoverRegistry = new ProviderRegistry().register(recoverProvider);
  const recovered = await drainLoop(
    queryLoop({
      initialState: {
        ...createInitialLoopState('s-react-ok'),
        messages: [
          createTextMessage('user', 'Older message 1'),
          createTextMessage('assistant', 'Older reply 1'),
          createTextMessage('user', 'Older message 2'),
          createTextMessage('assistant', 'Older reply 2'),
          createTextMessage('user', 'Latest prompt'),
        ],
      },
      modelTarget: 'openai/main-model',
      keepRecentMessages: 1,
      defaultContextWindowTokens: 128_000,
      providerRegistry: recoverRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      memoryManager,
    }),
  );

  assert.equal(recovered.result.reason, 'completed');
  assert.equal(recovered.result.finalText, 'Recovered after reactive compaction!');
  assert.ok(
    recovered.events.some((e) => e.type === 'recovery' && e.kind === 'reactive_compact'),
  );
  assert.equal(recovered.result.state.compaction?.consecutiveFailures, 0);

  // Case B: circuit breaker already tripped (3 failures) -> skips compaction LLM call and terminates cleanly.
  const { provider: breakerProvider, calls: breakerCalls } = createScriptedProvider('openai', () => ({
    error: {
      code: 'context_length_exceeded',
      message: 'still too long',
      retryable: false,
    },
  }));
  const breakerRegistry = new ProviderRegistry().register(breakerProvider);
  const tripped = await drainLoop(
    queryLoop({
      initialState: {
        ...createInitialLoopState('s-react-open'),
        compactionFailures: 3,
        compaction: {
          compacted: false,
          consecutiveFailures: 3,
          maxConsecutiveFailures: 3,
        },
        messages: [createTextMessage('user', 'Big prompt')],
      },
      modelTarget: 'openai/main-model',
      providerRegistry: breakerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      memoryManager,
    }),
  );

  assert.equal(tripped.result.reason, 'error');
  assert.equal(breakerCalls.length, 1); // Only the initial failed turn, NO compaction retry call.
  assert.ok(
    tripped.events.some((e) => e.type === 'compaction' && e.status === 'circuit_open'),
  );
});

test('4. Transient retryable errors back off and switch cleanly to fallbackModelTarget', async () => {
  const sleepDelays: number[] = [];
  const primary = createScriptedProvider('openai', () => ({
    error: {
      code: 'rate_limit',
      message: '429 rate limited',
      retryable: true,
    },
  }));
  const fallback = createScriptedProvider('gemini', () => ({
    content: [{ type: 'text', text: 'Answered by fallback model.' }],
  }));

  const registry = new ProviderRegistry()
    .register(primary.provider)
    .register(fallback.provider);

  const { events, result } = await drainLoop(
    queryLoop({
      initialState: {
        ...createInitialLoopState('s-fallback'),
        messages: [createTextMessage('user', 'Hello')],
      },
      modelTarget: 'openai/main-model',
      fallbackModelTarget: 'gemini/main-model',
      maxTransientRetries: 2,
      retryBaseDelayMs: 10,
      providerRegistry: registry,
      toolRegistry: createDefaultToolRegistry(),
      env: new InMemoryExecutionEnvironment(),
      deps: {
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
      },
    }),
  );

  assert.equal(result.reason, 'completed');
  assert.equal(result.finalText, 'Answered by fallback model.');
  assert.equal(primary.calls.length, 3); // 1 initial + 2 retries
  assert.equal(fallback.calls.length, 1);
  assert.deepEqual(sleepDelays, [10, 20]);
  assert.ok(events.some((e) => e.type === 'recovery' && e.kind === 'model_fallback'));
});

test('5. Mid-run EnvCheckpointStore persistence and AgentEngine.resume() continuation', async () => {
  assert.throws(() => sanitizeSessionId('..//'), /Invalid checkpoint sessionId/);

  const env = new InMemoryExecutionEnvironment({ cwd: '/resume-ws' });
  const checkpointStore = new EnvCheckpointStore(env);
  const { provider, calls } = createScriptedProvider('nvidia', (idx) => {
    if (idx === 0) {
      return {
        content: [
          { type: 'tool_use', id: 'c1', name: 'write', input: { path: 'step.txt', content: 'step1' } },
        ],
      };
    }
    if (idx === 1) {
      // maxTurns=1 stops right after turn 1; on resume this turn finishes!
      return {
        content: [{ type: 'text', text: 'Resumed and completed step 2!' }],
      };
    }
    return { content: [{ type: 'text', text: 'unexpected' }] };
  });

  const providerRegistry = new ProviderRegistry().register(provider);
  const engine = new AgentEngine({
    providerRegistry,
    toolRegistry: createDefaultToolRegistry(),
    env,
    checkpointStore,
    enableAutoDream: false,
  });

  const run1 = await drainLoop(
    engine.run({
      sessionId: 'sess-resume-1',
      input: 'Execute step 1 and stop',
      model: 'nvidia/main-model',
      maxTurns: 1,
    }),
  );
  assert.equal(DEFAULT_MAX_TURNS, 200);
  assert.equal(run1.result.reason, 'max_turns');
  assert.equal(await env.readFile('step.txt'), 'step1');
  assert.equal((await checkpointStore.list()).length, 1);

  const run2 = await drainLoop(
    engine.resume('sess-resume-1', 'Continue to step 2', { maxTurns: 5 }),
  );
  assert.equal(run2.result.reason, 'completed');
  assert.equal(run2.result.finalText, 'Resumed and completed step 2!');
  assert.equal(run2.result.state.turnCount, 2);
  assert.equal(calls.length, 2);
});

test('6. AgentEngine loads workspace instructions/skills/memory, fires session_end, and triggers autoDream', async () => {
  const fixedNow = 1_766_600_000_000;
  const env = new InMemoryExecutionEnvironment({
    cwd: '/full-ws',
    files: {
      '.agent/AGENTS.md': 'Always prefer concise, verified answers.',
      '.agent/skills/brief/SKILL.md': [
        '---',
        'name: brief',
        'description: Create an executive brief.',
        '---',
        'Brief on $1.',
      ].join('\n'),
    },
  });

  const memoryStore = new InMemoryMemoryStore({
    initialIndex: '- [Style](topics/style.md) — prefers crisp bullet lists',
    initialTopics: { style: '# Style\nPrefers crisp bullet lists.' },
    initialState: {
      lastConsolidatedAt: fixedNow - 48 * 60 * 60 * 1000,
      sessionsSinceLastConsolidation: 4, // This completed run brings count to 5 -> triggers dream!
      totalConsolidations: 0,
    },
  });
  const memoryManager = new MemoryManager({
    store: memoryStore,
    dreamConfig: { minSessions: 5, minIntervalMs: 24 * 60 * 60 * 1000 },
  });

  const hookRunner = new HookRunner();
  const sessionEndReasons: string[] = [];
  hookRunner.register({
    id: 'end-logger',
    event: 'session_end',
    handler(ctx) {
      sessionEndReasons.push(ctx.payload.reason);
    },
  });

  let dreamOutcome: AutoDreamResult | undefined;
  const { provider, calls } = createScriptedProvider('anthropic', (idx) => {
    if (idx === 0) {
      return {
        content: [{ type: 'text', text: 'Task completed cleanly.' }],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            index: '- [Style](topics/style.md) — concise verified summaries',
            topics: { style: '# Style\nUpdated after session completion.' },
            summary: 'Updated style topic.',
          }),
        },
      ],
    };
  });

  const catalog = new ModelCatalog();
  const providerRegistry = new ProviderRegistry({ catalog }).register(provider);
  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: createDefaultToolRegistry(),
    extensions: new ExtensionRegistry({ hookRunner }),
    hookRunner,
    memoryManager,
    env,
    awaitAutoDream: true,
    deps: { now: () => fixedNow },
    onAutoDreamComplete: (res) => {
      dreamOutcome = res;
    },
  });

  const { result } = await drainLoop(
    engine.run({
      sessionId: 'sess-full',
      input: 'Summarize readiness.',
      model: 'anthropic/main-model',
    }),
  );

  assert.equal(result.reason, 'completed');
  assert.deepEqual(sessionEndReasons, ['completed']);
  assert.equal(engine.toolRegistry.has('skill'), true);

  // Confirm dynamic system prompt injected .agent/AGENTS.md, skill catalog, and MEMORY.md index.
  const firstCallPrompt = calls[0]?.systemPrompt ?? '';
  assert.ok(firstCallPrompt.includes('Always prefer concise, verified answers.'));
  assert.ok(firstCallPrompt.includes('`brief`'));
  assert.ok(firstCallPrompt.includes('prefers crisp bullet lists'));

  // Confirm autoDream ran after session_end and updated durable memory.
  assert.equal(dreamOutcome?.status, 'consolidated');
  assert.equal(dreamOutcome?.state.sessionsSinceLastConsolidation, 0);
  assert.ok((await memoryStore.readTopic('style'))?.includes('Updated after session completion.'));
});

test('7. stateEnv isolates checkpoints, memory files, and spilled outputs from workspace cwd', async () => {
  const workspaceEnv = new InMemoryExecutionEnvironment({
    cwd: '/user-workspace',
    files: {
      'src/app.ts': 'export const ok = true;\n',
      'big.txt': Array.from({ length: 1_200 }, (_, i) => `line_${i}: ${'X'.repeat(28)}`).join('\n'),
    },
  });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/external-state' });

  const { provider } = createScriptedProvider('openai', (idx) => {
    if (idx === 0) {
      return {
        content: [{ type: 'tool_use', id: 'big-read', name: 'read', input: { path: 'big.txt' } }],
      };
    }
    return {
      content: [{ type: 'text', text: 'Done inspecting workspace.' }],
    };
  });

  const providerRegistry = new ProviderRegistry().register(provider);
  const engine = new AgentEngine({
    providerRegistry,
    toolRegistry: createDefaultToolRegistry(),
    env: workspaceEnv,
    stateEnv,
    enableAutoDream: false,
  });

  const { events, result } = await drainLoop(
    engine.run({
      sessionId: 'sess-state-isolation',
      input: 'Read big.txt',
      model: 'openai/main-model',
    }),
  );

  assert.equal(result.reason, 'completed');
  const spillEvent = events.find((e) => e.type === 'tool_result' && e.spilled);
  assert.ok(spillEvent && spillEvent.type === 'tool_result' && spillEvent.spilledPath);

  const wsSnapshot = Object.keys(workspaceEnv.snapshot());
  assert.equal(
    wsSnapshot.some((p) => p.includes('.agent/checkpoints') || p.includes('.agent/memory') || p.includes('tool-results')),
    false,
    `Workspace unexpectedly polluted with runtime state: ${wsSnapshot.join(', ')}`,
  );

  const stateSnapshot = Object.keys(stateEnv.snapshot());
  assert.ok(stateSnapshot.some((p) => p.includes('checkpoints/sess-state-isolation.json')));
  assert.ok(stateSnapshot.some((p) => p.includes('.agent/memory/.consolidation.json')));
  assert.ok(stateSnapshot.some((p) => p.includes('tool-results/big-read.txt')));
});

test('8. lastReportedInputTokens triggers autoCompact with contextWindowOverride taking precedence over ModelCatalog', async () => {
  const env = new InMemoryExecutionEnvironment({ cwd: '/compact-usage-ws' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/compact-usage-state' });
  const catalog = new ModelCatalog();
  let compactCallCount = 0;

  const { provider } = createScriptedProvider('nvidia', (idx, req) => {
    const isSummaryCall =
      req.systemPrompt?.toLowerCase().includes('summar') ||
      req.messages.some(
        (m) => m.role === 'user' && extractTextContent(m).includes('CONVERSATION TO SUMMARIZE'),
      );
    if (isSummaryCall) {
      compactCallCount++;
      return {
        content: [{ type: 'text', text: '<summary>Compacted prior short turns.</summary>' }],
        usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 },
      };
    }

    if (idx === 0) {
      return {
        content: [{ type: 'tool_use', id: 'w1', name: 'write', input: { path: 'a.txt', content: 'hi' } }],
        // Short character text (~100 est tokens), but provider reports real 40_000 input tokens!
        usage: { inputTokens: 40_000, outputTokens: 25, totalTokens: 40_025 },
      };
    }

    return {
      content: [{ type: 'text', text: 'Finished after compaction.' }],
      usage: { inputTokens: 500, outputTokens: 15, totalTokens: 515 },
    };
  });

  // Catalog claims a huge 1M context window; contextWindowOverride must override it to 50_000.
  catalog.seedModels('nvidia', [
    {
      id: 'nvidia/large-model',
      provider: 'nvidia',
      displayName: 'Large Model',
      contextWindow: 1_048_576,
      maxOutputTokens: 8_192,
      capabilities: { reasoning: false, toolCall: true },
    },
  ]);

  const providerRegistry = new ProviderRegistry({ catalog }).register(provider);
  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: createDefaultToolRegistry(),
    env,
    stateEnv,
    enableAutoDream: false,
  });

  const { events, result } = await drainLoop(
    engine.run({
      sessionId: 'sess-real-usage-compact',
      input: 'Write a.txt and finish.',
      model: 'nvidia/nvidia/large-model',
      contextWindowOverride: 50_000, // effectiveLimit = 50_000 - 8_192 - 13_000 = 28_808 < 40_000
      keepRecentMessages: 1,
    }),
  );

  assert.equal(result.reason, 'completed');
  assert.equal(compactCallCount, 1);
  assert.ok(events.some((e) => e.type === 'compaction' && e.tier === 'auto' && e.status === 'compacted'));
  assert.equal(result.state.compaction?.compacted, true);
  assert.equal(result.state.lastReportedInputTokens, 500);
});

test('9. Failed resumed turn never returns stale prior-turn assistant text and records lastTerminalError', async () => {
  const env = new InMemoryExecutionEnvironment({ cwd: '/resume-err-ws' });
  const checkpointStore = new EnvCheckpointStore(env);
  const { provider } = createScriptedProvider('openai', (idx) => {
    if (idx === 0) {
      return { content: [{ type: 'text', text: 'Previous turn old reply.' }] };
    }
    return {
      error: {
        code: 'server_error',
        message: 'This model is currently experiencing high demand.',
        retryable: false,
      },
    };
  });

  const providerRegistry = new ProviderRegistry().register(provider);
  const engine = new AgentEngine({
    providerRegistry,
    toolRegistry: createDefaultToolRegistry(),
    env,
    checkpointStore,
    enableAutoDream: false,
  });

  const first = await drainLoop(
    engine.run({
      sessionId: 'sess-err-stale',
      input: 'First question',
      model: 'openai/main-model',
    }),
  );
  assert.equal(first.result.reason, 'completed');
  assert.equal(first.result.finalText, 'Previous turn old reply.');

  const second = await drainLoop(
    engine.resume('sess-err-stale', 'Hi', { maxTransientRetries: 0 }),
  );
  assert.equal(second.result.reason, 'error');
  assert.equal(second.result.finalText, '');
  assert.match(second.result.error ?? '', /high demand/i);
  assert.equal(second.result.state.metadata.lastTerminalReason, 'error');
  assert.match(String(second.result.state.metadata.lastTerminalError ?? ''), /high demand/i);
});

