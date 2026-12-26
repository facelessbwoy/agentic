import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildAttachmentContext, processAndStageUpload } from '../../src/api/service/files.js';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import {
  API_IMAGE_MAX_BASE64_SIZE,
  FILE_UNCHANGED_STUB,
  formatCompactFileReferenceNotice,
  formatEditedTextFileNotice,
  formatEmptyFileWarning,
  formatNotebookCellsPreview,
  formatOffsetBeyondEofWarning,
  formatPdfReferenceNotice,
  formatReadPdfPagesSummary,
  formatReadPdfSummary,
  formatTruncatedFileNotice,
  isSystemReminderWrapped,
  normalizeAttachmentToBlocks,
  validateImageBase64Size,
  wrapInSystemReminder,
} from '../../src/prompts/attachments.js';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

describe('Blueprint attachment prompt helpers', () => {
  it('wraps text in <system-reminder> idempotently', () => {
    const once = wrapInSystemReminder('Hello attachment');
    assert.equal(once, '<system-reminder>\nHello attachment\n</system-reminder>');
    assert.equal(isSystemReminderWrapped(once), true);
    assert.equal(wrapInSystemReminder(once), once);
    assert.equal(wrapInSystemReminder('   '), '');
  });

  it('formats PDF read, extracted pages, and pdf_reference wording', () => {
    assert.equal(
      formatReadPdfSummary({ path: 'uploads/a.pdf', sizeBytes: 2048, pageCount: 3 }),
      'PDF file read: uploads/a.pdf (3 pages, 2.0 KB)',
    );
    assert.equal(
      formatReadPdfPagesSummary({
        path: 'uploads/scan.pdf',
        renderedCount: 2,
        startPage: 1,
        endPage: 2,
        totalPages: 10,
        sizeBytes: 4096,
        isScanned: true,
      }),
      'PDF pages extracted: 2 page(s) from scanned PDF uploads/scan.pdf (pages 1-2 of 10, 4.0 KB)',
    );
    const refNotice = formatPdfReferenceNotice({
      path: 'uploads/manual.pdf',
      pageCount: 25,
      sizeBytes: 1024 * 1024,
      initialEndPage: 5,
    });
    assert.match(refNotice, /This PDF is too large to read all at once/);
    assert.match(refNotice, /You MUST use the read tool with the pages parameter/);
    assert.match(refNotice, /Do NOT call read without the pages parameter or it will fail/);
    assert.match(refNotice, /Pages 1-5 are provided below/);
    assert.match(refNotice, /pages: "6-10"/);
    assert.match(refNotice, /Maximum 10 pages per request/);
  });

  it('formats truncation, compact reference, edited file, unchanged stub, empty, and EOF notices', () => {
    const trunc = formatTruncatedFileNotice({ path: 'big.log', shownLines: 500 });
    assert.match(trunc, /truncated to the first 500 lines/);
    assert.match(trunc, /Don't tell the user about this truncation/);

    const compact = formatCompactFileReferenceNotice('old.ts');
    assert.match(compact, /read before the last conversation was summarized/);

    const edited = formatEditedTextFileNotice('app.ts', '10\tconst x = 2;');
    assert.match(edited, /was modified, either by the user or by a linter/);
    assert.match(edited, /don't revert it unless the user asks you to/);
    assert.match(edited, /Don't tell the user this/);

    assert.match(FILE_UNCHANGED_STUB, /File unchanged since last read/);

    const empty = formatEmptyFileWarning('empty.txt');
    assert.ok(empty.includes('(File is empty: empty.txt)'));
    assert.ok(empty.includes('<system-reminder>\nWarning: the file exists but the contents are empty.\n</system-reminder>'));

    const eof = formatOffsetBeyondEofWarning({ path: 'short.ts', startLine: 50, totalLines: 12 });
    assert.ok(eof.startsWith('<system-reminder>'));
    assert.match(eof, /shorter than the provided offset \(50\).*has 12 lines/);
  });

  it('validates image base64 string length against API_IMAGE_MAX_BASE64_SIZE', () => {
    assert.deepEqual(validateImageBase64Size('A'.repeat(100)), { valid: true });
    const tooBig = validateImageBase64Size('A'.repeat(API_IMAGE_MAX_BASE64_SIZE + 1));
    assert.equal(tooBig.valid, false);
    if (!tooBig.valid) {
      assert.match(tooBig.message, /exceeds API limit/);
    }
  });

  it('formats Jupyter notebook cells structurally and strips binary media outputs', () => {
    const nbRaw = JSON.stringify({
      metadata: { language_info: { name: 'python' } },
      cells: [
        {
          id: 'md1',
          cell_type: 'markdown',
          source: ['# Title'],
        },
        {
          id: 'c1',
          cell_type: 'code',
          execution_count: 3,
          source: ['print("hi")\n', 'plot()'],
          outputs: [
            { output_type: 'stream', name: 'stdout', text: ['hi\n'] },
            {
              output_type: 'display_data',
              data: {
                'text/plain': ['<Figure>'],
                'image/png': 'B'.repeat(512),
              },
            },
            {
              output_type: 'error',
              ename: 'ValueError',
              evalue: 'bad input',
              traceback: ['Traceback line 1'],
            },
          ],
        },
      ],
    });
    const result = formatNotebookCellsPreview(nbRaw);
    assert.equal(result.cellCount, 2);
    assert.equal(result.strippedOutputs, 1);
    assert.match(result.text, /<cell id="md1" type="markdown">/);
    assert.match(result.text, /Cell 2 \[3\] \(python\):/);
    assert.match(result.text, /\[stdout\] hi/);
    assert.match(result.text, /\[image\/png output omitted — base64 output stripped, 512 chars\]/);
    assert.match(result.text, /\[error\] ValueError: bad input/);
    assert.ok(!result.text.includes('B'.repeat(100)));
  });

  it('caps directory listings at 1000 entries and wraps normalized attachment types in <system-reminder>', () => {
    const entries = Array.from({ length: 1005 }, (_, i) => `file-${i}.ts`);
    const dirBlocks = normalizeAttachmentToBlocks({
      type: 'directory',
      path: 'uploads/extracted/app',
      displayName: 'app.zip',
      entries,
    });
    assert.equal(dirBlocks.length, 1);
    assert.equal(dirBlocks[0]!.type, 'text');
    assert.ok(isSystemReminderWrapped(dirBlocks[0]!.text));
    assert.match(dirBlocks[0]!.text, /… and 5 more entries/);

    const unextractedBlocks = normalizeAttachmentToBlocks({
      type: 'directory',
      path: 'uploads/raw.zip',
      archivePath: 'uploads/raw.zip',
      displayName: 'raw.zip',
      sizeBytes: 512,
      totalUncompressedBytes: 1024,
      extracted: false,
      entries: ['src/index.ts'],
    });
    assert.equal(unextractedBlocks.length, 1);
    const unextractedBlock = unextractedBlocks[0]!;
    assert.equal(unextractedBlock.type, 'text');
    if (unextractedBlock.type === 'text') {
      assert.ok(isSystemReminderWrapped(unextractedBlock.text));
      assert.match(unextractedBlock.text, /ZIP archive attached: raw\.zip/);
      assert.match(unextractedBlock.text, /entry: "<entry>"/);
    }

    const oversizedImg = normalizeAttachmentToBlocks({
      type: 'file_image',
      path: 'uploads/huge.png',
      displayName: 'huge.png',
      mimeType: 'image/png',
      sizeBytes: 6 * 1024 * 1024,
      base64Data: 'C'.repeat(API_IMAGE_MAX_BASE64_SIZE + 10),
    });
    assert.equal(oversizedImg.length, 1);
    assert.equal(oversizedImg[0]!.type, 'text');
    assert.match(oversizedImg[0]!.text, /exceeds API limit/);

    for (const att of [
      { type: 'compact_file_reference' as const, path: 'src/a.ts' },
      { type: 'edited_text_file' as const, path: 'src/b.ts', snippet: '1\tconst y = 1;' },
      { type: 'already_read_file' as const, path: 'src/c.ts' },
      {
        type: 'pdf_reference' as const,
        path: 'uploads/big.pdf',
        displayName: 'big.pdf',
        sizeBytes: 2048,
        pageCount: 15,
      },
    ]) {
      const blocks = normalizeAttachmentToBlocks(att);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0]!.type, 'text');
      assert.ok(isSystemReminderWrapped(blocks[0]!.text));
    }
  });

  it('wraps buildAttachmentContext outputs in <system-reminder> for images, CSV, and .ipynb', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    const png = await processAndStageUpload({
      filename: 'ui.png',
      mimeType: 'image/png',
      data: VALID_PNG,
      env,
      stateEnv,
    });
    const nb = await processAndStageUpload({
      filename: 'analysis.ipynb',
      mimeType: 'application/json',
      data: Buffer.from(
        JSON.stringify({
          cells: [
            { cell_type: 'code', execution_count: 1, source: ['x = 42'], outputs: [] },
          ],
        }),
        'utf8',
      ),
      env,
      stateEnv,
    });

    const blocks = await buildAttachmentContext({
      attachments: [png, nb],
      env,
      stateEnv,
      visionEnabled: true,
    });
    assert.ok(blocks.some((b) => b.type === 'image'));
    const textBlocks = blocks.filter((b): b is { type: 'text'; text: string } => b.type === 'text');
    assert.ok(textBlocks.length >= 2);
    for (const tb of textBlocks) {
      assert.ok(isSystemReminderWrapped(tb.text));
    }
    assert.ok(textBlocks.some((tb) => tb.text.includes('<cell id="cell-1" type="code">')));
  });
});
