import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import { readTool } from '../../src/tools/primitives/read/index.js';
import { API_IMAGE_MAX_BASE64_SIZE } from '../../src/prompts/attachments.js';
import {
  IMAGE_MAX_HEIGHT,
  IMAGE_MAX_WIDTH,
  processImageForModel,
} from '../../src/utils/imageProcessor.js';
import { buildAttachmentContext, processAndStageUpload } from '../../src/api/service/files.js';

describe('processImageForModel & multimodal image pipeline', () => {
  it('keeps small valid PNG images untouched without lossy conversion', async () => {
    const smallPng = await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 30, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    const result = await processImageForModel(smallPng, { hintMimeType: 'image/png' });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.width, 120);
    assert.equal(result.height, 80);
    assert.equal(result.resized, false);
    assert.equal(result.compressed, false);
    assert.equal(result.formatChanged, false);
    assert.ok(result.base64.length <= API_IMAGE_MAX_BASE64_SIZE);
  });

  it('resizes images larger than 2000×2000 px while preserving aspect ratio', async () => {
    const hugePng = await sharp({
      create: { width: 3200, height: 2400, channels: 3, background: { r: 200, g: 90, b: 40 } },
    })
      .png()
      .toBuffer();

    const result = await processImageForModel(hugePng, { hintMimeType: 'image/png' });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.resized, true);
    assert.equal(result.originalWidth, 3200);
    assert.equal(result.originalHeight, 2400);
    assert.ok((result.width ?? 0) <= IMAGE_MAX_WIDTH);
    assert.ok((result.height ?? 0) <= IMAGE_MAX_HEIGHT);
    assert.equal(result.width, 2000);
    assert.equal(result.height, 1500);
    assert.ok(result.base64.length <= API_IMAGE_MAX_BASE64_SIZE);
  });

  it('compresses noisy multi-megabyte images below the 5 MB base64 API ceiling', async () => {
    // High-entropy random RGB image compresses poorly as PNG (~10+ MB raw).
    const w = 2200;
    const h = 1800;
    const noise = Buffer.alloc(w * h * 3);
    let seed = 0x12345678;
    for (let i = 0; i < noise.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      noise[i] = seed >>> 24;
    }
    const largePng = await sharp(noise, { raw: { width: w, height: h, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    assert.ok(largePng.byteLength > 5 * 1024 * 1024, `expected >5MB PNG, got ${largePng.byteLength}`);

    const result = await processImageForModel(largePng, { hintMimeType: 'image/png' });
    assert.equal(result.ok, true, result.ok ? '' : result.message);
    if (!result.ok) return;
    assert.ok(result.base64.length <= API_IMAGE_MAX_BASE64_SIZE);
    assert.ok((result.width ?? 0) <= IMAGE_MAX_WIDTH);
    assert.ok((result.height ?? 0) <= IMAGE_MAX_HEIGHT);
    assert.equal(result.compressed, true);
    assert.equal(result.resized, true);
  });

  it('rejects non-image spoofed magic bytes', async () => {
    const fakePng = Buffer.from('not really a png image at all');
    const result = await processImageForModel(fakePng, { hintMimeType: 'image/png' });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, 'invalid_image_magic');
  });

  it('read tool resizes & returns large image directly as ImageContentBlock', async () => {
    const env = new InMemoryExecutionEnvironment();
    const stateEnv = new InMemoryExecutionEnvironment();
    const bigJpeg = await sharp({
      create: { width: 2600, height: 1400, channels: 3, background: { r: 20, g: 180, b: 140 } },
    })
      .jpeg({ quality: 92 })
      .toBuffer();
    await env.writeBinaryFile('photo.jpg', bigJpeg);

    const out = await readTool.execute(
      { path: 'photo.jpg' },
      { env, stateEnv, readFileState: new Map() } as never,
    );
    assert.equal(out.isError, undefined);
    assert.equal(out.images?.length, 1);
    assert.equal(out.images?.[0]?.type, 'image');
    assert.equal(out.metadata?.resized, true);
    assert.equal(out.metadata?.width, 2000);
    assert.match(out.content, /resized from 2600x1400/);
  });

  it('processAndStageUpload + buildAttachmentContext compresses oversized uploads for vision', async () => {
    const env = new InMemoryExecutionEnvironment();
    const stateEnv = new InMemoryExecutionEnvironment();
    const bigPng = await sharp({
      create: { width: 2800, height: 1600, channels: 3, background: { r: 150, g: 60, b: 190 } },
    })
      .png()
      .toBuffer();

    const ref = await processAndStageUpload({
      filename: 'diagram.png',
      mimeType: 'image/png',
      data: bigPng,
      env,
      stateEnv,
    });
    assert.equal(ref.category, 'image');
    const blocks = await buildAttachmentContext({
      attachments: [ref],
      env,
      stateEnv,
      visionEnabled: true,
    });
    const imgBlock = blocks.find((b) => b.type === 'image');
    assert.ok(imgBlock, 'expected ImageContentBlock in attachment context');
    assert.ok(imgBlock.data.length <= API_IMAGE_MAX_BASE64_SIZE);
    const reminder = blocks.find((b) => b.type === 'text');
    assert.ok(reminder && reminder.type === 'text');
    assert.match(reminder.text, /2000x1143/);
  });
});
