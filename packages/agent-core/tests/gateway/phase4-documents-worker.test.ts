import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import {
  buildAttachmentContext,
  processAndStageUpload,
} from '../../src/api/service/files.js';
import { InMemoryCheckpointStore } from '../../src/loop/checkpoint.js';
import {
  classifyProviderMediaError,
  queryLoop,
} from '../../src/loop/queryLoop.js';
import {
  ModelCatalog,
  ProviderRegistry,
  type CatalogCapableProvider,
} from '../../src/providers/index.js';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import { createDefaultToolRegistry } from '../../src/tools/index.js';
import { readPdfFromBuffer } from '../../src/tools/primitives/read/pdfReader.js';
import type { Message } from '../../src/types/messages.js';
import type { LLMStreamParams, StreamChunk } from '../../src/types/providers.js';
import { createInitialLoopState } from '../../src/types/state.js';
import { extractOfficeDocumentText } from '../../src/utils/documentExtract.js';
import {
  extractOfficeTextInWorker,
  extractPdfTextInWorker,
  shutdownDocumentWorker,
} from '../../src/utils/documentWorker.js';

function makeZipBuffer(
  entries: readonly { name: string; content: string | Buffer; deflate?: boolean }[],
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? deflateRawSync(raw) : raw;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(nameBuf.byteLength, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(payload.byteLength, 20);
    cd.writeUInt32LE(raw.byteLength, 24);
    cd.writeUInt16LE(nameBuf.byteLength, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.byteLength + nameBuf.byteLength + payload.byteLength;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeSimplePdf(text: string, extraCatalog = ''): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objs = [
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R ${extraCatalog} >>\nendobj\n`,
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    body += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

describe('Phase 4: Non-recoverable provider error steering & document worker', () => {
  it('classifies rate_limit, safety_blocked, unsupported_media, payload_too_large, and fatal provider errors accurately', () => {
    assert.equal(
      classifyProviderMediaError({
        provider: 'openai',
        code: 'rate_limit',
        message: 'Rate limit exceeded (429)',
        statusCode: 429,
        retryable: true,
      }),
      'rate_limit',
    );
    assert.equal(
      classifyProviderMediaError({
        provider: 'gemini',
        code: 'invalid_request',
        message: 'RESOURCE_EXHAUSTED: quota exceeded',
        retryable: false,
      }),
      'rate_limit',
    );
    assert.equal(
      classifyProviderMediaError({
        provider: 'nvidia',
        code: 'server_error',
        message: 'Content safety screening unavailable right now',
        statusCode: 503,
        retryable: false,
      }),
      'safety_blocked',
    );
    assert.equal(
      classifyProviderMediaError({
        provider: 'openai',
        code: 'invalid_request',
        message: 'Request blocked by content_filter policy',
        statusCode: 400,
        retryable: false,
      }),
      'safety_blocked',
    );
    assert.equal(
      classifyProviderMediaError({
        provider: 'openai',
        code: 'invalid_request',
        message: 'Payload too large (413)',
        statusCode: 413,
        retryable: false,
      }),
      'payload_too_large',
    );
    assert.equal(
      classifyProviderMediaError({
        provider: 'openai',
        code: 'invalid_request',
        message: 'This model does not support document inlineData input',
        statusCode: 400,
        retryable: false,
      }),
      'unsupported_media',
    );
    assert.equal(
      classifyProviderMediaError({
        provider: 'openai',
        code: 'authentication',
        message: 'Invalid API key',
        statusCode: 401,
        retryable: false,
      }),
      'fatal',
    );
  });

  it('recovers document and media blocks with steering reminders on safety/payload errors, and switches to fallback on 429 rate limits', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });

    // Case A: safety_blocked on a PDF document + audio media block -> strips both & injects steering reminder.
    let callA = 0;
    const seenA: Message[][] = [];
    const safetyProvider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Fake Safety',
      async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
        callA++;
        seenA.push([...params.messages]);
        if (callA === 1) {
          throw Object.assign(new Error('Content safety screening blocked this attachment'), {
            status: 403,
          });
        }
        yield { type: 'text_delta', delta: 'The provider blocked the attachment; try switching to Gemini or pasting text.' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 12, totalTokens: 22 },
          content: [
            {
              type: 'text',
              text: 'The provider blocked the attachment; try switching to Gemini or pasting text.',
            },
          ],
        };
      },
      async listModels() {
        return [
          {
            id: 'test-model',
            provider: 'openai',
            displayName: 'test-model',
            capabilities: { toolCall: true, vision: true, reasoning: false },
          },
        ];
      },
    };
    providerRegistry.register(safetyProvider);

    const initialStateA = {
      ...createInitialLoopState('s-safety'),
      messages: [
        {
          role: 'user' as const,
          timestamp: Date.now(),
          content: [
            {
              type: 'document' as const,
              mimeType: 'application/pdf' as const,
              data: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'),
              filename: 'notes.pdf',
              path: 'uploads/notes.pdf',
            },
            {
              type: 'media' as const,
              mediaKind: 'audio' as const,
              mimeType: 'audio/ogg',
              data: Buffer.from('OggS-fake').toString('base64'),
              filename: 'voice.ogg',
            },
            { type: 'text' as const, text: 'Summarize these' },
          ],
        },
      ],
    };

    const eventsA = [];
    for await (const ev of queryLoop({
      initialState: initialStateA,
      modelTarget: 'openai/test-model',
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      checkpointStore: new InMemoryCheckpointStore(),
      systemPrompt: 'sys',
      maxTransientRetries: 0,
      deps: { sleep: async () => undefined },
    })) {
      eventsA.push(ev);
    }

    const finalA = eventsA.find((e) => e.type === 'loop_complete');
    assert.ok(finalA && finalA.type === 'loop_complete');
    assert.equal(finalA.reason, 'completed');
    assert.equal(callA, 2);
    const retryUserContent = seenA[1]![0]!.content;
    assert.equal(
      retryUserContent.some((b) => b.type === 'document' || b.type === 'media'),
      false,
      'document & media blocks must be stripped on safety fallback',
    );
    const reminderText = retryUserContent
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    assert.match(reminderText, /system-reminder/i);
    assert.match(reminderText, /notes\.pdf/);
    assert.match(reminderText, /voice\.ogg/);

    // Case B: 429 rate limit with no fallback -> clear, non-looping steering error message (no wasted retry).
    let callB = 0;
    const rateLimitProvider: CatalogCapableProvider = {
      id: 'anthropic',
      displayName: 'Fake RL',
      async *stream(): AsyncGenerator<StreamChunk> {
        callB++;
        throw Object.assign(new Error('Rate limit exceeded (429): quota exhausted'), { status: 429 });
      },
      async listModels() {
        return [
          {
            id: 'rl-model',
            provider: 'anthropic',
            displayName: 'rl-model',
            capabilities: { toolCall: true, vision: true, reasoning: false },
          },
        ];
      },
    };
    providerRegistry.register(rateLimitProvider);

    const eventsB = [];
    for await (const ev of queryLoop({
      initialState: {
        ...createInitialLoopState('s-rl'),
        messages: [
          {
            role: 'user',
            timestamp: Date.now(),
            content: [{ type: 'text', text: 'Analyze uploaded file' }],
          },
        ],
      },
      modelTarget: 'anthropic/rl-model',
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      checkpointStore: new InMemoryCheckpointStore(),
      systemPrompt: 'sys',
      maxTransientRetries: 0,
      deps: { sleep: async () => undefined },
    })) {
      eventsB.push(ev);
    }

    const finalB = eventsB.find((e) => e.type === 'loop_complete');
    assert.ok(finalB && finalB.type === 'loop_complete');
    assert.equal(finalB.reason, 'error');
    assert.equal(callB, 1, 'should not spin on non-recoverable 429 with 0 retries');
    assert.match(finalB.error ?? '', /rate limit|quota/i);
    assert.match(finalB.error ?? '', /switch|model|retry/i);
  });

  it('extracts Office OpenXML (.docx, .xlsx, .pptx) text safely and surfaces it in buildAttachmentContext', async () => {
    const docx = makeZipBuffer([
      {
        name: 'word/document.xml',
        deflate: true,
        content:
          '<w:document><w:body><w:p><w:r><w:t>Physics &amp; Optics Seminar</w:t></w:r></w:p><w:p><w:r><w:t>Focal length = 15 cm</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);
    const docxRes = extractOfficeDocumentText(docx, '.docx');
    assert.equal(docxRes.ok, true);
    if (docxRes.ok) {
      assert.match(docxRes.text, /Physics & Optics Seminar/);
      assert.match(docxRes.text, /Focal length = 15 cm/);
    }

    const xlsx = makeZipBuffer([
      {
        name: 'xl/sharedStrings.xml',
        content: '<sst><si><t>Item</t></si><si><t>Price</t></si><si><t>Battery</t></si></sst>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c t="s"><v>2</v></c><c><v>250</v></c></row></sheetData></worksheet>',
      },
    ]);
    const xlsxRes = extractOfficeDocumentText(xlsx, '.xlsx');
    assert.equal(xlsxRes.ok, true);
    if (xlsxRes.ok) {
      assert.match(xlsxRes.text, /Item\tPrice/);
      assert.match(xlsxRes.text, /Battery\t250/);
    }

    const pptx = makeZipBuffer([
      {
        name: 'ppt/slides/slide1.xml',
        content: '<p:sld><p:cSld><p:spTree><a:p><a:r><a:t>Slide One Title</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>',
      },
    ]);
    const pptxRes = extractOfficeDocumentText(pptx, '.pptx');
    assert.equal(pptxRes.ok, true);
    if (pptxRes.ok) {
      assert.match(pptxRes.text, /Slide One Title/);
    }

    // End-to-end through unified processAndStageUpload -> buildAttachmentContext!
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const ref = await processAndStageUpload({
      filename: 'seminar.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: docx,
      env,
      stateEnv,
      allowChannelMedia: true,
    });
    const blocks = await buildAttachmentContext({
      attachments: [ref],
      env,
      stateEnv,
      activeModelTarget: 'gemini/gemini-2.5-flash',
    });
    const combined = blocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    assert.match(combined, /Physics & Optics Seminar/);
    assert.match(combined, /Focal length = 15 cm/);
  });

  it('extracts PDF and Office text inside the isolated document worker and reports encrypted PDFs cleanly', async () => {
    try {
      const pdfBuf = makeSimplePdf('Worker PDF Extraction Verification');
      const pdfRes = await extractPdfTextInWorker(pdfBuf, { timeoutMs: 20_000 });
      assert.equal(pdfRes.ok, true);
      if (pdfRes.ok) {
        assert.equal(pdfRes.pageCount, 1);
        assert.match(pdfRes.extractedText, /Worker PDF Extraction Verification/);
      }

      const docx = makeZipBuffer([
        {
          name: 'word/document.xml',
          content: '<w:document><w:body><w:p><w:r><w:t>Hello from worker docx</w:t></w:r></w:p></w:body></w:document>',
        },
      ]);
      const docxRes = await extractOfficeTextInWorker(docx, '.docx', { timeoutMs: 15_000 });
      assert.equal(docxRes.ok, true);
      if (docxRes.ok) {
        assert.match(docxRes.text, /Hello from worker docx/);
      }

      // Encrypted / password-protected PDF marker returns a clean honest error message.
      const encryptedPdf = Buffer.from(
        '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 9 0 R >>\n%%EOF\n',
        'latin1',
      );
      const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
      const readEnc = await readPdfFromBuffer({
        buffer: encryptedPdf,
        filePath: 'uploads/locked.pdf',
        env,
        activeModelTarget: 'openai/gpt-4o-mini',
      });
      assert.equal(readEnc.isError, true);
      assert.match(readEnc.content, /password|encrypted/i);
    } finally {
      await shutdownDocumentWorker();
    }
  });

  it('for scanned PDFs with 5+ pages, sends only page 1 local OCR text and instructs read-tool range OCR for remaining pages', async () => {
    const makePageJpeg = (label: string): Buffer => {
      const canvas = createCanvas(900, 240);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#111111';
      ctx.font = 'bold 64px sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 48, 120);
      return canvas.toBuffer('image/jpeg');
    };

    const pageJpegs = [
      makePageJpeg('CHAPTER ONE 101'),
      makePageJpeg('CHAPTER TWO 202'),
      makePageJpeg('PAGE THREE 303'),
      makePageJpeg('PAGE FOUR 404'),
      makePageJpeg('PAGE FIVE 505'),
      makePageJpeg('PAGE SIX 606'),
    ];

    const objs: Buffer[] = [];
    const pushObj = (num: number, content: string | Buffer) => {
      const header = Buffer.from(`${num} 0 obj\n`, 'latin1');
      const body = typeof content === 'string' ? Buffer.from(content, 'latin1') : content;
      const footer = Buffer.from('\nendobj\n', 'latin1');
      objs.push(Buffer.concat([header, body, footer]));
    };

    const pageRefs = pageJpegs.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
    pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    pushObj(2, `<< /Type /Pages /Kids [${pageRefs}] /Count ${pageJpegs.length} >>`);
    for (let i = 0; i < pageJpegs.length; i++) {
      const pageObj = 3 + i * 3;
      const imgObj = pageObj + 1;
      const streamObj = pageObj + 2;
      const jpeg = pageJpegs[i]!;
      pushObj(
        pageObj,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 164] /Resources << /XObject << /Im0 ${imgObj} 0 R >> >> /Contents ${streamObj} 0 R >>`,
      );
      pushObj(
        imgObj,
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width 900 /Height 240 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.byteLength} >>\nstream\n`,
            'latin1',
          ),
          jpeg,
          Buffer.from('\nendstream', 'latin1'),
        ]),
      );
      const drawStream = 'q\n612 0 0 164 0 0 cm\n/Im0 Do\nQ';
      pushObj(streamObj, `<< /Length ${drawStream.length} >>\nstream\n${drawStream}\nendstream`);
    }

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
    const scannedSixPagePdf = Buffer.concat([header, ...objs, trailer]);

    let pdftoppmCalled = false;
    const env = new InMemoryExecutionEnvironment({
      cwd: '/ws',
      commandHandler: async (cmd) => {
        if (cmd.includes('pdftoppm')) {
          pdftoppmCalled = true;
          return { exitCode: 0, stdout: 'pdftoppm version 24.02.0', stderr: '' };
        }
        return { exitCode: 127, stdout: '', stderr: 'not found' };
      },
    });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    try {
      const ref = await processAndStageUpload({
        filename: 'manual-scan.pdf',
        mimeType: 'application/pdf',
        data: scannedSixPagePdf,
        env,
        stateEnv,
      });
      assert.equal(ref.pageCount, 6);
      assert.equal(ref.isScanned, true);

      // Even on a vision-enabled model, initial context must send ONLY page 1 OCR text (no images, no raw PDF).
      const blocks = await buildAttachmentContext({
        attachments: [ref],
        env,
        stateEnv,
        activeModelTarget: 'gemini/gemini-2.5-flash',
        visionEnabled: true,
      });
      assert.equal(pdftoppmCalled, false);
      assert.equal(blocks.some((b) => b.type === 'image'), false);
      assert.equal(blocks.some((b) => b.type === 'document'), false);
      const text = blocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      assert.match(text, /ONLY page 1 has been processed with local OCR/i);
      assert.match(text, /use the read tool with the pages parameter/i);
      assert.match(text, /pages:\s*"2-6"/);
      assert.doesNotMatch(text, /This PDF is too large to read all at once/);
      assert.match(text.toUpperCase(), /CHAPTER ONE/);
      assert.match(text, /101/);
      assert.doesNotMatch(text, /202/);

      // Follow-up read tool call with explicit page range runs local OCR text-only too (works for text-only models).
      const page2 = await readPdfFromBuffer({
        buffer: scannedSixPagePdf,
        filePath: ref.path,
        pages: '2',
        env,
        stateEnv,
        activeModelTarget: 'gemini/gemini-2.5-flash',
        visionEnabled: true,
      });
      assert.equal(page2.isError, undefined);
      assert.equal(page2.images, undefined);
      assert.equal(page2.metadata.pathway, 'ocr_text');
      assert.equal(page2.metadata.startPage, 2);
      assert.equal(page2.metadata.endPage, 2);
      assert.match(page2.content.toUpperCase(), /CHAPTER TWO/);
      assert.match(page2.content, /202/);
      assert.match(page2.content, /pages:\s*"3-6"/);
    } finally {
      await shutdownDocumentWorker();
    }
  });
});
