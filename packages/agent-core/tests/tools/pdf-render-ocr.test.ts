import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { readPdfFromBuffer } from '../../src/tools/primitives/read/pdfReader.js';
import { ocrImageBuffer, shutdownOcrWorker } from '../../src/utils/pdfAndOcr.js';
import { queryLoop } from '../../src/loop/queryLoop.js';
import {
  ProviderRegistry,
  createNormalizedError,
  type CatalogCapableProvider,
} from '../../src/providers/index.js';
import type { LLMStreamParams, StreamChunk } from '../../src/types/providers.js';

function createTextImagePng(text: string): Buffer {
  const canvas = createCanvas(900, 240);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#111111';
  ctx.font = 'bold 64px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 48, 120);
  return canvas.toBuffer('image/png');
}

function buildScannedPdfFromJpeg(jpeg: Buffer, width = 612, height = 164): Buffer {
  const objs: Buffer[] = [];
  const pushObj = (num: number, content: string | Buffer) => {
    const header = Buffer.from(`${num} 0 obj\n`, 'latin1');
    const body = typeof content === 'string' ? Buffer.from(content, 'latin1') : content;
    const footer = Buffer.from('\nendobj\n', 'latin1');
    objs.push(Buffer.concat([header, body, footer]));
  };

  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  pushObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  pushObj(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
  );
  pushObj(
    4,
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width 900 /Height 240 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.byteLength} >>\nstream\n`,
        'latin1',
      ),
      jpeg,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  );
  const drawStream = `q\n${width} 0 0 ${height} 0 0 cm\n/Im0 Do\nQ`;
  pushObj(5, `<< /Length ${drawStream.length} >>\nstream\n${drawStream}\nendstream`);

  const header = Buffer.from('%PDF-1.4\n', 'latin1');
  const offsets: number[] = [0];
  let cursor = header.byteLength;
  for (const o of objs) {
    offsets.push(cursor);
    cursor += o.byteLength;
  }
  const xrefOffset = cursor;
  const xrefLines = ['xref', `0 ${offsets.length}`, '0000000000 65535 f '];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]!).padStart(10, '0')} 00000 n `);
  }
  const trailer = Buffer.from(
    `${xrefLines.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
    'latin1',
  );
  return Buffer.concat([header, ...objs, trailer]);
}

describe('Built-in PDF.js rendering + offline Tesseract OCR', () => {
  after(async () => {
    await shutdownOcrWorker();
  });

  it('extracts text offline from an image via tesseract.js + @tesseract.js-data/eng', async () => {
    const png = createTextImagePng('HELLO WORLD 2026');
    const ocr = await ocrImageBuffer(png);
    assert.equal(ocr.ok, true, ocr.ok ? '' : ocr.reason);
    if (!ocr.ok) return;
    assert.match(ocr.text.toUpperCase(), /HELLO/);
    assert.match(ocr.text, /2026/);
  });

  it('automatically renders a scanned PDF and runs offline OCR without pdftoppm', async () => {
    const canvas = createCanvas(900, 240);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 64px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('SCAN INVOICE 4829', 48, 120);
    const jpeg = canvas.toBuffer('image/jpeg', 92);
    const pdf = buildScannedPdfFromJpeg(jpeg);

    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    await env.writeBinaryFile('scanned.pdf', pdf);

    const res = await readPdfFromBuffer({
      buffer: pdf,
      filePath: 'scanned.pdf',
      env,
      visionEnabled: true,
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.metadata.renderer, 'pdfjs-canvas');
    assert.equal(res.metadata.ocrUsed, true);
    assert.equal(res.images?.length, 1);
    assert.match(res.content.toUpperCase(), /INVOICE/);
    assert.match(res.content, /4829/);
  });

  it('automatically attaches offline OCR text when provider fails with content safety screening unavailable', async () => {
    const png = createTextImagePng('RECEIPT TOTAL 95');
    const calls: LLMStreamParams[] = [];
    const provider: CatalogCapableProvider = {
      id: 'nvidia',
      displayName: 'Mock NVIDIA',
      async *stream(params: LLMStreamParams): AsyncIterable<StreamChunk> {
        calls.push(params);
        if (calls.length === 1) {
          yield {
            type: 'error',
            error: createNormalizedError(
              'nvidia',
              'server_error',
              'content safety screening is temporarily unavailable',
              { statusCode: 503, retryable: false },
            ),
          };
          return;
        }
        yield { type: 'text_delta', delta: 'The OCR text says RECEIPT TOTAL 95.' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'The OCR text says RECEIPT TOTAL 95.' }],
          usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 },
        };
      },
    };

    const registry = new ProviderRegistry().register(provider);
    const gen = queryLoop({
      providerRegistry: registry,
      toolRegistry: new ToolRegistry(),
      env: new InMemoryExecutionEnvironment({ cwd: '/ws' }),
      modelTarget: 'nvidia/test-vl',
      maxTransientRetries: 0,
      initialState: {
        sessionId: 'sess_ocr_fallback',
        turnCount: 0,
        messages: [
          {
            id: 'u1',
            role: 'user',
            timestamp: Date.now(),
            content: [
              {
                type: 'image',
                mimeType: 'image/png',
                data: png.toString('base64'),
                label: 'receipt.png',
                path: 'uploads/receipt.png',
              },
              { type: 'text', text: 'What is the total?' },
            ],
          },
        ],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        compactionFailures: 0,
        metadata: {},
      },
    });

    let recoveryDetail = '';
    while (true) {
      const next = await gen.next();
      if (next.done) {
        assert.equal(next.value.reason, 'completed');
        break;
      }
      if (next.value.type === 'recovery' && next.value.kind === 'image_fallback') {
        recoveryDetail = next.value.detail ?? '';
      }
    }

    assert.equal(calls.length, 2);
    assert.match(recoveryDetail, /OCR extracted text from 1/);
    const retriedText = calls[1]!.messages[0]!.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    assert.match(retriedText.toUpperCase(), /RECEIPT/);
    assert.match(retriedText, /95/);
  });
});
