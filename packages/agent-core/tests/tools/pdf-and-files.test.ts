import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { describe, it } from 'node:test';
import {
  buildAttachmentContext,
  deleteUploadedFile,
  processAndStageUpload,
  sanitizeNotebookPreview,
} from '../../src/api/service/files.js';
import {
  IMAGE_PLACEHOLDER_TOKENS,
  estimateContentBlockTokens,
} from '../../src/memory/tokenEstimator.js';
import { translateMessagesToAnthropic } from '../../src/providers/anthropic/translation.js';
import { translateMessagesToGemini } from '../../src/providers/gemini/translation.js';
import { translateMessagesToOpenAI } from '../../src/providers/openai-compat/helpers.js';
import type { Message } from '../../src/types/messages.js';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import {
  MAX_PDF_PAGES_PER_READ,
  parsePDFPageRange,
  readPdfFromBuffer,
  resolvePageSlice,
} from '../../src/tools/primitives/read/pdfReader.js';
import { readTool } from '../../src/tools/primitives/read/index.js';

function makeSyntheticPdf(pages: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageObjIds: number[] = [];
  const contentObjIds: number[] = [];

  // 1: Catalog, 2: Pages
  let nextId = 3;
  for (let i = 0; i < pages.length; i++) {
    pageObjIds.push(nextId++);
    contentObjIds.push(nextId++);
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`,
  );

  for (let i = 0; i < pages.length; i++) {
    const pid = pageObjIds[i]!;
    const cid = contentObjIds[i]!;
    const text = pages[i]!;
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(
      `${pid} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${cid} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${cid} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    );
  }

  return Buffer.from(`%PDF-1.4\n${objects.join('')}%%EOF\n`, 'latin1');
}

function makeZipBuffer(
  entries: readonly { name: string; content: string | Buffer; deflate?: boolean; flags?: number }[],
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const flags = entry.flags ?? 0;
    const payload = entry.deflate ? deflateRawSync(raw) : raw;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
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
    cd.writeUInt16LE(flags, 8);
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

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const VALID_WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'binary');

describe('Phase 9A: PDF reader 3-pathway pipeline', () => {
  it('parses PDF page ranges and enforces MAX_PDF_PAGES_PER_READ = 10', () => {
    assert.deepEqual(parsePDFPageRange('3'), { firstPage: 3, lastPage: 3 });
    assert.deepEqual(parsePDFPageRange('1-5'), { firstPage: 1, lastPage: 5 });
    assert.deepEqual(parsePDFPageRange('10-'), { firstPage: 10 });
    assert.equal(parsePDFPageRange('0-3'), null);
    assert.equal(parsePDFPageRange('5-2'), null);
    assert.equal(parsePDFPageRange('abc'), null);

    assert.equal(MAX_PDF_PAGES_PER_READ, 10);
    assert.deepEqual(resolvePageSlice(20, '1-5'), { startPage: 1, endPage: 5 });
    const tooWide = resolvePageSlice(20, '1-11');
    assert.ok('error' in tooWide);
    assert.match(tooWide.error, /exceeds the maximum of 10/);
  });

  it('uses Pathway A (native DocumentContentBlock) for small born-digital PDFs on Anthropic/Gemini', async () => {
    const pdf = makeSyntheticPdf([
      'This is a born-digital quarterly report with plenty of searchable text on page one.',
      'Second page contains detailed revenue numbers and operational highlights for Q4.',
    ]);
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    await env.writeBinaryFile('uploads/report.pdf', pdf);

    const res = await readPdfFromBuffer({
      buffer: pdf,
      filePath: 'uploads/report.pdf',
      env,
      activeModelTarget: 'gemini/gemini-2.5-flash',
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.metadata.pathway, 'native_document');
    assert.equal(res.documents?.length, 1);
    assert.equal(res.documents![0]!.mimeType, 'application/pdf');
    assert.equal(res.documents![0]!.pageCount, 2);
  });

  it('uses Pathway B (mocked pdftoppm -> ImageContentBlock[]) for scanned PDFs', async () => {
    const scannedPdf = makeSyntheticPdf(['', '']);
    let renderedDir = '';
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const env = new InMemoryExecutionEnvironment({
      cwd: '/ws',
      commandHandler: async (cmd) => {
        if (cmd.startsWith('pdfinfo ')) {
          return { exitCode: 0, stdout: 'Pages:           2\n', stderr: '' };
        }
        if (cmd === 'pdftoppm -v') {
          return { exitCode: 0, stdout: '', stderr: 'pdftoppm version 24.02.0' };
        }
        if (cmd.includes('pdftoppm -png -r 150')) {
          const match = cmd.match(/\.agent-tmp\/pdf-pages\/([a-f0-9]+)/);
          assert.ok(match);
          renderedDir = `.agent-tmp/pdf-pages/${match[1]}`;
          await stateEnv.writeBinaryFile(`${renderedDir}/page-1.png`, VALID_PNG);
          await stateEnv.writeBinaryFile(`${renderedDir}/page-2.png`, VALID_PNG);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unknown command' };
      },
    });

    const res = await readPdfFromBuffer({
      buffer: scannedPdf,
      filePath: 'uploads/scan.pdf',
      env,
      stateEnv,
      activeModelTarget: 'nvidia/nemotron-vl',
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.metadata.pathway, 'rasterized_images');
    assert.equal(res.metadata.isScanned, true);
    assert.equal(res.images?.length, 2);
    assert.equal(res.images![0]!.mimeType, 'image/png');
    assert.equal(res.images![0]!.data, VALID_PNG.toString('base64'));
    assert.ok(renderedDir.length > 0);
  });

  it('falls back cleanly to Pathway C text layer when pdftoppm is unavailable', async () => {
    const pdf = makeSyntheticPdf([
      'Page one has readable text layer content extracted without poppler tools installed.',
      'Page two also has searchable content extracted cleanly in pure TypeScript.',
    ]);
    const env = new InMemoryExecutionEnvironment({
      cwd: '/ws',
      commandHandler: async () => ({ exitCode: 127, stdout: '', stderr: 'command not found' }),
    });

    const res = await readPdfFromBuffer({
      buffer: pdf,
      filePath: 'uploads/report.pdf',
      pages: '1-2',
      env,
      activeModelTarget: 'openai/gpt-4o',
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.metadata.pathway, 'text_fallback');
    assert.match(res.content, /Visual page rendering was unavailable/);
    assert.match(res.content, /Page one has readable text layer content/);
  });
});

describe('Phase 9A: Upload pipeline, ZIP safety, .ipynb stripping & 415 rejections', () => {
  it('stages PNG, JPEG, WEBP, CSV, and sanitizes .ipynb base64 outputs', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    const png = await processAndStageUpload({
      filename: 'diagram.png',
      mimeType: 'image/png',
      data: VALID_PNG,
      env,
      stateEnv,
    });
    assert.equal(png.category, 'image');
    assert.equal(png.formatLabel, 'IMG');

    const jpg = await processAndStageUpload({
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      data: VALID_JPEG,
      env,
      stateEnv,
    });
    assert.equal(jpg.mimeType, 'image/jpeg');

    const webp = await processAndStageUpload({
      filename: 'shot.webp',
      mimeType: 'image/webp',
      data: VALID_WEBP,
      env,
      stateEnv,
    });
    assert.equal(webp.mimeType, 'image/webp');

    const csv = await processAndStageUpload({
      filename: 'metrics.csv',
      mimeType: 'text/csv',
      data: Buffer.from('a,b\n1,2\n', 'utf8'),
      env,
      stateEnv,
    });
    assert.equal(csv.formatLabel, 'CSV');

    const nbRaw = JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          source: ['print(1)'],
          outputs: [
            {
              output_type: 'display_data',
              data: {
                'text/plain': ['<Figure>'],
                'image/png': 'A'.repeat(400),
              },
            },
          ],
        },
      ],
    });
    const cleaned = sanitizeNotebookPreview(nbRaw);
    assert.match(cleaned, /base64 output stripped/);
    assert.ok(!cleaned.includes('A'.repeat(200)));

    const blocks = await buildAttachmentContext({
      attachments: [png, csv],
      env,
      stateEnv,
      activeModelTarget: 'gemini/gemini-2.5-flash',
      visionEnabled: true,
    });
    assert.ok(blocks.some((b) => b.type === 'image'));
    assert.ok(blocks.some((b) => b.type === 'text' && b.text.includes('1\ta,b')));

    const deleted = await deleteUploadedFile(png.filename, env, stateEnv);
    assert.equal(deleted, true);
  });

  it('extracts safe ZIP archives and blocks Zip-Slip path traversal', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    const safeZip = makeZipBuffer([
      { name: 'hello.txt', content: 'world' },
      { name: 'src/app.ts', content: 'export const x = 1;', deflate: true },
    ]);
    const ref = await processAndStageUpload({
      filename: 'bundle.zip',
      mimeType: 'application/zip',
      data: safeZip,
      env,
      stateEnv,
    });
    assert.equal(ref.category, 'zip');
    assert.equal(ref.extractedFiles?.length, 2);
    assert.equal(await env.readFile(ref.extractedFiles![0]!, 'utf8'), 'world');
    assert.equal(await env.readFile(ref.extractedFiles![1]!, 'utf8'), 'export const x = 1;');

    const slipZip = makeZipBuffer([
      { name: '../../etc/evil.txt', content: 'nope' },
    ]);
    await assert.rejects(
      () =>
        processAndStageUpload({
          filename: 'slip.zip',
          mimeType: 'application/zip',
          data: slipZip,
          env,
          stateEnv,
        }),
      (err: any) => err.status === 400 && /path traversal/i.test(err.message),
    );
  });

  it('rejects audio, video, and executable uploads with HTTP 415', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    for (const bad of [
      { filename: 'clip.mp3', mimeType: 'audio/mpeg' },
      { filename: 'note.wav', mimeType: 'audio/wav' },
      { filename: 'demo.mp4', mimeType: 'video/mp4' },
      { filename: 'tool.exe', mimeType: 'application/octet-stream' },
    ]) {
      await assert.rejects(
        () =>
          processAndStageUpload({
            filename: bad.filename,
            mimeType: bad.mimeType,
            data: Buffer.from('binary'),
            env,
            stateEnv,
          }),
        (err: any) => err.status === 415,
      );
    }
  });
});

describe('Phase 9A: Provider multimodal translation & token estimation', () => {
  const b64Img = VALID_PNG.toString('base64');
  const b64Pdf = Buffer.from('%PDF-1.4\n%%EOF', 'latin1').toString('base64');

  const messages: Message[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect these' },
        { type: 'image', mimeType: 'image/png', data: b64Img, label: 'chart.png' },
        { type: 'document', mimeType: 'application/pdf', data: b64Pdf, filename: 'doc.pdf', pageCount: 2 },
      ],
    },
    {
      role: 'tool',
      name: 'read',
      content: [
        {
          type: 'tool_result',
          toolUseId: 'call_1',
          name: 'read',
          content: 'Rendered page 1',
          images: [{ type: 'image', mimeType: 'image/png', data: b64Img, label: 'p1' }],
        },
      ],
    },
  ];

  it('translates multimodal blocks for Anthropic, Gemini, and OpenAI (with PDF text fallback)', () => {
    const ant = translateMessagesToAnthropic(messages, { visionEnabled: true, pdfEnabled: true });
    const antUser = ant.messages[0]!;
    assert.ok(antUser.content.some((b) => b.type === 'image'));
    assert.ok(antUser.content.some((b) => b.type === 'document'));
    const antTool = antUser.content.find((b) => b.type === 'tool_result');
    assert.ok(antTool && antTool.type === 'tool_result' && Array.isArray(antTool.content));

    const gem = translateMessagesToGemini(messages, { visionEnabled: true, pdfEnabled: true });
    const inlineParts = gem.contents[0]!.parts.filter((p) => 'inlineData' in p);
    assert.equal(inlineParts.length, 3); // 1 image + 1 pdf + 1 tool result image

    const oai = translateMessagesToOpenAI(messages, undefined, { visionEnabled: true });
    assert.ok(Array.isArray(oai[0]!.content));
    assert.ok(!JSON.stringify(oai).includes('data:application/pdf;base64'));
    assert.equal(oai[1]!.role, 'tool');
    assert.equal(typeof oai[1]!.content, 'string');
    assert.equal(oai[2]!.role, 'user');
    assert.ok(Array.isArray(oai[2]!.content));
  });

  it('degrades images to text notices when visionEnabled === false', () => {
    const ant = translateMessagesToAnthropic(messages, { visionEnabled: false, pdfEnabled: true });
    assert.ok(!JSON.stringify(ant).includes(b64Img));
    const gem = translateMessagesToGemini(messages, { visionEnabled: false, pdfEnabled: true });
    assert.ok(!JSON.stringify(gem).includes(b64Img));
    const oai = translateMessagesToOpenAI(messages, undefined, { visionEnabled: false });
    assert.ok(!JSON.stringify(oai).includes(b64Img));
  });

  it('counts ImageContentBlock and ToolResultBlock.images as IMAGE_PLACEHOLDER_TOKENS without raw base64 chars', () => {
    const hugeBase64 = 'B'.repeat(200_000);
    const imgTokens = estimateContentBlockTokens({
      type: 'image',
      mimeType: 'image/png',
      data: hugeBase64,
    });
    assert.equal(imgTokens, IMAGE_PLACEHOLDER_TOKENS);

    const toolTokens = estimateContentBlockTokens({
      type: 'tool_result',
      toolUseId: 'c1',
      name: 'read',
      content: 'ok',
      images: [{ type: 'image', mimeType: 'image/png', data: hugeBase64 }],
    });
    assert.ok(toolTokens >= IMAGE_PLACEHOLDER_TOKENS && toolTokens < IMAGE_PLACEHOLDER_TOKENS + 50);

    const docTokens = estimateContentBlockTokens({
      type: 'document',
      mimeType: 'application/pdf',
      data: hugeBase64,
      filename: 'big.pdf',
      pageCount: 2,
    });
    assert.ok(docTokens < 1_000);
  });
});

describe('Phase 9A: Blueprint ZIP context builder & readTool ZIP inspection', () => {
  it('builds live extracted directory context and falls back to central directory when extractedFiles omitted', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const zipBuf = makeZipBuffer([
      { name: 'README.md', content: '# Project\n' },
      { name: 'src/app.ts', content: 'export const x = 42;\n', deflate: true },
    ]);

    const ref = await processAndStageUpload({
      filename: 'project.zip',
      mimeType: 'application/zip',
      data: zipBuf,
      env,
      stateEnv,
    });

    // Extracted directory present -> live listFiles + uncompressed total in <system-reminder>
    const extractedBlocks = await buildAttachmentContext({
      attachments: [ref],
      env,
      stateEnv,
    });
    assert.equal(extractedBlocks.length, 1);
    const extractedText = (extractedBlocks[0] as { type: 'text'; text: string }).text;
    assert.match(extractedText, /Archive extracted: project\.zip/);
    assert.match(extractedText, /uncompressed/);
    assert.match(extractedText, /src\/app\.ts/);

    // Minimal ref without extractedFiles and without extractedDir on disk -> inspects central directory
    const unextractedEnv = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const unextractedState = new InMemoryExecutionEnvironment({ cwd: '/state' });
    await unextractedEnv.writeBinaryFile('uploads/standalone.zip', zipBuf);
    const minimalBlocks = await buildAttachmentContext({
      attachments: [
        {
          id: 'file_minzip',
          filename: 'standalone.zip',
          originalName: 'standalone.zip',
          path: 'uploads/standalone.zip',
          mimeType: 'application/zip',
          category: 'zip',
          formatLabel: 'ZIP',
          sizeBytes: zipBuf.byteLength,
          uploadedAt: Date.now(),
        },
      ],
      env: unextractedEnv,
      stateEnv: unextractedState,
    });
    assert.equal(minimalBlocks.length, 1);
    const minimalText = (minimalBlocks[0] as { type: 'text'; text: string }).text;
    assert.match(minimalText, /ZIP archive attached: standalone\.zip/);
    assert.match(minimalText, /README\.md/);
    assert.match(minimalText, /src\/app\.ts/);
    assert.match(minimalText, /read\(\{ path: "uploads\/standalone\.zip", entry: "<entry>" \}\)/);
  });

  it('readTool lists ZIP manifest, reads text/notebook/image/PDF entries safely, and blocks unsafe entries', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    const pdfBuf = makeSyntheticPdf(['Embedded PDF inside ZIP archive with searchable text.']);
    const nbJson = JSON.stringify({
      cells: [{ id: 'c1', cell_type: 'code', execution_count: 1, source: ['print("zip-nb")'], outputs: [] }],
    });
    const zipBuf = makeZipBuffer([
      { name: 'src/index.ts', content: 'line1\nline2\nline3', deflate: true },
      { name: 'assets/logo.png', content: VALID_PNG },
      { name: 'docs/manual.pdf', content: pdfBuf },
      { name: 'analysis.ipynb', content: nbJson },
    ]);

    const uploaded = await processAndStageUpload({
      filename: 'repo.zip',
      mimeType: 'application/zip',
      data: zipBuf,
      env,
      stateEnv,
    });

    const ctx = {
      env,
      stateEnv,
      readFileState: new Map(),
      sessionId: 'zip-read-sess',
      activeModelTarget: 'gemini/gemini-2.5-flash',
    } as any;

    // 1. Archive manifest listing links extractedDir
    const manifest = await readTool.execute({ path: uploaded.path }, ctx);
    assert.equal(manifest.isError, undefined);
    assert.match(manifest.content, /ZIP archive: uploads\/repo\.zip \(4 files/);
    assert.ok(manifest.content.includes(`Extracted directory: ${uploaded.extractedDir}/`));
    assert.match(manifest.content, /src\/index\.ts/);

    // 2. Read text entry with offset/limit -> cat -n output
    const textEntry = await readTool.execute(
      { path: uploaded.path, entry: 'src/index.ts', offset: 2, limit: 1 },
      ctx,
    );
    assert.equal(textEntry.isError, undefined);
    assert.ok(textEntry.content.includes('2\tline2'));
    assert.equal(textEntry.content.includes('1\tline1'), false);

    // 3. Read image entry -> ImageContentBlock
    const imgEntry = await readTool.execute(
      { path: uploaded.path, entry: 'assets/logo.png' },
      ctx,
    );
    assert.equal(imgEntry.isError, undefined);
    assert.equal(imgEntry.images?.length, 1);
    assert.equal(imgEntry.images![0]!.mimeType, 'image/png');

    // 4. Read PDF entry -> native DocumentContentBlock on Gemini
    const pdfEntry = await readTool.execute(
      { path: uploaded.path, entry: 'docs/manual.pdf' },
      ctx,
    );
    assert.equal(pdfEntry.isError, undefined);
    assert.equal(pdfEntry.documents?.length, 1);
    assert.equal(pdfEntry.documents![0]!.mimeType, 'application/pdf');

    // 5. Read notebook entry -> formatted cell block
    const nbEntry = await readTool.execute(
      { path: uploaded.path, entry: 'analysis.ipynb' },
      ctx,
    );
    assert.equal(nbEntry.isError, undefined);
    assert.match(nbEntry.content, /<cell id="c1" type="code">/);

    // 6. Security: block MZ disguised as .txt, Zip-Slip path traversal, encrypted entry, and fake .zip
    const maliciousZip = makeZipBuffer([
      { name: 'evil.txt', content: Buffer.from([0x4d, 0x5a, 0x90, 0x00]) },
      { name: 'secret.txt', content: 'hidden', flags: 0x0001 },
    ]);
    await env.writeBinaryFile('archives/bad.zip', maliciousZip);
    await env.writeBinaryFile('archives/fake.zip', Buffer.from([0x4d, 0x5a, 0x90, 0x00]));

    const badTextEntry = await readTool.execute(
      { path: 'archives/bad.zip', entry: 'evil.txt' },
      ctx,
    );
    assert.equal(badTextEntry.isError, true);
    assert.match(badTextEntry.content, /PE\/DOS executable/);

    const encryptedEntry = await readTool.execute(
      { path: 'archives/bad.zip', entry: 'secret.txt' },
      ctx,
    );
    assert.equal(encryptedEntry.isError, true);
    assert.match(encryptedEntry.content, /encrypted/i);

    const slipEntry = await readTool.execute(
      { path: 'archives/bad.zip', entry: '../../etc/passwd' },
      ctx,
    );
    assert.equal(slipEntry.isError, true);
    assert.match(slipEntry.content, /unsafe/i);

    const fakeZip = await readTool.execute({ path: 'archives/fake.zip' }, ctx);
    assert.equal(fakeZip.isError, true);
    assert.match(fakeZip.content, /PE\/DOS executable/);
  });
});
