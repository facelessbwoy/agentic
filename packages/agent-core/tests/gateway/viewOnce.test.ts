import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import {
  downloadWhatsappAttachments,
  extractWhatsappMessageParts,
} from '../../src/gateway/channels/whatsapp/media.js';
import { AgentGateway } from '../../src/gateway/router.js';
import { PairingStore } from '../../src/gateway/pairing.js';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import { createDefaultToolRegistry } from '../../src/tools/index.js';
import { InMemoryCheckpointStore } from '../../src/loop/checkpoint.js';
import { AgentEngine } from '../../src/loop/engine.js';
import {
  ModelCatalog,
  ProviderRegistry,
  type CatalogCapableProvider,
} from '../../src/providers/index.js';
import type { LLMStreamParams, StreamChunk } from '../../src/types/providers.js';
import type { OutboundMessage } from '../../src/gateway/types.js';
import type { Message } from '../../src/types/messages.js';

function createCapturingVisionProvider(captured: Message[][]): CatalogCapableProvider {
  return {
    id: 'openai',
    displayName: 'Mock Vision',
    async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
      captured.push([...params.messages]);
      yield { type: 'text_delta', delta: 'I can see a solid blue square.' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
        content: [{ type: 'text', text: 'I can see a solid blue square.' }],
      };
    },
    async listModels() {
      return [
        {
          id: 'gpt-4o-mini',
          provider: 'openai',
          displayName: 'gpt-4o-mini',
          capabilities: { toolCall: true, vision: true, reasoning: false },
        },
      ];
    },
  };
}

describe('WhatsApp view-once unwrapping and ephemeral handling', () => {
  it('unwraps viewOnceMessageV2 image messages and marks viewOnce: true', () => {
    const extracted = extractWhatsappMessageParts({
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: {
              mimetype: 'image/jpeg',
              caption: 'look closely',
            },
          },
        },
      },
    });
    assert.equal(extracted.text, 'look closely');
    assert.equal(extracted.media?.kind, 'image');
    assert.equal(extracted.media?.mimeType, 'image/jpeg');
    assert.equal(extracted.media?.viewOnce, true);
    assert.equal(extracted.media?.filename, 'whatsapp-view-once.jpg');
  });

  it('unwraps legacy viewOnceMessage video messages and marks viewOnce: true', () => {
    const extracted = extractWhatsappMessageParts({
      message: {
        viewOnceMessage: {
          message: {
            videoMessage: {
              mimetype: 'video/mp4',
              caption: 'quick clip',
            },
          },
        },
      },
    });
    assert.equal(extracted.text, 'quick clip');
    assert.equal(extracted.media?.kind, 'video');
    assert.equal(extracted.media?.viewOnce, true);
    assert.equal(extracted.media?.filename, 'whatsapp-view-once.mp4');
  });

  it('unwraps ephemeralMessage wrapping viewOnceMessageV2Extension voice notes', () => {
    const extracted = extractWhatsappMessageParts({
      message: {
        ephemeralMessage: {
          message: {
            viewOnceMessageV2Extension: {
              message: {
                audioMessage: {
                  mimetype: 'audio/ogg; codecs=opus',
                  ptt: true,
                },
              },
            },
          },
        },
      },
    });
    assert.equal(extracted.media?.kind, 'audio');
    assert.equal(extracted.media?.ptt, true);
    assert.equal(extracted.media?.viewOnce, true);
    assert.equal(extracted.media?.ephemeral, true);
  });

  it('propagates viewOnce flag from downloadWhatsappAttachments', async () => {
    const msg = {
      key: { id: 'vo-1', remoteJid: '12345@s.whatsapp.net' },
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: { mimetype: 'image/png' },
          },
        },
      },
    };
    const extracted = extractWhatsappMessageParts(msg);
    const fakeBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const atts = await downloadWhatsappAttachments({
      msg: msg as never,
      extracted,
      downloadMedia: async () => fakeBytes,
    });
    assert.equal(atts.length, 1);
    assert.equal(atts[0]?.viewOnce, true);
    assert.equal(atts[0]?.kind, 'image');
    assert.deepEqual(atts[0]?.data, fakeBytes);
  });

  it('shows view-once images directly to the LLM in memory without persisting to uploads or echoing back', async () => {
    const env = new InMemoryExecutionEnvironment();
    const stateEnv = new InMemoryExecutionEnvironment();
    const checkpointStore = new InMemoryCheckpointStore();
    const capturedMessages: Message[][] = [];

    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(createCapturingVisionProvider(capturedMessages));

    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      checkpointStore,
      defaultModelTarget: 'openai/gpt-4o-mini',
      enableAutoDream: false,
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');

    const gateway = new AgentGateway({
      engine,
      pairing,
      defaultModelTarget: 'openai/gpt-4o-mini',
    });

    const imgBytes = await sharp({
      create: { width: 200, height: 150, channels: 3, background: { r: 25, g: 95, b: 230 } },
    })
      .png()
      .toBuffer();

    const replies: OutboundMessage[] = [];
    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '256700000001@s.whatsapp.net',
      senderId: '256700000001',
      text: 'what color is this?',
      attachments: [
        {
          filename: 'whatsapp-view-once.png',
          mimeType: 'image/png',
          data: imgBytes,
          kind: 'image',
          viewOnce: true,
        },
      ],
      reply: async (msg) => {
        replies.push(msg);
      },
    });

    // 1. Model received the actual ImageContentBlock + VIEW-ONCE warning directly!
    assert.equal(capturedMessages.length, 1);
    const userMsg = capturedMessages[0]?.find((m) => m.role === 'user');
    assert.ok(userMsg, 'expected user message sent to provider');
    const imgBlock = userMsg.content.find((b) => b.type === 'image');
    assert.ok(imgBlock && imgBlock.type === 'image', 'expected direct ImageContentBlock');
    assert.equal(imgBlock.mimeType, 'image/png');
    assert.equal(imgBlock.path, undefined);
    const reminderText = userMsg.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    assert.match(reminderText, /VIEW-ONCE/i);
    assert.match(reminderText, /NOT saved to disk/i);

    // 2. Reply was sent with NO auto-attached media echoed back.
    assert.equal(replies.length, 1);
    assert.match(replies[0]?.text ?? '', /blue/i);
    assert.equal(replies[0]?.attachments, undefined);

    // 3. Nothing was saved to uploads/ or uploads-meta.json!
    const allFiles = await env.listFiles('', true);
    assert.equal(allFiles.some((f) => f.path.startsWith('uploads/')), false);
    const stateFiles = await stateEnv.listFiles('', true);
    assert.equal(stateFiles.some((f) => f.path === 'uploads-meta.json'), false);

    // 4. Saved checkpoint was scrubbed of view-once base64 image bytes!
    const saved = await checkpointStore.load('gw:whatsapp:256700000001@s.whatsapp.net');
    assert.ok(saved, 'expected checkpoint saved');
    const remainingImages = saved.messages.flatMap((m) =>
      m.content.filter((b) => b.type === 'image'),
    );
    assert.equal(remainingImages.length, 0);
  });
});
