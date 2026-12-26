import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import {
  loadUploadsMeta,
  processAndStageUpload,
} from '../../src/api/service/files.js';
import { InMemoryCheckpointStore } from '../../src/loop/checkpoint.js';
import { AgentEngine } from '../../src/loop/engine.js';
import {
  ModelCatalog,
  ProviderRegistry,
  type CatalogCapableProvider,
} from '../../src/providers/index.js';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import { createDefaultToolRegistry } from '../../src/tools/index.js';
import type { Message } from '../../src/types/messages.js';
import type { LLMStreamParams, StreamChunk } from '../../src/types/providers.js';
import {
  createBaileysDownloadContext,
  DEFAULT_WHATSAPP_DOWNLOAD_TIMEOUT_MS,
} from '../../src/gateway/channels/whatsapp/media.js';
import { PairingStore } from '../../src/gateway/pairing.js';
import { AgentGateway } from '../../src/gateway/router.js';
import type { OutboundMessage } from '../../src/gateway/types.js';

const OGG_OPUS_SAMPLE = Buffer.concat([
  Buffer.from('OggS', 'ascii'),
  Buffer.from([0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  Buffer.from('OpusHead', 'ascii'),
  Buffer.alloc(16, 0x01),
]);

const MP3_ID3_SAMPLE = Buffer.concat([
  Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  Buffer.alloc(32, 0xaa),
]);

const MP4_SAMPLE = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isomiso2mp41', 'ascii'),
  Buffer.alloc(32, 0x11),
]);

const DOCX_ZIP_SAMPLE = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00]);
const MZ_EXE_SAMPLE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00]);
const ELF_SAMPLE = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00]);
const GZIP_SAMPLE = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
const CFBF_HEADER = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);

function makeFakeVisionProvider(captured: Message[][], replyText: string): CatalogCapableProvider {
  return {
    id: 'openai',
    displayName: 'Fake OpenAI Vision',
    async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
      captured.push([...params.messages]);
      yield { type: 'text_delta', delta: replyText };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        content: [{ type: 'text', text: replyText }],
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

describe('WhatsApp unified uploads pipeline & instant image handling', () => {
  it('provides a pino-compatible logger alongside reuploadRequest and keeps download timeout well under promote window', async () => {
    assert.ok(
      DEFAULT_WHATSAPP_DOWNLOAD_TIMEOUT_MS <= 60_000,
      `expected download timeout <= 60s, got ${DEFAULT_WHATSAPP_DOWNLOAD_TIMEOUT_MS}ms`,
    );

    let reuploadCalled = false;
    const ctx = createBaileysDownloadContext(async (m) => {
      reuploadCalled = true;
      return m;
    });
    assert.ok(ctx, 'expected download context when reuploadRequest is provided');
    assert.doesNotThrow(() => {
      ctx.logger.info({ key: { id: 'm1' } }, 'sending reupload media request...');
      ctx.logger.warn('test warn');
      ctx.logger.error('test error');
      ctx.logger.debug('test debug');
      ctx.logger.trace('test trace');
      ctx.logger.fatal('test fatal');
      const child = ctx.logger.child({ sub: 'media' });
      child.info('child ok');
    });
    const fakeMsg = { key: { id: 'm1' } } as never;
    const out = await ctx.reuploadRequest(fakeMsg);
    assert.equal(reuploadCalled, true);
    assert.equal(out, fakeMsg);

    assert.equal(createBaileysDownloadContext(undefined), undefined);
  });

  it('routes WhatsApp images (including mismatched ext) through uploads/ + uploads-meta.json and answers in 1 turn on both fresh and resumed sessions', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const checkpointStore = new InMemoryCheckpointStore();
    const captured: Message[][] = [];

    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(makeFakeVisionProvider(captured, 'Looks like a clean Midnight Green iPhone 11 Pro.'));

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

    // Real PNG bytes intentionally labeled as `.jpg` (common WhatsApp mismatch).
    const pngBytes = await sharp({
      create: { width: 48, height: 48, channels: 3, background: { r: 60, g: 95, b: 85 } },
    })
      .png()
      .toBuffer();

    const replies: OutboundMessage[] = [];
    // Turn 1: fresh session
    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '256700111222@s.whatsapp.net',
      senderId: '256700111222',
      text: 'Shd I buy',
      attachments: [
        {
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          data: pngBytes,
          kind: 'image',
        },
      ],
      reply: async (m) => {
        replies.push(m);
      },
    });

    // Must land in unified web uploads/ + uploads-meta.json (NOT uploads/channel-media/).
    const wsFiles = await env.listFiles('', true);
    assert.equal(
      wsFiles.some((f) => f.path.startsWith('uploads/channel-media/')),
      false,
      'must not use separate uploads/channel-media/ directory',
    );
    const meta = await loadUploadsMeta(stateEnv);
    assert.equal(meta.length, 1);
    assert.equal(meta[0]!.category, 'image');
    assert.match(meta[0]!.path, /^uploads\/[^/]+$/);
    assert.ok(meta[0]!.filename.endsWith('.png'), `expected canonical .png extension, got ${meta[0]!.filename}`);

    // Model saw image block BEFORE user caption text and replied in 1 turn with no background task.
    assert.equal(captured.length, 1);
    const firstUser = captured[0]!.find((m) => m.role === 'user');
    assert.ok(firstUser);
    const imgIdx = firstUser.content.findIndex((b) => b.type === 'image');
    const captionIdx = firstUser.content.findIndex((b) => b.type === 'text' && b.text === 'Shd I buy');
    assert.ok(imgIdx !== -1, 'expected image block on fresh turn');
    assert.ok(captionIdx !== -1, 'expected user caption text on fresh turn');
    assert.ok(imgIdx < captionIdx, 'expected image attachment blocks before caption text (matching chat.ts)');
    assert.equal(gateway.backgroundTasks.listTasks({}).length, 0);
    assert.match(replies[0]!.text, /iPhone 11 Pro/);

    // Turn 2: resumed session with another photo
    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '256700111222@s.whatsapp.net',
      senderId: '256700111222',
      text: 'And this one?',
      attachments: [
        {
          filename: 'second.png',
          mimeType: 'image/png',
          data: pngBytes,
          kind: 'image',
        },
      ],
      reply: async (m) => {
        replies.push(m);
      },
    });

    assert.equal(captured.length, 2);
    const turn2Messages = captured[1]!;
    const lastUser = [...turn2Messages].reverse().find((m) => m.role === 'user');
    assert.ok(lastUser);
    assert.ok(lastUser.content.some((b) => b.type === 'image'), 'expected image block on resumed turn');
    assert.equal(gateway.backgroundTasks.listTasks({}).length, 0);
    assert.equal((await loadUploadsMeta(stateEnv)).length, 2);
  });

  it('keeps strict Web /v1/files rejections unchanged while allowChannelMedia enables messaging formats in uploads/', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const pngBytes = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    // Default (Web /v1/files): MUST keep rejecting audio, video, Office, and mismatched image ext.
    for (const sample of [
      { filename: 'voice.ogg', mimeType: 'audio/ogg', data: OGG_OPUS_SAMPLE },
      { filename: 'song.mp3', mimeType: 'audio/mpeg', data: MP3_ID3_SAMPLE },
      { filename: 'clip.mp4', mimeType: 'video/mp4', data: MP4_SAMPLE },
      { filename: 'notes.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: DOCX_ZIP_SAMPLE },
      { filename: 'photo.jpg', mimeType: 'image/jpeg', data: pngBytes },
    ]) {
      await assert.rejects(
        () => processAndStageUpload({ ...sample, env, stateEnv }),
        (err: any) => err.status === 415,
        `expected default Web upload to reject ${sample.filename} with 415`,
      );
    }

    // Channel mode: accepts audio, video, docx, legacy doc, mismatched image into uploads/ + uploads-meta.json.
    const oggRef = await processAndStageUpload({
      filename: 'voice.ogg',
      mimeType: 'audio/ogg; codecs=opus',
      data: OGG_OPUS_SAMPLE,
      env,
      stateEnv,
      allowChannelMedia: true,
      attachmentMeta: { ptt: true },
    });
    assert.equal(oggRef.category, 'audio');
    assert.equal(oggRef.ptt, true);
    assert.match(oggRef.path, /^uploads\//);

    const mp4Ref = await processAndStageUpload({
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      data: MP4_SAMPLE,
      env,
      stateEnv,
      allowChannelMedia: true,
    });
    assert.equal(mp4Ref.category, 'video');

    const docxRef = await processAndStageUpload({
      filename: 'notes.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: DOCX_ZIP_SAMPLE,
      env,
      stateEnv,
      allowChannelMedia: true,
    });
    assert.equal(docxRef.category, 'office');

    const legacyDocRef = await processAndStageUpload({
      filename: 'old.doc',
      mimeType: 'application/msword',
      data: CFBF_HEADER,
      env,
      stateEnv,
      allowChannelMedia: true,
    });
    assert.equal(legacyDocRef.category, 'office');

    // Channel mode: STILL rejects executables, disguised binaries, non-Office CFBF (.msi), double extensions, and .gz archives.
    for (const bad of [
      { filename: 'evil.exe', mimeType: 'application/octet-stream', data: MZ_EXE_SAMPLE },
      { filename: 'notes.txt', mimeType: 'text/plain', data: ELF_SAMPLE },
      { filename: 'installer.msi', mimeType: 'application/octet-stream', data: CFBF_HEADER },
      { filename: 'archive.gz', mimeType: 'application/gzip', data: GZIP_SAMPLE },
      { filename: 'run.exe.zip', mimeType: 'application/zip', data: MZ_EXE_SAMPLE },
    ]) {
      await assert.rejects(
        () => processAndStageUpload({ ...bad, env, stateEnv, allowChannelMedia: true }),
        (err: any) => err.status === 415,
        `expected channel mode to reject ${bad.filename} with 415`,
      );
    }

    const meta = await loadUploadsMeta(stateEnv);
    assert.equal(meta.length, 4);
  });
});
