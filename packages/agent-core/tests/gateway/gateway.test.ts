import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DisconnectReason, proto, type AuthenticationState, type ConnectionState, type WAMessage } from '@whiskeysockets/baileys';
import {
  AgentEngine,
  AgentGateway,
  InMemoryExecutionEnvironment,
  LocalExecutionEnvironment,
  ModelCatalog,
  PairingStore,
  ProviderRegistry,
  SentMessageLoopGuard,
  WhatsAppChannelAdapter,
  WhatsappPollStore,
  buildWhatsappPromptSections,
  buildWhatsappSystemPrompt,
  chunkTextByLimit,
  createAgentApiService,
  createDefaultToolRegistry,
  createInboundDebouncer,
  createWhatsappGroupTranscriptTools,
  extractOutboundPollsFromText,
  formatMarkdownForWhatsapp,
  isInboundControlCommand,
  resolveInboundWhatsappMentions,
  resolveWhatsappOutboundMentions,
  selectPreferredModel,
  sendWhatsappOutbound,
  WhatsappHistoryStore,
  WHATSAPP_FORMATTING_PROMPT,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type ModelInfo,
  type OutboundMessage,
  type StreamChunk,
} from '../../src/index.js';
import {
  DEFAULT_WHATSAPP_BROWSER,
  WhatsAppChannelAdapter as DirectWhatsappAdapter,
} from '../../src/gateway/channels/whatsapp/index.js';
import { DiscordChannelAdapter } from '../../src/gateway/channels/discord/index.js';
import { TelegramChannelAdapter } from '../../src/gateway/channels/telegram/index.js';
import { GenericWebhookChannelAdapter } from '../../src/gateway/channels/webhook/index.js';
import { sanitizeDanglingCheckpoint } from '../../src/gateway/router.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeTestModel(): ModelInfo {
  return {
    provider: 'openai',
    id: 'gateway-test-model',
    displayName: 'Gateway Test Model',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    capabilities: { toolCall: true, vision: true, reasoning: false },
  };
}

function createHarnessSetup(
  streamFn: (params: LLMStreamParams) => AsyncIterable<StreamChunk>,
) {
  const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/harness-state' });
  const provider: CatalogCapableProvider = {
    id: 'openai',
    displayName: 'Mock OpenAI',
    async listModels() {
      return [makeTestModel()];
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
    defaultModelTarget: 'openai/gateway-test-model',
    enableAutoDream: false,
  });

  return { engine, env, stateEnv };
}

test('AgentGateway: deterministic session routing and strict per-session FIFO serialization', async () => {
  const executionLog: string[] = [];
  let activeForChat1 = 0;
  let maxConcurrentForChat1 = 0;

  const { engine } = createHarnessSetup(async function* (params): AsyncGenerator<StreamChunk> {
    const lastUser = [...params.messages].reverse().find((m) => m.role === 'user');
    const text =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : lastUser?.content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join(' ') ?? '';

    if (text.includes('first')) {
      activeForChat1++;
      maxConcurrentForChat1 = Math.max(maxConcurrentForChat1, activeForChat1);
      await new Promise((r) => setTimeout(r, 45));
      executionLog.push('done:first');
      activeForChat1--;
      yield { type: 'text_delta', delta: 'Reply 1' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
        content: [{ type: 'text', text: 'Reply 1' }],
      };
      return;
    }

    activeForChat1++;
    maxConcurrentForChat1 = Math.max(maxConcurrentForChat1, activeForChat1);
    executionLog.push(`saw_messages:${params.messages.length}`);
    executionLog.push('done:second');
    activeForChat1--;
    yield { type: 'text_delta', delta: 'Reply 2' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
      content: [{ type: 'text', text: 'Reply 2' }],
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({ engine, pairing });
  const replies: OutboundMessage[] = [];

  await Promise.all([
    gateway.handleInbound({
      channelId: 'telegram',
      chatId: 'chat-42',
      senderId: 'user-7',
      text: 'first message',
      reply: async (m) => {
        replies.push(m);
      },
    }),
    gateway.handleInbound({
      channelId: 'telegram',
      chatId: 'chat-42',
      senderId: 'user-7',
      text: 'second message',
      reply: async (m) => {
        replies.push(m);
      },
    }),
  ]);

  assert.equal(maxConcurrentForChat1, 1);
  assert.equal(gateway.resolveSessionId('telegram', 'chat-42'), 'gw:telegram:chat-42');
  assert.equal(executionLog[0], 'done:first');
  assert.equal(executionLog[2], 'done:second');
  // Second turn must resume checkpoint containing Turn 1 user + assistant messages.
  assert.ok(executionLog[1]?.startsWith('saw_messages:3'));
  assert.deepEqual(
    replies.map((r) => r.text),
    ['Reply 1', 'Reply 2'],
  );
});

test('PairingStore & AgentGateway: dmPolicy pairing challenges unknown sender with 6-char code and admits once approved', async () => {
  let agentInvocations = 0;
  const { engine } = createHarnessSetup(async function* (): AsyncGenerator<StreamChunk> {
    agentInvocations++;
    yield { type: 'text_delta', delta: 'Authorized response!' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
      content: [{ type: 'text', text: 'Authorized response!' }],
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  const gateway = new AgentGateway({ engine, pairing });
  const replies: OutboundMessage[] = [];

  // 1. Unknown sender triggers challenge code without running AgentEngine.
  await gateway.handleInbound({
    channelId: 'discord',
    chatId: 'dm-99',
    senderId: 'stranger-100',
    senderName: 'Alice',
    text: 'hello agent',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(agentInvocations, 0);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.text, /Pairing required/);

  const pending = await pairing.listPending('discord');
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.code.length, 6);

  // 2. Repeated message before approval reuses the same pending request without spamming.
  await gateway.handleInbound({
    channelId: 'discord',
    chatId: 'dm-99',
    senderId: 'stranger-100',
    text: 'hello again',
    reply: async (m) => {
      replies.push(m);
    },
  });
  assert.equal(agentInvocations, 0);
  assert.equal(replies.length, 1);

  // 3. Approve in PairingStore -> persists across reloads -> subsequent turn runs AgentEngine.
  const approved = await pairing.approvePairing('discord', pending[0]!.code);
  assert.equal(approved.approved, true);

  const reloadedStore = new PairingStore(engine.stateEnv);
  const gatewayReloaded = new AgentGateway({ engine, pairing: reloadedStore });
  await gatewayReloaded.handleInbound({
    channelId: 'discord',
    chatId: 'dm-99',
    senderId: 'stranger-100',
    text: 'now run this',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(agentInvocations, 1);
  assert.equal(replies[1]!.text, 'Authorized response!');
});

test('AgentGateway: stages inbound media via Phase 9A, screens spoofed archives, and sends files only via explicit send_file', async () => {
  let sawImageBlock = false;
  let sawSpoofNotice = false;
  let callIndex = 0;

  const { engine, env } = createHarnessSetup(async function* (params): AsyncGenerator<StreamChunk> {
    callIndex++;
    if (callIndex === 1) {
      const lastUser = [...params.messages].reverse().find((m) => m.role === 'user');
      if (Array.isArray(lastUser?.content)) {
        for (const block of lastUser.content) {
          if (block.type === 'image') sawImageBlock = true;
          if (block.type === 'text' && block.text.includes('could not be processed')) {
            sawSpoofNotice = true;
          }
        }
      }
      await env.writeFile('reports/result.csv', 'col1,col2\n1,2\n');
      yield {
        type: 'message_complete',
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
        content: [
          {
            type: 'tool_use',
            id: 'call_send_csv',
            name: 'send_file',
            input: { path: 'reports/result.csv', caption: 'Report ready' },
          },
        ],
      };
      return;
    }
    yield { type: 'text_delta', delta: 'Generated reports/result.csv for you.' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
      content: [{ type: 'text', text: 'Generated reports/result.csv for you.' }],
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('telegram', 'open');
  const gateway = new AgentGateway({ engine, pairing });
  const replies: OutboundMessage[] = [];

  await gateway.handleInbound({
    channelId: 'telegram',
    chatId: 'chat-files',
    senderId: 'user-1',
    text: 'Analyze the image and build a CSV',
    attachments: [
      { filename: 'photo.png', mimeType: 'image/png', data: ONE_PIXEL_PNG },
      // Spoofed Windows PE executable renamed to `.zip` must be rejected cleanly by Phase 9A!
      {
        filename: 'run.exe.zip',
        mimeType: 'application/zip',
        data: Buffer.from('MZfake-pe-executable'),
      },
    ],
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(sawImageBlock, true);
  assert.equal(sawSpoofNotice, true);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.text, 'Generated reports/result.csv for you.');
  assert.equal(replies[0]!.attachments?.length, 1);
  assert.equal(replies[0]!.attachments?.[0]?.filename, 'result.csv');
  assert.equal(replies[0]!.attachments?.[0]?.path, 'reports/result.csv');
  assert.equal(replies[0]!.attachments?.[0]?.caption, 'Report ready');
});

test('WhatsAppChannelAdapter: formats XXXX-XXXX pairing codes, blocks outbound echo loops while admitting self-chat, and clears auth on loggedOut', async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'wa-test-'));
  try {
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const sentPayloads: Array<{ jid: string; payload: unknown }> = [];
    let reqPhoneSeen = '';

    const mockSock = {
      ev: {
        on(event: string, listener: (arg: unknown) => void) {
          handlers[event] ??= [];
          handlers[event]!.push(listener);
        },
      },
      user: { id: '14155550199:1@s.whatsapp.net' },
      requestPairingCode: async (digits: string) => {
        reqPhoneSeen = digits;
        return 'ABCD1234';
      },
      sendMessage: async (jid: string, payload: unknown) => {
        sentPayloads.push({ jid, payload });
        return { key: { id: `agent-msg-${sentPayloads.length}`, remoteJid: jid, fromMe: true } } as WAMessage;
      },
      end: () => {},
    };

    let turns = 0;
    const { engine } = createHarnessSetup(async function* (): AsyncGenerator<StreamChunk> {
      turns++;
      yield { type: 'text_delta', delta: 'Self-chat reply!' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
        content: [{ type: 'text', text: 'Self-chat reply!' }],
      };
    });
    const pairing = new PairingStore(engine.stateEnv);
    const gateway = new AgentGateway({ engine, pairing });
    const realStateEnv = new InMemoryExecutionEnvironment({ cwd: stateRoot });

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv: realStateEnv,
      debounceMs: 0,
      pairing,
      qrRenderer: async (qr) => `data:image/png;base64,${Buffer.from(qr).toString('base64')}`,
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () => {
        setTimeout(() => {
          for (const h of handlers['connection.update'] ?? []) {
            h({ connection: 'connecting', qr: '2@mock-qr-token' } satisfies Partial<ConnectionState>);
          }
        }, 5);
        return mockSock as unknown as never;
      },
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);

    assert.equal(DEFAULT_WHATSAPP_BROWSER[1], 'Chrome');
    assert.ok(DirectWhatsappAdapter);

    const pairRes = await wa.startPairing('+1 (415) 555-0199');
    assert.equal(reqPhoneSeen, '14155550199');
    assert.equal(pairRes.pairingCode, 'ABCD-1234');
    assert.ok(pairRes.qrDataUrl?.startsWith('data:image/png;base64,'));
    assert.equal(wa.getStatus().status, 'pairing');

    // Simulate link completed (`connection: 'open'`).
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }
    assert.equal(wa.getStatus().status, 'connected');
    assert.equal(wa.getStatus().pairingCode, undefined);

    // 1. Human self-chat message ("Message Yourself") -> accepted!
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'human-self-1',
              remoteJid: '14155550199@s.whatsapp.net',
              fromMe: true,
            },
            message: { conversation: 'Hi from myself' },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(turns, 1);
    assert.equal(sentPayloads.length, 1);

    // 2. Echo of the agent's own sent message (`agent-msg-1`, `fromMe: true`) -> MUST BE IGNORED!
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'agent-msg-1',
              remoteJid: '14155550199@s.whatsapp.net',
              fromMe: true,
            },
            message: { conversation: 'Self-chat reply!' },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(turns, 1);

    // 3. `DisconnectReason.loggedOut` resets state cleanly.
    for (const h of handlers['connection.update'] ?? []) {
      h({
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } as unknown as Error },
      });
    }
    assert.equal(wa.getStatus().status, 'disconnected');

    // 4. QR Login -> creds.update flush -> 515 restartRequired -> replacement socket open -> connected.
    let socketCount = 0;
    let credsFlushedBeforeSecondSocket = false;
    let credsSaved = false;
    const qrWa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv: realStateEnv,
      pairing,
      qrRenderer: async (qr) => `data:image/png;base64,qr:${qr}`,
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {
          await new Promise((r) => setTimeout(r, 40));
          credsSaved = true;
        },
      }),
      socketFactory: async () => {
        socketCount++;
        const localHandlers: Record<string, ((arg: unknown) => void)[]> = {};
        if (socketCount === 2) {
          credsFlushedBeforeSecondSocket = credsSaved;
        }
        setTimeout(() => {
          if (socketCount === 1 || socketCount >= 3) {
            for (const h of localHandlers['connection.update'] ?? []) {
              h({ qr: '2@wa-qr-1' } satisfies Partial<ConnectionState>);
            }
          } else {
            for (const h of localHandlers['connection.update'] ?? []) {
              h({ connection: 'open' } satisfies Partial<ConnectionState>);
            }
          }
        }, 5);
        return {
          ev: {
            on(event: string, listener: (arg: unknown) => void) {
              localHandlers[event] ??= [];
              localHandlers[event]!.push(listener);
            },
          },
          user: { id: '256760997092:1@s.whatsapp.net' },
          requestPairingCode: async () => {
            throw new Error('bad-request');
          },
          sendMessage: mockSock.sendMessage,
          end: () => {},
          __emit: (event: string, arg: unknown) => {
            for (const h of localHandlers[event] ?? []) h(arg);
          },
        } as unknown as never;
      },
    });

    await qrWa.setModelTarget('openai/gateway-test-model');
    const qrRes = await qrWa.startQrLogin('pairing');
    assert.equal(qrRes.qrDataUrl, 'data:image/png;base64,qr:2@wa-qr-1');
    assert.equal(qrWa.getStatus().status, 'pairing');

    // Simulate phone scanning QR -> creds.update + 515 restartRequired.
    const activeSock = (qrWa as unknown as { sock: { __emit: (e: string, a: unknown) => void } }).sock;
    activeSock.__emit('creds.update', {});
    activeSock.__emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } as unknown as Error },
    });

    await new Promise((r) => setTimeout(r, 380));
    assert.equal(socketCount, 2);
    assert.equal(credsFlushedBeforeSecondSocket, true);
    assert.equal(qrWa.getStatus().status, 'connected');
    assert.equal(qrWa.getStatus().qrDataUrl, undefined);

    // 5. Failed requestPairingCode leaves status cleanly in 'error' (never stuck on 'pairing').
    await assert.rejects(() => qrWa.startPairing('+256760997092'), /bad-request/i);
    assert.equal(qrWa.getStatus().status, 'error');
    assert.equal(qrWa.getStatus().pairingCode, undefined);
    await qrWa.stop();
  } finally {
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Telegram, Discord, Generic HMAC Webhook, OpenAPI Auto-Connector & Gateway HTTP routes end-to-end', async () => {
  // Spin up a local mock OpenAPI service server to test OpenAPI Auto-Connector tool synthesis & execution.
  const openApiServer = createServer((req, res) => {
    if (req.url === '/openapi.json') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Weather Mock API', version: '1.0.0' },
          paths: {
            '/forecast/{city}': {
              get: {
                operationId: 'getForecast',
                summary: 'Get city forecast',
                parameters: [{ name: 'city', in: 'path', required: true, schema: { type: 'string' } }],
              },
            },
          },
        }),
      );
      return;
    }
    if (req.url?.startsWith('/forecast/')) {
      const authHeader = req.headers.authorization;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ city: req.url.split('/').pop(), authHeader, tempC: 22 }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => openApiServer.listen(0, '127.0.0.1', resolve));
  const openApiAddr = openApiServer.address() as { port: number };
  const openApiBase = `http://127.0.0.1:${openApiAddr.port}`;

  const { engine } = createHarnessSetup(async function* (params): AsyncGenerator<StreamChunk> {
    const lastUser = [...params.messages].reverse().find((m) => m.role === 'user');
    const txt =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : lastUser?.content.map((b) => (b.type === 'text' ? b.text : '')).join(' ') ?? '';
    const replyText = `Echo: ${txt}`;
    yield { type: 'text_delta', delta: replyText };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
      content: [{ type: 'text', text: replyText }],
    };
  });

  const service = createAgentApiService({
    engine,
    apiKeys: ['sk-test-admin'],
    allowPrivateExtensionUrls: true,
  });
  const srvInfo = await service.start(0, '127.0.0.1');

  try {
    // 1. Chunker sanity across Telegram & Discord limits
    assert.equal(chunkTextByLimit('a'.repeat(4_500), 2_000).length, 3);
    assert.equal(chunkTextByLimit('b'.repeat(5_000), 4_096).length, 2);

    // 2. Gateway status lists all 4 channels initially disconnected
    const statusRes = await fetch(`${srvInfo.url}/v1/gateway/status`, {
      headers: { authorization: 'Bearer sk-test-admin' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      channels: Array<{ channelId: string; status: string }>;
    };
    assert.deepEqual(
      statusJson.channels.map((c) => c.channelId).sort(),
      ['discord', 'telegram', 'webhook', 'whatsapp'],
    );

    // 3. Configure Webhook channel with HMAC secret and verify secret masking
    const connectWh = await fetch(`${srvInfo.url}/v1/gateway/channels/webhook/connect`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-test-admin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ secret: 'super-secret-hmac-key', dmPolicy: 'open' }),
    });
    assert.equal(connectWh.status, 200);
    const whBody = (await connectWh.json()) as {
      channel: { status: string; maskedConfig?: { secret?: string } };
    };
    assert.equal(whBody.channel.status, 'connected');
    assert.ok(whBody.channel.maskedConfig?.secret?.includes('***'));
    assert.ok(!whBody.channel.maskedConfig?.secret?.includes('super-secret'));

    // 4. Reject forged webhook signature with 401; accept valid HMAC-SHA256 signature without Bearer key!
    const payloadStr = JSON.stringify({ chatId: 'wh-1', senderId: 'svc-a', text: 'Ping webhook' });
    const badWh = await fetch(`${srvInfo.url}/v1/gateway/webhooks/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': 'sha256=' + '0'.repeat(64) },
      body: payloadStr,
    });
    assert.equal(badWh.status, 401);

    const validSig = createHmac('sha256', 'super-secret-hmac-key').update(payloadStr).digest('hex');
    const goodWh = await fetch(`${srvInfo.url}/v1/gateway/webhooks/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': `sha256=${validSig}` },
      body: payloadStr,
    });
    assert.equal(goodWh.status, 200);
    const goodWhJson = (await goodWh.json()) as { ok: boolean; reply: { text: string } };
    assert.equal(goodWhJson.ok, true);
    assert.equal(goodWhJson.reply.text, 'Echo: Ping webhook');

    // 5. OpenAPI Auto-Connector registers live executable tools and cleanly masks token
    const connRes = await fetch(`${srvInfo.url}/v1/gateway/connectors/connect`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-test-admin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        type: 'openapi',
        name: 'weather',
        url: `${openApiBase}/openapi.json`,
        token: 'api_secret_token_999',
      }),
    });
    assert.equal(connRes.status, 201);
    const connJson = (await connRes.json()) as {
      connector: { id: string; tools: string[]; maskedConfig?: { token?: string } };
    };
    assert.deepEqual(connJson.connector.tools, ['weather__getForecast']);
    assert.ok(!connJson.connector.maskedConfig?.token?.includes('999') || connJson.connector.maskedConfig.token.includes('***'));

    const registeredTool = engine.toolRegistry.get('weather__getForecast');
    assert.ok(registeredTool);
    const toolOut = await registeredTool!.execute(
      { city: 'Tokyo' },
      { sessionId: 'test', toolUseId: 'tu_1', env: engine.env },
    );
    assert.match(toolOut.content, /Tokyo/);
    assert.match(toolOut.content, /Bearer api_secret_token_999/);

    // 6. Disconnect connector removes its tool cleanly
    const delRes = await fetch(
      `${srvInfo.url}/v1/gateway/connectors/${encodeURIComponent(connJson.connector.id)}`,
      {
        method: 'DELETE',
        headers: { authorization: 'Bearer sk-test-admin' },
      },
    );
    assert.equal(delRes.status, 200);
    assert.equal(engine.toolRegistry.has('weather__getForecast'), false);

    // 7. Adapter-level checks for Telegram webhook + Discord MESSAGE_CREATE bot suppression
    const pairing = new PairingStore(engine.stateEnv);
    await pairing.setDmPolicy('telegram', 'open');
    await pairing.setDmPolicy('discord', 'open');
    const gw = new AgentGateway({ engine, pairing });
    const tgSent: string[] = [];
    const tgAdapter = new TelegramChannelAdapter({
      gateway: gw,
      stateEnv: engine.stateEnv,
      pairing,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/getMe')) {
          return new Response(JSON.stringify({ ok: true, result: { id: 1, username: 'agent_bot' } }));
        }
        if (u.endsWith('/sendMessage')) {
          tgSent.push(String(init?.body ?? ''));
          return new Response(JSON.stringify({ ok: true, result: {} }));
        }
        return new Response('{}');
      },
    });
    gw.registerAdapter(tgAdapter);
    await tgAdapter.configureAndStart({
      botToken: '123:TG_TOKEN',
      mode: 'webhook',
      webhookSecret: 'tg-wh-sec',
    });
    await tgAdapter.handleWebhookUpdate(
      {
        update_id: 1,
        message: { message_id: 10, chat: { id: 555, type: 'private' }, from: { id: 777 }, text: 'Hi TG' },
      },
      'tg-wh-sec',
    );
    assert.equal(tgSent.length, 1);
    assert.match(tgSent[0]!, /Echo: Hi TG/);

    const dcSent: string[] = [];
    const dcAdapter = new DiscordChannelAdapter({
      gateway: gw,
      stateEnv: engine.stateEnv,
      pairing,
      wsFactory: () => ({
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () => {},
        close: () => {},
      }),
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/users/@me')) {
          return new Response(JSON.stringify({ id: 'bot-1', username: 'AgentDiscord' }));
        }
        if (u.includes('/channels/') && u.endsWith('/messages')) {
          dcSent.push(String(init?.body ?? ''));
          return new Response(JSON.stringify({ id: 'm-out' }));
        }
        return new Response('{}');
      },
    });
    gw.registerAdapter(dcAdapter);
    await dcAdapter.configureAndStart({ botToken: 'DC_BOT_TOKEN' });
    // Bot author ignored:
    await dcAdapter.handleMessageCreate({
      id: 'm1',
      channel_id: 'chan-1',
      content: 'ignore me',
      author: { id: 'other-bot', bot: true },
    });
    assert.equal(dcSent.length, 0);
    // Human author handled:
    await dcAdapter.handleMessageCreate({
      id: 'm2',
      channel_id: 'chan-1',
      content: 'hello discord',
      author: { id: 'human-1', username: 'Bob', bot: false },
    });
    assert.equal(dcSent.length, 1);
    assert.match(dcSent[0]!, /Echo: hello discord/);

    // Silence unused import lint
    assert.ok(GenericWebhookChannelAdapter);
  } finally {
    await service.stop();
    await new Promise<void>((resolve) => openApiServer.close(() => resolve()));
  }
});

test('selectPreferredModel skips safety-guard/utility models and picks conversational tool model', () => {
  const picked = selectPreferredModel([
    {
      provider: 'nvidia',
      id: 'bigcode/starcoder2-15b',
      displayName: 'starcoder2-15b',
      capabilities: { reasoning: false, toolCall: false },
    },
    {
      provider: 'nvidia',
      id: 'nvidia/llama-3.1-nemotron-safety-guard-8b-v3',
      displayName: 'safety-guard',
      capabilities: { reasoning: false, toolCall: false },
    },
    {
      provider: 'nvidia',
      id: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      displayName: 'Nemotron 3.5 Super VL 120B',
      capabilities: { reasoning: true, toolCall: true, vision: true },
    },
  ]);
  assert.equal(picked?.id, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
});

test('AgentGateway never attaches .agent-state internal files and WhatsApp resolves LID <-> PN allowlist', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'gw-wa-lid-'));
  const stateDir = path.join(rootDir, '.agent-state');
  try {
    const env = new LocalExecutionEnvironment({ cwd: rootDir });
    const stateEnv = new LocalExecutionEnvironment({ cwd: stateDir });
    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(): AsyncGenerator<StreamChunk> {
        // Simulate internal state writes inside stateEnv during the turn
        await stateEnv.writeFile('.agent/memory/.consolidation.json', '{"ok":true}');
        await stateEnv.writeFile('gateway/whatsapp-auth/default/message-secret-29038894661664@lid.json', '{}');
        yield { type: 'text_delta', delta: 'Hi there! Ready to help.' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 6 },
          content: [{ type: 'text', text: 'Hi there! Ready to help.' }],
        };
      },
    };
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });
    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'allowlist');
    await pairing.addToAllowlist('whatsapp', '+256700111222');

    const gateway = new AgentGateway({ engine, pairing });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const sentPayloads: Array<{ jid: string; payload: { text?: string; document?: unknown } }> = [];

    const mockSock = {
      ev: {
        on(event: string, listener: (arg: unknown) => void) {
          handlers[event] ??= [];
          handlers[event]!.push(listener);
        },
      },
      user: { id: '256760997092:1@s.whatsapp.net' },
      signalRepository: {
        lidMapping: {
          getPNForLID: async (lid: string) =>
            lid === '29038894661664@lid' ? '256700111222@s.whatsapp.net' : null,
        },
      },
      requestPairingCode: async () => 'ABCD1234',
      sendMessage: async (jid: string, payload: { text?: string; document?: unknown }) => {
        sentPayloads.push({ jid, payload });
        return { key: { id: `out-${sentPayloads.length}`, remoteJid: jid, fromMe: true } } as WAMessage;
      },
      end: () => {},
    };

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      debounceMs: 0,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () => mockSock as unknown as never,
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'inbound-lid-1',
              remoteJid: '29038894661664@lid',
              fromMe: false,
            },
            message: { conversation: 'Hi skye' },
          },
        ],
      });
    }

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0]!.jid, '29038894661664@lid');
    assert.equal(sentPayloads[0]!.payload.text, 'Hi there! Ready to help.');
    assert.equal(sentPayloads[0]!.payload.document, undefined);
    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('formatMarkdownForWhatsapp converts headings, tables, LaTeX, links, bold/strike while preserving code and currency', () => {
  const sample = [
    '---',
    '',
    '## Item 1: CRT Television & Brightness Control',
    '',
    '### Given Data',
    '| Quantity | Value |',
    '|---|---|',
    '| Velocity | $v = 4.85 \\times 10^7 \\text{ m/s}$ |',
    "| Planck's constant | $h = 6.63 \\times 10^{-34} \\text{ J s}$ |",
    '| Work function | $\\phi = 1.46 \\text{ eV}$ |',
    '',
    'Check **bold**, ~~old~~, ***both***, and [Google](https://google.com).',
    'Price is $50 and $60.',
    '```ts',
    'const x = "**keep_me**";',
    '```',
  ].join('\n');

  const out = formatMarkdownForWhatsapp(sample);
  assert.ok(!out.includes('## '));
  assert.ok(!out.includes('### '));
  assert.ok(!out.includes('|---|'));
  assert.ok(!out.includes('\\times'));
  assert.ok(!out.includes('\\text{'));
  assert.ok(!out.includes('[Google](https://google.com)'));
  assert.ok(!out.includes('**bold**'));
  assert.ok(!out.includes('~~old~~'));

  assert.ok(out.includes('─────────────'));
  assert.ok(out.includes('*Item 1: CRT Television & Brightness Control*'));
  assert.ok(out.includes('*Given Data*'));
  assert.ok(out.includes('- *Velocity:* v = 4.85 × 10⁷ m/s'));
  assert.ok(out.includes("- *Planck's constant:* h = 6.63 × 10⁻³⁴ J s"));
  assert.ok(out.includes('- *Work function:* φ = 1.46 eV'));
  assert.ok(out.includes('*bold*, ~old~, *_both_*'));
  assert.ok(out.includes('Google: https://google.com'));
  assert.ok(out.includes('Price is $50 and $60.'));
  assert.ok(out.includes('const x = "**keep_me**";'));
});

test('AgentGateway injects WHATSAPP_FORMATTING_PROMPT for WhatsApp turns and sanitizes outbound replies', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'wa-format-test-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'workspace') });
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    let sawWhatsappPrompt = false;

    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(params): AsyncGenerator<StreamChunk> {
        const fullPrompt = `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`;
        if (fullPrompt.includes('WhatsApp Formatting Rules') && (params.cacheableSystemPrompt ?? '').includes('WhatsApp Formatting Rules')) {
          sawWhatsappPrompt = true;
        }
        yield { type: 'text_delta', delta: '## Summary\n**Done** with $E = mc^2$' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 8 },
          content: [{ type: 'text', text: '## Summary\n**Done** with $E = mc^2$' }],
        };
      },
    };
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');
    const gateway = new AgentGateway({ engine, pairing });
    const sentPayloads: Array<{ jid: string; payload: { text?: string } }> = [];

    const mockSock = {
      ev: { on: () => {} },
      user: { id: '256760997092:1@s.whatsapp.net' },
      requestPairingCode: async () => 'ABCD1234',
      sendMessage: async (jid: string, payload: { text?: string }) => {
        sentPayloads.push({ jid, payload });
        return { key: { id: 'wa-fmt-1', remoteJid: jid, fromMe: true } } as WAMessage;
      },
      end: () => {},
    };

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () => mockSock as unknown as never,
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();

    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '256787400229@s.whatsapp.net',
      senderId: '256787400229',
      text: 'Explain',
    });

    assert.equal(sawWhatsappPrompt, true);
    assert.ok(WHATSAPP_FORMATTING_PROMPT.includes('NO Markdown tables'));
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0]!.payload.text, '*Summary*\n*Done* with E = mc²');
    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('WhatsApp group separation: mention/reply gating, group+sender allowlist, speaker attribution, LID DM unification & scoped memory isolation', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'wa-group-sep-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'workspace') });
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });

    const seenCalls: Array<{
      systemPrompt: string;
      messages: LLMStreamParams['messages'];
    }> = [];

    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(params): AsyncGenerator<StreamChunk> {
        seenCalls.push({
          systemPrompt: `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`,
          messages: params.messages,
        });
        yield { type: 'text_delta', delta: `Reply #${seenCalls.length}` };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 12, outputTokens: 6 },
          content: [{ type: 'text', text: `Reply #${seenCalls.length}` }],
        };
      },
    };
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });

    // Seed global memory and a 1:1 DM memory to verify neither leaks into the group chat.
    await engine.memoryManager.store.writeIndex('- Global secret should not appear in WhatsApp group');
    const dmMemory = engine.createScopedMemoryManager('whatsapp_dm_256700111222@s.whatsapp.net');
    await dmMemory.store.writeIndex('- Private DM note: Douglas prefers metric units');

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'allowlist');
    await pairing.addToAllowlist('whatsapp', '+256700111222');
    await pairing.addToAllowlist('whatsapp', '+256700333444');
    await pairing.addToGroupAllowlist('whatsapp', '+256700111222');
    await pairing.addToGroupAllowlist('whatsapp', '+256700333444');
    // Group starts NOT allowlisted; should be recorded in observedGroups silently.

    const gateway = new AgentGateway({ engine, pairing });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const sentPayloads: Array<{ jid: string; text?: string }> = [];

    const mockSock = {
      ev: {
        on(event: string, listener: (arg: unknown) => void) {
          handlers[event] ??= [];
          handlers[event]!.push(listener);
        },
      },
      user: {
        id: '256760997092:1@s.whatsapp.net',
        lid: '999888777666@lid',
      },
      signalRepository: {
        lidMapping: {
          getPNForLID: async (lid: string) =>
            lid === '29038894661664@lid' ? '256700111222@s.whatsapp.net' : null,
        },
      },
      groupMetadata: async (jid: string) =>
        jid === '120363000111@g.us' ? { id: jid, subject: 'G.O.A.Ts' } : null,
      requestPairingCode: async () => 'ABCD1234',
      sendMessage: async (jid: string, payload: { text?: string }) => {
        sentPayloads.push({ jid, text: payload.text });
        return { key: { id: `bot-msg-${sentPayloads.length}`, remoteJid: jid, fromMe: true } } as WAMessage;
      },
      end: () => {},
    };

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      debounceMs: 0,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () => mockSock as unknown as never,
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    const emitMsg = async (msg: WAMessage) => {
      for (const h of handlers['messages.upsert'] ?? []) {
        h({ type: 'notify', messages: [msg] });
      }
      await new Promise((r) => setTimeout(r, 90));
    };

    // 1. Unmentioned message in unapproved group -> ignored silently, observedGroups populated
    await emitMsg({
      key: {
        id: 'g-1',
        remoteJid: '120363000111@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: 'Hey everyone, good morning!' },
    });
    assert.equal(seenCalls.length, 0);
    assert.equal(sentPayloads.length, 0);
    const observed = await pairing.listObservedGroups('whatsapp');
    assert.equal(observed.length, 1);
    assert.equal(observed[0]!.name, 'G.O.A.Ts');

    // 2. Mentioned in unapproved group -> silently ignored (no pairing challenge spam in group)
    await emitMsg({
      key: {
        id: 'g-2',
        remoteJid: '120363000111@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: {
        extendedTextMessage: {
          text: '@999888777666 help here',
          contextInfo: { mentionedJid: ['999888777666@lid'] },
        },
      },
    });
    assert.equal(seenCalls.length, 0);
    assert.equal(sentPayloads.length, 0);

    // 3. Approve group, then unapproved sender mentions Skye -> still silently rejected
    await pairing.allowGroup('whatsapp', '120363000111@g.us');
    await emitMsg({
      key: {
        id: 'g-3',
        remoteJid: '120363000111@g.us',
        participant: '256799999999@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Stranger',
      message: {
        extendedTextMessage: {
          text: '@Skye answer me',
          contextInfo: { mentionedJid: ['999888777666@lid'] },
        },
      },
    });
    assert.equal(seenCalls.length, 0);
    assert.equal(sentPayloads.length, 0);

    // 4. Approved sender mentions bot via LID inside allowlisted group -> accepted!
    await emitMsg({
      key: {
        id: 'g-4',
        remoteJid: '120363000111@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: {
        extendedTextMessage: {
          text: 'Do u know what we are in?',
          contextInfo: { mentionedJid: ['999888777666@lid'] },
        },
      },
    });
    assert.equal(seenCalls.length, 1);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0]!.jid, '120363000111@g.us');
    assert.ok(seenCalls[0]!.systemPrompt.includes('Conversation Type: WhatsApp Group Chat'));
    assert.ok(seenCalls[0]!.systemPrompt.includes('Group Name: G.O.A.Ts'));
    assert.ok(seenCalls[0]!.systemPrompt.includes('Your WhatsApp identity/name: *Skye*'));
    assert.ok(seenCalls[0]!.systemPrompt.includes('<example type="good-casual-group-question">'));
    assert.ok(!seenCalls[0]!.systemPrompt.includes('Private DM note'));
    assert.ok(!seenCalls[0]!.systemPrompt.includes('Global secret'));
    const g4Text = seenCalls[0]!.messages[0]!.content;
    assert.ok(
      typeof g4Text !== 'string' &&
        g4Text.some((b) => b.type === 'text' && b.text.includes('[Douglas (256700111222)]: Do u know what we are in?')),
    );

    // 5. Second approved group member quote-replies to Skye's message -> shares group history with speaker label
    await emitMsg({
      key: {
        id: 'g-5',
        remoteJid: '120363000111@g.us',
        participant: '256700333444@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Alice',
      message: {
        extendedTextMessage: {
          text: 'Let us solve Item 1 together',
          contextInfo: {
            stanzaId: 'bot-msg-1',
            participant: '256760997092@s.whatsapp.net',
          },
        },
      },
    });
    assert.equal(seenCalls.length, 2);
    // Shared group session now has turn 1 user + turn 1 assistant + turn 2 user = 3 messages
    assert.equal(seenCalls[1]!.messages.length, 3);
    const aliceBlocks = seenCalls[1]!.messages[2]!.content;
    assert.ok(
      typeof aliceBlocks !== 'string' &&
        aliceBlocks.some((b) => b.type === 'text' && b.text.includes('[Alice (256700333444)]: Let us solve Item 1 together')),
    );

    // 6. Douglas 1:1 DM via @lid and then via @s.whatsapp.net -> unified single DM session + DM memory loaded!
    await emitMsg({
      key: {
        id: 'dm-1',
        remoteJid: '29038894661664@lid',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: 'DM message via LID' },
    });
    assert.equal(seenCalls.length, 3);
    assert.equal(sentPayloads[2]!.jid, '29038894661664@lid');
    assert.ok(seenCalls[2]!.systemPrompt.includes('Conversation Type: Private 1-to-1 Direct Message'));
    assert.ok(seenCalls[2]!.systemPrompt.includes('Private DM note: Douglas prefers metric units'));
    // Must NOT include group messages
    assert.equal(seenCalls[2]!.messages.length, 1);

    await emitMsg({
      key: {
        id: 'dm-2',
        remoteJid: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: 'DM message via PN' },
    });
    assert.equal(seenCalls.length, 4);
    assert.equal(sentPayloads[3]!.jid, '256700111222@s.whatsapp.net');
    // Resumed the exact same unified DM session (user1 + assistant1 + user2 = 3 messages)
    assert.equal(seenCalls[3]!.messages.length, 3);

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gateway HTTP API manages groupPolicy and allowedGroups alongside DM pairing', async () => {
  const { engine } = createHarnessSetup(async function* (): AsyncGenerator<StreamChunk> {
    yield { type: 'text_delta', delta: 'ok' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
      content: [{ type: 'text', text: 'ok' }],
    };
  });

  const service = createAgentApiService({ engine, apiKeys: ['sk-group-test'] });
  const srvInfo = await service.start(0, '127.0.0.1');

  try {
    const baseUrl = srvInfo.url;
    const headers = {
      authorization: 'Bearer sk-group-test',
      'Content-Type': 'application/json',
    };

    const allowRes = await fetch(`${baseUrl}/v1/gateway/pairing/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        channelId: 'whatsapp',
        action: 'allow_group',
        chatId: '120363999888@g.us',
        groupName: 'G.O.A.Ts',
      }),
    });
    assert.equal(allowRes.status, 200);

    const policyRes = await fetch(`${baseUrl}/v1/gateway/pairing/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        channelId: 'whatsapp',
        action: 'group_policy',
        groupPolicy: 'allowlist',
      }),
    });
    assert.equal(policyRes.status, 200);

    const listRes = await fetch(`${baseUrl}/v1/gateway/pairing`, { headers });
    const snapshot = (await listRes.json()) as {
      policies: Array<{
        channelId: string;
        groupPolicy: string;
        allowedGroups: Array<{ chatId: string; name?: string }>;
      }>;
    };
    const waPolicy = snapshot.policies.find((p) => p.channelId === 'whatsapp');
    assert.ok(waPolicy);
    assert.equal(waPolicy.groupPolicy, 'allowlist');
    assert.equal(waPolicy.allowedGroups.length, 1);
    assert.equal(waPolicy.allowedGroups[0]!.chatId, '120363999888@g.us');
    assert.equal(waPolicy.allowedGroups[0]!.name, 'G.O.A.Ts');

    const removeRes = await fetch(`${baseUrl}/v1/gateway/pairing/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        channelId: 'whatsapp',
        action: 'remove_group',
        chatId: '120363999888@g.us',
      }),
    });
    assert.equal(removeRes.status, 200);
  } finally {
    await service.stop();
  }
});

test('WhatsApp agentName persists in whatsapp-meta.json, updates botUsername and @mention matching live', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'wa-agent-name-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'workspace') });
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    const seenPrompts: string[] = [];

    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(params): AsyncGenerator<StreamChunk> {
        seenPrompts.push(`${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`);
        yield { type: 'text_delta', delta: 'Hey there!' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 8, outputTokens: 4 },
          content: [{ type: 'text', text: 'Hey there!' }],
        };
      },
    };
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');
    await pairing.setGroupPolicy('whatsapp', 'open');
    const gateway = new AgentGateway({ engine, pairing });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const sentPayloads: Array<{ jid: string; payload: unknown }> = [];

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      debounceMs: 0,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () =>
        ({
          ev: {
            on(event: string, listener: (arg: unknown) => void) {
              handlers[event] ??= [];
              handlers[event]!.push(listener);
            },
          },
          user: { id: '256760997092:1@s.whatsapp.net' },
          groupMetadata: async (jid: string) => ({
            id: jid,
            subject: 'Physics Study',
            participants: [
              { id: '256760997092@s.whatsapp.net', notify: 'Nova' },
              { id: '256700111222@s.whatsapp.net', notify: 'Douglas' },
              { id: '999111222333@lid', phoneNumber: '256700333444@s.whatsapp.net', notify: 'Alice' },
            ],
          }),
          requestPairingCode: async () => 'ABCD1234',
          sendMessage: async (jid: string, payload: unknown) => {
            sentPayloads.push({ jid, payload });
            return { key: { id: `m-${sentPayloads.length}`, remoteJid: jid, fromMe: true } } as WAMessage;
          },
          end: () => {},
        }) as unknown as never,
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    assert.equal(wa.getStatus().botUsername, 'Skye');
    const updatedName = await wa.setAgentName('@Nova');
    assert.equal(updatedName, 'Nova');
    assert.equal(wa.getStatus().botUsername, 'Nova');

    const metaRaw = await stateEnv.readFile('gateway/whatsapp-meta.json', 'utf8');
    assert.equal((JSON.parse(metaRaw) as { agentName?: string }).agentName, 'Nova');

    const emitMsg = async (msg: WAMessage) => {
      for (const h of handlers['messages.upsert'] ?? []) {
        h({ type: 'notify', messages: [msg] });
      }
      await new Promise((r) => setTimeout(r, 80));
    };

    // Mentioning old default @Skye after renaming to Nova is ignored
    await emitMsg({
      key: { id: 'm1', remoteJid: '120363555@g.us', participant: '256700111222@s.whatsapp.net', fromMe: false },
      pushName: 'Douglas',
      message: { conversation: '@Skye help' },
    });
    assert.equal(seenPrompts.length, 0);

    // Mentioning @Nova wakes the agent and passes group participants (excluding bot itself)
    await emitMsg({
      key: { id: 'm2', remoteJid: '120363555@g.us', participant: '256700111222@s.whatsapp.net', fromMe: false },
      pushName: 'Douglas',
      message: { conversation: '@Nova what is up?' },
    });
    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0]!.includes('Your WhatsApp identity/name: *Nova*'));
    assert.ok(seenPrompts[0]!.includes('Known group participants you can @mention:'));
    assert.ok(seenPrompts[0]!.includes('Douglas (@256700111222)'));
    assert.ok(seenPrompts[0]!.includes('Alice (@256700333444)'));
    assert.ok(!seenPrompts[0]!.includes('Nova (@256760997092)'));

    // Reloading adapter restores persisted agentName
    await wa.stop();
    const wa2 = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () =>
        ({
          ev: { on: () => {} },
          user: { id: '256760997092:1@s.whatsapp.net' },
          requestPairingCode: async () => 'ABCD1234',
          sendMessage: async () => ({ key: { id: 'x', fromMe: true } }) as WAMessage,
          end: () => {},
        }) as unknown as never,
    });
    await wa2.restoreIfLinked();
    assert.equal(wa2.getStatus().botUsername, 'Nova');
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('resolveWhatsappOutboundMentions converts @Name and @digits to Baileys mentions while keeping code blocks intact', () => {
  const participants = [
    { jid: '256700111222@s.whatsapp.net', senderId: '256700111222', name: 'Douglas' },
    { jid: '999111222333@lid', senderId: '256700333444', name: 'Alice Smith' },
  ];

  const resolved = resolveWhatsappOutboundMentions(
    'Hey @Douglas and @Alice, check `@Douglas` and ping @256700333444!',
    participants,
  );
  assert.equal(
    resolved.text,
    'Hey @256700111222 and @999111222333, check `@Douglas` and ping @999111222333!',
  );
  assert.deepEqual(resolved.mentions.sort(), [
    '256700111222@s.whatsapp.net',
    '999111222333@lid',
  ]);
});

test('WhatsApp polls: parses [[POLL]], sends native poll, decrypts pollUpdate votes, and exposes tallies to LLM prompt', async () => {
  const extracted = extractOutboundPollsFromText([
    'Let us vote on the next topic:',
    '[[POLL]]',
    'Question: Which item should we start with?',
    'Multiple: false',
    '- Item 1: CRT TV',
    '- Item 2: Photoelectric Effect',
    '- Item 3: Nichrome Resistor',
    '[[/POLL]]',
  ].join('\n'));

  assert.equal(extracted.cleanText, 'Let us vote on the next topic:');
  assert.equal(extracted.polls.length, 1);
  assert.equal(extracted.polls[0]!.question, 'Which item should we start with?');
  assert.equal(extracted.polls[0]!.multiple, false);
  assert.deepEqual(extracted.polls[0]!.options, [
    'Item 1: CRT TV',
    'Item 2: Photoelectric Effect',
    'Item 3: Nichrome Resistor',
  ]);

  const sentMessages: Array<{ jid: string; payload: Record<string, unknown> }> = [];
  const pollStore = new WhatsappPollStore();
  const loopGuard = new SentMessageLoopGuard();
  const mockSendSocket = {
    sendMessage: async (jid: string, payload: Record<string, unknown>) => {
      sentMessages.push({ jid, payload });
      return {
        key: { id: `poll-msg-${sentMessages.length}`, remoteJid: jid, fromMe: true },
      } as WAMessage;
    },
  };

  await sendWhatsappOutbound({
    sock: mockSendSocket as unknown as never,
    message: {
      channelId: 'whatsapp',
      chatId: '120363000111@g.us',
      text: [
        'Vote below @Douglas:',
        '[[POLL]]',
        'Question: Which item next?',
        'Multiple: true',
        '- CRT',
        '- Transformer',
        '[[/POLL]]',
      ].join('\n'),
    },
    loopGuard,
    participants: [
      { jid: '256700111222@s.whatsapp.net', senderId: '256700111222', name: 'Douglas' },
    ],
    pollStore,
    botJid: '256760997092:1@s.whatsapp.net',
  });

  // 1 text message with mention + 1 native Baileys poll message
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0]!.payload.text, 'Vote below @256700111222:');
  assert.deepEqual(sentMessages[0]!.payload.mentions, ['256700111222@s.whatsapp.net']);
  const pollPayload = sentMessages[1]!.payload.poll as {
    name: string;
    values: string[];
    selectableCount: number;
    messageSecret: Uint8Array;
  };
  assert.equal(pollPayload.name, 'Which item next?');
  assert.deepEqual(pollPayload.values, ['CRT', 'Transformer']);
  assert.equal(pollPayload.selectableCount, 0);
  assert.equal(pollPayload.messageSecret.length, 32);

  // Encrypt a real Baileys PollVoteMessage from Douglas selecting "Transformer"
  const pollMsgId = 'poll-msg-2';
  const creatorNormalized = '256760997092@s.whatsapp.net';
  const voterJid = '256700111222@s.whatsapp.net';
  const selectedHash = createHash('sha256').update(Buffer.from('Transformer', 'utf8')).digest();
  const votePlaintext = proto.Message.PollVoteMessage.encode({
    selectedOptions: [selectedHash],
  }).finish();
  const iv = randomBytes(12);
  const encKey = new Uint8Array(
    hkdfSync(
      'sha256',
      pollPayload.messageSecret,
      Buffer.alloc(32),
      Buffer.from(`${pollMsgId}${creatorNormalized}${voterJid}Poll Vote`),
      32,
    ),
  );
  const cipher = createCipheriv('aes-256-gcm', encKey, iv);
  cipher.setAAD(Buffer.from(`${pollMsgId}\u0000${voterJid}`));
  const encPayload = new Uint8Array(
    Buffer.concat([cipher.update(votePlaintext), cipher.final(), cipher.getAuthTag()]),
  );

  const voteRec = pollStore.recordPollVoteUpdate({
    pollUpdate: {
      pollCreationMessageKey: { id: pollMsgId, remoteJid: '120363000111@g.us' },
      vote: { encPayload, encIv: iv },
    },
    voterJid,
    voterLabel: 'Douglas',
  });
  assert.ok(voteRec);
  assert.deepEqual(voteRec.selectedOptions, ['Transformer']);

  const summaries = pollStore.listActivePolls('120363000111@g.us');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]!.totalVotes, 1);
  assert.deepEqual(summaries[0]!.options[1], {
    name: 'Transformer',
    votes: 1,
    voters: ['Douglas'],
  });

  const prompt = buildWhatsappSystemPrompt({
    agentName: 'Skye',
    chatId: '120363000111@g.us',
    isGroup: true,
    groupName: 'G.O.A.Ts',
    senderLabel: 'Douglas (256700111222)',
    participants: [{ senderId: '256700111222', name: 'Douglas' }],
    activePolls: summaries,
  });
  assert.ok(prompt.includes('## Active Polls in This Chat'));
  assert.ok(prompt.includes('Poll "Which item next?" (1 vote): CRT: 0 | Transformer: 1 [Douglas]'));
  assert.ok(prompt.includes('Progressive disclosure ONLY'));
});

test('WhatsApp syncs full chat history, seeds DM on first message, surfaces shared groups only when present, and recalls unmentioned group discussion', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'wa-history-sync-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'workspace') });
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    const capturedTurns: Array<{
      systemPrompt: string;
      messages: Array<{ role: string; text: string }>;
    }> = [];

    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(params): AsyncGenerator<StreamChunk> {
        const msgs = params.messages.map((m) => ({
          role: m.role,
          text:
            typeof m.content === 'string'
              ? m.content
              : m.content
                  .map((b) => (b.type === 'text' ? b.text : `[${b.type}]`))
                  .join('\n'),
        }));
        capturedTurns.push({
          systemPrompt: `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`,
          messages: msgs,
        });
        const replyText = 'Got it!';
        yield { type: 'text_delta', delta: replyText };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 15, outputTokens: 5 },
          content: [{ type: 'text', text: replyText }],
        };
      },
    };
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'allowlist');
    await pairing.addToAllowlist('whatsapp', '+256787400229');
    await pairing.addToAllowlist('whatsapp', '+256700999888');
    await pairing.addToGroupAllowlist('whatsapp', '+256787400229');
    await pairing.setGroupPolicy('whatsapp', 'allowlist');
    await pairing.allowGroup('whatsapp', '120363415676974514@g.us', 'G.O.A.Ts');

    const gateway = new AgentGateway({ engine, pairing });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    let fetchHistoryCalls = 0;

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      debounceMs: 0,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () =>
        ({
          ev: {
            on(event: string, listener: (arg: unknown) => void) {
              handlers[event] ??= [];
              handlers[event]!.push(listener);
            },
          },
          user: { id: '256760997092:2@s.whatsapp.net', lid: '180737374449833:2@lid' },
          groupFetchAllParticipating: async () => ({
            '120363415676974514@g.us': {
              id: '120363415676974514@g.us',
              subject: 'G.O.A.Ts',
              participants: [
                { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
                { id: '29038894661664@lid', phoneNumber: '256787400229@s.whatsapp.net', notify: 'Douglas' },
              ],
            },
          }),
          fetchMessageHistory: async (_count: number, oldestKey: { remoteJid?: string }) => {
            fetchHistoryCalls++;
            if (oldestKey.remoteJid === '29038894661664@lid') {
              setTimeout(() => {
                for (const h of handlers['messaging-history.set'] ?? []) {
                  h({
                    messages: [
                      {
                        key: { id: 'hist-dm-0', remoteJid: '256787400229@s.whatsapp.net', fromMe: false },
                        messageTimestamp: 1_759_999_900,
                        pushName: 'Douglas',
                        message: { conversation: 'Quick note before Friday:' },
                      },
                    ],
                  });
                }
              }, 15);
            }
            return 'req-1';
          },
          requestPairingCode: async () => 'ABCD1234',
          sendMessage: async (jid: string) =>
            ({ key: { id: `bot-out-${Date.now()}`, remoteJid: jid, fromMe: true } }) as WAMessage,
          end: () => {},
        }) as unknown as never,
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }
    await new Promise((r) => setTimeout(r, 40));

    const waitForTurns = async (count: number) => {
      const deadline = Date.now() + 3_000;
      while (capturedTurns.length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    // Seed initial WhatsApp history for Douglas DM & G.O.A.Ts group
    for (const h of handlers['messaging-history.set'] ?? []) {
      h({
        lidPnMappings: [{ lid: '29038894661664@lid', pn: '256787400229@s.whatsapp.net' }],
        contacts: [{ id: '256787400229@s.whatsapp.net', notify: 'Douglas' }],
        messages: [
          {
            key: { id: 'hist-dm-1', remoteJid: '256787400229@s.whatsapp.net', fromMe: false },
            messageTimestamp: 1_760_000_000,
            pushName: 'Douglas',
            message: { conversation: 'Remember my exam is on Friday.' },
          },
          {
            key: { id: 'hist-dm-2', remoteJid: '256787400229@s.whatsapp.net', fromMe: true },
            messageTimestamp: 1_760_000_060,
            message: { conversation: 'Got it, Friday exam noted!' },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 40));

    // 1. Authorized DM from Douglas via @lid (resolved to PN + seeded full history + shared group)
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: { id: 'dm-live-1', remoteJid: '29038894661664@lid', fromMe: false },
            messageTimestamp: Math.floor(Date.now() / 1000),
            pushName: 'Douglas',
            message: { conversation: 'When is my exam again?' },
          },
        ],
      });
    }
    await waitForTurns(1);

    assert.equal(capturedTurns.length, 1);
    const dmTurn = capturedTurns[0]!;
    assert.ok(dmTurn.systemPrompt.includes('WhatsApp Groups in Common with Douglas (256787400229): *G.O.A.Ts*'));
    // Strict alternation: user -> assistant -> user (current)
    assert.deepEqual(
      dmTurn.messages.map((m) => m.role),
      ['user', 'assistant', 'user'],
    );
    assert.match(dmTurn.messages[0]!.text, /Quick note before Friday/);
    assert.match(dmTurn.messages[0]!.text, /Remember my exam is on Friday/);
    assert.match(dmTurn.messages[1]!.text, /Friday exam noted/);
    assert.match(dmTurn.messages[2]!.text, /When is my exam again/);
    assert.equal(fetchHistoryCalls, 1); // <15 messages triggered one-time on-demand sync check

    // 2. Authorized DM from Alice (NO groups in common) -> shared groups section omitted completely
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: { id: 'dm-alice-1', remoteJid: '256700999888@s.whatsapp.net', fromMe: false },
            messageTimestamp: Math.floor(Date.now() / 1000),
            pushName: 'Alice',
            message: { conversation: 'Hey there' },
          },
        ],
      });
    }
    await waitForTurns(2);

    assert.equal(capturedTurns.length, 2);
    assert.ok(!capturedTurns[1]!.systemPrompt.includes('WhatsApp Groups in Common'));

    // 3. Unmentioned group discussion in G.O.A.Ts is captured silently, then recalled when @Skye is tagged
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'grp-chatter-1',
              remoteJid: '120363415676974514@g.us',
              participant: '29038894661664@lid',
              fromMe: false,
            },
            messageTimestamp: Math.floor(Date.now() / 1000),
            pushName: 'Douglas',
            message: { conversation: 'Today we agreed to revise Physics Paper 2 at 8pm.' },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(capturedTurns.length, 2); // No reply triggered without mention

    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'grp-mention-1',
              remoteJid: '120363415676974514@g.us',
              participant: '29038894661664@lid',
              fromMe: false,
            },
            messageTimestamp: Math.floor(Date.now() / 1000),
            pushName: 'Douglas',
            message: { conversation: '\u2068@Skye\u2069 what did they discuss today?' },
          },
        ],
      });
    }
    await waitForTurns(3);

    assert.equal(capturedTurns.length, 3);
    const grpTurn1 = capturedTurns[2]!;
    assert.ok(grpTurn1.systemPrompt.includes('Group Name: G.O.A.Ts'));
    assert.match(grpTurn1.messages[0]!.text, /revise Physics Paper 2 at 8pm/);
    assert.match(grpTurn1.messages[0]!.text, /what did they discuss today/);

    // 4. Subsequent unmentioned group message + Turn 2 resume injects only unseen messages since last reply
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'grp-chatter-2',
              remoteJid: '120363415676974514@g.us',
              participant: '29038894661664@lid',
              fromMe: false,
            },
            messageTimestamp: Math.floor(Date.now() / 1000),
            pushName: 'Douglas',
            message: { conversation: 'Actually we moved revision to 9pm.' },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 60));

    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'grp-mention-2',
              remoteJid: '120363415676974514@g.us',
              participant: '29038894661664@lid',
              fromMe: false,
            },
            messageTimestamp: Math.floor(Date.now() / 1000),
            pushName: 'Douglas',
            message: { conversation: '@Skye confirm the new time' },
          },
        ],
      });
    }
    await waitForTurns(4);

    assert.equal(capturedTurns.length, 4);
    const grpTurn2LastUser = capturedTurns[3]!.messages[capturedTurns[3]!.messages.length - 1]!;
    assert.match(grpTurn2LastUser.text, /moved revision to 9pm/);
    assert.match(grpTurn2LastUser.text, /confirm the new time/);

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('WhatsApp group mentions: resolves observed group by name, @lid via groupMetadata, BiDi marks, and dmPolicy open inside allowlisted groups', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'wa-grp-mention-fix-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'workspace') });
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    let repliesCount = 0;

    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(): AsyncGenerator<StreamChunk> {
        repliesCount++;
        yield { type: 'text_delta', delta: 'Hey!' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 5, outputTokens: 2 },
          content: [{ type: 'text', text: 'Hey!' }],
        };
      },
    };
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.recordObservedGroup({
      channelId: 'whatsapp',
      chatId: '120363415676974514@g.us',
      name: 'G.O.A.Ts',
    });
    // Allowlist group by display name instead of JID
    const allowedByName = await pairing.allowGroup('whatsapp', 'G.O.A.Ts');
    assert.equal(allowedByName, true);
    await pairing.setDmPolicy('whatsapp', 'open');
    await pairing.setGroupPolicy('whatsapp', 'allowlist');
    await pairing.addToGroupAllowlist('whatsapp', '+256700555666');

    const gateway = new AgentGateway({ engine, pairing });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      debounceMs: 0,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () =>
        ({
          ev: {
            on(event: string, listener: (arg: unknown) => void) {
              handlers[event] ??= [];
              handlers[event]!.push(listener);
            },
          },
          user: { id: '256760997092:2@s.whatsapp.net' },
          signalRepository: {
            lidMapping: {
              getPNForLID: async () => null,
            },
          },
          groupMetadata: async () => ({
            id: '120363415676974514@g.us',
            subject: 'G.O.A.Ts',
            participants: [
              // Bot's @lid resolved strictly via groupMetadata phoneNumber
              { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
              { id: '777888999@lid', phoneNumber: '256700555666@s.whatsapp.net', notify: 'Member' },
            ],
          }),
          requestPairingCode: async () => 'ABCD1234',
          sendMessage: async (jid: string) =>
            ({ key: { id: `out-${Date.now()}`, remoteJid: jid, fromMe: true } }) as WAMessage,
          end: () => {},
        }) as unknown as never,
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    // Native @mention using bot's LID discovered from groupMetadata, even from unlisted sender when dmPolicy=open
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'm-lid-native',
              remoteJid: '120363415676974514@g.us',
              participant: '777888999@lid',
              fromMe: false,
            },
            pushName: 'Member',
            message: {
              extendedTextMessage: {
                text: '@180737374449833 hi',
                contextInfo: { mentionedJid: ['180737374449833@lid'] },
              },
            },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(repliesCount, 1);

    // Plain @Skye surrounded by BiDi marks
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'm-bidi-text',
              remoteJid: '120363415676974514@g.us',
              participant: '777888999@lid',
              fromMe: false,
            },
            pushName: 'Member',
            message: { conversation: '\u200f@Skye\u2069!' },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(repliesCount, 2);

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('WhatsApp cross-chat group transcripts: on-demand tool retrieval by date/range/query with strict per-user, self-chat, and group isolation', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'wa-cross-group-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'workspace') });
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });

    const observedPrompts: string[] = [];
    const observedToolNamesPerTurn: string[][] = [];
    const observedToolResults: Array<{ name: string; content: string; isError?: boolean }> = [];
    let callStep = 0;

    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(params): AsyncGenerator<StreamChunk> {
        const lastMsg = params.messages[params.messages.length - 1];
        const isFirstCallOfTurn = lastMsg?.role === 'user';
        if (isFirstCallOfTurn) {
          observedPrompts.push(`${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`);
          observedToolNamesPerTurn.push((params.tools ?? []).map((t) => t.name));
        }

        const lastUserText =
          typeof lastMsg?.content === 'string'
            ? lastMsg.content
            : lastMsg?.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n') ?? '';

        // Capture ALL tool results returned back to the LLM (each tool result may be its own `role: 'tool'` message)
        if (
          lastMsg?.role === 'tool' ||
          (Array.isArray(lastMsg?.content) && lastMsg.content.some((b) => b.type === 'tool_result'))
        ) {
          const idToName = new Map<string, string>();
          for (const m of params.messages) {
            if (Array.isArray(m.content)) {
              for (const b of m.content) {
                if (b.type === 'tool_use') {
                  idToName.set(b.id, b.name);
                }
              }
            }
          }
          for (const m of params.messages) {
            if (Array.isArray(m.content)) {
              for (const b of m.content) {
                if (b.type === 'tool_result') {
                  const txt =
                    typeof b.content === 'string'
                      ? b.content
                      : b.content.map((x: { text: string }) => x.text).join('');
                  observedToolResults.push({
                    name: b.name || idToName.get(b.toolUseId) || '',
                    content: txt,
                    isError: b.isError,
                  });
                }
              }
            }
          }
          const summary = `Summarized turn ${++callStep}`;
          yield { type: 'text_delta', delta: summary };
          yield {
            type: 'message_complete',
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5 },
            content: [{ type: 'text', text: summary }],
          };
          return;
        }

        // Scenario 1: DM asks about Group A today + tries to peek at Secret Group C
        if (lastUserText.includes('What did they discuss in Group A today?')) {
          const toolUses = [
            { type: 'tool_use' as const, id: 'tu_list', name: 'whatsapp_list_groups', input: {} },
            {
              type: 'tool_use' as const,
              id: 'tu_ga_today',
              name: 'whatsapp_read_group_transcript',
              input: { group: 'Group A', date: 'today' },
            },
            {
              type: 'tool_use' as const,
              id: 'tu_gb_yest',
              name: 'whatsapp_read_group_transcript',
              input: { group: 'Group B', date: 'yesterday', query: 'deployment' },
            },
            {
              type: 'tool_use' as const,
              id: 'tu_secret',
              name: 'whatsapp_read_group_transcript',
              input: { group: 'Secret Group C', date: 'today' },
            },
          ];
          yield {
            type: 'message_complete',
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 10 },
            content: toolUses,
          };
          return;
        }

        // Scenario 2: Owner self-chat reads Secret Group C
        if (lastUserText.includes('Owner check Secret Group C')) {
          yield {
            type: 'message_complete',
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 10 },
            content: [
              {
                type: 'tool_use' as const,
                id: 'tu_owner_c',
                name: 'whatsapp_read_group_transcript',
                input: { group: 'Secret Group C', date: 'today' },
              },
            ],
          };
          return;
        }

        // Scenario 3: Inside Group A, attempt reading Group B (must be denied)
        if (lastUserText.includes('@Skye check Group B')) {
          yield {
            type: 'message_complete',
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 10 },
            content: [
              {
                type: 'tool_use' as const,
                id: 'tu_grp_cross',
                name: 'whatsapp_read_group_transcript',
                input: { group: 'Group B', date: 'today' },
              },
            ],
          };
          return;
        }

        yield { type: 'text_delta', delta: 'OK' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 5, outputTokens: 2 },
          content: [{ type: 'text', text: 'OK' }],
        };
      },
    };

    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'allowlist');
    await pairing.addToAllowlist('whatsapp', '+256787400229');
    await pairing.addToGroupAllowlist('whatsapp', '+256787400229');
    await pairing.setGroupPolicy('whatsapp', 'allowlist');
    await pairing.allowGroup('whatsapp', '120363000001@g.us', 'Group A');

    const gateway = new AgentGateway({ engine, pairing });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const sentReplies: string[] = [];

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      debounceMs: 0,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () =>
        ({
          ev: {
            on(event: string, listener: (arg: unknown) => void) {
              handlers[event] ??= [];
              handlers[event]!.push(listener);
            },
          },
          user: { id: '256760997092:2@s.whatsapp.net', lid: '180737374449833:2@lid' },
          groupFetchAllParticipating: async () => ({
            '120363000001@g.us': {
              id: '120363000001@g.us',
              subject: 'Group A',
              participants: [
                { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
                { id: '29038894661664@lid', phoneNumber: '256787400229@s.whatsapp.net', notify: 'Douglas' },
                { id: '256700111333@s.whatsapp.net', notify: 'Bob' },
              ],
            },
            '120363000002@g.us': {
              id: '120363000002@g.us',
              subject: 'Group B',
              participants: [
                { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
                { id: '256787400229@s.whatsapp.net', notify: 'Douglas' },
                { id: '256700444555@s.whatsapp.net', notify: 'Carol' },
              ],
            },
            '120363000003@g.us': {
              id: '120363000003@g.us',
              subject: 'Secret Group C',
              participants: [
                { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
                { id: '256700888999@s.whatsapp.net', notify: 'Eve' },
              ],
            },
          }),
          requestPairingCode: async () => 'ABCD1234',
          sendMessage: async (jid: string, payload: { text?: string }) => {
            if (payload?.text) sentReplies.push(payload.text);
            return { key: { id: `out-${sentReplies.length}`, remoteJid: jid, fromMe: true } } as WAMessage;
          },
          end: () => {},
        }) as unknown as never,
    });

    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }
    await new Promise((r) => setTimeout(r, 40));

    const nowMs = Date.now();
    const yesterdayMs = nowMs - 24 * 60 * 60 * 1000;

    // Archive messages across Group A, Group B, and Secret Group C
    for (const h of handlers['messaging-history.set'] ?? []) {
      h({
        messages: [
          {
            key: { id: 'ga-yest', remoteJid: '120363000001@g.us', participant: '256700111333@s.whatsapp.net', fromMe: false },
            messageTimestamp: Math.floor(yesterdayMs / 1000),
            pushName: 'Bob',
            message: { conversation: 'Yesterday old Group A chat' },
          },
          {
            key: { id: 'ga-today', remoteJid: '120363000001@g.us', participant: '256700111333@s.whatsapp.net', fromMe: false },
            messageTimestamp: Math.floor(nowMs / 1000),
            pushName: 'Bob',
            message: { conversation: 'We finished slides A, B, and C today!' },
          },
          {
            key: { id: 'gb-yest-1', remoteJid: '120363000002@g.us', participant: '256700444555@s.whatsapp.net', fromMe: false },
            messageTimestamp: Math.floor(yesterdayMs / 1000),
            pushName: 'Carol',
            message: { conversation: 'The deployment succeeded on staging' },
          },
          {
            key: { id: 'gb-yest-2', remoteJid: '120363000002@g.us', participant: '256700444555@s.whatsapp.net', fromMe: false },
            messageTimestamp: Math.floor(yesterdayMs / 1000),
            pushName: 'Carol',
            message: { conversation: 'Random lunch talk' },
          },
          {
            key: { id: 'gc-today', remoteJid: '120363000003@g.us', participant: '256700888999@s.whatsapp.net', fromMe: false },
            messageTimestamp: Math.floor(nowMs / 1000),
            pushName: 'Eve',
            message: { conversation: 'CONFIDENTIAL_PROJECT_OMEGA' },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 50));

    const waitForReplies = async (count: number) => {
      const deadline = Date.now() + 3_000;
      while (sentReplies.length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    // 1. Global engine toolRegistry must NOT be polluted
    assert.equal(engine.toolRegistry.has('whatsapp_read_group_transcript'), false);
    assert.equal(engine.toolRegistry.has('whatsapp_list_groups'), false);

    // 2. Douglas DM asks about Group A today (and tries to read Secret Group C)
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: { id: 'dm-q1', remoteJid: '256787400229@s.whatsapp.net', fromMe: false },
            messageTimestamp: Math.floor(nowMs / 1000),
            pushName: 'Douglas',
            message: { conversation: 'What did they discuss in Group A today?' },
          },
        ],
      });
    }
    await waitForReplies(1);

    // Group transcript content was NOT pre-stuffed into the DM system prompt
    assert.ok(!observedPrompts[0]!.includes('We finished slides A, B, and C today!'));
    assert.ok(!observedPrompts[0]!.includes('Secret Group C'));
    assert.ok(!observedPrompts[0]!.includes('CONFIDENTIAL_PROJECT_OMEGA'));
    assert.ok(observedToolNamesPerTurn[0]!.includes('whatsapp_list_groups'));
    assert.ok(observedToolNamesPerTurn[0]!.includes('whatsapp_read_group_transcript'));

    const listRes = observedToolResults.find((r) => r.name === 'whatsapp_list_groups');
    assert.ok(listRes);
    assert.match(listRes.content, /Group A/);
    assert.match(listRes.content, /Group B/);
    assert.ok(!listRes.content.includes('Secret Group C'));

    const gaRes = observedToolResults.find(
      (r) => r.name === 'whatsapp_read_group_transcript' && r.content.includes('slides A, B, and C'),
    );
    assert.ok(gaRes);
    assert.ok(!gaRes.content.includes('Yesterday old Group A chat'));

    const gbRes = observedToolResults.find(
      (r) => r.name === 'whatsapp_read_group_transcript' && r.content.includes('deployment succeeded'),
    );
    assert.ok(gbRes);
    assert.ok(!gbRes.content.includes('Random lunch talk'));

    const secretDenied = observedToolResults.find(
      (r) => r.name === 'whatsapp_read_group_transcript' && r.isError && r.content.includes('not accessible'),
    );
    assert.ok(secretDenied);
    assert.ok(!secretDenied.content.includes('CONFIDENTIAL_PROJECT_OMEGA'));

    // 3. Owner self-chat CAN read Secret Group C transcript
    observedToolResults.length = 0;
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: { id: 'self-q1', remoteJid: '256760997092@s.whatsapp.net', fromMe: true },
            messageTimestamp: Math.floor(nowMs / 1000),
            message: { conversation: 'Owner check Secret Group C' },
          },
        ],
      });
    }
    await waitForReplies(2);
    assert.ok(
      observedToolResults.some(
        (r) => r.name === 'whatsapp_read_group_transcript' && !r.isError && r.content.includes('CONFIDENTIAL_PROJECT_OMEGA'),
      ),
    );

    // 4. Inside Group A, cross-group lookup to Group B is strictly denied
    observedToolResults.length = 0;
    for (const h of handlers['messages.upsert'] ?? []) {
      h({
        type: 'notify',
        messages: [
          {
            key: {
              id: 'grp-cross-1',
              remoteJid: '120363000001@g.us',
              participant: '256787400229@s.whatsapp.net',
              fromMe: false,
            },
            messageTimestamp: Math.floor(nowMs / 1000),
            pushName: 'Douglas',
            message: { conversation: '@Skye check Group B' },
          },
        ],
      });
    }
    await waitForReplies(3);
    assert.ok(
      observedToolResults.some(
        (r) => r.name === 'whatsapp_read_group_transcript' && r.isError && r.content.includes('not accessible'),
      ),
    );

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('createInboundDebouncer batches bursts, enforces maxWaitMs & maxTrackedKeys, and immediately bypasses commands/media', async () => {
  const flushed: Array<{ key: string; texts: string[] }> = [];
  const debouncer = createInboundDebouncer<{ key: string; text: string; hasMedia?: boolean }>({
    debounceMs: 60,
    maxWaitMs: 140,
    maxTrackedKeys: 2,
    buildKey: (item) => item.key,
    shouldDebounce: (item) => !item.hasMedia && !isInboundControlCommand(item.text),
    onFlush: (items, key) => {
      flushed.push({ key, texts: items.map((i) => i.text) });
    },
  });

  // 1. Rapid burst coalesces into a single flush
  await debouncer.enqueue({ key: 'dm:1', text: 'Do you know Trovil' });
  await new Promise((r) => setTimeout(r, 25));
  await debouncer.enqueue({ key: 'dm:1', text: 'Check the groups' });
  assert.equal(flushed.length, 0);
  await new Promise((r) => setTimeout(r, 95));
  assert.deepEqual(flushed, [{ key: 'dm:1', texts: ['Do you know Trovil', 'Check the groups'] }]);

  // 2. Control command flushes pending buffer first and bypasses immediately preserving order
  flushed.length = 0;
  await debouncer.enqueue({ key: 'dm:2', text: 'First line' });
  await debouncer.enqueue({ key: 'dm:2', text: '/reset' });
  assert.deepEqual(flushed, [
    { key: 'dm:2', texts: ['First line'] },
    { key: 'dm:2', texts: ['/reset'] },
  ]);

  // 3. Media message also flushes pending buffer and dispatches immediately
  flushed.length = 0;
  await debouncer.enqueue({ key: 'dm:3', text: 'Look at this' });
  await debouncer.enqueue({ key: 'dm:3', text: '[image]', hasMedia: true });
  assert.deepEqual(flushed, [
    { key: 'dm:3', texts: ['Look at this'] },
    { key: 'dm:3', texts: ['[image]'] },
  ]);

  // 4. maxTrackedKeys flushes oldest key when capacity exceeded
  flushed.length = 0;
  await debouncer.enqueue({ key: 'k1', text: 'one' });
  await debouncer.enqueue({ key: 'k2', text: 'two' });
  await debouncer.enqueue({ key: 'k3', text: 'three' });
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0]!.key, 'k1');
  await debouncer.flushAll();

  // 5. maxWaitMs caps continuous typing so batches still flush
  flushed.length = 0;
  await debouncer.enqueue({ key: 'dm:cap', text: 'a' });
  await new Promise((r) => setTimeout(r, 45));
  await debouncer.enqueue({ key: 'dm:cap', text: 'b' });
  await new Promise((r) => setTimeout(r, 45));
  await debouncer.enqueue({ key: 'dm:cap', text: 'c' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(flushed.length, 1);
  assert.deepEqual(flushed[0]!.texts, ['a', 'b', 'c']);

  debouncer.dispose();
});

test('WhatsAppChannelAdapter debounces DM bursts into one turn and chains group follow-ups after @mention', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'wa-debounce-e2e-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'workspace') });
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    const seenInputs: string[] = [];

    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [makeTestModel()];
      },
      async *stream(params): AsyncGenerator<StreamChunk> {
        const lastMsg = params.messages[params.messages.length - 1];
        const text =
          typeof lastMsg?.content === 'string'
            ? lastMsg.content
            : lastMsg?.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n') ?? '';
        seenInputs.push(text);
        yield { type: 'text_delta', delta: 'On it!' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 8, outputTokens: 4 },
          content: [{ type: 'text', text: 'On it!' }],
        };
      },
    };
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/gateway-test-model',
      enableAutoDream: false,
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');
    await pairing.setGroupPolicy('whatsapp', 'open');
    const gateway = new AgentGateway({ engine, pairing });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const sentReplies: Array<{ jid: string; text?: string }> = [];

    const wa = new WhatsAppChannelAdapter({
      gateway,
      stateEnv,
      pairing,
      debounceMs: 110,
      debounceMaxWaitMs: 400,
      qrRenderer: async () => 'data:image/png;base64,',
      authStateLoader: async () => ({
        state: { creds: {} as AuthenticationState['creds'], keys: {} as AuthenticationState['keys'] },
        saveCreds: async () => {},
      }),
      socketFactory: async () =>
        ({
          ev: {
            on(event: string, listener: (arg: unknown) => void) {
              handlers[event] ??= [];
              handlers[event]!.push(listener);
            },
          },
          user: { id: '256760997092:2@s.whatsapp.net', lid: '180737374449833:2@lid' },
          groupMetadata: async (jid: string) => ({
            id: jid,
            subject: 'Scientifically Made',
            participants: [
              { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
              { id: '29038894661664@lid', phoneNumber: '256787400229@s.whatsapp.net', notify: 'Douglas' },
              { id: '59331483574354@lid', phoneNumber: '256700555444@s.whatsapp.net', notify: 'Trovily' },
            ],
          }),
          requestPairingCode: async () => 'ABCD1234',
          sendMessage: async (jid: string, payload: { text?: string }) => {
            sentReplies.push({ jid, text: payload.text });
            return { key: { id: `bot-deb-${sentReplies.length}`, remoteJid: jid, fromMe: true } } as WAMessage;
          },
          end: () => {},
        }) as unknown as never,
    });
    await wa.setModelTarget('openai/gateway-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    const emit = (msg: WAMessage) => {
      for (const h of handlers['messages.upsert'] ?? []) {
        h({ type: 'notify', messages: [msg] });
      }
    };

    const waitForInputs = async (count: number) => {
      const deadline = Date.now() + 2_500;
      while (seenInputs.length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    // 1. Two rapid DM messages merge into ONE turn separated by newline
    const nowSec = Math.floor(Date.now() / 1000);
    emit({
      key: { id: 'dm-burst-1', remoteJid: '256787400229@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec,
      pushName: 'Douglas',
      message: { conversation: 'Do you know Trovil' },
    });
    await new Promise((r) => setTimeout(r, 25));
    emit({
      key: { id: 'dm-burst-2', remoteJid: '256787400229@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec + 1,
      pushName: 'Douglas',
      message: { conversation: 'Check the groups' },
    });
    await waitForInputs(1);
    assert.equal(seenInputs.length, 1);
    assert.equal(seenInputs[0], 'Do you know Trovil\nCheck the groups');

    // 2. Group mention chaining + raw @LID translation: "@180737374449833" followed by plain text
    emit({
      key: {
        id: 'grp-chain-1',
        remoteJid: '120363427150418862@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      messageTimestamp: nowSec + 2,
      pushName: 'Douglas',
      message: {
        extendedTextMessage: {
          text: '@180737374449833',
          contextInfo: { mentionedJid: ['180737374449833@lid'] },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    emit({
      key: {
        id: 'grp-chain-2',
        remoteJid: '120363427150418862@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      messageTimestamp: nowSec + 3,
      pushName: 'Douglas',
      message: { conversation: 'what did @59331483574354 say earlier?' },
    });
    // Unrelated unmentioned message from another member does NOT trigger or join Douglas's batch
    emit({
      key: {
        id: 'grp-other-1',
        remoteJid: '120363427150418862@g.us',
        participant: '59331483574354@lid',
        fromMe: false,
      },
      messageTimestamp: nowSec + 3,
      pushName: 'Trovily',
      message: { conversation: 'unrelated side chatter' },
    });
    await waitForInputs(2);
    assert.equal(seenInputs.length, 2);
    const currentTurnMsg = seenInputs[1]!.split('[Current message]:').pop()!;
    assert.ok(currentTurnMsg.includes('@Skye'));
    assert.ok(currentTurnMsg.includes('what did @Trovily say earlier?'));
    assert.ok(!currentTurnMsg.includes('180737374449833'));
    assert.ok(!currentTurnMsg.includes('59331483574354'));
    assert.ok(!currentTurnMsg.includes('unrelated side chatter'));

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('resolveInboundWhatsappMentions rewrites @LID and @phone tokens to names while preserving code blocks', () => {
  const translated = resolveInboundWhatsappMentions(
    'Hey @180737374449833, did @59331483574354 join? Keep `@180737374449833` and ```@59331483574354``` intact.',
    {
      agentName: 'Skye',
      botIds: ['256760997092:2@s.whatsapp.net', '180737374449833:2@lid'],
      participants: [
        { jid: '59331483574354@lid', senderId: '256700555444', name: 'Trovily' },
      ],
    },
  );
  assert.equal(
    translated,
    'Hey @Skye, did @Trovily join? Keep `@180737374449833` and ```@59331483574354``` intact.',
  );
});

test('buildWhatsappPromptSections separates cacheable static rules from dynamic context, enforces DM->group boundary, and tracks sentByBot vs phone-owner attribution', async () => {
  const dmSections = buildWhatsappPromptSections({
    agentName: 'Skye',
    botPhoneDigits: '256760997092',
    botLidDigits: '180737374449833',
    chatId: '256787400229@s.whatsapp.net',
    isGroup: false,
    senderLabel: 'Douglas (256787400229)',
    sharedGroups: [{ chatId: '120363427150418862@g.us', name: 'Scientifically Made' }],
    accessibleGroups: [{ chatId: '120363427150418862@g.us', name: 'Scientifically Made' }],
  });

  const staticIds = dmSections.filter((s) => s.cacheable).map((s) => s.id);
  const dynamicIds = dmSections.filter((s) => !s.cacheable).map((s) => s.id);
  assert.deepEqual(staticIds, [
    'whatsapp_concise_discipline',
    'whatsapp_behavior_style',
    'whatsapp_mentions_polls',
    'whatsapp_formatting',
    'whatsapp_background_tasks_behavior',
  ]);
  assert.ok(dynamicIds.includes('whatsapp_channel_context'));
  assert.ok(dynamicIds.includes('whatsapp_group_transcripts_guidance'));

  const combinedDmPrompt = dmSections.map((s) => s.content).join('\n\n');
  assert.match(combinedDmPrompt, /@256760997092/);
  assert.match(combinedDmPrompt, /@180737374449833/);
  assert.match(combinedDmPrompt, /CANNOT send, post, or reply in any WhatsApp group from this 1-to-1 chat/);
  assert.match(combinedDmPrompt, /tag `@Skye`/);
  assert.match(combinedDmPrompt, /even with a slight typo like "Trovil" vs "Trovily"/);

  // Verify sentByBot vs manual phone-owner attribution in transcript tool output
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
  const historyStore = new WhatsappHistoryStore(stateEnv);
  await historyStore.recordMessages([
    {
      id: 'm-bot',
      chatId: '120363427150418862@g.us',
      senderId: '256760997092',
      senderName: 'Skye',
      fromMe: true,
      sentByBot: true,
      text: 'It is Skye, just tag @Skye if u need anything',
      timestamp: Date.parse('2026-12-25T15:00:00Z'),
    },
    {
      id: 'm-phone',
      chatId: '120363427150418862@g.us',
      senderId: '256760997092',
      senderName: 'Skye',
      fromMe: true,
      sentByBot: false,
      text: 'I will be home in 10 mins',
      timestamp: Date.parse('2026-12-25T15:01:00Z'),
    },
  ]);

  const tools = createWhatsappGroupTranscriptTools({
    access: {
      allowedGroups: [{ chatId: '120363427150418862@g.us', name: 'Scientifically Made' }],
      getGroupStats: (id) => historyStore.getChatTranscriptStats(id),
      readTranscript: (q) => historyStore.queryGroupTranscript(q),
    },
    agentName: 'Skye',
    isGroup: false,
    isSelfChat: false,
    currentChatId: '256787400229@s.whatsapp.net',
  });
  const readTool = tools.find((t) => t.name === 'whatsapp_read_group_transcript')!;
  const res = await readTool.execute(
    { group: 'Scientifically Made' },
    {
      env: stateEnv,
      stateEnv,
      signal: new AbortController().signal,
      sessionId: 'test-session',
      toolUseId: 'test-tool-use-1',
    },
  );
  assert.match(res.content, /Skye \(bot\): It is Skye, just tag @Skye/);
  assert.match(res.content, /Account owner \/ Skye \(sent from phone\): I will be home in 10 mins/);
});

test('buildWhatsappPromptSections group prompt allows verified-only DMs, shows total member count, and protects DM privacy', () => {
  const sections = buildWhatsappPromptSections({
    agentName: 'Skye',
    botPhoneDigits: '256760997092',
    botLidDigits: '180737374449833',
    chatId: '120363415676974514@g.us',
    isGroup: true,
    groupName: 'G.O.A.Ts',
    senderLabel: 'Douglas (256787400229)',
    participants: [{ senderId: '256787400229', name: 'Douglas' }],
    totalParticipantCount: 2,
  });

  const combined = sections.map((s) => s.content).join('\n\n');
  assert.match(combined, /Group Members: 2 total \(including you\)/);
  assert.match(combined, /1-to-1 DMs ARE supported, but ONLY with verified\/authorized numbers/);
  assert.match(combined, /CAN chat 1-to-1 in DMs, ONLY with verified\/authorized numbers/);
  assert.match(combined, /good-move-to-dm/);
  assert.match(combined, /Never disclose private 1-to-1 DM contents/i);
  assert.match(combined, /Do not claim you are stuck only in this group/i);
});

test('AgentGateway /stop and /reset bypass a stuck turn, abort it cleanly, and delete checkpoint on /reset', async () => {
  let activeAborted = false;
  let turnStartedResolve: (() => void) | undefined;
  const turnStarted = new Promise<void>((resolve) => {
    turnStartedResolve = resolve;
  });
  let releaseStuckTurn: (() => void) | undefined;

  const { engine } = createHarnessSetup(async function* (params): AsyncGenerator<StreamChunk> {
    turnStartedResolve?.();
    await new Promise<void>((resolve) => {
      releaseStuckTurn = resolve;
      params.signal?.addEventListener(
        'abort',
        () => {
          activeAborted = true;
          resolve();
        },
        { once: true },
      );
    });
    if (params.signal?.aborted) {
      throw new Error('aborted by signal');
    }
    yield { type: 'text_delta', delta: 'Should not arrive' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
      content: [{ type: 'text', text: 'Should not arrive' }],
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');
  const gateway = new AgentGateway({ engine, pairing, turnTimeoutMs: 5_000 });
  const replies: OutboundMessage[] = [];
  const markedIds: string[] = [];
  const sessionId = gateway.resolveSessionId('whatsapp', '256787400229@s.whatsapp.net');

  // Seed an existing checkpoint to confirm /reset deletes it and never lets abort race restore it.
  await engine.checkpointStore.save(sessionId, {
    sessionId,
    turnCount: 3,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'old msg' }], timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'old reply' }], timestamp: 2 },
    ],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    compactionFailures: 0,
    metadata: { modelTarget: 'openai/gateway-test-model' },
  });

  const stuckPromise = gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256787400229@s.whatsapp.net',
    senderId: '256787400229',
    messageId: 'stuck-msg-1',
    text: 'run huge task',
    onHistoryDelivered: (ids) => {
      markedIds.push(...ids);
    },
    reply: async (m) => {
      replies.push(m);
    },
  });

  await turnStarted;
  // `/reset` must execute immediately while `stuckPromise` is still awaiting inside the LLM stream.
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256787400229@s.whatsapp.net',
    senderId: '256787400229',
    messageId: 'reset-msg-1',
    text: '/reset',
    undeliveredHistory: [
      { id: 'old-undel-1', senderId: '256787400229', fromMe: false, text: 'huge old prompt', timestamp: 1 },
    ],
    onHistoryDelivered: (ids) => {
      markedIds.push(...ids);
    },
    reply: async (m) => {
      replies.push(m);
    },
  });

  releaseStuckTurn?.();
  await stuckPromise;

  assert.equal(activeAborted, true);
  assert.ok(replies.some((r) => r.text === 'Fresh start — chat context cleared.'));
  assert.ok(!replies.some((r) => r.text.includes('Agent error')));
  assert.equal(await engine.checkpointStore.load(sessionId), null);
  assert.ok(markedIds.includes('old-undel-1'));
  assert.ok(markedIds.includes('reset-msg-1'));
  assert.ok(markedIds.includes('stuck-msg-1'));

  // Also test `/stop` when nothing is running
  const stopReplies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256787400229@s.whatsapp.net',
    senderId: '256787400229',
    text: '/stop',
    reply: async (m) => {
      stopReplies.push(m);
    },
  });
  assert.equal(stopReplies[0]?.text, 'Nothing running right now.');
});

test('AgentGateway recovers dangling tool-ended checkpoints, uses relative maxTurnsPerTurn, and marks failed undelivered history delivered', async () => {
  const toolEndState = {
    sessionId: 'gw:whatsapp:256787400229@s.whatsapp.net',
    turnCount: 25,
    messages: [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'old task' }], timestamp: 1 },
      {
        role: 'assistant' as const,
        content: [{ type: 'tool_use' as const, id: 'call-1', name: 'bash', input: { cmd: 'ls' } }],
        timestamp: 2,
      },
      {
        role: 'tool' as const,
        content: [{ type: 'tool_result' as const, toolUseId: 'call-1', name: 'bash', content: 'ok' }],
        timestamp: 3,
      },
    ],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    compactionFailures: 0,
    metadata: { modelTarget: 'openai/gateway-test-model' },
  };
  const sanitizedTool = sanitizeDanglingCheckpoint(toolEndState, 10);
  assert.equal(sanitizedTool.changed, true);
  assert.equal(sanitizedTool.state.messages[sanitizedTool.state.messages.length - 1]?.role, 'assistant');

  const orphanToolUseState = {
    ...toolEndState,
    messages: toolEndState.messages.slice(0, 2),
  };
  const sanitizedOrphan = sanitizeDanglingCheckpoint(orphanToolUseState, 10);
  assert.equal(sanitizedOrphan.changed, true);
  assert.equal(sanitizedOrphan.state.messages[2]?.role, 'tool');
  assert.equal(sanitizedOrphan.state.messages[3]?.role, 'assistant');

  // Verify gateway resumes a turnCount=25 dangling checkpoint with maxTurnsPerTurn=2 and marks history on failure.
  let seenRoles: string[] = [];
  let shouldThrow = false;
  const { engine } = createHarnessSetup(async function* (params): AsyncGenerator<StreamChunk> {
    seenRoles = params.messages.map((m) => m.role);
    if (shouldThrow) {
      throw new Error('simulated provider failure');
    }
    yield { type: 'text_delta', delta: 'Yo! Back online.' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 4 },
      content: [{ type: 'text', text: 'Yo! Back online.' }],
    };
  });

  const pairing = new PairingStore(engine.stateEnv);
  await pairing.setDmPolicy('whatsapp', 'open');
  const gateway = new AgentGateway({ engine, pairing, maxTurnsPerTurn: 2 });
  await engine.checkpointStore.save(toolEndState.sessionId, toolEndState);

  const replies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256787400229@s.whatsapp.net',
    senderId: '256787400229',
    messageId: 'dm-hi-1',
    text: 'Hi',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.deepEqual(seenRoles, ['user', 'assistant', 'tool', 'assistant', 'user']);
  assert.equal(replies[0]?.text, 'Yo! Back online.');

  // Next turn throws -> undeliveredHistory ID MUST still be marked delivered so it never loops infinitely.
  shouldThrow = true;
  const deliveredOnErr: string[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '256787400229@s.whatsapp.net',
    senderId: '256787400229',
    messageId: 'dm-err-1',
    text: 'Retry',
    undeliveredHistory: [
      { id: 'mega-ops-id', senderId: '256787400229', fromMe: false, text: 'huge prompt', timestamp: 99 },
    ],
    onHistoryDelivered: (ids) => {
      deliveredOnErr.push(...ids);
    },
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.ok(deliveredOnErr.includes('mega-ops-id'));
  assert.ok(deliveredOnErr.includes('dm-err-1'));
});




