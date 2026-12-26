import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WAMessage } from '@whiskeysockets/baileys';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import { createDefaultToolRegistry } from '../../src/tools/index.js';
import { AgentEngine } from '../../src/loop/engine.js';
import { ModelCatalog, ProviderRegistry, type CatalogCapableProvider } from '../../src/providers/index.js';
import type { LLMStreamParams, StreamChunk } from '../../src/types/providers.js';
import { AgentGateway } from '../../src/gateway/router.js';
import { PairingStore } from '../../src/gateway/pairing.js';
import { SentMessageLoopGuard } from '../../src/gateway/channels/whatsapp/loopGuard.js';
import {
  sanitizeWhatsappDocumentFilename,
  sendWhatsappOutbound,
} from '../../src/gateway/channels/whatsapp/media.js';
import {
  createWhatsappProgressDraftController,
  createWhatsappStatusReactionController,
  formatToolProgressLabel,
} from '../../src/gateway/channels/whatsapp/status.js';
import {
  ALL_THINKING_VERBS,
  CLAUDE_CODE_THINKING_VERBS,
  CUSTOM_THINKING_VERBS,
  createThinkingVerbRotator,
  formatThinkingDraftText,
} from '../../src/gateway/channels/whatsapp/thinkingAnimations.js';
import { WhatsAppChannelAdapter } from '../../src/gateway/channels/whatsapp/index.js';
import type { ChannelAdapter, InboundEnvelope, OutboundMessage } from '../../src/gateway/types.js';

function createFakeEngine(provider: CatalogCapableProvider, stateEnv: InMemoryExecutionEnvironment): AgentEngine {
  const catalog = new ModelCatalog();
  const registry = new ProviderRegistry({ catalog }).register(provider);
  return new AgentEngine({
    providerRegistry: registry,
    toolRegistry: createDefaultToolRegistry(),
    env: new InMemoryExecutionEnvironment({ cwd: '/ws' }),
    stateEnv,
    defaultModelTarget: 'gemini/gemini-2.5-flash',
    enableAutoDream: false,
  });
}

describe('Phase 5: Delivery, document filenames, status reactions, and editable progress drafts', () => {
  it('sanitizes outbound WhatsApp document filenames and adds extension from MIME type', () => {
    assert.equal(
      sanitizeWhatsappDocumentFilename('../../secret/report\0final?.pdf', 'application/pdf'),
      'report_final_.pdf',
    );
    assert.equal(
      sanitizeWhatsappDocumentFilename('quarterly summary', 'application/pdf'),
      'quarterly summary.pdf',
    );
    assert.equal(
      sanitizeWhatsappDocumentFilename('   ...   ', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      'document.docx',
    );
    const longName = `${'a'.repeat(180)}.txt`;
    const sanitizedLong = sanitizeWhatsappDocumentFilename(longName, 'text/plain');
    assert.ok(sanitizedLong.length <= 120);
    assert.ok(sanitizedLong.endsWith('.txt'));
  });

  it('quotes inbound WhatsApp messages on outbound replies and falls back cleanly if quoting fails', async () => {
    const calls: Array<{ jid: string; payload: Record<string, unknown>; options?: Record<string, unknown> }> = [];
    const quotedMsg = {
      key: {
        remoteJid: '1203630111222333@g.us',
        id: 'MSG_IN_1',
        participant: '256700000111@s.whatsapp.net',
        fromMe: false,
      },
      message: { conversation: '@Skye summarize this' },
    } as WAMessage;

    await sendWhatsappOutbound({
      sock: {
        sendMessage: async (jid, payload, options) => {
          calls.push({
            jid,
            payload: payload as Record<string, unknown>,
            options: options as Record<string, unknown> | undefined,
          });
          return { key: { id: `OUT_${calls.length}`, fromMe: true } } as WAMessage;
        },
      },
      message: {
        channelId: 'whatsapp',
        chatId: '1203630111222333@g.us',
        replyToMessageId: 'MSG_IN_1',
        text: 'Sure — here is the summary.',
      },
      quotedMessage: quotedMsg,
      loopGuard: new SentMessageLoopGuard(),
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.options?.quoted, quotedMsg);

    // Fallback when Baileys rejects quoted option (e.g. stale stanza): still delivers text!
    const fallbackCalls: Array<{ options?: Record<string, unknown> }> = [];
    await sendWhatsappOutbound({
      sock: {
        sendMessage: async (_jid, _payload, options) => {
          fallbackCalls.push({ options: options as Record<string, unknown> | undefined });
          if (options && 'quoted' in options) {
            throw new Error('quoted message not found');
          }
          return { key: { id: 'OUT_FALLBACK', fromMe: true } } as WAMessage;
        },
      },
      message: {
        channelId: 'whatsapp',
        chatId: '1203630111222333@g.us',
        replyToMessageId: 'MSG_STALE',
        text: 'Delivered without quote.',
      },
      quotedMessage: quotedMsg,
      loopGuard: new SentMessageLoopGuard(),
    });
    assert.equal(fallbackCalls.length, 2);
    assert.equal(fallbackCalls[0]!.options?.quoted, quotedMsg);
    assert.equal(fallbackCalls[1]!.options, undefined);
  });

  it('sends debounced group-safe status reactions (with participant key) and respects off/ack/status modes', async () => {
    const reactions: Array<{ jid: string; react: { text: string; key: Record<string, unknown> } }> = [];
    const sendReaction = async (jid: string, emoji: string, key: WAMessage['key']) => {
      reactions.push({ jid, react: { text: emoji, key: key as Record<string, unknown> } });
    };

    const groupKey: WAMessage['key'] = {
      remoteJid: '1203630999888777@g.us',
      id: 'GROUP_MSG_1',
      participant: '256700000222@s.whatsapp.net',
      fromMe: false,
    };

    // 'off' never sends anything
    const offCtrl = createWhatsappStatusReactionController({
      mode: 'off',
      chatId: groupKey.remoteJid!,
      messageKey: groupKey,
      sendReaction,
      delayMs: 10,
    });
    offCtrl.markWorking();
    offCtrl.markTool('web_search');
    await offCtrl.finish('ok');
    assert.equal(reactions.length, 0);

    // 'ack' sends 👀 immediately and clears on finish
    const ackCtrl = createWhatsappStatusReactionController({
      mode: 'ack',
      chatId: groupKey.remoteJid!,
      messageKey: groupKey,
      sendReaction,
      delayMs: 10,
    });
    ackCtrl.markWorking();
    await new Promise((r) => setTimeout(r, 15));
    await ackCtrl.finish('ok');
    assert.equal(reactions[0]?.react.text, '👀');
    assert.equal(reactions[0]?.react.key.participant, groupKey.participant);
    assert.equal(reactions[reactions.length - 1]?.react.text, '');

    // 'status' skips flicker on instant replies
    reactions.length = 0;
    const fastCtrl = createWhatsappStatusReactionController({
      mode: 'status',
      chatId: groupKey.remoteJid!,
      messageKey: groupKey,
      sendReaction,
      delayMs: 80,
    });
    fastCtrl.markWorking();
    await fastCtrl.finish('ok');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(reactions.length, 0);

    // 'status' emits working -> tool -> ✅ on slower turns with participant preserved
    const slowCtrl = createWhatsappStatusReactionController({
      mode: 'status',
      chatId: groupKey.remoteJid!,
      messageKey: groupKey,
      sendReaction,
      delayMs: 15,
    });
    slowCtrl.markWorking();
    await new Promise((r) => setTimeout(r, 30));
    slowCtrl.markTool('web_search');
    await new Promise((r) => setTimeout(r, 30));
    await slowCtrl.finish('ok');
    const emojis = reactions.map((r) => r.react.text);
    assert.equal(emojis[0], '⏳');
    assert.ok(emojis.includes('🔎'));
    assert.equal(emojis[emojis.length - 1], '✅');
    assert.ok(reactions.every((r) => r.react.key.participant === groupKey.participant));
  });

  it('edits a single WhatsApp progress draft in place and finalizes with the final text without duplicate messages', async () => {
    const sent: Array<{ jid: string; payload: Record<string, unknown> }> = [];
    let counter = 0;

    const draft = createWhatsappProgressDraftController({
      enabled: true,
      chatId: '256700000333@s.whatsapp.net',
      delayMs: 15,
      minEditIntervalMs: 10,
      sendMessage: async (jid, payload) => {
        counter++;
        sent.push({ jid, payload: payload as Record<string, unknown> });
        return { key: { id: `DRAFT_${counter}`, remoteJid: jid, fromMe: true } } as WAMessage;
      },
      onBotMessageId: () => undefined,
    });

    assert.equal(formatToolProgressLabel('web_search'), 'Searching the web');
    assert.equal(formatToolProgressLabel('read'), 'Reading file');

    draft.start();
    await new Promise((r) => setTimeout(r, 55));
    draft.update(formatToolProgressLabel('web_search'));
    await new Promise((r) => setTimeout(r, 45));

    const replaced = await draft.finalizeWithText('Final answer after searching!');
    assert.equal(replaced, true);
    // Critical regression check: router always calls onComplete(outcome) in finally —
    // finalized final replies must NEVER be deleted or overwritten!
    await draft.clearOrComplete('ok');
    await draft.clearOrComplete('error');
    assert.equal(sent.length, 3);
    assert.equal(sent[0]!.payload.edit, undefined);
    assert.equal((sent[1]!.payload.edit as { id?: string } | undefined)?.id, 'DRAFT_1');
    assert.equal((sent[2]!.payload.edit as { id?: string } | undefined)?.id, 'DRAFT_1');
    assert.equal(sent[2]!.payload.delete, undefined);
    assert.match(String(sent[2]!.payload.text), /Final answer after searching!/);

    // Unconfirmed orphan draft on 'ok' MUST NOT be deleted (prevents missing final answer if send wasn't confirmed).
    const unconfirmedSent: Array<{ jid: string; payload: Record<string, unknown> }> = [];
    const unconfirmedDraft = createWhatsappProgressDraftController({
      enabled: true,
      chatId: '256700000333@s.whatsapp.net',
      delayMs: 10,
      minEditIntervalMs: 10,
      sendMessage: async (jid, payload) => {
        unconfirmedSent.push({ jid, payload: payload as Record<string, unknown> });
        return { key: { id: 'UNCONFIRMED_1', remoteJid: jid, fromMe: true } } as WAMessage;
      },
    });
    unconfirmedDraft.start();
    await new Promise((r) => setTimeout(r, 45));
    await unconfirmedDraft.clearOrComplete('ok');
    assert.equal(unconfirmedSent.length, 2);
    assert.equal(unconfirmedSent[1]!.payload.delete, undefined, 'Draft must NEVER be deleted without confirmed final reply');
    assert.match(String(unconfirmedSent[1]!.payload.text), /Reply delivery could not be confirmed/i);

    // Once final reply delivery IS confirmed separately (e.g. attachments / multi-chunk), orphan draft deletes cleanly.
    const orphanSent: Array<{ jid: string; payload: Record<string, unknown> }> = [];
    const orphan = createWhatsappProgressDraftController({
      enabled: true,
      chatId: '256700000333@s.whatsapp.net',
      delayMs: 10,
      minEditIntervalMs: 10,
      sendMessage: async (jid, payload) => {
        orphanSent.push({ jid, payload: payload as Record<string, unknown> });
        return { key: { id: 'ORPHAN_1', remoteJid: jid, fromMe: true } } as WAMessage;
      },
    });
    orphan.start();
    await new Promise((r) => setTimeout(r, 45));
    orphan.confirmFinalReplySent();
    await orphan.clearOrComplete('ok');
    assert.equal(orphanSent.length, 2);
    assert.equal((orphanSent[1]!.payload.delete as { id?: string } | undefined)?.id, 'ORPHAN_1');
  });

  it('wires AgentGateway status/progress hooks and persists WhatsApp statusReactions/progressDrafts settings', async () => {
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');

    const events: string[] = [];
    let finalizeCalled = false;

    const provider: CatalogCapableProvider = {
      id: 'gemini',
      displayName: 'Fake Gemini',
      async listModels() {
        return [
          {
            id: 'gemini-2.5-flash',
            provider: 'gemini',
            displayName: 'Gemini 2.5 Flash',
            contextWindow: 1_000_000,
            maxOutputTokens: 8_192,
            capabilities: { toolCall: true, vision: true, reasoning: false },
          },
        ];
      },
      async *stream(params: LLMStreamParams): AsyncIterable<StreamChunk> {
        await new Promise((r) => setTimeout(r, 30));
        const hasToolResult = params.messages.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          yield {
            type: 'tool_call_start',
            toolCallId: 'tc_1',
            toolName: 'glob',
          };
          yield {
            type: 'tool_call_delta',
            toolCallId: 'tc_1',
            argumentsDelta: '{"pattern":"*.nonexistent"}',
          };
          yield {
            type: 'tool_call_end',
            toolCallId: 'tc_1',
            toolName: 'glob',
            input: { pattern: '*.nonexistent' },
          };
          yield {
            type: 'message_complete',
            stopReason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'tc_1',
                name: 'glob',
                input: { pattern: '*.nonexistent' },
              },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
          return;
        }
        yield { type: 'text_delta', delta: 'Done!' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'Done!' }],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const engine = createFakeEngine(provider, stateEnv);
    const gateway = new AgentGateway({ engine, pairing });
    const fakeAdapter: ChannelAdapter = {
      id: 'whatsapp',
      name: 'WhatsApp',
      start: async () => undefined,
      stop: async () => undefined,
      send: async (msg: OutboundMessage) => {
        events.push(`send:${msg.text}`);
      },
      getStatus: () => ({
        channelId: 'whatsapp',
        name: 'WhatsApp',
        status: 'connected',
        dmPolicy: 'open',
        configured: true,
      }),
      beginTurnFeedback: (_envelope: InboundEnvelope) => ({
        onToolStart: (name) => events.push(`tool:${name}`),
        onFinalReply: async (msg) => {
          finalizeCalled = true;
          events.push(`final:${msg.text}`);
          return true;
        },
        onComplete: async (outcome) => {
          events.push(`done:${outcome}`);
        },
      }),
    };

    gateway.registerAdapter(fakeAdapter);
    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '256700000444@s.whatsapp.net',
      senderId: '256700000444',
      messageId: 'IN_1',
      text: 'Check files and say done',
      timestamp: Date.now(),
    });

    assert.equal(finalizeCalled, true);
    assert.ok(events.includes('tool:glob'), `Expected tool:glob in ${JSON.stringify(events)}`);
    assert.ok(events.includes('final:Done!'));
    assert.ok(events.includes('done:ok'));
    assert.equal(events.some((e) => e.startsWith('send:')), false);

    // Persisted WhatsApp settings round-trip cleanly via WhatsAppChannelAdapter.
    const adapter = new WhatsAppChannelAdapter({ gateway, stateEnv, pairing });
    await adapter.setStatusSettings({ statusReactions: 'ack', progressDrafts: false });
    const status = adapter.getStatus();
    assert.equal(status.statusReactions, 'ack');
    assert.equal(status.progressDrafts, false);

    const adapter2 = new WhatsAppChannelAdapter({ gateway, stateEnv, pairing });
    await adapter2.restoreIfLinked();
    const status2 = adapter2.getStatus();
    assert.equal(status2.statusReactions, 'ack');
    assert.equal(status2.progressDrafts, false);
  });

  it('rotates Claude Code thinking verbs inside a single bubble, switches to tool labels, and prevents duplicate initial sends', async () => {
    assert.ok(CLAUDE_CODE_THINKING_VERBS.length >= 180);
    assert.equal(CUSTOM_THINKING_VERBS.length, 100);
    const normalizedAll = ALL_THINKING_VERBS.map((v) => v.trim().toLowerCase());
    assert.equal(
      new Set(normalizedAll).size,
      normalizedAll.length,
      'All thinking verbs must be unique with zero overlap',
    );
    assert.equal(ALL_THINKING_VERBS.length, CLAUDE_CODE_THINKING_VERBS.length + 100);
    assert.equal(formatThinkingDraftText('Pondering...'), '⏳ _Pondering..._');
    assert.equal(formatThinkingDraftText('  Thinking…  '), '⏳ _Thinking..._');

    // Rotator never repeats the same verb back-to-back even with a constant RNG.
    const rotator = createThinkingVerbRotator({
      verbs: ['Thinking', 'Pondering', 'Brewing'],
      random: () => 0,
    });
    const seq = [rotator.next(), rotator.next(), rotator.next()];
    assert.notEqual(seq[0], seq[1]);
    assert.notEqual(seq[1], seq[2]);

    const sent: Array<{ jid: string; payload: Record<string, unknown> }> = [];
    let counter = 0;
    let releaseInitialSend!: () => void;
    const initialSendGate = new Promise<void>((resolve) => {
      releaseInitialSend = resolve;
    });

    const draft = createWhatsappProgressDraftController({
      enabled: true,
      chatId: '256700000555@s.whatsapp.net',
      delayMs: 10,
      minEditIntervalMs: 10,
      thinkingIntervalMs: 35,
      thinkingVerbs: ['Thinking', 'Pondering', 'Synthesizing'],
      random: () => 0,
      sendMessage: async (jid, payload) => {
        counter++;
        sent.push({ jid, payload: payload as Record<string, unknown> });
        if (counter === 1) {
          await initialSendGate;
        }
        return { key: { id: `SINGLE_${counter}`, remoteJid: jid, fromMe: true } } as WAMessage;
      },
    });

    draft.start();
    draft.start(); // duplicate start must be ignored
    await new Promise((r) => setTimeout(r, 20));
    // While initial send is still in-flight, trigger tool update — must NOT send a 2nd bubble!
    draft.update('Searching the web');
    releaseInitialSend();
    await new Promise((r) => setTimeout(r, 40));

    const initialSends = sent.filter((s) => !s.payload.edit && !s.payload.delete);
    assert.equal(initialSends.length, 1, 'Expected exactly one initial draft bubble');
    assert.equal((sent[1]?.payload.edit as { id?: string } | undefined)?.id, 'SINGLE_1');
    assert.equal(sent[1]?.payload.text, '⏳ _Searching the web..._');

    // Resume thinking rotation for a subsequent model step and confirm it rotates in place.
    draft.markThinking();
    await new Promise((r) => setTimeout(r, 120));
    const afterResume = sent.slice(2).map((s) => String(s.payload.text));
    assert.ok(afterResume.length >= 2, `Expected rotating thinking edits, got ${JSON.stringify(afterResume)}`);
    assert.ok(sent.slice(1).every((s) => (s.payload.edit as { id?: string } | undefined)?.id === 'SINGLE_1'));
    await draft.finalizeWithText('All done!');
    assert.equal(sent[sent.length - 1]?.payload.text, 'All done!');
  });

  it('informs the user once in-place on model error and does not spam retries or requeue failed turns', async () => {
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');

    let providerCalls = 0;
    const provider: CatalogCapableProvider = {
      id: 'gemini',
      displayName: 'Failing Gemini',
      async listModels() {
        return [
          {
            id: 'gemini-2.5-flash',
            provider: 'gemini',
            displayName: 'Gemini 2.5 Flash',
            contextWindow: 1_000_000,
            maxOutputTokens: 8_192,
            capabilities: { toolCall: true, vision: true, reasoning: false },
          },
        ];
      },
      async *stream(): AsyncIterable<StreamChunk> {
        providerCalls++;
        throw new Error('503 Service Unavailable');
      },
    };

    const delivered: string[] = [];
    const editedFinals: string[] = [];
    const engine = createFakeEngine(provider, stateEnv);
    const gateway = new AgentGateway({ engine, pairing });
    gateway.registerAdapter({
      id: 'whatsapp',
      name: 'WhatsApp',
      start: async () => undefined,
      stop: async () => undefined,
      send: async (msg) => {
        delivered.push(msg.text);
      },
      getStatus: () => ({
        channelId: 'whatsapp',
        name: 'WhatsApp',
        status: 'connected',
        dmPolicy: 'open',
        configured: true,
      }),
      beginTurnFeedback: () => ({
        onFinalReply: async (msg) => {
          editedFinals.push(msg.text);
          return true;
        },
      }),
    });

    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '256700000999@s.whatsapp.net',
      senderId: '256700000999',
      messageId: 'ERR_1',
      text: 'Do something that hits a dead model',
      timestamp: Date.now(),
    });

    assert.equal(editedFinals.length, 1, 'Error should replace the single draft bubble once');
    assert.equal(delivered.length, 0, 'Should not emit a duplicate second error bubble');
    assert.match(editedFinals[0]!, /error|went wrong|unavailable/i);
    assert.ok(providerCalls <= 2, `Expected fast fail without retry spam, got ${providerCalls} calls`);
  });

  it('persists WhatsApp pinned modelTarget and skips all fallbacks and retries so exact errors surface immediately', async () => {
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');

    const calledModels: string[] = [];
    const provider: CatalogCapableProvider = {
      id: 'nvidia',
      displayName: 'Fake Nvidia',
      async listModels() {
        return [
          {
            id: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            provider: 'nvidia',
            displayName: 'Nemotron 120B',
            contextWindow: 128_000,
            maxOutputTokens: 8_192,
            capabilities: { toolCall: true, vision: true, reasoning: true },
          },
          {
            id: 'other-backup',
            provider: 'nvidia',
            displayName: 'Backup',
            contextWindow: 128_000,
            maxOutputTokens: 8_192,
            capabilities: { toolCall: true, vision: true, reasoning: false },
          },
        ];
      },
      async *stream(params: LLMStreamParams): AsyncIterable<StreamChunk> {
        calledModels.push(params.config.model);
        throw new Error('EXACT_PINNED_MODEL_FAILURE_429');
      },
    };

    const delivered: string[] = [];
    const engine = createFakeEngine(provider, stateEnv);
    const gateway = new AgentGateway({ engine, pairing });
    gateway.registerAdapter({
      id: 'whatsapp',
      name: 'WhatsApp',
      start: async () => undefined,
      stop: async () => undefined,
      send: async (msg) => {
        delivered.push(msg.text);
      },
      getStatus: () => ({
        channelId: 'whatsapp',
        name: 'WhatsApp',
        status: 'connected',
        dmPolicy: 'open',
        configured: true,
        modelTarget: 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
      }),
    });

    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '256700000888@s.whatsapp.net',
      senderId: '256700000888',
      messageId: 'PIN_1',
      text: 'ping',
      timestamp: Date.now(),
      modelTarget: 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
      disableFallback: true,
    });

    assert.deepEqual(calledModels, ['nvidia/nemotron-3.5-super-vl-120b-a12b']);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!, /EXACT_PINNED_MODEL_FAILURE_429/);

    // Verify WhatsAppChannelAdapter persists and clears modelTarget cleanly.
    const adapter = new WhatsAppChannelAdapter({ gateway, stateEnv, pairing });
    await adapter.setModelTarget('nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b');
    assert.equal(adapter.getStatus().modelTarget, 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b');

    const adapter2 = new WhatsAppChannelAdapter({ gateway, stateEnv, pairing });
    await adapter2.restoreIfLinked();
    assert.equal(adapter2.getStatus().modelTarget, 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b');

    await adapter2.setModelTarget(null);
    assert.equal(adapter2.getStatus().modelTarget, undefined);
  });
});
