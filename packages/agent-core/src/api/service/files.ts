/**
 * Format-specific file upload validation, staging, pure-TS ZIP extraction
 * (with strict Zip-Slip & size guards), `.ipynb` sanitization, and multimodal
 * attachment context builder for `@harness/agent-core`.
 */

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  formatNotebookCellsPreview,
  normalizeAttachmentToBlocks,
  wrapInSystemReminder,
} from '../../prompts/attachments.js';
import {
  hasPdfMagicHeader,
  inspectPdfBuffer,
  readPdfFromBuffer,
} from '../../tools/primitives/read/pdfReader.js';
import type { ContentBlock, ImageMediaType } from '../../types/messages.js';
import type { ExecutionEnvironment } from '../../types/tools.js';
import {
  detectMagicSignature,
  isValidUtf8Text,
  type MagicDetection,
} from './fileMagic.js';
import { ApiHttpError } from './middleware.js';
import type { UploadedFileCategory, UploadedFileRef } from './types.js';

export const UPLOADS_DIR = 'uploads';
export const EXTRACTED_DIR = 'uploads/extracted';
export const UPLOADS_META_PATH = 'uploads-meta.json';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_INLINE_CHARS = 16_000;
export const MAX_TEXT_LINE_CHARS = 2_000;
export const MAX_ARCHIVE_FILES = 100;
export const MAX_EXTRACTED_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_REQUEST_BYTES = 24 * 1024 * 1024;

const IMAGE_EXT_MIME: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.tsv',
  '.xml',
  '.html',
  '.css',
  '.sql',
  '.log',
  '.ipynb',
]);

const DISALLOWED_AUDIO_EXTS = new Set([
  '.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.aiff', '.mid', '.midi', '.wma',
]);
const DISALLOWED_VIDEO_EXTS = new Set([
  '.mp4', '.mov', '.avi', '.webm', '.mkv', '.flv', '.wmv', '.m4v', '.3gp', '.mpg', '.mpeg',
]);
const DISALLOWED_EXEC_EXTS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dmg', '.msi', '.com', '.scr',
  '.bat', '.cmd', '.ps1', '.vbs', '.hta', '.jar', '.apk', '.ipa', '.deb',
  '.rpm', '.wasm', '.class', '.dex', '.elf', '.lnk', '.sys', '.drv', '.cpl',
  '.app', '.pkg',
]);
const DISALLOWED_ARCHIVE_EXTS = new Set([
  '.7z', '.rar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.tar', '.iso', '.img', '.vhd',
]);
const SAFE_EXTENSIONLESS_TEXT_NAMES = new Set([
  'readme', 'license', 'changelog', 'contributing', 'makefile', 'dockerfile',
  'procfile', 'gemfile', 'rakefile', '.gitignore', '.gitattributes', '.editorconfig',
]);
const MAX_ZIP_COMPRESSION_RATIO = 100;

const SUPPORTED_SUMMARY =
  'Supported formats: images (.png, .jpg, .jpeg, .webp, .gif), PDFs (.pdf), text/code/data/notebooks (.txt, .md, .ts, .tsx, .js, .py, .json, .yaml, .yml, .csv, .tsv, .xml, .html, .sql, .log, .ipynb), and zip archives (.zip).';

export function getExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot).toLowerCase();
}

function getBasename(filename: string): string {
  return (filename.split(/[\\/]/).pop() ?? filename).trim();
}

function findDoubleExecutableExtension(filename: string): string | null {
  const base = getBasename(filename).toLowerCase();
  const parts = base.split('.');
  if (parts.length < 3) return null;
  for (let i = 1; i < parts.length - 1; i++) {
    const ext = `.${parts[i]!}`;
    if (DISALLOWED_EXEC_EXTS.has(ext)) {
      return ext;
    }
  }
  return null;
}

export function sanitizeFilename(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? 'file').trim();
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._]+/, '');
  const result = cleaned.slice(0, 120);
  return result.length > 0 ? result : 'upload.bin';
}

export function validateNotDisallowed(filename: string, mimeType: string): void {
  const ext = getExtension(filename);
  const mime = mimeType.toLowerCase().trim();

  if (filename.includes('\0')) {
    throw new ApiHttpError(400, 'Filename contains invalid null byte.', {
      code: 'invalid_filename',
      param: 'file',
    });
  }
  if (mime.startsWith('audio/') || DISALLOWED_AUDIO_EXTS.has(ext)) {
    throw new ApiHttpError(
      415,
      `Audio files ("${filename}") are not supported. ${SUPPORTED_SUMMARY}`,
      { code: 'unsupported_media_type', param: 'file' },
    );
  }
  if (mime.startsWith('video/') || DISALLOWED_VIDEO_EXTS.has(ext)) {
    throw new ApiHttpError(
      415,
      `Video files ("${filename}") are not supported. ${SUPPORTED_SUMMARY}`,
      { code: 'unsupported_media_type', param: 'file' },
    );
  }
  if (DISALLOWED_EXEC_EXTS.has(ext)) {
    throw new ApiHttpError(
      415,
      `Executable/binary files ("${filename}") are not supported. ${SUPPORTED_SUMMARY}`,
      { code: 'unsupported_media_type', param: 'file' },
    );
  }
  if (DISALLOWED_ARCHIVE_EXTS.has(ext)) {
    throw new ApiHttpError(
      415,
      `Archive format ("${filename}") is not supported; only .zip archives are accepted. ${SUPPORTED_SUMMARY}`,
      { code: 'unsupported_media_type', param: 'file' },
    );
  }
  const suspiciousExecExt = findDoubleExecutableExtension(filename);
  if (suspiciousExecExt) {
    throw new ApiHttpError(
      415,
      `File "${filename}" contains a disallowed executable extension ("${suspiciousExecExt}"). ${SUPPORTED_SUMMARY}`,
      { code: 'disguised_executable', param: 'file' },
    );
  }
}

function rejectDisallowedMagic(
  filename: string,
  detected: Extract<MagicDetection, { kind: 'disallowed' }>,
  context = '',
): never {
  const prefix = context ? `${context}: ` : '';
  const code =
    detected.reason === 'executable'
      ? 'executable_content_rejected'
      : 'unsupported_media_type';
  throw new ApiHttpError(
    415,
    `${prefix}Unsupported ${detected.reason} content detected (${detected.label}) in "${filename}". ${SUPPORTED_SUMMARY}`,
    { code, param: 'file' },
  );
}

export function detectImageMagic(buf: Buffer): ImageMediaType | null {
  const detected = detectMagicSignature(buf);
  return detected.kind === 'image' ? detected.mimeType : null;
}

export function hasZipMagicHeader(buf: Buffer): boolean {
  return detectMagicSignature(buf).kind === 'zip';
}

export function sanitizeZipEntryPath(rawEntry: string): string | null {
  if (!rawEntry || rawEntry.includes('\0')) return null;
  const posix = rawEntry.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[a-zA-Z]:/.test(posix)) {
    return null;
  }
  const parts = posix.split('/');
  if (parts.some((seg) => seg === '..')) {
    return null;
  }
  const normalized = path.posix.normalize(posix).replace(/^\.\//, '');
  if (
    normalized.length === 0 ||
    normalized === '.' ||
    normalized.startsWith('..') ||
    normalized.startsWith('/')
  ) {
    return null;
  }
  return normalized;
}

export interface ZipExtractionResult {
  readonly extractedDir: string;
  readonly files: readonly string[];
  readonly totalBytes: number;
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.byteLength - 65_557);
  for (let i = buf.byteLength - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

async function writeBytesToEnv(
  env: ExecutionEnvironment,
  targetPath: string,
  data: Buffer,
): Promise<void> {
  if (typeof env.writeBinaryFile === 'function') {
    await env.writeBinaryFile(targetPath, data);
  } else {
    await env.writeFile(targetPath, data.toString('utf8'));
  }
}

function validateZipEntryContent(relPath: string, data: Buffer): void {
  const baseName = getBasename(relPath).toLowerCase();
  const ext = getExtension(relPath);

  // Inspect actual magic bytes of the decompressed entry FIRST before trusting extension.
  const detected = detectMagicSignature(data);
  if (detected.kind === 'disallowed') {
    rejectDisallowedMagic(relPath, detected, 'ZIP archive rejected');
  }
  if (detected.kind === 'zip') {
    throw new ApiHttpError(
      415,
      `ZIP archive rejected: entry "${relPath}" contains nested ZIP archive data.`,
      { code: 'nested_archive_rejected', param: 'file' },
    );
  }
  if (ext === '.zip') {
    throw new ApiHttpError(
      415,
      `ZIP archive rejected: nested archive "${relPath}" is not supported.`,
      { code: 'nested_archive_rejected', param: 'file' },
    );
  }
  validateNotDisallowed(relPath, 'application/octet-stream');
  if (detected.kind === 'image') {
    if (data.byteLength > MAX_IMAGE_BYTES) {
      throw new ApiHttpError(
        413,
        `ZIP archive rejected: image "${relPath}" (${formatBytes(data.byteLength)}) exceeds the 5 MB limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    const expectedMime = IMAGE_EXT_MIME[ext];
    if (!expectedMime || expectedMime !== detected.mimeType) {
      throw new ApiHttpError(
        415,
        `ZIP archive rejected: entry "${relPath}" contains ${detected.label} image bytes that do not match its extension ("${ext || 'none'}").`,
        { code: 'file_type_mismatch', param: 'file' },
      );
    }
    return;
  }
  if (detected.kind === 'pdf') {
    if (data.byteLength > MAX_PDF_BYTES) {
      throw new ApiHttpError(
        413,
        `ZIP archive rejected: PDF "${relPath}" (${formatBytes(data.byteLength)}) exceeds the 20 MB limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    if (ext !== '.pdf') {
      throw new ApiHttpError(
        415,
        `ZIP archive rejected: entry "${relPath}" contains PDF bytes disguised with extension "${ext || 'none'}".`,
        { code: 'file_type_mismatch', param: 'file' },
      );
    }
    return;
  }

  // Unknown magic bytes: reject spoofed image/PDF extensions and unsupported extensions.
  if (IMAGE_EXT_MIME[ext]) {
    throw new ApiHttpError(
      415,
      `ZIP archive rejected: image entry "${relPath}" does not match valid PNG, JPEG, WEBP, or GIF magic bytes.`,
      { code: 'invalid_image_magic', param: 'file' },
    );
  }
  if (ext === '.pdf') {
    throw new ApiHttpError(
      415,
      `ZIP archive rejected: PDF entry "${relPath}" does not have a valid %PDF- header.`,
      { code: 'invalid_pdf', param: 'file' },
    );
  }
  const isAllowedText =
    TEXT_EXTENSIONS.has(ext) ||
    (ext === '' && SAFE_EXTENSIONLESS_TEXT_NAMES.has(baseName));
  if (!isAllowedText) {
    throw new ApiHttpError(
      415,
      `ZIP archive rejected: unsupported file "${relPath}". ${SUPPORTED_SUMMARY}`,
      { code: 'unsupported_media_type', param: 'file' },
    );
  }
  if (!isValidUtf8Text(data)) {
    throw new ApiHttpError(
      415,
      `ZIP archive rejected: entry "${relPath}" contains binary or non-UTF-8 data.`,
      { code: 'binary_content_rejected', param: 'file' },
    );
  }
}

export async function extractZipSafely(
  buf: Buffer,
  env: ExecutionEnvironment,
  slug: string,
): Promise<ZipExtractionResult> {
  const topMagic = detectMagicSignature(buf);
  if (topMagic.kind === 'disallowed') {
    rejectDisallowedMagic(slug, topMagic);
  }
  if (topMagic.kind !== 'zip') {
    throw new ApiHttpError(400, 'Invalid ZIP archive (missing PK local header signature).', {
      code: 'invalid_zip',
      param: 'file',
    });
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset === -1) {
    throw new ApiHttpError(400, 'Malformed ZIP archive (missing central directory).', {
      code: 'invalid_zip',
      param: 'file',
    });
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > buf.byteLength) {
    throw new ApiHttpError(400, 'Malformed ZIP archive (truncated central directory).', {
      code: 'invalid_zip',
      param: 'file',
    });
  }

  const safeSlug = sanitizeFilename(slug).replace(/\.zip$/i, '') || 'archive';
  const extractedDir = `${EXTRACTED_DIR}/${safeSlug}`;

  // Validate ALL entries in memory first (structure, flags, path safety, magic bytes, UTF-8)
  // before writing a single file to disk.
  interface ParsedEntry {
    readonly relPath: string;
    readonly method: number;
    readonly flags: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }
  const planned: ParsedEntry[] = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.byteLength) {
      throw new ApiHttpError(400, 'Malformed ZIP central directory entry.', {
        code: 'invalid_zip',
      });
    }
    const sig = buf.readUInt32LE(cursor);
    if (sig !== 0x02014b50) {
      throw new ApiHttpError(400, 'Malformed ZIP central directory signature.', {
        code: 'invalid_zip',
      });
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // Reject encrypted entries (cannot be safely content-scanned).
    if ((flags & 0x0001) !== 0) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: encrypted entry "${rawName}" cannot be scanned.`,
        { code: 'zip_encrypted_rejected', param: 'file' },
      );
    }

    // Reject symlinks and Unix special files (FIFOs, sockets, device nodes).
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: symlink or special file entry "${rawName}" is not allowed.`,
        { code: 'zip_symlink_rejected' },
      );
    }

    const sanitized = sanitizeZipEntryPath(rawName);
    if (!sanitized) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: unsafe path traversal entry "${rawName}".`,
        { code: 'zip_slip_rejected' },
      );
    }

    const isDir = rawName.endsWith('/') || rawName.endsWith('\\') || unixMode === 0o040000;
    if (isDir) continue;

    if (planned.length >= MAX_ARCHIVE_FILES) {
      throw new ApiHttpError(
        400,
        `ZIP archive exceeds maximum allowed file count (${MAX_ARCHIVE_FILES}).`,
        { code: 'zip_too_many_files' },
      );
    }
    if (uncompressedSize > MAX_EXTRACTED_BYTES) {
      throw new ApiHttpError(
        400,
        `ZIP archive exceeds maximum extracted size (${MAX_EXTRACTED_BYTES / (1024 * 1024)} MB).`,
        { code: 'zip_too_large' },
      );
    }

    planned.push({
      relPath: sanitized,
      method,
      flags,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  let actualTotalBytes = 0;
  const validatedEntries: Array<{ readonly relPath: string; readonly output: Buffer }> = [];

  for (const entry of planned) {
    if (entry.localHeaderOffset + 30 > buf.byteLength) {
      throw new ApiHttpError(400, `Malformed ZIP local header for "${entry.relPath}".`, {
        code: 'invalid_zip',
      });
    }
    const localSig = buf.readUInt32LE(entry.localHeaderOffset);
    if (localSig !== 0x04034b50) {
      throw new ApiHttpError(400, `Invalid local file header signature for "${entry.relPath}".`, {
        code: 'invalid_zip',
      });
    }
    const localFlags = buf.readUInt16LE(entry.localHeaderOffset + 6);
    if ((localFlags & 0x0001) !== 0) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: encrypted entry "${entry.relPath}" cannot be scanned.`,
        { code: 'zip_encrypted_rejected', param: 'file' },
      );
    }
    const localNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.byteLength) {
      throw new ApiHttpError(400, `Truncated ZIP entry data for "${entry.relPath}".`, {
        code: 'invalid_zip',
      });
    }
    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let output: Buffer;
    if (entry.method === 0) {
      output = Buffer.from(compressedSlice);
    } else if (entry.method === 8) {
      const remainingBudget = Math.max(1, MAX_EXTRACTED_BYTES - actualTotalBytes);
      try {
        output = inflateRawSync(compressedSlice, { maxOutputLength: remainingBudget });
      } catch {
        throw new ApiHttpError(
          400,
          `Failed to decompress ZIP entry "${entry.relPath}" (corrupt stream or exceeds 25 MB limit).`,
          { code: 'zip_extract_failed' },
        );
      }
      // Guard against compression-ratio bombs even below the 25 MB cap.
      if (
        output.byteLength > 1024 * 1024 &&
        entry.compressedSize > 0 &&
        output.byteLength / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
      ) {
        throw new ApiHttpError(
          400,
          `ZIP archive rejected: suspicious compression ratio in "${entry.relPath}".`,
          { code: 'zip_bomb_detected', param: 'file' },
        );
      }
    } else {
      throw new ApiHttpError(
        400,
        `Unsupported ZIP compression method ${entry.method} in "${entry.relPath}".`,
        { code: 'zip_unsupported_method' },
      );
    }

    actualTotalBytes += output.byteLength;
    if (actualTotalBytes > MAX_EXTRACTED_BYTES) {
      throw new ApiHttpError(
        400,
        `ZIP archive extracted bytes exceed maximum limit (${MAX_EXTRACTED_BYTES / (1024 * 1024)} MB).`,
        { code: 'zip_too_large' },
      );
    }

    // Scan decompressed bytes, magic headers, extension consistency, and UTF-8 validity.
    validateZipEntryContent(entry.relPath, output);
    validatedEntries.push({ relPath: entry.relPath, output });
  }

  // Atomic commit: only write files after every single entry passed security checks.
  const files: string[] = [];
  for (const item of validatedEntries) {
    const destPath = `${extractedDir}/${item.relPath}`;
    await writeBytesToEnv(env, destPath, item.output);
    files.push(destPath);
  }

  return { extractedDir, files, totalBytes: actualTotalBytes };
}

/**
 * Strips bulky base64/binary output blobs from `.ipynb` JSON before previewing.
 */
export function sanitizeNotebookPreview(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as {
      cells?: Array<{
        cell_type?: string;
        source?: string[] | string;
        outputs?: Array<{
          output_type?: string;
          text?: string[] | string;
          data?: Record<string, unknown>;
          [key: string]: unknown;
        }>;
      }>;
      [key: string]: unknown;
    };
    if (!Array.isArray(parsed.cells)) {
      return rawJson;
    }

    const sanitizedCells = parsed.cells.map((cell) => {
      if (!Array.isArray(cell.outputs)) return cell;
      const outputs = cell.outputs.map((out) => {
        if (!out || typeof out !== 'object' || !out.data || typeof out.data !== 'object') {
          return out;
        }
        const cleanedData: Record<string, unknown> = {};
        for (const [mime, value] of Object.entries(out.data)) {
          const isBase64Media =
            mime.startsWith('image/') ||
            mime === 'application/pdf' ||
            mime === 'application/octet-stream';
          if (isBase64Media) {
            const rawLen = typeof value === 'string' ? value.length : JSON.stringify(value).length;
            cleanedData[mime] = `[base64 output stripped, ${rawLen} chars]`;
          } else {
            cleanedData[mime] = value;
          }
        }
        return { ...out, data: cleanedData };
      });
      return { ...cell, outputs };
    });

    return JSON.stringify({ ...parsed, cells: sanitizedCells }, null, 2);
  } catch {
    return rawJson;
  }
}

export function formatNumberedPreview(content: string): string {
  const lines = content.split(/\r?\n/);
  const width = String(lines.length).length;
  return lines
    .map((line, idx) => {
      const truncated =
        line.length <= MAX_TEXT_LINE_CHARS
          ? line
          : `${line.slice(0, MAX_TEXT_LINE_CHARS)}... [truncated, ${line.length - MAX_TEXT_LINE_CHARS} more chars]`;
      return `${String(idx + 1).padStart(width, ' ')}\t${truncated}`;
    })
    .join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function loadUploadsMeta(stateEnv: ExecutionEnvironment): Promise<UploadedFileRef[]> {
  try {
    const raw = await stateEnv.readFile(UPLOADS_META_PATH, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as UploadedFileRef[]) : [];
  } catch {
    return [];
  }
}

export async function saveUploadsMeta(
  stateEnv: ExecutionEnvironment,
  items: readonly UploadedFileRef[],
): Promise<void> {
  await stateEnv.writeFile(UPLOADS_META_PATH, JSON.stringify(items, null, 2));
}

function classifyTextBadge(ext: string): string {
  if (ext === '.csv' || ext === '.tsv') return 'CSV';
  if (ext === '.ipynb') return 'NB';
  if (ext === '.md' || ext === '.txt' || ext === '.log') return 'TEXT';
  return 'CODE';
}

export async function processAndStageUpload(params: {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Buffer;
  readonly env: ExecutionEnvironment;
  readonly stateEnv: ExecutionEnvironment;
}): Promise<UploadedFileRef> {
  const { data, env, stateEnv } = params;
  const originalName = params.filename.trim() || 'upload';
  const ext = getExtension(originalName);
  const declaredMime = (params.mimeType || 'application/octet-stream').split(';')[0]!.trim().toLowerCase();

  if (originalName.includes('\0')) {
    throw new ApiHttpError(400, 'Filename contains invalid null byte.', {
      code: 'invalid_filename',
      param: 'file',
    });
  }

  if (data.byteLength === 0) {
    throw new ApiHttpError(400, `Uploaded file "${originalName}" is empty.`, {
      code: 'empty_file',
      param: 'file',
    });
  }

  // Content-first classification: inspect actual magic bytes BEFORE trusting extension or MIME.
  const magic = detectMagicSignature(data);
  if (magic.kind === 'disallowed') {
    rejectDisallowedMagic(originalName, magic);
  }

  validateNotDisallowed(originalName, declaredMime);

  const sanitized = sanitizeFilename(originalName);
  const existingMeta = await loadUploadsMeta(stateEnv);
  const storedName = existingMeta.some((m) => m.filename === sanitized)
    ? `${Date.now().toString(36)}-${sanitized}`
    : sanitized;
  const workspacePath = `${UPLOADS_DIR}/${storedName}`;

  const imageExtMime = IMAGE_EXT_MIME[ext];
  const baseLower = getBasename(originalName).toLowerCase();

  let category: UploadedFileCategory;
  let finalMime = declaredMime;
  let pageCount: number | undefined;
  let isScanned: boolean | undefined;
  let extractedDir: string | undefined;
  let extractedFiles: string[] | undefined;
  let formatLabel: string;

  if (magic.kind === 'image') {
    if (ext && imageExtMime !== magic.mimeType) {
      throw new ApiHttpError(
        415,
        `File "${originalName}" contains ${magic.label} image bytes that do not match its extension ("${ext}").`,
        { code: 'file_type_mismatch', param: 'file' },
      );
    }
    if (data.byteLength > MAX_IMAGE_BYTES) {
      throw new ApiHttpError(
        413,
        `Image "${originalName}" (${formatBytes(data.byteLength)}) exceeds the 5 MB image limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    category = 'image';
    finalMime = magic.mimeType;
    formatLabel = 'IMG';
    await writeBytesToEnv(env, workspacePath, data);
  } else if (magic.kind === 'pdf') {
    if (ext && ext !== '.pdf') {
      throw new ApiHttpError(
        415,
        `File "${originalName}" contains PDF bytes disguised with extension ("${ext}").`,
        { code: 'file_type_mismatch', param: 'file' },
      );
    }
    if (data.byteLength > MAX_PDF_BYTES) {
      throw new ApiHttpError(
        413,
        `PDF "${originalName}" (${formatBytes(data.byteLength)}) exceeds the 20 MB PDF limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    if (!hasPdfMagicHeader(data)) {
      throw new ApiHttpError(
        400,
        `File "${originalName}" is not a valid PDF (missing %PDF- header).`,
        { code: 'invalid_pdf', param: 'file' },
      );
    }
    const info = inspectPdfBuffer(data);
    category = 'pdf';
    finalMime = 'application/pdf';
    pageCount = info.pageCount;
    isScanned = info.isScanned;
    formatLabel = info.isScanned ? 'SCANNED PDF' : 'PDF';
    await writeBytesToEnv(env, workspacePath, data);
  } else if (magic.kind === 'zip') {
    if (ext && ext !== '.zip') {
      throw new ApiHttpError(
        415,
        `File "${originalName}" contains ZIP archive bytes disguised with extension ("${ext}"). Only .zip archives are supported.`,
        { code: 'file_type_mismatch', param: 'file' },
      );
    }
    if (data.byteLength > MAX_EXTRACTED_BYTES) {
      throw new ApiHttpError(
        413,
        `ZIP archive "${originalName}" (${formatBytes(data.byteLength)}) exceeds the 25 MB limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    const slug = `${storedName.replace(/\.zip$/i, '')}-${randomUUID().slice(0, 6)}`;
    const extracted = await extractZipSafely(data, env, slug);
    category = 'zip';
    finalMime = 'application/zip';
    extractedDir = extracted.extractedDir;
    extractedFiles = [...extracted.files];
    formatLabel = 'ZIP';
    await writeBytesToEnv(env, workspacePath, data);
  } else {
    // Unknown magic bytes: reject spoofed image/PDF/ZIP extensions and verify UTF-8 text.
    if (imageExtMime || declaredMime.startsWith('image/')) {
      throw new ApiHttpError(
        415,
        `File "${originalName}" does not match valid PNG, JPEG, WEBP, or GIF magic bytes.`,
        { code: 'invalid_image_magic', param: 'file' },
      );
    }
    if (ext === '.pdf' || declaredMime === 'application/pdf') {
      throw new ApiHttpError(
        400,
        `File "${originalName}" is not a valid PDF (missing %PDF- header).`,
        { code: 'invalid_pdf', param: 'file' },
      );
    }
    if (
      ext === '.zip' ||
      declaredMime === 'application/zip' ||
      declaredMime === 'application/x-zip-compressed'
    ) {
      throw new ApiHttpError(400, `File "${originalName}" is not a valid ZIP archive (missing PK signature).`, {
        code: 'invalid_zip',
        param: 'file',
      });
    }
    const isAllowedText =
      TEXT_EXTENSIONS.has(ext) ||
      (ext === '' && SAFE_EXTENSIONLESS_TEXT_NAMES.has(baseLower)) ||
      (ext === '' && declaredMime.startsWith('text/'));
    if (!isAllowedText) {
      throw new ApiHttpError(
        415,
        `Unsupported file format "${originalName}" (${declaredMime}). ${SUPPORTED_SUMMARY}`,
        { code: 'unsupported_media_type', param: 'file' },
      );
    }
    if (data.byteLength > MAX_PDF_BYTES) {
      throw new ApiHttpError(
        413,
        `Text file "${originalName}" (${formatBytes(data.byteLength)}) exceeds the 20 MB limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    if (!isValidUtf8Text(data)) {
      throw new ApiHttpError(
        415,
        `File "${originalName}" contains binary or non-UTF-8 content and cannot be uploaded as text. ${SUPPORTED_SUMMARY}`,
        { code: 'binary_content_rejected', param: 'file' },
      );
    }
    category = 'text';
    finalMime = declaredMime === 'application/octet-stream' ? 'text/plain' : declaredMime;
    formatLabel = classifyTextBadge(ext);
    await env.writeFile(workspacePath, data.toString('utf8'));
  }

  const ref: UploadedFileRef = {
    id: `file_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    filename: storedName,
    originalName,
    path: workspacePath,
    mimeType: finalMime,
    category,
    formatLabel,
    sizeBytes: data.byteLength,
    uploadedAt: Date.now(),
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(isScanned !== undefined ? { isScanned } : {}),
    ...(extractedDir ? { extractedDir } : {}),
    ...(extractedFiles ? { extractedFiles } : {}),
  };

  await saveUploadsMeta(stateEnv, [...existingMeta.filter((m) => m.filename !== storedName), ref]);
  return ref;
}

export async function deleteUploadedFile(
  filename: string,
  env: ExecutionEnvironment,
  stateEnv: ExecutionEnvironment,
): Promise<boolean> {
  const safe = sanitizeZipEntryPath(filename);
  if (!safe || safe.includes('/')) {
    throw new ApiHttpError(400, `Invalid filename "${filename}".`, { param: 'filename' });
  }

  const meta = await loadUploadsMeta(stateEnv);
  const found = meta.find((m) => m.filename === safe);
  if (!found) {
    return false;
  }

  if (typeof env.deleteFile === 'function') {
    await env.deleteFile(found.path).catch(() => undefined);
    if (found.extractedDir) {
      await env.deleteFile(found.extractedDir).catch(() => undefined);
    }
  }

  await saveUploadsMeta(
    stateEnv,
    meta.filter((m) => m.filename !== safe),
  );
  return true;
}

/**
 * Builds canonical blueprint-aligned multimodal `ContentBlock[]` (with
 * `<system-reminder>` wrapping, structured `.ipynb` cells, `pdf_reference`
 * guidance, directory listings, and base64 image size validation) for a list
 * of uploaded files attached to a chat request.
 */
export async function buildAttachmentContext(params: {
  readonly attachments: readonly UploadedFileRef[];
  readonly env: ExecutionEnvironment;
  readonly stateEnv: ExecutionEnvironment;
  readonly activeModelTarget?: string;
  readonly visionEnabled?: boolean;
}): Promise<ContentBlock[]> {
  const { attachments, env, stateEnv, activeModelTarget } = params;
  const visionEnabled = params.visionEnabled !== false;
  const blocks: ContentBlock[] = [];

  if (attachments.length === 0) return blocks;

  const metaList = await loadUploadsMeta(stateEnv);

  for (const inputRef of attachments) {
    const ref =
      metaList.find((m) => m.filename === inputRef.filename || m.id === inputRef.id) ?? inputRef;
    if (!ref.path.startsWith(`${UPLOADS_DIR}/`) || ref.path.includes('..')) {
      continue;
    }

    const displayName = ref.originalName || ref.filename;

    if (ref.category === 'image') {
      if (!visionEnabled) {
        blocks.push(
          ...normalizeAttachmentToBlocks(
            {
              type: 'file_image',
              path: ref.path,
              displayName,
              mimeType: (ref.mimeType as ImageMediaType) || 'image/png',
              sizeBytes: ref.sizeBytes,
            },
            { visionEnabled: false },
          ),
        );
        continue;
      }
      try {
        const b64 = await env.readFile(ref.path, 'base64');
        blocks.push(
          ...normalizeAttachmentToBlocks(
            {
              type: 'file_image',
              path: ref.path,
              displayName,
              mimeType: (ref.mimeType as ImageMediaType) || 'image/png',
              sizeBytes: ref.sizeBytes,
              base64Data: b64,
            },
            { visionEnabled: true },
          ),
        );
      } catch {
        blocks.push({
          type: 'text',
          text: wrapInSystemReminder(`Attached image unavailable at "${ref.path}".`),
        });
      }
      continue;
    }

    if (ref.category === 'pdf') {
      try {
        const b64 = await env.readFile(ref.path, 'base64');
        const buf = Buffer.from(b64, 'base64');
        const pdfRes = await readPdfFromBuffer({
          buffer: buf,
          filePath: ref.path,
          filename: displayName,
          env,
          stateEnv,
          activeModelTarget,
          visionEnabled,
        });
        const total = (pdfRes.metadata.pageCount as number | undefined) ?? ref.pageCount ?? 1;
        const pathway = pdfRes.metadata.pathway;
        if (pathway === 'native_document' && pdfRes.documents && pdfRes.documents.length > 0) {
          blocks.push(
            ...normalizeAttachmentToBlocks(
              {
                type: 'file_pdf',
                path: ref.path,
                displayName,
                sizeBytes: ref.sizeBytes,
                pageCount: total,
                document: pdfRes.documents[0],
              },
              { visionEnabled, pdfEnabled: true },
            ),
          );
        } else {
          const startPage = (pdfRes.metadata.startPage as number | undefined) ?? 1;
          const endPage = (pdfRes.metadata.endPage as number | undefined) ?? Math.min(total, 5);
          blocks.push(
            ...normalizeAttachmentToBlocks(
              {
                type: 'pdf_pages',
                path: ref.path,
                displayName,
                sizeBytes: ref.sizeBytes,
                pageCount: total,
                startPage,
                endPage,
                isScanned: Boolean(pdfRes.metadata.isScanned ?? ref.isScanned),
                images: pdfRes.images,
                textFallback: pdfRes.content,
              },
              { visionEnabled, pdfEnabled: true },
            ),
          );
        }
      } catch {
        blocks.push({
          type: 'text',
          text: wrapInSystemReminder(`Attached PDF unavailable at "${ref.path}".`),
        });
      }
      continue;
    }

    if (ref.category === 'zip') {
      blocks.push(
        ...normalizeAttachmentToBlocks({
          type: 'directory',
          path: ref.extractedDir ?? EXTRACTED_DIR,
          archivePath: ref.path,
          displayName,
          sizeBytes: ref.sizeBytes,
          entries: ref.extractedFiles ?? [],
        }),
      );
      continue;
    }

    // Text / Code / Data / Notebook
    try {
      const raw = await env.readFile(ref.path, 'utf8');
      const isNotebook = getExtension(ref.filename) === '.ipynb';
      if (isNotebook) {
        const nb = formatNotebookCellsPreview(raw);
        const tooLarge = nb.text.length > MAX_TEXT_INLINE_CHARS;
        blocks.push(
          ...normalizeAttachmentToBlocks({
            type: 'file_notebook',
            path: ref.path,
            displayName,
            sizeBytes: ref.sizeBytes,
            cellCount: nb.cellCount,
            strippedOutputs: nb.strippedOutputs,
            ...(tooLarge
              ? { truncated: true, maxChars: MAX_TEXT_INLINE_CHARS }
              : { formattedCells: nb.text }),
          }),
        );
      } else if (raw.length === 0) {
        blocks.push(
          ...normalizeAttachmentToBlocks({
            type: 'file_text',
            path: ref.path,
            displayName,
            sizeBytes: ref.sizeBytes,
            isEmpty: true,
          }),
        );
      } else {
        const totalLines = raw.split(/\r?\n/).length;
        const tooLarge = raw.length > MAX_TEXT_INLINE_CHARS;
        blocks.push(
          ...normalizeAttachmentToBlocks({
            type: 'file_text',
            path: ref.path,
            displayName,
            sizeBytes: ref.sizeBytes,
            totalLines,
            ...(tooLarge
              ? { truncated: true, maxChars: MAX_TEXT_INLINE_CHARS }
              : { content: formatNumberedPreview(raw) }),
          }),
        );
      }
    } catch {
      blocks.push({
        type: 'text',
        text: wrapInSystemReminder(`Attached file unavailable at "${ref.path}".`),
      });
    }
  }

  return blocks;
}
