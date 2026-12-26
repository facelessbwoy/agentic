import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import type { WAMessage } from '@whiskeysockets/baileys';
import { InMemoryExecutionEnvironment } from '../../src/tools/index.js';
import { PairingStore } from '../../src/gateway/pairing.js';
import {
  buildWhatsappChatStyleIndexPrompt,
  createWhatsappChatStyleTool,
  loadWhatsappChatStyleGuide,
  WHATSAPP_CHAT_STYLE_IDS,
  type WhatsappChatStyleId,
} from '../../src/gateway/channels/whatsapp/chatStyles.js';
import { buildWhatsappSystemPrompt } from '../../src/gateway/channels/whatsapp/prompts.js';
import { SentMessageLoopGuard } from '../../src/gateway/channels/whatsapp/loopGuard.js';
import {
  extractWhatsappMessageParts,
  forwardWhatsappMessage,
} from '../../src/gateway/channels/whatsapp/media.js';
import { createWhatsappForwardTool } from '../../src/gateway/channels/whatsapp/tools.js';
import { WhatsAppChannelAdapter } from '../../src/gateway/channels/whatsapp/index.js';
import { loadWhatsappMeta } from '../../src/gateway/channels/whatsapp/pairingAuth.js';
import type { GatewayInboundSink } from '../../src/gateway/types.js';

describe('WhatsApp dynamic chat styles, mandatory model routing, and message forwarding', () => {
  it('exposes only a compact style index in system prompt and loads each of the 7 .md guides lazily', async () => {
    const prompt = buildWhatsappSystemPrompt({
      agentName: 'Skye',
      chatId: '256700111222@s.whatsapp.net',
      isGroup: false,
      senderLabel: 'Douglas (256700111222)',
    });

    const expectedStyles: readonly WhatsappChatStyleId[] = [
      'professional',
      'friendly',
      'tutor',
      'advisor',
      'buddy',
      'manager',
      'peers',
    ];
    assert.deepEqual([...WHATSAPP_CHAT_STYLE_IDS], [...expectedStyles]);

    // Compact index mentions style names without dumping full example guides.
    const indexOnly = buildWhatsappChatStyleIndexPrompt();
    assert.ok(indexOnly.length < 1_000, `index should stay compact, got ${indexOnly.length}`);
    assert.ok(prompt.includes('whatsapp_select_chat_style'));
    assert.ok(!prompt.includes('Invoice #204'), 'full professional.md must not bloat base prompt');
    assert.ok(!prompt.includes('eggs on toast'), 'full buddy.md must not bloat base prompt');

    const active = new Map<string, WhatsappChatStyleId>();
    const tool = createWhatsappChatStyleTool({
      sessionId: 'gw:whatsapp:test',
      getActiveStyle: (sid) => active.get(sid),
      setActiveStyle: (sid, style) => active.set(sid, style),
    });

    for (const styleId of expectedStyles) {
      const guide = await loadWhatsappChatStyleGuide(styleId);
      assert.ok(guide.length > 150, `${styleId}.md should include meaningful guidance + examples`);
      assert.ok(guide.includes('<example>'), `${styleId}.md should include concrete examples`);

      const res = await tool.execute({ style: styleId }, {} as never);
      assert.equal(res.isError, undefined);
      assert.equal(active.get('gw:whatsapp:test'), styleId);
      assert.ok(res.content.includes(guide.slice(0, 60)));
    }
  });

  it('extracts inbound forwarded flags, forwarding scores, and newsletter metadata', () => {
    const freqMsg: Pick<WAMessage, 'message'> = {
      message: {
        extendedTextMessage: {
          text: 'Check out this rumor',
          contextInfo: {
            isForwarded: true,
            forwardingScore: 7,
          },
        },
      },
    };
    const freqExtracted = extractWhatsappMessageParts(freqMsg);
    assert.equal(freqExtracted.text, 'Check out this rumor');
    assert.deepEqual(freqExtracted.forwarded, {
      isForwarded: true,
      forwardingScore: 7,
      isFrequentlyForwarded: true,
    });

    const channelFwdMsg: Pick<WAMessage, 'message'> = {
      message: {
        extendedTextMessage: {
          text: 'Breaking update',
          contextInfo: {
            isForwarded: true,
            forwardingScore: 1,
            forwardedNewsletterMessageInfo: {
              newsletterJid: '120363000111222@newsletter',
              newsletterName: 'Tech Digest',
            },
          },
        },
      },
    };
    const chanExtracted = extractWhatsappMessageParts(channelFwdMsg);
    assert.equal(chanExtracted.forwarded?.isForwarded, true);
    assert.equal(chanExtracted.forwarded?.newsletterName, 'Tech Digest');
    assert.equal(chanExtracted.forwarded?.newsletterJid, '120363000111222@newsletter');
  });

  it('forwards messages natively via Baileys, records loopGuard ID, blocks view-once, and enforces target auth', async () => {
    const sentPayloads: Array<{ chatId: string; payload: unknown }> = [];
    const loopGuard = new SentMessageLoopGuard();
    const sock = {
      sendMessage: async (chatId: string, payload: unknown) => {
        sentPayloads.push({ chatId, payload });
        return { key: { id: 'FWD_OUT_1', remoteJid: chatId, fromMe: true } } as WAMessage;
      },
    };

    const sourceMsg = {
      key: { id: 'SRC_1', remoteJid: '256700111222@s.whatsapp.net', fromMe: false },
      message: { conversation: 'Hello world' },
    } as WAMessage;

    const okRes = await forwardWhatsappMessage({
      sock: sock as never,
      targetChatId: '120363000999@g.us',
      sourceMessage: sourceMsg,
      loopGuard,
      force: true,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.forwardedMessageId, 'FWD_OUT_1');
    assert.equal(loopGuard.wasSentByAgent('FWD_OUT_1'), true);
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual(sentPayloads[0]?.payload, { forward: sourceMsg, force: true });

    const viewOnceMsg = {
      key: { id: 'VO_1', remoteJid: '256700111222@s.whatsapp.net', fromMe: false },
      message: {
        viewOnceMessageV2: {
          message: { imageMessage: { mimetype: 'image/jpeg' } },
        },
      },
    } as WAMessage;

    const voRes = await forwardWhatsappMessage({
      sock: sock as never,
      targetChatId: '120363000999@g.us',
      sourceMessage: viewOnceMsg,
      loopGuard,
    });
    assert.equal(voRes.ok, false);
    assert.match(voRes.error ?? '', /view-once/i);
    assert.equal(sentPayloads.length, 1);

    const tool = createWhatsappForwardTool({
      currentMessageId: 'SRC_1',
      access: {
        allowedTargets: [
          { chatId: '120363000999@g.us', label: 'Builders Group', isGroup: true },
        ],
        forwardMessage: async ({ targetChatId, sourceMessageId, force }) =>
          forwardWhatsappMessage({
            sock: sock as never,
            targetChatId,
            sourceMessage: sourceMessageId === 'SRC_1' ? sourceMsg : viewOnceMsg,
            loopGuard,
            force,
          }),
      },
    });

    const denied = await tool.execute({ target_chat: 'stranger@s.whatsapp.net' }, {} as never);
    assert.equal(denied.isError, true);
    assert.match(denied.content, /not authorized/i);

    const allowed = await tool.execute({ target_chat: 'Builders Group' }, {} as never);
    assert.equal(allowed.isError, undefined);
    assert.equal(sentPayloads.length, 2);
  });

  it('requires explicit modelTarget for pairing/QR and preserves modelTarget across socket open', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'wa-model-req-'));
    try {
      const stateEnv = new InMemoryExecutionEnvironment({ cwd: tempDir });
      const pairing = new PairingStore(stateEnv);
      const gateway: GatewayInboundSink = {
        handleInbound: async () => undefined,
      };

      const handlers = new Map<string, (arg: unknown) => void>();
      const wa = new WhatsAppChannelAdapter({
        gateway,
        stateEnv,
        pairing,
        authStateLoader: async () => ({
          state: { creds: {} as never, keys: {} as never },
          saveCreds: async () => undefined,
        }),
        socketFactory: async () =>
          ({
            ev: {
              on: (event: string, fn: (arg: unknown) => void) => {
                handlers.set(event, fn);
              },
            },
            user: { id: '256760997092:6@s.whatsapp.net', lid: '180737374449833:6@lid' },
            requestPairingCode: async () => 'ABCD1234',
            sendMessage: async () => undefined,
            end: () => undefined,
          }) as unknown as Awaited<
            ReturnType<NonNullable<ConstructorParameters<typeof WhatsAppChannelAdapter>[0]['socketFactory']>>
          >,
      });

      // Rejects pairing and QR login without model selected
      await assert.rejects(() => wa.startPairing('+256760997092'), /model/i);
      await assert.rejects(() => wa.startQrLogin(), /model/i);

      // Works once a model is explicitly chosen and keeps it persisted after connection open
      await wa.setModelTarget('nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b');
      const pairPromise = wa.startPairing('+256760997092');
      await new Promise((r) => setTimeout(r, 20));
      handlers.get('connection.update')?.({ connection: 'open' });
      await pairPromise;
      await new Promise((r) => setTimeout(r, 30));

      const meta = await loadWhatsappMeta(stateEnv);
      assert.equal(meta?.modelTarget, 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b');
      assert.equal(wa.getStatus().modelTarget, 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b');

      await wa.stop();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
