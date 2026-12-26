import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { processAndStageUpload } from '../../src/api/service/files.js';
import { buildWhatsappPromptSections } from '../../src/gateway/channels/whatsapp/prompts.js';
import { buildCoordinatorPromptSection } from '../../src/gateway/coordinatorPrompts.js';
import {
  AgentGateway,
  buildRecentChatContextExcerpt,
  createBackgroundTaskTools,
} from '../../src/gateway/index.js';
import type {
  ChannelAdapter,
  InboundEnvelope,
  OutboundMessage,
} from '../../src/gateway/types.js';
import {
  AgentEngine,
  InMemoryExecutionEnvironment,
  ModelCatalog,
  ProviderRegistry,
  ToolRegistry,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type Message,
  type StreamChunk,
} from '../../src/index.js';

async function makeTinyPngBuffer(): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 22, g: 120, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

function createFakeProvider(
  id: 'openai',
  handler: (req: LLMStreamParams) => AsyncGenerator<StreamChunk>,
): CatalogCapableProvider {
  return {
    id,
    displayName: id,
    async listModels() {
      return [
        {
          id: 'test-vision',
          provider: id,
          displayName: 'Test Vision',
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          capabilities: { streaming: true, toolCall: true, vision: true, reasoning: false },
        },
      ];
    },
    stream(req: LLMStreamParams) {
      return handler(req);
    },
  };
}

function createStubChannel(id: 'whatsapp' | 'telegram', sent: OutboundMessage[]): ChannelAdapter {
  return {
    id,
    name: id === 'whatsapp' ? 'WhatsApp' : 'Telegram',
    async start() {},
    async stop() {},
    getStatus() {
      return {
        channelId: id,
        name: id === 'whatsapp' ? 'WhatsApp' : 'Telegram',
        status: 'connected',
        dmPolicy: 'open',
        configured: true,
        updatedAt: Date.now(),
      };
    },
    async send(msg) {
      sent.push(msg);
    },
  };
}

test('handoff prompts enforce direct answers for quick/photo questions and Skye voice on handoff', () => {
  const coord = buildCoordinatorPromptSection('Skye');
  assert.match(coord.content, /Single-photo, image, screenshot, or voice-note questions/i);
  assert.match(coord.content, /ONLY hand off to `start_background_task` when YOU decide the request is genuinely big, multi-step/i);
  assert.match(coord.content, />5 steps/);
  assert.match(coord.content, /Nothing is ever handed off automatically/i);
  assert.match(coord.content, /Skye's voice/i);
  assert.doesNotMatch(coord.content, /You are the Coordinator — the single voice/i);

  const waSections = buildWhatsappPromptSections({
    agentName: 'Skye',
    chatId: '256700000001@s.whatsapp.net',
    isGroup: false,
    senderLabel: 'Alice',
  });
  const bgSection = waSections.find((s) => s.id === 'whatsapp_background_tasks_behavior');
  assert.ok(bgSection);
  assert.match(bgSection.content, /single-photo \/ screenshot questions/i);
  assert.match(bgSection.content, /ONLY call `start_background_task`/i);
  assert.match(bgSection.content, /with your photo and our chat context/i);
});

test('buildRecentChatContextExcerpt keeps originating chat context and omits view-once media & system noise', () => {
  const messages: Message[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>Internal header only</system-reminder>' },
        { type: 'text', text: 'Hey Skye, we need a migration plan for our billing service.' },
      ],
      timestamp: 1,
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Gotcha — send over the whiteboard photo and I will draft it.' }],
      timestamp: 2,
    },
    {
      role: 'user',
      content: [
        {
          type: 'image',
          mimeType: 'image/png',
          data: 'SECRET_VIEW_ONCE_BYTES',
          label: 'secret.png (view-once)',
        },
        {
          type: 'media',
          mediaKind: 'audio',
          mimeType: 'audio/ogg',
          data: 'SECRET_AUDIO_BYTES',
          filename: 'voice.ogg',
          ephemeral: true,
        },
        { type: 'text', text: 'Ignore that secret pic, focus on the notes.' },
      ],
      timestamp: 3,
    },
    {
      role: 'tool',
      content: [
        { type: 'tool_result', toolUseId: 't1', name: 'read_file', content: 'noisy tool output' },
      ],
      timestamp: 4,
    },
  ];

  const excerpt = buildRecentChatContextExcerpt({
    messages,
    agentName: 'Skye',
    replyContextText: 'Bob: Use Postgres v16',
  });
  assert.ok(excerpt);
  assert.match(excerpt, /billing service/);
  assert.match(excerpt, /Skye: Gotcha/);
  assert.match(excerpt, /Replying to: Bob: Use Postgres v16/);
  assert.match(excerpt, /View-once image omitted for privacy/);
  assert.match(excerpt, /View-once audio omitted for privacy/);
  assert.doesNotMatch(excerpt, /SECRET_VIEW_ONCE_BYTES/);
  assert.doesNotMatch(excerpt, /SECRET_AUDIO_BYTES/);
  assert.doesNotMatch(excerpt, /noisy tool output/);
  assert.doesNotMatch(excerpt, /Internal header only/);
});

test('manual start_background_task forwards non-view-once photo and recent chat context to worker (never view-once)', async () => {
  const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
  const sent: OutboundMessage[] = [];

  let workerRequestMessages: readonly Message[] | undefined;
  let coreCallCount = 0;

  const provider = createFakeProvider('openai', async function* (req): AsyncGenerator<StreamChunk> {
    const isWorker = req.messages.some(
      (m) => m.role === 'user' && m.content.some((b) => b.type === 'text' && b.text.includes('Task ID: task-')),
    );
    if (isWorker) {
      workerRequestMessages = req.messages;
      yield { type: 'text_delta', delta: 'Analyzed the whiteboard photo and built the full migration guide.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
        content: [{ type: 'text', text: 'Analyzed the whiteboard photo and built the full migration guide.' }],
      };
      return;
    }

    const step = coreCallCount++;
    if (step === 0) {
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
        content: [
          {
            type: 'tool_use',
            id: 'call_bg_1',
            name: 'start_background_task',
            input: {
              goal: 'Build billing migration guide from whiteboard photo',
              requirements: 'Turn the whiteboard notes and our earlier plan into a complete migration guide.',
            },
          },
        ],
      };
      return;
    }

    yield {
      type: 'text_delta',
      delta: 'On it — moved this to the background with your photo and our chat context.',
    };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
      content: [
        {
          type: 'text',
          text: 'On it — moved this to the background with your photo and our chat context.',
        },
      ],
    };
  });

  const registry = new ProviderRegistry();
  registry.register(provider);
  const catalog = new ModelCatalog();
  const engine = new AgentEngine({
    providerRegistry: registry,
    catalog,
    toolRegistry: new ToolRegistry(),
    env,
    stateEnv,
    defaultModelTarget: 'openai/test-vision',
  });

  const gateway = new AgentGateway({
    engine,
    defaultModelTarget: 'openai/test-vision',
    coreModelTarget: 'openai/test-vision',
    workerModelTarget: 'openai/test-vision',
  });
  await gateway.pairing.setDmPolicy('whatsapp', 'open');
  gateway.registerAdapter(createStubChannel('whatsapp', sent));

  const pngBuf = await makeTinyPngBuffer();

  const envelope: InboundEnvelope = {
    channelId: 'whatsapp',
    chatId: '256700000099@s.whatsapp.net',
    senderId: '256700000099',
    senderName: 'Sam',
    agentName: 'Skye',
    messageId: 'm-1',
    text: 'Turn this whiteboard photo into a full multi-file migration guide',
    syncedHistory: [
      {
        id: 'h-1',
        fromMe: false,
        senderId: '256700000099',
        senderName: 'Sam',
        text: 'We are moving from SQLite to Postgres v16 next sprint',
        timestamp: Date.now() - 60_000,
      },
      {
        id: 'h-2',
        fromMe: true,
        sentByBot: true,
        senderId: 'bot',
        text: 'Nice, shoot over the whiteboard photo when ready!',
        timestamp: Date.now() - 30_000,
      },
    ],
    attachments: [
      {
        filename: 'whiteboard.png',
        mimeType: 'image/png',
        data: pngBuf,
        kind: 'image',
      },
      {
        filename: 'ephemeral-selfie.png',
        mimeType: 'image/png',
        data: pngBuf,
        kind: 'image',
        viewOnce: true,
      },
    ],
  };

  await gateway.handleInbound(envelope);
  await gateway.backgroundTasks.waitForAll();

  const tasks = gateway.backgroundTasks.listTasks();
  assert.equal(tasks.length, 1);
  const task = tasks[0]!;

  assert.equal(task.attachments?.length, 1);
  assert.equal(task.attachments?.[0]?.originalName, 'whiteboard.png');
  assert.equal(JSON.stringify(task).includes('ephemeral-selfie.png'), false);

  assert.ok(task.brief.recentContext?.includes('SQLite to Postgres v16'));
  assert.ok(task.brief.recentContext?.includes('whiteboard photo'));

  assert.ok(workerRequestMessages, 'worker must have run');
  const workerUserContent = workerRequestMessages
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.content);
  const imageBlocks = workerUserContent.filter((b) => b.type === 'image');
  assert.equal(imageBlocks.length, 1, 'worker must receive exactly the non-view-once image block');
  const workerText = workerUserContent
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  assert.match(workerText, /SQLite to Postgres v16/);
  assert.match(workerText, /Staged handoff attachments/);
  assert.match(workerText, /whiteboard\.png/);
});

test('auto-promotion handoff reply sounds like Skye and includes carried photo reference', async () => {
  const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
  const sent: OutboundMessage[] = [];

  const pngBuf = await makeTinyPngBuffer();
  const staged = await processAndStageUpload({
    filename: 'diagram.png',
    mimeType: 'image/png',
    data: pngBuf,
    env,
    stateEnv,
    allowChannelMedia: true,
  });

  const provider = createFakeProvider('openai', async function* (req): AsyncGenerator<StreamChunk> {
    const isPromotedWorker = req.messages.some(
      (m) =>
        m.role === 'user' &&
        m.content.some((b) => b.type === 'text' && b.text.includes('Foreground Promotion Context')),
    );
    if (isPromotedWorker) {
      yield { type: 'text_delta', delta: 'Finished the full multi-step build.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
        content: [{ type: 'text', text: 'Finished the full multi-step build.' }],
      };
      return;
    }

    yield {
      type: 'message_complete',
      stopReason: 'tool_use',
      usage: { inputTokens: 10, outputTokens: 5 },
      content: [{ type: 'tool_use', id: 'tc1', name: 'noop_step', input: {} }],
    };
  });

  const tools = new ToolRegistry();
  tools.register({
    name: 'noop_step',
    description: 'steps once',
    isReadOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      return { content: 'ok' };
    },
  });

  const registry = new ProviderRegistry();
  registry.register(provider);
  const engine = new AgentEngine({
    providerRegistry: registry,
    catalog: new ModelCatalog(),
    toolRegistry: tools,
    env,
    stateEnv,
    defaultModelTarget: 'openai/test-vision',
  });

  const gateway = new AgentGateway({
    engine,
    defaultModelTarget: 'openai/test-vision',
    maxTurnsPerTurn: 1,
    foregroundPromoteAfterMs: 0,
  });
  await gateway.pairing.setDmPolicy('whatsapp', 'open');
  gateway.registerAdapter(createStubChannel('whatsapp', sent));

  const bgTools = createBackgroundTaskTools({
    manager: gateway.backgroundTasks,
    origin: {
      sessionId: 'gw:whatsapp:check',
      channelId: 'whatsapp',
      chatId: 'check',
      canonicalChatId: 'check',
      isGroup: false,
      senderId: 'check',
      agentName: 'Skye',
    },
    attachments: [staged],
    getRecentChatContext: () => 'User: earlier chat line',
  });
  const startTool = bgTools.find((t) => t.name === 'start_background_task')!;
  const startDesc = typeof startTool.description === 'string' ? startTool.description : startTool.description();
  assert.match(startDesc, /Do NOT use for quick questions/i);
  assert.match(startDesc, /single-photo questions/i);
  assert.match(startDesc, />5 steps/);

  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256700000111@s.whatsapp.net',
    senderId: '256700000111',
    senderName: 'Maya',
    agentName: 'Skye',
    messageId: 'promo-1',
    text: 'Analyze this diagram across all services and write docs',
    attachments: [
      { filename: 'diagram.png', mimeType: 'image/png', data: pngBuf, kind: 'image' },
    ],
  });
  await gateway.backgroundTasks.waitForAll();

  assert.equal(gateway.backgroundTasks.listTasks().length, 0, 'must never auto-promote without LLM start_background_task call');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /step limit/i);
  assert.doesNotMatch(sent[0]!.text, /Moved to background|Still on this/i);
});
