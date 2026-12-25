import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DisconnectReason, type AuthenticationState, type ConnectionState, type WAMessage } from '@whiskeysockets/baileys';
import {
  AgentEngine,
  AgentGateway,
  InMemoryExecutionEnvironment,
  ModelCatalog,
  PairingStore,
  ProviderRegistry,
  WhatsAppChannelAdapter,
  chunkTextByLimit,
  createAgentApiService,
  createDefaultToolRegistry,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type ModelInfo,
  type OutboundMessage,
  type StreamChunk,
} from '../index.js';
import {
  DEFAULT_WHATSAPP_BROWSER,
  WhatsAppChannelAdapter as DirectWhatsappAdapter,
} from './channels/whatsapp/index.js';
import { DiscordChannelAdapter } from './channels/discord/index.js';
import { TelegramChannelAdapter } from './channels/telegram/index.js';
import { GenericWebhookChannelAdapter } from './channels/webhook/index.js';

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

test('AgentGateway: stages inbound media via Phase 9A, screens spoofed archives, and delivers created workspace artifacts', async () => {
  let sawImageBlock = false;
  let sawSpoofNotice = false;

  const { engine, env } = createHarnessSetup(async function* (params): AsyncGenerator<StreamChunk> {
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
    await rm(stateRoot, { recursive: true, force: true });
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
