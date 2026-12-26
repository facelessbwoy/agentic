import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { InMemoryExecutionEnvironment } from '../../../src/tools/environments/memory.js';
import { readTool } from '../../../src/tools/primitives/read/index.js';
import { detectMagicSignature, isValidUtf8Text } from '../../../src/api/service/fileMagic.js';
import {
  MAX_ARCHIVE_FILES,
  loadUploadsMeta,
  processAndStageUpload,
} from '../../../src/api/service/files.js';

function makeZipBuffer(
  entries: readonly {
    name: string;
    content: Buffer | string;
    deflate?: boolean;
    flags?: number;
    unixMode?: number;
  }[],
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
    if (entry.unixMode !== undefined) {
      cd.writeUInt32LE((entry.unixMode << 16) >>> 0, 38);
    }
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
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'latin1');
const MZ_EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
const ELF_BIN = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const MACHO_64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]);
const WASM_BIN = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const MP3_ID3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
const MP4_FTYP = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const M4A_FTYP = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
const WAV_RIFF = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary');
const GZIP_BIN = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);

describe('File upload security: exact magic bytes & ZIP content scanning', () => {
  it('classifies executable, audio, video, archive, and DMG signatures accurately', () => {
    assert.deepEqual(detectMagicSignature(MZ_EXE), {
      kind: 'disallowed',
      reason: 'executable',
      label: 'Windows PE/DOS executable (MZ)',
    });
    assert.equal(detectMagicSignature(ELF_BIN).kind, 'disallowed');
    assert.equal(detectMagicSignature(MACHO_64).kind, 'disallowed');
    assert.equal(detectMagicSignature(WASM_BIN).kind, 'disallowed');
    assert.equal(detectMagicSignature(MP3_ID3).kind, 'disallowed');
    assert.equal(detectMagicSignature(WAV_RIFF).kind, 'disallowed');
    assert.equal(detectMagicSignature(MP4_FTYP).kind, 'disallowed');
    assert.equal(detectMagicSignature(M4A_FTYP).kind, 'disallowed');
    assert.equal(detectMagicSignature(GZIP_BIN).kind, 'disallowed');

    const dmg = Buffer.alloc(512);
    dmg.write('koly', 0, 'ascii');
    assert.deepEqual(detectMagicSignature(dmg), {
      kind: 'disallowed',
      reason: 'executable',
      label: 'macOS disk image (.dmg)',
    });

    assert.equal(detectMagicSignature(VALID_PNG).kind, 'image');
    assert.equal(detectMagicSignature(VALID_PDF).kind, 'pdf');

    // Malformed PNG header (signature matches but chunk is not IHDR)
    const badPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x45, 0x56, 0x49, 0x4c,
    ]);
    assert.equal(detectMagicSignature(badPng).kind, 'disallowed');

    assert.equal(isValidUtf8Text(Buffer.from('Hello, UTF-8 ✓\n', 'utf8')), true);
    assert.equal(isValidUtf8Text(Buffer.from([0x41, 0x00, 0x42])), false);
    assert.equal(isValidUtf8Text(Buffer.from([0xff, 0xfe, 0xfd])), false);
  });

  it('blocks spoofed executables, disguised media, double extensions, and binary-as-text uploads', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    // Real MZ executable renamed to run.exe.zip -> caught by exact MZ magic bytes first.
    await assert.rejects(
      () =>
        processAndStageUpload({
          filename: 'run.exe.zip',
          mimeType: 'application/zip',
          data: MZ_EXE,
          env,
          stateEnv,
        }),
      (err: any) => err.status === 415 && /PE\/DOS executable \(MZ\)/.test(err.message),
    );

    // Valid ZIP misleadingly named run.exe.zip -> caught by double executable extension check.
    const validZip = makeZipBuffer([{ name: 'hello.txt', content: 'ok' }]);
    await assert.rejects(
      () =>
        processAndStageUpload({
          filename: 'run.exe.zip',
          mimeType: 'application/zip',
          data: validZip,
          env,
          stateEnv,
        }),
      (err: any) => err.status === 415 && /disallowed executable extension/i.test(err.message),
    );

    // ELF binary disguised as notes.txt, MP3 disguised as readme.md, MP4 disguised as data.csv
    for (const sample of [
      { filename: 'notes.txt', mimeType: 'text/plain', data: ELF_BIN },
      { filename: 'readme.md', mimeType: 'text/markdown', data: MP3_ID3 },
      { filename: 'data.csv', mimeType: 'text/csv', data: MP4_FTYP },
      { filename: 'archive.txt', mimeType: 'text/plain', data: GZIP_BIN },
      { filename: 'report.pdf', mimeType: 'application/pdf', data: VALID_PNG },
      { filename: 'notes.txt', mimeType: 'text/plain', data: VALID_PDF },
      { filename: 'notes.txt', mimeType: 'text/plain', data: validZip },
      { filename: 'notes.txt', mimeType: 'text/plain', data: Buffer.from([0x01, 0x02, 0x00, 0x03]) },
      { filename: 'photo.png', mimeType: 'image/png', data: Buffer.from('not really a png') },
    ]) {
      await assert.rejects(
        () => processAndStageUpload({ ...sample, env, stateEnv }),
        (err: any) => err.status === 415,
        `Expected 415 for ${sample.filename}`,
      );
    }
  });

  it('scans every ZIP entry atomically (magic bytes, extensions, nested zips, encryption, special modes)', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });

    // Valid mixed ZIP with text, code, PNG, and PDF succeeds.
    const goodZip = makeZipBuffer([
      { name: 'README.md', content: '# Hi' },
      { name: 'src/index.ts', content: 'export const ok = true;\n', deflate: true },
      { name: 'assets/logo.png', content: VALID_PNG },
      { name: 'docs/guide.pdf', content: VALID_PDF },
    ]);
    const okRef = await processAndStageUpload({
      filename: 'project.zip',
      mimeType: 'application/zip',
      data: goodZip,
      env,
      stateEnv,
    });
    assert.equal(okRef.category, 'zip');
    assert.equal(okRef.extractedFiles?.length, 4);

    // Every unsafe ZIP must fail AND write zero files to env.
    const unsafeZips: Array<{ label: string; buf: Buffer; status: number }> = [
      {
        label: 'contains .exe disguised as .txt',
        buf: makeZipBuffer([
          { name: 'safe.txt', content: 'safe' },
          { name: 'notes.txt', content: MZ_EXE },
        ]),
        status: 415,
      },
      {
        label: 'contains MP3 disguised as .csv',
        buf: makeZipBuffer([{ name: 'data.csv', content: MP3_ID3 }]),
        status: 415,
      },
      {
        label: 'contains nested .zip',
        buf: makeZipBuffer([
          { name: 'nested.zip', content: makeZipBuffer([{ name: 'a.txt', content: 'a' }]) },
        ]),
        status: 415,
      },
      {
        label: 'contains nested zip bytes disguised as .txt',
        buf: makeZipBuffer([
          { name: 'sneaky.txt', content: makeZipBuffer([{ name: 'a.txt', content: 'a' }]) },
        ]),
        status: 415,
      },
      {
        label: 'contains unsupported .docx extension',
        buf: makeZipBuffer([{ name: 'doc.docx', content: 'text' }]),
        status: 415,
      },
      {
        label: 'contains fake .png with plain text',
        buf: makeZipBuffer([{ name: 'fake.png', content: 'not a png' }]),
        status: 415,
      },
      {
        label: 'contains PNG disguised as .txt',
        buf: makeZipBuffer([{ name: 'pic.txt', content: VALID_PNG }]),
        status: 415,
      },
      {
        label: 'contains encrypted entry',
        buf: makeZipBuffer([{ name: 'secret.txt', content: 'enc', flags: 0x0001 }]),
        status: 400,
      },
      {
        label: 'contains Unix FIFO special file',
        buf: makeZipBuffer([{ name: 'pipe', content: '', unixMode: 0o010644 }]),
        status: 400,
      },
    ];

    for (const tc of unsafeZips) {
      const isolatedEnv = new InMemoryExecutionEnvironment({ cwd: '/ws' });
      const isolatedState = new InMemoryExecutionEnvironment({ cwd: '/state' });
      await assert.rejects(
        () =>
          processAndStageUpload({
            filename: 'bad.zip',
            mimeType: 'application/zip',
            data: tc.buf,
            env: isolatedEnv,
            stateEnv: isolatedState,
          }),
        (err: any) => err.status === tc.status,
        `Expected ${tc.status} for ZIP that ${tc.label}`,
      );
      const written = await isolatedEnv.listFiles('.');
      assert.equal(written.length, 0, `No files should be written when ZIP ${tc.label}`);
    }
  });

  it('read tool rejects spoofed image files whose magic bytes do not match extension', async () => {
    const env = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    await env.writeBinaryFile('spoof.png', MZ_EXE);

    const res = await readTool.execute(
      { path: 'spoof.png' },
      { env, stateEnv: env, readFileState: new Map(), sessionId: 's1' } as any,
    );
    assert.equal(res.isError, true);
    assert.match(res.content, /magic bytes/i);
  });

  it('enforces strict 1000-file maximum, duplicate-path, and EOCD checks ONLY on uploaded ZIP archives', async () => {
    assert.equal(MAX_ARCHIVE_FILES, 1_000);

    // 1. Exactly 1,000 files succeeds on upload
    const maxAllowedEntries = Array.from({ length: 1_000 }, (_, i) => ({
      name: `dir/f_${String(i).padStart(4, '0')}.txt`,
      content: 'ok',
    }));
    const envOk = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateOk = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const okRef = await processAndStageUpload({
      filename: 'exact-1000.zip',
      mimeType: 'application/zip',
      data: makeZipBuffer(maxAllowedEntries),
      env: envOk,
      stateEnv: stateOk,
    });
    assert.equal(okRef.category, 'zip');
    assert.equal(okRef.extractedFiles?.length, 1_000);

    // 2. 1,001 files is rejected atomically on upload (0 files written, 0 metadata saved)
    const tooManyEntries = Array.from({ length: 1_001 }, (_, i) => ({
      name: `dir/f_${String(i).padStart(4, '0')}.txt`,
      content: 'ok',
    }));
    const overLimitZip = makeZipBuffer(tooManyEntries);
    const envOver = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const stateOver = new InMemoryExecutionEnvironment({ cwd: '/state' });
    await assert.rejects(
      () =>
        processAndStageUpload({
          filename: 'too-many-1001.zip',
          mimeType: 'application/zip',
          data: overLimitZip,
          env: envOver,
          stateEnv: stateOver,
        }),
      (err: any) =>
        err.status === 400 &&
        err.code === 'zip_too_many_files' &&
        /1001 files.*1000 files/i.test(err.message),
    );
    assert.equal((await envOver.listFiles('.')).length, 0);
    assert.equal((await loadUploadsMeta(stateOver)).length, 0);

    // 3. Duplicate normalized entry path rejected on upload
    const dupEnv = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    const dupState = new InMemoryExecutionEnvironment({ cwd: '/state' });
    await assert.rejects(
      () =>
        processAndStageUpload({
          filename: 'dups.zip',
          mimeType: 'application/zip',
          data: makeZipBuffer([
            { name: 'src/a.txt', content: 'first' },
            { name: './src/a.txt', content: 'second' },
          ]),
          env: dupEnv,
          stateEnv: dupState,
        }),
      (err: any) => err.status === 400 && err.code === 'zip_duplicate_entry',
    );
    assert.equal((await dupEnv.listFiles('.')).length, 0);

    // 4. Multi-disk / ZIP64 sentinel EOCD rejected on upload
    const diskSpoofZip = makeZipBuffer([{ name: 'a.txt', content: 'ok' }]);
    diskSpoofZip.writeUInt16LE(1, diskSpoofZip.byteLength - 22 + 4);
    await assert.rejects(
      () =>
        processAndStageUpload({
          filename: 'multidisk.zip',
          mimeType: 'application/zip',
          data: diskSpoofZip,
          env: dupEnv,
          stateEnv: dupState,
        }),
      (err: any) => err.status === 400 && err.code === 'zip_unsupported_format',
    );

    // 5. Workspace readTool STILL reads archives with >1,000 files (upload-only limit)
    const wsEnv = new InMemoryExecutionEnvironment({ cwd: '/ws' });
    await wsEnv.writeBinaryFile('workspace-big.zip', overLimitZip);
    const readRes = await readTool.execute(
      { path: 'workspace-big.zip' },
      { env: wsEnv, stateEnv: wsEnv, readFileState: new Map(), sessionId: 's-read' } as any,
    );
    assert.equal(readRes.isError, undefined);
    assert.match(readRes.content, /ZIP archive: workspace-big\.zip \(1001 files/);
    assert.match(readRes.content, /… and 1 more entries/);
  });
});
