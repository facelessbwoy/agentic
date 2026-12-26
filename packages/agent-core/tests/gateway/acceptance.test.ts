import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentEngine,
  AgentGateway,
  BackgroundTaskManager,
  InMemoryExecutionEnvironment,
  ModelCatalog,
  PairingStore,
  ProviderRegistry,
  createDefaultToolRegistry,
  createInitialLoopState,
  validateSendFilePath,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type OutboundMessage,
  type StreamChunk,
} from '../../src/index.js';

function messageText(params: LLMStreamParams): string {
  return params.messages
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : m.content
            .map((b) => {
              if (b.type === 'text') return b.text;
              if (b.type === 'tool_result') {
                return typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
              }
              return '';
            })
            .join(' '),
    )
    .join('\n');
}

function lastUserText(params: LLMStreamParams): string {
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

function isWorkerCall(params: LLMStreamParams): boolean {
  const combined = `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`;
  return combined.includes('Background Worker');
}

function createFakeEngine(streamFn: (params: LLMStreamParams) => AsyncIterable<StreamChunk>) {
  const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
  const provider: CatalogCapableProvider = {
    id: 'openai',
    displayName: 'Fake OpenAI',
    async listModels() {
      return [
        {
          provider: 'openai',
          id: 'fast-core',
          displayName: 'Fast Core',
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
    defaultModelTarget: 'openai/fast-core',
    enableAutoDream: false,
  });
  return { engine, env, stateEnv };
}

test('acceptance 1-5: handoff confirms while running, chat stays responsive, status reports real milestones, send_to_task reaches worker, and completion is announced once by core', async () => {
  let releaseWorker!: () => void;
  const workerBlocked = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });
  let workerStep1Done!: () => void;
  const step1Reported = new Promise<void>((resolve) => {
    workerStep1Done = resolve;
  });
  let workerDirectiveReceived = false;
  let capturedTaskId = '';
  let coreTurnStage = 0;

  const { engine } = createFakeEngine(async function* (params): AsyncGenerator<StreamChunk> {
    const text = messageText(params);

    if (isWorkerCall(params)) {
      if (text.includes('Include CSV export')) {
        workerDirectiveReceived = true;
      }

      if (!text.includes('Progress recorded')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 10 },
          content: [
            {
              type: 'tool_use',
              id: 'w_prog_1',
              name: 'report_progress',
              input: {
                stage: 'Drafting report',
                done: 'Collected source data',
                doing_now: 'Waiting for extra details',
                next: 'Compile final deliverable',
                percent: 45,
              },
            },
          ],
        };
        return;
      }

      if (!text.includes('slow_gate_done')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 10 },
          content: [{ type: 'tool_use', id: 'w_gate', name: 'slow_gate', input: {} }],
        };
        return;
      }

      const finalMsg = workerDirectiveReceived
        ? 'Completed full report with CSV export included.'
        : 'Completed report WITHOUT CSV export.';
      yield { type: 'text_delta', delta: finalMsg };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 12, outputTokens: 10 },
        content: [{ type: 'text', text: finalMsg }],
      };
      return;
    }

    const latestUser = lastUserText(params);

    // Internal background completion event -> Core announces ONCE in its own voice
    if (latestUser.includes('CSV export included') && /background task|settled|completed/i.test(latestUser)) {
      yield { type: 'text_delta', delta: 'Your report is ready — CSV export is included.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 8 },
        content: [{ type: 'text', text: 'Your report is ready — CSV export is included.' }],
      };
      return;
    }

    // Core Turn 1: Big request -> launch background task
    if (latestUser.includes('Build a full quarterly market report')) {
      if (!text.includes('"status":"accepted"') && !text.includes('"status": "accepted"')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 15 },
          content: [
            {
              type: 'tool_use',
              id: 'c_start_1',
              name: 'start_background_task',
              input: {
                goal: 'Build quarterly market report',
                requirements: 'Build a full quarterly market report with competitor matrix.',
                constraints: 'Cite sources clearly.',
                acceptance_criteria: 'Final summary and artifact paths provided.',
                recent_context: 'User asked for Q4 market breakdown.',
              },
            },
          ],
        };
        return;
      }
      coreTurnStage = 1;
      const m = text.match(/task-[a-f0-9]{4}/);
      if (m) capturedTaskId = m[0];
      yield { type: 'text_delta', delta: 'On it! I started that in the background. Want to chat while it runs?' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10 },
        content: [{ type: 'text', text: 'On it! I started that in the background. Want to chat while it runs?' }],
      };
      return;
    }

    // Core Turn 2: Casual chat while worker is running
    if (latestUser.includes('Tell me a quick joke while I wait')) {
      yield { type: 'text_delta', delta: 'Why do programmers prefer dark mode? Because light attracts bugs.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 8, outputTokens: 8 },
        content: [{ type: 'text', text: 'Why do programmers prefer dark mode? Because light attracts bugs.' }],
      };
      return;
    }

    // Core Turn 3: "How far?" -> read real milestone from get_task_status
    if (latestUser.includes('How far is it?')) {
      if (!text.includes('Drafting report')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 8, outputTokens: 8 },
          content: [
            {
              type: 'tool_use',
              id: 'c_status_1',
              name: 'get_task_status',
              input: { task_id: capturedTaskId },
            },
          ],
        };
        return;
      }
      yield { type: 'text_delta', delta: 'It is at Drafting report (45%): Collected source data.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10 },
        content: [{ type: 'text', text: 'It is at Drafting report (45%): Collected source data.' }],
      };
      return;
    }

    // Core Turn 4: Mid-task requirement -> send_to_task
    if (latestUser.includes('Also include a CSV export')) {
      if (!text.includes('Delivered to') && !text.includes('Saved in')) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 8, outputTokens: 10 },
          content: [
            {
              type: 'tool_use',
              id: 'c_send_1',
              name: 'send_to_task',
              input: {
                task_id: capturedTaskId,
                message: 'Include CSV export in the final deliverable.',
              },
            },
          ],
        };
        return;
      }
      yield { type: 'text_delta', delta: 'Passed that along — CSV export will be included.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10 },
        content: [{ type: 'text', text: 'Passed that along — CSV export will be included.' }],
      };
      return;
    }

    yield { type: 'text_delta', delta: 'OK' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 4, outputTokens: 2 },
      content: [{ type: 'text', text: 'OK' }],
    };
  });

  engine.toolRegistry.register({
    name: 'slow_gate',
    description: 'holds worker open until released',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      workerStep1Done();
      await workerBlocked;
      return { content: 'slow_gate_done' };
    },
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({ engine, pairing });
  const replies: OutboundMessage[] = [];
  const reply = async (m: OutboundMessage) => {
    replies.push(m);
  };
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
    send: async (msg) => {
      replies.push(msg);
    },
  });

  // (1) Big request confirms immediately while task is still running
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'chat-main',
    senderId: 'u1',
    text: 'Build a full quarterly market report',
    reply,
  });
  assert.equal(coreTurnStage, 1);
  assert.ok(capturedTaskId.startsWith('task-'));
  await step1Reported;
  assert.equal(gateway.backgroundTasks.getTask(capturedTaskId)?.status, 'running');
  assert.match(replies[0]!.text, /On it/i);

  // (2) Chat gets replies while task runs
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'chat-main',
    senderId: 'u1',
    text: 'Tell me a quick joke while I wait',
    reply,
  });
  assert.match(replies[1]!.text, /dark mode/i);

  // (3) "How far?" returns real milestones without pausing worker
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'chat-main',
    senderId: 'u1',
    text: 'How far is it?',
    reply,
  });
  assert.match(replies[2]!.text, /Drafting report/i);
  assert.match(replies[2]!.text, /45%/);
  assert.equal(gateway.backgroundTasks.getTask(capturedTaskId)?.status, 'running');

  // (4) Mid-task requirement reaches worker via SteeringGate & appears in result
  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'chat-main',
    senderId: 'u1',
    text: 'Also include a CSV export please',
    reply,
  });
  assert.match(replies[3]!.text, /Passed that along/i);

  releaseWorker();
  await gateway.backgroundTasks.waitForAll();
  // Let Core announce settled event on the chat lane
  await new Promise((r) => setTimeout(r, 120));

  const finalTask = gateway.backgroundTasks.getTask(capturedTaskId);
  assert.equal(finalTask?.status, 'completed');
  assert.ok(workerDirectiveReceived, 'worker must receive mid-task send_to_task directive');
  assert.match(finalTask?.summary ?? '', /CSV export included/i);

  // (5) Completion announced ONCE, by Core
  const announcements = replies.filter((r) => /Your report is ready/i.test(r.text));
  assert.equal(announcements.length, 1);
});

test('acceptance 6: hung provider times out and next message still works', async () => {
  let call = 0;
  const { engine } = createFakeEngine(async function* (): AsyncGenerator<StreamChunk> {
    call++;
    if (call === 1) {
      await new Promise(() => {}); // ignores AbortSignal
    }
    yield { type: 'text_delta', delta: 'Recovered reply' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 4, outputTokens: 4 },
      content: [{ type: 'text', text: 'Recovered reply' }],
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');
  const gateway = new AgentGateway({ engine, pairing, turnTimeoutMs: 100 });
  const out: string[] = [];

  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256700000001@s.whatsapp.net',
    senderId: '256700000001',
    text: 'hang please',
    reply: async (m) => {
      out.push(m.text);
    },
  });
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256700000001@s.whatsapp.net',
    senderId: '256700000001',
    text: 'are you back?',
    reply: async (m) => {
      out.push(m.text);
    },
  });

  assert.equal(out.length, 2);
  assert.match(out[0]!, /timed out/i);
  assert.equal(out[1], 'Recovered reply');
});

test('acceptance 7: restart mid-task resumes from checkpoint with non-idempotent warning, or reports interrupted honestly when uncheckpointed', async () => {
  const { engine } = createFakeEngine(async function* (): AsyncGenerator<StreamChunk> {
    yield { type: 'text_delta', delta: 'Resumed and finished safely.' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 6, outputTokens: 6 },
      content: [{ type: 'text', text: 'Resumed and finished safely.' }],
    };
  });

  // Seed one checkpointed running task and one uncheckpointed running task
  const baseState = createInitialLoopState('bg:task-ckpt');
  await engine.checkpointStore.save('bg:task-ckpt', {
    ...baseState,
    turnCount: 2,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Continue work' }], timestamp: Date.now() - 10_000 }],
  });

  const now = Date.now();
  const origin = {
    sessionId: 'tg:dm:u1',
    channelId: 'telegram' as const,
    chatId: 'u1',
    canonicalChatId: 'u1',
    isGroup: false,
    senderId: 'u1',
    agentName: 'Agent',
  };

  await engine.stateEnv.writeFile(
    'gateway/background-tasks.json',
    JSON.stringify({
      version: 2,
      tasks: [
        {
          taskId: 'task-ckpt',
          runId: 'run-1',
          bgSessionId: 'bg:task-ckpt',
          workingDir: 'tasks/task-ckpt',
          origin,
          description: 'Checkpointed task',
          prompt: 'Continue work',
          brief: { goal: 'Continue work', requirements: 'Continue work' },
          status: 'running',
          createdAt: now - 10_000,
          startedAt: now - 9_000,
          deadlineAt: now + 60_000,
          turnsUsed: 2,
          milestones: [],
          mailbox: [],
          progressUpdatesSent: 0,
          canContinue: false,
          resumedCount: 0,
          announceStatus: 'pending',
        },
        {
          taskId: 'task-lost',
          runId: 'run-2',
          bgSessionId: 'bg:task-lost',
          workingDir: 'tasks/task-lost',
          origin,
          description: 'Uncheckpointed task',
          prompt: 'Lost work',
          brief: { goal: 'Lost work', requirements: 'Lost work' },
          status: 'running',
          createdAt: now - 10_000,
          startedAt: now - 9_000,
          deadlineAt: now + 60_000,
          turnsUsed: 0,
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

  const events: string[] = [];
  const mgr = new BackgroundTaskManager({
    engine,
    onInternalEvent: async (ev) => {
      events.push(`${ev.task.taskId}:${ev.kind}`);
      return { status: 'direct' };
    },
  });

  await mgr.restore();
  await mgr.waitForAll();

  const resumed = mgr.getTask('task-ckpt');
  const interrupted = mgr.getTask('task-lost');

  assert.equal(resumed?.status, 'completed');
  assert.equal(resumed?.resumedCount, 1);
  assert.match(resumed?.nonIdempotentWarning ?? '', /non-idempotent/i);

  assert.equal(interrupted?.status, 'interrupted');
  assert.match(interrupted?.error ?? '', /no checkpoint/i);
  assert.ok(events.includes('task-lost:interrupted'));
});

test('acceptance 8: strict cross-chat isolation prevents reading, messaging, stopping, or continuing another chat task', async () => {
  const { engine } = createFakeEngine(async function* (): AsyncGenerator<StreamChunk> {
    yield { type: 'text_delta', delta: 'done' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 4, outputTokens: 2 },
      content: [{ type: 'text', text: 'done' }],
    };
  });

  const mgr = new BackgroundTaskManager({ engine });
  const launched = await mgr.launch({
    origin: {
      sessionId: 'chat-A',
      channelId: 'telegram',
      chatId: 'A',
      canonicalChatId: 'A',
      isGroup: false,
      senderId: 'alice',
      agentName: 'Agent',
    },
    description: 'Alice private task',
    prompt: 'Confidential analysis',
  });
  assert.equal(launched.status, 'accepted');
  const taskId = launched.taskId!;

  assert.equal(mgr.getTask(taskId, { sessionId: 'chat-B' }), undefined);
  assert.equal(mgr.listTasks({ sessionId: 'chat-B' }).length, 0);

  const sendAttempt = await mgr.sendToTask(taskId, 'leak it', { sessionId: 'chat-B' });
  assert.equal(sendAttempt.sent, false);

  const stopAttempt = await mgr.stopTask(taskId, { sessionId: 'chat-B' });
  assert.equal(stopAttempt.stopped, false);

  const continueAttempt = await mgr.continueTask(taskId, 'hijack', { sessionId: 'chat-B' });
  assert.equal(continueAttempt.continued, false);

  await mgr.waitForAll();
});

test('acceptance 9: send_file path validator blocks sensitive files & directories', async () => {
  const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
  for (const forbidden of [
    '.env',
    '.env.local',
    '.git/config',
    'pkg/node_modules/x/index.js',
    '.agent-state/gateway/pairing.json',
    'server.key',
    'cert.pem',
    'creds.json',
  ]) {
    const res = await validateSendFilePath(forbidden, { env, stateEnv });
    assert.equal(res.ok, false, `expected ${forbidden} to be rejected`);
  }
});
