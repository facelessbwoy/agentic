import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AuthenticationState, ConnectionState, WAMessage } from '@whiskeysockets/baileys';
import {
  AgentEngine,
  AgentGateway,
  GatewayLogger,
  InMemoryExecutionEnvironment,
  LocalExecutionEnvironment,
  ModelCatalog,
  PairingStore,
  ProviderRegistry,
  WhatsAppChannelAdapter,
  createAgentApiService,
  createDefaultToolRegistry,
  type CatalogCapableProvider,
  type GatewayLogEntry,
  type LLMStreamParams,
  type ModelInfo,
  type OutboundMessage,
  type StreamChunk,
} from '../../src/index.js';

function makeTestModel(): ModelInfo {
  return {
    provider: 'openai',
    id: 'phase2-test-model',
    displayName: 'Phase 2 Test Model',
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    capabilities: { toolCall: true, vision: false, reasoning: false },
  };
}

function createHarness(
  streamFn: (params: LLMStreamParams) => AsyncIterable<StreamChunk>,
  opts: { readonly stateEnv?: LocalExecutionEnvironment | InMemoryExecutionEnvironment } = {},
) {
  const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
  const stateEnv = opts.stateEnv ?? new InMemoryExecutionEnvironment({ cwd: '/state' });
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
    defaultModelTarget: 'openai/phase2-test-model',
    enableAutoDream: false,
  });
  return { engine, env, stateEnv };
}

function createLogCollector() {
  const logs: GatewayLogEntry[] = [];
  const logger = new GatewayLogger({
    sink: (entry) => {
      logs.push(entry);
    },
  });
  return { logs, logger };
}

test('Phase 2: separates groupAllowFrom & group activation cleanly from DM pairing + HTTP API', async () => {
  const { engine, stateEnv } = createHarness(async function* () {
    yield { type: 'text_delta', delta: 'Group reply' };
    yield {
      type: 'message_complete',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
      content: [{ type: 'text', text: 'Group reply' }],
    };
  });

  const pairing = new PairingStore(stateEnv);
  const { logs, logger } = createLogCollector();
  const gateway = new AgentGateway({ engine, pairing, logger });

  // DM policy is open and Alice is in DM allowFrom — this MUST NOT authorize Alice inside groups!
  await pairing.setDmPolicy('whatsapp', 'open');
  await pairing.addToAllowlist('whatsapp', '+256700111222');
  await pairing.setGroupPolicy('whatsapp', 'allowlist');
  await pairing.allowGroup('whatsapp', '120363000999@g.us', 'Two Member Group');

  const replies: OutboundMessage[] = [];
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '120363000999@g.us',
    senderId: '256700111222',
    senderName: 'Alice',
    isGroup: true,
    wasMentioned: true,
    text: '@Skye hi',
    reply: async (m) => {
      replies.push(m);
    },
  });

  assert.equal(replies.length, 0, 'DM allowlist/open policy must NOT authorize group senders');
  assert.ok(
    logs.some(
      (l) => l.event === 'dropped' && l.reason === 'group_sender_not_allowlisted',
    ),
    'Dropped unauthorized group sender must log reason group_sender_not_allowlisted',
  );

  // Now add Alice to groupAllowFrom (separate from DM allowFrom); group succeeds while DM pairing remains isolated.
  const addedGroupSender = await pairing.addToGroupAllowlist('whatsapp', '+256700111222');
  assert.equal(addedGroupSender, true);

  // Test reverse isolation: Bob in groupAllowFrom is NOT allowed in pairing-only DMs.
  await pairing.setDmPolicy('whatsapp', 'pairing');
  await pairing.addToGroupAllowlist('whatsapp', '+256700333444');
  const bobDmDecision = await pairing.checkAccess({
    channelId: 'whatsapp',
    senderId: '256700333444',
    isGroup: false,
  });
  assert.equal(bobDmDecision.allowed, false);
  assert.equal(bobDmDecision.reason, 'pairing_required');

  // Verify Alice is now admitted in the group
  await gateway.handleInbound({
    channelId: 'whatsapp',
    chatId: '120363000999@g.us',
    senderId: '256700111222',
    senderName: 'Alice',
    isGroup: true,
    wasMentioned: true,
    text: '@Skye hi',
    reply: async (m) => {
      replies.push(m);
    },
  });
  assert.equal(replies.length, 1);

  // Verify groupActivation defaults to 'mention' and supports per-group & channel overrides
  assert.equal(await pairing.getGroupActivation('whatsapp'), 'mention');
  assert.equal(await pairing.getGroupActivation('whatsapp', '120363000999@g.us'), 'mention');
  await pairing.setGroupActivation('whatsapp', 'always', '120363000999@g.us');
  assert.equal(await pairing.getGroupActivation('whatsapp', '120363000999@g.us'), 'always');
  assert.equal(await pairing.getGroupActivation('whatsapp'), 'mention');

  // Verify summary & HTTP API expose groupAllowFrom and groupActivation
  const api = createAgentApiService({ engine });
  const info = await api.start(0, '127.0.0.1');
  try {
    const base = info.url;

    const addGroupSenderRes = await fetch(`${base}/v1/gateway/pairing/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: 'whatsapp',
        action: 'group_allow',
        senderId: '+256700888777',
      }),
    });
    assert.equal(addGroupSenderRes.status, 200);

    const setActRes = await fetch(`${base}/v1/gateway/pairing/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: 'whatsapp',
        action: 'group_activation',
        chatId: '120363000999@g.us',
        groupActivation: 'always',
      }),
    });
    assert.equal(setActRes.status, 200);

    const listRes = await fetch(`${base}/v1/gateway/pairing`);
    assert.equal(listRes.status, 200);
    const snapshot = (await listRes.json()) as {
      policies: Array<{
        channelId: string;
        groupAllowFrom?: string[];
        groupActivation?: string;
        allowedGroups: Array<{ chatId: string; activation?: string }>;
      }>;
    };
    const waPol = snapshot.policies.find((p) => p.channelId === 'whatsapp');
    assert.ok(waPol?.groupAllowFrom?.includes('+256700888777'));
    assert.equal(waPol?.groupActivation, 'mention');
    assert.equal(
      waPol?.allowedGroups.find((g) => g.chatId === '120363000999@g.us')?.activation,
      'always',
    );
  } finally {
    api.server.closeAllConnections?.();
    await api.stop();
  }
});

test('Phase 2: reproduces "@Skye hi" failure in a two-member group with poisoned subject cache, LID-only identity, and :device mentions', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'p2-two-member-'));
  try {
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    let llmCalls = 0;
    const { engine } = createHarness(
      async function* () {
        llmCalls++;
        yield { type: 'text_delta', delta: 'Hi there! Ready in the group.' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
          content: [{ type: 'text', text: 'Hi there! Ready in the group.' }],
        };
      },
      { stateEnv },
    );

    const pairing = new PairingStore(stateEnv);
    await pairing.setGroupPolicy('whatsapp', 'allowlist');
    await pairing.allowGroup('whatsapp', '120363000222@g.us', 'Two Member Chat');
    await pairing.addToGroupAllowlist('whatsapp', '+256700111222');

    const { logs, logger } = createLogCollector();
    const gateway = new AgentGateway({ engine, pairing, logger });
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const sentPayloads: Array<{ jid: string; text?: string }> = [];
    let groupMetadataCalls = 0;

    const mockSock = {
      ev: {
        on(event: string, listener: (arg: unknown) => void) {
          handlers[event] ??= [];
          handlers[event]!.push(listener);
        },
      },
      // Socket intentionally omits `user.lid` and exposes bot phone with `:1` device suffix
      user: { id: '256760997092:1@s.whatsapp.net' },
      signalRepository: {
        lidMapping: {
          getPNForLID: async (lid: string) => {
            const clean = lid.replace(/:\d+(?=@)/, '');
            if (clean === '180737374449833@lid') return '256760997092@s.whatsapp.net';
            if (clean === '29038894661664@lid') return '256700111222@s.whatsapp.net';
            return null;
          },
        },
      },
      groupMetadata: async (jid: string) => {
        groupMetadataCalls++;
        if (jid !== '120363000222@g.us') return null;
        return {
          id: jid,
          subject: 'Two Member Chat',
          // Bot entry only has LID (no `phoneNumber` field), requiring LID->PN lookup!
          participants: [
            { id: '180737374449833:0@lid' },
            { id: '29038894661664@lid', notify: 'Douglas' },
          ],
        };
      },
      requestPairingCode: async () => 'ABCD1234',
      sendMessage: async (jid: string, payload: { text?: string }) => {
        sentPayloads.push({ jid, text: payload.text });
        return { key: { id: `bot-sent-${sentPayloads.length}`, remoteJid: jid, fromMe: true } } as WAMessage;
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
    await wa.setModelTarget('openai/phase2-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    // Poison `groupSubjectCache` via `messaging-history.set` chats & `groups.update` (which carry no participants!)
    for (const h of handlers['messaging-history.set'] ?? []) {
      h({ chats: [{ id: '120363000222@g.us', name: 'Two Member Chat' }] });
    }
    for (const h of handlers['groups.update'] ?? []) {
      h([{ id: '120363000222@g.us', subject: 'Two Member Chat' }]);
    }
    await new Promise((r) => setTimeout(r, 40));

    const emit = async (msg: WAMessage) => {
      for (const h of handlers['messages.upsert'] ?? []) {
        h({ type: 'notify', messages: [msg] });
      }
      await new Promise((r) => setTimeout(r, 80));
    };

    // 1. Native LID mention with `:2` device suffix even after subject cache was pre-populated without participants!
    await emit({
      key: {
        id: 'm-two-lid-device',
        remoteJid: '120363000222@g.us',
        participant: '29038894661664:4@lid',
        fromMe: false,
      },
      message: {
        extendedTextMessage: {
          text: '@180737374449833 hi',
          contextInfo: { mentionedJid: ['180737374449833:2@lid'] },
        },
      },
    });
    assert.ok(groupMetadataCalls >= 1, 'Subject-only updates must not suppress sock.groupMetadata');
    assert.equal(llmCalls, 1, 'Bot must reply to native LID:device mention in 2-member group');

    // 2. Plain text "@Skye hi" in two-member group
    await emit({
      key: {
        id: 'm-two-name',
        remoteJid: '120363000222@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: '@Skye hi' },
    });
    assert.equal(llmCalls, 2);

    // 3. Text "@+256760997092" and "@256760997092:0" mentions
    await emit({
      key: {
        id: 'm-two-plus-phone',
        remoteJid: '120363000222@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: 'ping @+256760997092:0 please' },
    });
    assert.equal(llmCalls, 3);

    // 4. Unmentioned message logs dropped reason and does NOT reply
    await emit({
      key: {
        id: 'm-two-unmentioned',
        remoteJid: '120363000222@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: 'just thinking out loud' },
    });
    assert.equal(llmCalls, 3);
    assert.ok(
      logs.some((l) => l.event === 'dropped' && l.reason === 'not_mentioned'),
      'Unmentioned group message must log dropped with reason not_mentioned',
    );

    // 5. Group activation = 'always' replies without mention (both API and /activation command)
    await emit({
      key: {
        id: 'm-two-cmd-always',
        remoteJid: '120363000222@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: '@Skye /activation always' },
    });
    assert.equal(await pairing.getGroupActivation('whatsapp', '120363000222@g.us'), 'always');

    await emit({
      key: {
        id: 'm-two-always-chatter',
        remoteJid: '120363000222@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: 'now reply without a tag!' },
    });
    assert.equal(llmCalls, 4);

    // Manual fromMe message from owner's phone in 'always' mode MUST NOT self-trigger without @mention!
    await emit({
      key: {
        id: 'm-two-owner-manual',
        remoteJid: '120363000222@g.us',
        fromMe: true,
      },
      pushName: 'Owner',
      message: { conversation: 'Owner talking casually on phone' },
    });
    assert.equal(llmCalls, 4, 'Manual fromMe phone message in always mode must not hijack into bot reply');

    // Switch back via /activation mention
    await emit({
      key: {
        id: 'm-two-cmd-mention',
        remoteJid: '120363000222@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      pushName: 'Douglas',
      message: { conversation: '/activation mention' },
    });
    assert.equal(await pairing.getGroupActivation('whatsapp', '120363000222@g.us'), 'mention');

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Phase 2: unmentioned context marked clearly, accurate sender names, one session per group, and strict isolation', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'p2-context-isolation-'));
  try {
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    const capturedCalls: Array<{ systemPrompt: string; messages: LLMStreamParams['messages'] }> = [];
    const { engine } = createHarness(
      async function* (params) {
        capturedCalls.push({
          systemPrompt: `${params.cacheableSystemPrompt ?? ''}\n${params.systemPrompt ?? ''}`,
          messages: params.messages,
        });
        yield { type: 'text_delta', delta: 'Noted' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
          content: [{ type: 'text', text: 'Noted' }],
        };
      },
      { stateEnv },
    );

    // Seed global memory, topic memory, and DM scoped memory — NONE may leak into Group A
    await engine.memoryManager.store.writeIndex('- GLOBAL_SECRET_TOKEN_XYZ');
    await engine.memoryManager.store.writeTopic('secret-topic', 'TOP_SECRET_TOPIC_CONTENT');
    const dmMem = engine.createScopedMemoryManager('whatsapp_dm_256700111222@s.whatsapp.net');
    await dmMem.store.writeIndex('- DM_PRIVATE_NOTE_DOUGLAS');

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'allowlist');
    await pairing.addToAllowlist('whatsapp', '+256700111222');
    await pairing.setGroupPolicy('whatsapp', 'allowlist');
    await pairing.allowGroup('whatsapp', '120363111111@g.us', 'Group Alpha');
    await pairing.allowGroup('whatsapp', '120363222222@g.us', 'Group Beta');
    await pairing.addToGroupAllowlist('whatsapp', '+256700111222');
    await pairing.addToGroupAllowlist('whatsapp', '+256700333444');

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
          user: { id: '256760997092:1@s.whatsapp.net', lid: '180737374449833@lid' },
          groupMetadata: async (jid: string) => ({
            id: jid,
            subject: jid === '120363111111@g.us' ? 'Group Alpha' : 'Group Beta',
            participants: [
              { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
              { id: '256700111222@s.whatsapp.net', notify: 'Alice' },
              { id: '29038894661664@lid', phoneNumber: '256700333444@s.whatsapp.net', notify: 'Bob' },
            ],
          }),
          requestPairingCode: async () => 'ABCD1234',
          sendMessage: async (jid: string) =>
            ({ key: { id: `bot-msg-${Date.now()}`, remoteJid: jid, fromMe: true } }) as WAMessage,
          end: () => {},
        }) as unknown as never,
    });
    await wa.setModelTarget('openai/phase2-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    const emit = async (msg: WAMessage) => {
      for (const h of handlers['messages.upsert'] ?? []) {
        h({ type: 'notify', messages: [msg] });
      }
      await new Promise((r) => setTimeout(r, 80));
    };

    // DM message from Douglas with secret DM text
    await emit({
      key: { id: 'dm-secret-1', remoteJid: '256700111222@s.whatsapp.net', fromMe: false },
      pushName: 'Alice',
      message: { conversation: 'DM_CHAT_SECRET_DO_NOT_LEAK' },
    });

    // Other group message in Group Beta
    await emit({
      key: {
        id: 'gb-secret-1',
        remoteJid: '120363222222@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Alice',
      message: { conversation: '@Skye GROUP_BETA_SECRET_LINE' },
    });

    // Unmentioned messages in Group Alpha (including Bob with no pushName -> resolved from groupMetadata,
    // and manual fromMe owner message which MUST NOT be labeled as Skye / assistant!)
    await emit({
      key: {
        id: 'ga-unm-1',
        remoteJid: '120363111111@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      message: { conversation: 'Bob here without pushName' },
    });
    await emit({
      key: {
        id: 'ga-owner-manual',
        remoteJid: '120363111111@g.us',
        fromMe: true,
      },
      pushName: 'DouglasPhone',
      message: { conversation: 'Owner manual note from phone' },
    });
    assert.equal(capturedCalls.length, 2); // Only DM + Group Beta so far

    // Mention Skye in Group Alpha -> includes unmentioned messages clearly marked, NO DM/Global/GroupB leaks
    await emit({
      key: {
        id: 'ga-ment-1',
        remoteJid: '120363111111@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Alice',
      message: { conversation: '@Skye catch up please' },
    });
    assert.equal(capturedCalls.length, 3);
    const callA1 = capturedCalls[2]!;
    const msgA1Dump = JSON.stringify(callA1.messages);
    assert.ok(msgA1Dump.includes('Bob (256700333444)'), 'Sender name must resolve from group metadata');
    assert.ok(msgA1Dump.toLowerCase().includes('unmentioned'), 'Unmentioned context must be clearly marked');
    assert.ok(msgA1Dump.includes('[Current message]:'));
    assert.ok(
      !msgA1Dump.includes('[Skye]: Owner manual note') &&
        callA1.messages.every((m) => m.role === 'user'),
      'Manual fromMe owner message must NOT impersonate assistant/bot',
    );
    assert.ok(!callA1.systemPrompt.includes('GLOBAL_SECRET_TOKEN_XYZ'));
    assert.ok(!callA1.systemPrompt.includes('TOP_SECRET_TOPIC_CONTENT'));
    assert.ok(!callA1.systemPrompt.includes('DM_PRIVATE_NOTE_DOUGLAS'));
    assert.ok(!msgA1Dump.includes('DM_CHAT_SECRET_DO_NOT_LEAK'));
    assert.ok(!msgA1Dump.includes('GROUP_BETA_SECRET_LINE'));

    // Second turn in Group Alpha from Bob (via LID) shares the SAME group session AND marks any new unmentioned chat
    await emit({
      key: {
        id: 'ga-unm-2',
        remoteJid: '120363111111@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Alice',
      message: { conversation: 'Between turns side comment' },
    });
    await emit({
      key: {
        id: 'ga-ment-2',
        remoteJid: '120363111111@g.us',
        participant: '29038894661664@lid',
        fromMe: false,
      },
      message: { conversation: '@Skye follow up on same session' },
    });
    assert.equal(capturedCalls.length, 4);
    const callA2 = capturedCalls[3]!;
    // Same group session has user + assistant from Turn 1, then Turn 2 user
    assert.equal(callA2.messages.length, 3);
    const turn2UserText = JSON.stringify(callA2.messages[2]!);
    assert.ok(turn2UserText.includes('Between turns side comment'));
    assert.ok(turn2UserText.toLowerCase().includes('unmentioned'));
    assert.equal(gateway.resolveSessionId('whatsapp', '120363111111@g.us'), 'gw:whatsapp:120363111111@g.us');

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Phase 2: blocks self-replies (across restarts/quotes), status/broadcast, offline replay, duplicates, and logs all drop reasons', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'p2-safety-guards-'));
  try {
    const stateEnv = new LocalExecutionEnvironment({ cwd: path.join(rootDir, 'state') });
    let llmCalls = 0;
    const { engine } = createHarness(
      async function* () {
        llmCalls++;
        yield { type: 'text_delta', delta: '@Skye is listening!' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
          content: [{ type: 'text', text: '@Skye is listening!' }],
        };
      },
      { stateEnv },
    );

    const pairing = new PairingStore(stateEnv);
    await pairing.setGroupPolicy('whatsapp', 'allowlist');
    await pairing.allowGroup('whatsapp', '120363333333@g.us', 'Safety Group');
    await pairing.addToGroupAllowlist('whatsapp', '+256700111222');

    const { logs, logger } = createLogCollector();
    const gateway = new AgentGateway({ engine, pairing, logger });
    let handlers: Record<string, ((arg: unknown) => void)[]> = {};
    let downloadCalls = 0;
    let composingCalls = 0;

    const createWa = () =>
      new WhatsAppChannelAdapter({
        gateway,
        stateEnv,
        pairing,
        debounceMs: 0,
        downloadMedia: async () => {
          downloadCalls++;
          return Buffer.from('img');
        },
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
            user: { id: '256760997092:1@s.whatsapp.net', lid: '180737374449833:1@lid' },
            sendPresenceUpdate: async (presence: string) => {
              if (presence === 'composing') composingCalls++;
            },
            groupMetadata: async (jid: string) => ({
              id: jid,
              subject: 'Safety Group',
              participants: [
                { id: '180737374449833@lid', phoneNumber: '256760997092@s.whatsapp.net' },
                { id: '256700111222@s.whatsapp.net', notify: 'Alice' },
              ],
            }),
            requestPairingCode: async () => 'ABCD1234',
            sendMessage: async (jid: string) =>
              ({ key: { id: 'persisted-bot-msg-1', remoteJid: jid, fromMe: true } }) as WAMessage,
            end: () => {},
          }) as unknown as never,
      });

    let wa = createWa();
    await wa.setModelTarget('openai/phase2-test-model');
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    const emit = async (msg: WAMessage, upsertType: 'notify' | 'append' = 'notify') => {
      for (const h of handlers['messages.upsert'] ?? []) {
        h({ type: upsertType, messages: [msg] });
      }
      await new Promise((r) => setTimeout(r, 70));
    };

    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Trigger a legitimate bot reply so `persisted-bot-msg-1` is stored in historyStore
    await emit({
      key: {
        id: 'm-legit-1',
        remoteJid: '120363333333@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      messageTimestamp: nowSec,
      pushName: 'Alice',
      message: { conversation: '@Skye start' },
    });
    assert.equal(llmCalls, 1);

    // 2. Duplicate messageId replay must be ignored
    await emit({
      key: {
        id: 'm-legit-1',
        remoteJid: '120363333333@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      messageTimestamp: nowSec,
      pushName: 'Alice',
      message: { conversation: '@Skye start' },
    });
    assert.equal(llmCalls, 1);
    assert.ok(logs.some((l) => l.event === 'dropped' && l.reason === 'duplicate_replayed_message'));

    // 3. Status, broadcast, and newsletter JIDs must be dropped & logged
    await emit({
      key: { id: 'st-1', remoteJid: 'status@broadcast', participant: '256700111222@s.whatsapp.net', fromMe: false },
      message: { conversation: '@Skye look' },
    });
    await emit({
      key: { id: 'br-1', remoteJid: '99999@broadcast', participant: '256700111222@s.whatsapp.net', fromMe: false },
      message: { conversation: '@Skye look' },
    });
    assert.equal(llmCalls, 1);
    assert.ok(logs.some((l) => l.event === 'dropped' && l.reason === 'broadcast_ignored'));

    // 4. Old offline append history replay (> 60s old before connectedAt) must be dropped & logged
    await emit(
      {
        key: {
          id: 'old-append-1',
          remoteJid: '120363333333@g.us',
          participant: '256700111222@s.whatsapp.net',
          fromMe: false,
        },
        messageTimestamp: nowSec - 90,
        pushName: 'Alice',
        message: { conversation: '@Skye old message' },
      },
      'append',
    );
    assert.equal(llmCalls, 1);
    assert.ok(logs.some((l) => l.event === 'dropped' && l.reason === 'history_replay_ignored'));

    // 5. Message with bot's own PN/LID as sender (fromMe: false) must be dropped
    await emit({
      key: {
        id: 'self-spoof-1',
        remoteJid: '120363333333@g.us',
        participant: '180737374449833@lid',
        fromMe: false,
      },
      message: { conversation: '@Skye loop' },
    });
    assert.equal(llmCalls, 1);
    assert.ok(logs.some((l) => l.event === 'dropped' && l.reason === 'self_sender_ignored'));

    // 6. fromMe quote-reply to bot's own stanza must NOT trigger self-reply
    await emit({
      key: {
        id: 'self-quote-1',
        remoteJid: '120363333333@g.us',
        fromMe: true,
      },
      message: {
        extendedTextMessage: {
          text: 'Nice reply',
          contextInfo: { stanzaId: 'persisted-bot-msg-1', participant: '256760997092@s.whatsapp.net' },
        },
      },
    });
    assert.equal(llmCalls, 1);

    // 7. Unauthorized group with attachment must NOT download media or send typing presence
    await emit({
      key: {
        id: 'unauth-grp-media',
        remoteJid: '120363999999@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Alice',
      message: { imageMessage: { caption: '@Skye inspect this', mimetype: 'image/png' } },
    });
    assert.equal(downloadCalls, 0, 'Unauthorized group must not download media');
    assert.equal(composingCalls, 1, 'Unauthorized group must not send typing presence');
    assert.ok(logs.some((l) => l.event === 'dropped' && l.reason === 'group_not_allowlisted'));

    // 8. Simulate adapter restart (fresh in-memory loopGuard!): echoed bot message ID must STILL be suppressed!
    await wa.stop();
    handlers = {};
    wa = createWa();
    gateway.registerAdapter(wa);
    await wa.start();
    for (const h of handlers['connection.update'] ?? []) {
      h({ connection: 'open' } satisfies Partial<ConnectionState>);
    }

    await emit({
      key: {
        id: 'persisted-bot-msg-1',
        remoteJid: '120363333333@g.us',
        fromMe: true,
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: '@Skye is listening!' },
    });
    assert.equal(llmCalls, 1, 'Bot echo replayed after restart must stay suppressed via historyStore');
    assert.ok(logs.some((l) => l.event === 'dropped' && l.reason === 'agent_echo_suppressed'));

    // 9. After restart, another group member quote-replying to `persisted-bot-msg-1` STILL matches bot reply!
    await emit({
      key: {
        id: 'm-post-restart-quote',
        remoteJid: '120363333333@g.us',
        participant: '256700111222@s.whatsapp.net',
        fromMe: false,
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      pushName: 'Alice',
      message: {
        extendedTextMessage: {
          text: 'following up after restart',
          contextInfo: { stanzaId: 'persisted-bot-msg-1' },
        },
      },
    });
    assert.equal(llmCalls, 2);

    await wa.stop();
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
