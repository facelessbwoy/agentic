import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import {
  BACKGROUND_TASKS_STORE_PATH,
  BackgroundTaskManager,
  BackgroundTaskStore,
  createBackgroundTaskTools,
  extractPartialResultsSummary,
  formatPendingTasksNotice,
  type BackgroundTaskRecord,
} from '../../src/gateway/backgroundTasks.js';
import {
  compareLaneEntries,
  PRIORITY_BACKGROUND,
  PRIORITY_FOREGROUND,
  PRIORITY_HEAD_START_MS,
  PRIORITY_NORMAL,
  PriorityLaneScheduler,
  SteeringGate,
} from '../../src/gateway/lanes.js';
import { buildWhatsappPromptSections } from '../../src/gateway/channels/whatsapp/prompts.js';
import { isInboundControlCommand } from '../../src/gateway/channels/inboundDebouncer.js';
import type { AgentEngine } from '../../src/loop/engine.js';
import type { LoopTerminalResult } from '../../src/loop/queryLoop.js';
import { createInitialLoopState } from '../../src/types/state.js';

function createStubEngine(
  handler: (params: { sessionId: string; input: string; signal?: AbortSignal }) => AsyncGenerator<
    unknown,
    LoopTerminalResult
  >,
): AgentEngine {
  const stateEnv = new InMemoryExecutionEnvironment();
  return {
    env: stateEnv,
    stateEnv,
    checkpointStore: {
      load: async () => null,
      save: async () => undefined,
      delete: async () => undefined,
    },
    catalog: { listAllModels: async () => [] },
    run: (params: { sessionId: string; input: string; signal?: AbortSignal }) => handler(params),
  } as unknown as AgentEngine;
}

test('compareLaneEntries applies exact 15s priority head start without starving background tasks', () => {
  const base = 100_000;
  const fg = { priority: PRIORITY_FOREGROUND, enqueuedAt: base + 10_000, sequence: 2 };
  const bgRecent = { priority: PRIORITY_BACKGROUND, enqueuedAt: base, sequence: 1 };
  // Difference is 10s, background gets -30s penalty from delta=(1 - -1)*15s => foreground wins.
  assert.ok(compareLaneEntries(fg, bgRecent, PRIORITY_HEAD_START_MS) < 0);

  // Once background has waited > 30s longer than a new foreground item (delta priority = 2 * 15s),
  // background wins to prevent starvation.
  const bgStarved = { priority: PRIORITY_BACKGROUND, enqueuedAt: base - 35_000, sequence: 1 };
  assert.ok(compareLaneEntries(bgStarved, fg, PRIORITY_HEAD_START_MS) < 0);

  // Equal priority falls back to FIFO enqueue timestamp / sequence.
  const normalA = { priority: PRIORITY_NORMAL, enqueuedAt: base, sequence: 1 };
  const normalB = { priority: PRIORITY_NORMAL, enqueuedAt: base, sequence: 2 };
  assert.ok(compareLaneEntries(normalA, normalB, PRIORITY_HEAD_START_MS) < 0);
});

test('PriorityLaneScheduler prioritizes foreground over background and summarizes overflow', async () => {
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let unblockFirst!: () => void;
  const firstHold = new Promise<void>((resolve) => {
    unblockFirst = resolve;
  });

  const scheduler = new PriorityLaneScheduler<string>({ cap: 3, maxConcurrentPerLane: 1 });
  const p1 = scheduler.enqueue('s1', {
    priority: PRIORITY_NORMAL,
    payload: 'first',
    summaryText: 'first message',
    run: async () => {
      order.push('first');
      releaseFirst();
      await firstHold;
    },
  }).promise;

  await firstStarted;

  const pBg = scheduler.enqueue('s1', {
    priority: PRIORITY_BACKGROUND,
    payload: 'bg',
    summaryText: 'bg update',
    run: async () => {
      order.push('bg');
    },
  }).promise;

  const pUnprotected = scheduler.enqueue('s1', {
    priority: PRIORITY_NORMAL,
    payload: 'unprotected',
    summaryText: 'older chatter',
    run: async () => {
      order.push('unprotected');
    },
  }).promise;

  let seenSummary: string | undefined;
  const pProtected = scheduler.enqueue('s1', {
    priority: PRIORITY_FOREGROUND,
    protectFromQueueOverflow: true,
    payload: 'fg1',
    summaryText: 'important follow-up',
    run: async (summary) => {
      seenSummary = summary;
      order.push('fg1');
    },
  }).promise;

  // Adding a 4th pending item when cap=3 should evict the oldest unprotected item ('bg' first)
  // and pass its summary to the next foreground run.
  const overflowRes = scheduler.enqueue('s1', {
    priority: PRIORITY_FOREGROUND,
    protectFromQueueOverflow: true,
    payload: 'fg2',
    summaryText: 'newest question',
    run: async () => {
      order.push('fg2');
    },
  });
  assert.equal(overflowRes.droppedCount, 1);

  unblockFirst();
  await Promise.all([p1, pBg, pUnprotected, pProtected, overflowRes.promise]);

  assert.equal(order[0], 'first');
  assert.equal(order[1], 'fg1');
  assert.ok(seenSummary && seenSummary.includes('bg update'));
  assert.equal(scheduler.getActiveLaneCount(), 0);
});

test('SteeringGate transitions accepting -> paused -> closed and returns withdrawnMail', () => {
  const gate = new SteeringGate<string>();
  assert.equal(gate.phase, 'accepting');

  assert.equal(
    gate.tryAdmit({ id: 'm1', text: 'first steer', receivedAt: 1, source: 'user', payload: 'a' }),
    true,
  );
  gate.pause();
  assert.equal(gate.phase, 'paused');
  assert.equal(
    gate.tryAdmit({ id: 'm2', text: 'blocked while paused', receivedAt: 2, source: 'user' }),
    false,
  );

  gate.resume();
  assert.equal(gate.accepting, true);
  assert.equal(
    gate.tryAdmit({ id: 'm3', text: 'second steer', receivedAt: 3, source: 'user', payload: 'b' }),
    true,
  );

  // Drain only m1/m3, then simulate race where m4 arrives before close.
  const drained = gate.drain();
  assert.deepEqual(drained.map((m) => m.id), ['m1', 'm3']);
  assert.deepEqual(gate.getConsumedIds(), ['m1', 'm3']);

  assert.equal(
    gate.tryAdmit({ id: 'm4', text: 'late steer', receivedAt: 4, source: 'user', payload: 'c' }),
    true,
  );
  const withdrawn = gate.close();
  assert.equal(gate.closed, true);
  assert.deepEqual(withdrawn.map((m) => m.id), ['m4']);
  assert.equal(
    gate.tryAdmit({ id: 'm5', text: 'after close', receivedAt: 5, source: 'user' }),
    false,
  );
});

test('BackgroundTaskStore persists records and marks orphaned active tasks interrupted on restore', async () => {
  const env = new InMemoryExecutionEnvironment();
  const sample: BackgroundTaskRecord = {
    taskId: 'task-ab12',
    runId: 'run-1',
    bgSessionId: 'bg:task-ab12',
    workingDir: 'tasks/task-ab12',
    origin: {
      sessionId: 'gw:whatsapp:256700111222@s.whatsapp.net',
      channelId: 'whatsapp',
      chatId: '256700111222@s.whatsapp.net',
      canonicalChatId: '256700111222@s.whatsapp.net',
      isGroup: false,
      senderId: '256700111222',
      agentName: 'Skye',
    },
    description: 'Build migration guide',
    prompt: 'Analyze all docs',
    brief: { goal: 'Build migration guide', requirements: 'Analyze all docs' },
    maxTurns: 20,
    timeoutMs: 60_000,
    status: 'running',
    createdAt: 1_000,
    startedAt: 1_100,
    deadlineAt: 60_000,
    turnsUsed: 3,
    milestones: [],
    mailbox: [],
    progressUpdatesSent: 0,
    canContinue: false,
    resumedCount: 0,
    announceStatus: 'pending',
  };

  const store1 = new BackgroundTaskStore(env);
  store1.upsert(sample);
  await store1.flush();

  const raw = await env.readFile(BACKGROUND_TASKS_STORE_PATH, 'utf8');
  assert.ok(raw.includes('task-ab12'));

  const engine = createStubEngine(async function* () {
    return { reason: 'completed', state: createInitialLoopState('bg'), finalText: 'ok' };
  });
  const manager = new BackgroundTaskManager({ engine, stateEnv: env, now: () => 5_000 });
  await manager.restore();

  const recovered = manager.store.get('task-ab12');
  assert.equal(recovered?.status, 'interrupted');
  assert.equal(recovered?.finishedAt, 5_000);
  assert.equal(recovered?.announceStatus, 'pending');
});

test('BackgroundTaskManager enforces per-chat cap, returns accepted immediately, settles and scopes strictly', async () => {
  let resolveWorker!: () => void;
  const workerGate = new Promise<void>((resolve) => {
    resolveWorker = resolve;
  });
  const settled: BackgroundTaskRecord[] = [];

  const engine = createStubEngine(async function* (params) {
    yield { type: 'turn_start', turnCount: 1, modelTarget: 'test/model' };
    yield {
      type: 'tool_result',
      turnCount: 1,
      call: { id: 't1', name: 'read_file', input: {} },
      message: { role: 'tool', content: [], timestamp: Date.now() },
      durationMs: 5,
      spilled: false,
    };
    await workerGate;
    return {
      reason: params.signal?.aborted ? 'aborted' : 'completed',
      state: createInitialLoopState(params.sessionId),
      finalText: 'Done reviewing everything.',
    };
  });

  const manager = new BackgroundTaskManager({
    engine,
    maxPerChat: 2,
    maxGlobal: 4,
    onInternalEvent: async (event) => {
      if (event.kind === 'settled') {
        settled.push(event.task);
        return { status: 'queued', detail: 'routed to core' };
      }
      return { status: 'skipped' };
    },
  });

  const originA = {
    sessionId: 'gw:whatsapp:dm-a',
    channelId: 'whatsapp' as const,
    chatId: 'dm-a',
    canonicalChatId: 'dm-a',
    isGroup: false,
    senderId: '111',
    agentName: 'Skye',
  };
  const originB = {
    sessionId: 'gw:whatsapp:group-b',
    channelId: 'whatsapp' as const,
    chatId: 'group-b',
    canonicalChatId: 'group-b',
    isGroup: true,
    groupName: 'G.O.A.Ts',
    senderId: '222',
    agentName: 'Skye',
  };

  const launch1 = await manager.launch({ origin: originA, description: 'Task 1', prompt: 'Do 1' });
  const launch2 = await manager.launch({ origin: originA, description: 'Task 2', prompt: 'Do 2' });
  const launch3 = await manager.launch({ origin: originA, description: 'Task 3', prompt: 'Do 3' });

  assert.equal(launch1.status, 'accepted');
  assert.equal(launch2.status, 'accepted');
  assert.equal(launch3.status, 'rejected');

  // Group B is isolated and can still launch its own task.
  const launchB = await manager.launch({ origin: originB, description: 'Group task', prompt: 'Do B' });
  assert.equal(launchB.status, 'accepted');

  // Cross-chat stop must be rejected.
  const crossStop = await manager.stopTask(launch1.taskId!, { sessionId: originB.sessionId });
  assert.equal(crossStop.stopped, false);

  // Prompt notice only reflects current chat scope.
  const noticeA = formatPendingTasksNotice(manager.listTasks({ sessionId: originA.sessionId }));
  assert.ok(noticeA && noticeA.includes(launch1.taskId!) && !noticeA.includes(launchB.taskId!));

  // Cancel task 2, then release remaining workers.
  const stopped2 = await manager.stopTask(launch2.taskId!, { sessionId: originA.sessionId });
  assert.equal(stopped2.stopped, true);
  assert.equal(stopped2.task?.status, 'canceled');

  resolveWorker();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await manager.stopAll();
  assert.ok(settled.some((t) => t.taskId === launch1.taskId));
});

test('Background task tools, debouncer, and WhatsApp prompt enforce LLM-driven plain-text updates', async () => {
  assert.equal(isInboundControlCommand('/tasks'), true);
  assert.equal(isInboundControlCommand('/continue'), true);
  assert.equal(isInboundControlCommand('/stop task-ab12'), true);

  const engine = createStubEngine(async function* (params) {
    return {
      reason: 'completed',
      state: createInitialLoopState(params.sessionId),
      finalText: 'Completed cleanly.',
    };
  });
  const manager = new BackgroundTaskManager({ engine });
  const tools = createBackgroundTaskTools({
    manager,
    origin: {
      sessionId: 'gw:whatsapp:self',
      channelId: 'whatsapp',
      chatId: 'self',
      canonicalChatId: 'self',
      isGroup: false,
      senderId: 'self',
      agentName: 'Skye',
    },
  });
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      'start_background_task',
      'send_to_task',
      'get_task_status',
      'list_background_tasks',
      'continue_background_task',
      'stop_background_task',
    ],
  );

  const sections = buildWhatsappPromptSections({
    agentName: 'Skye',
    chatId: 'self',
    isGroup: false,
    senderLabel: 'Douglas',
  });
  const bgSection = sections.find((s) => s.id === 'whatsapp_background_tasks_behavior');
  assert.ok(bgSection);
  assert.ok(bgSection.content.includes('start_background_task'));
  assert.match(bgSection.content, /do not use emoji/i);
});

test('extractPartialResultsSummary never leaks an unrelated assistant reply from an earlier user turn', () => {
  const baseCheckpoint = createInitialLoopState('gw:whatsapp:test');
  const checkpoint = {
    ...baseCheckpoint,
    messages: [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'What phone is this?' }],
        timestamp: 1,
      },
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'That looks like an iPhone 11 Pro in Midnight Green.' }],
        timestamp: 2,
      },
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'Me too lyrics by harmonize' }],
        timestamp: 3,
      },
    ],
  };
  const record: BackgroundTaskRecord = {
    taskId: 'task-test',
    runId: 'run-test',
    bgSessionId: 'bg_task-test',
    workingDir: '.',
    description: 'Me too lyrics by harmonize',
    origin: {
      sessionId: 'gw:whatsapp:test',
      channelId: 'whatsapp',
      chatId: 'test',
      canonicalChatId: 'test',
      isGroup: false,
      senderId: 'user-1',
      agentName: 'Skye',
    },
    status: 'timed_out',
    brief: {
      goal: 'Me too lyrics by harmonize',
      requirements: 'Find the lyrics.',
    },
    prompt: 'Me too lyrics by harmonize',
    maxTurns: 10,
    timeoutMs: 60_000,
    deadlineAt: 60_003,
    createdAt: 3,
    turnsUsed: 1,
    progressUpdatesSent: 0,
    milestones: [],
    mailbox: [],
    canContinue: true,
    resumedCount: 0,
    announceStatus: 'pending',
  };

  const summary = extractPartialResultsSummary({
    finalText: '',
    checkpoint,
    record,
    recentActions: [],
  });
  assert.equal(summary, undefined);
});

test('BackgroundTaskManager skips delivery rather than messaging chats directly when onInternalEvent is unset', async () => {
  const engine = createStubEngine(async function* (params) {
    return {
      reason: 'completed',
      state: createInitialLoopState(params.sessionId),
      finalText: 'Internal only result.',
    };
  });
  const manager = new BackgroundTaskManager({ engine });
  const launched = await manager.launch({
    origin: {
      sessionId: 'gw:whatsapp:no-handler',
      channelId: 'whatsapp',
      chatId: 'no-handler',
      canonicalChatId: 'no-handler',
      isGroup: false,
      senderId: 'user-1',
      agentName: 'Skye',
    },
    description: 'Isolated worker',
    prompt: 'Do isolated work',
  });
  assert.equal(launched.status, 'accepted');
  await new Promise((resolve) => setTimeout(resolve, 40));
  const record = manager.getTask(launched.taskId!);
  assert.equal(record?.status, 'completed');
  assert.equal(record?.announceStatus, 'skipped');
  assert.match(record?.announceDetail ?? '', /never send directly/i);
  await manager.stopAll();
});
