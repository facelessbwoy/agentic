import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WAMessage } from '@whiskeysockets/baileys';
import { InMemoryExecutionEnvironment } from '../tools/environments/memory.js';
import { createDefaultToolRegistry } from '../tools/index.js';
import { AgentEngine } from '../loop/engine.js';
import { ModelCatalog, ProviderRegistry, type CatalogCapableProvider } from '../providers/index.js';
import type { LLMStreamParams, StreamChunk } from '../types/providers.js';
import { AgentGateway } from './router.js';
import { PairingStore } from './pairing.js';
import { SentMessageLoopGuard } from './channels/whatsapp/loopGuard.js';
import {
  sanitizeWhatsappDocumentFilename,
  sendWhatsappOutbound,
} from './channels/whatsapp/media.js';
import {
  createWhatsappProgressDraftController,
  createWhatsappStatusReactionController,
  formatToolProgressLabel,
} from './channels/whatsapp/status.js';
import { WhatsAppChannelAdapter } from './channels/whatsapp/index.js';
import type { ChannelAdapter, InboundEnvelope, OutboundMessage } from './types.js';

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
    await new Promise((r) => setTimeout(r, 30));
    draft.update(formatToolProgressLabel('web_search'));
    await new Promise((r) => setTimeout(r, 25));

    const replaced = await draft.finalizeWithText('Final answer after searching!');
    assert.equal(replaced, true);
    assert.equal(sent.length, 3);
    assert.equal(sent[0]!.payload.edit, undefined);
    assert.equal((sent[1]!.payload.edit as { id?: string } | undefined)?.id, 'DRAFT_1');
    assert.equal((sent[2]!.payload.edit as { id?: string } | undefined)?.id, 'DRAFT_1');
    assert.match(String(sent[2]!.payload.text), /Final answer after searching!/);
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
});
