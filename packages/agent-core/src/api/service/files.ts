/**
 * Format-specific file upload validation, staging, pure-TS ZIP extraction
 * (with strict Zip-Slip & size guards), `.ipynb` sanitization, and multimodal
 * attachment context builder for `@harness/agent-core`.
 */

import { randomUUID } from 'node:crypto';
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
import {
  inspectZipArchive,
  readZipEntryBuffer,
  sanitizeZipEntryPath,
  type ZipCentralEntry,
} from '../../tools/primitives/read/zipReader.js';
import type { ContentBlock, ImageMediaType } from '../../types/messages.js';
import type { ExecutionEnvironment } from '../../types/tools.js';
import {
  MAX_INPUT_IMAGE_BYTES,
  processImageForModel,
} from '../../utils/imageProcessor.js';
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
export const MAX_ARCHIVE_FILES = 1_000;
export const MAX_ARCHIVE_CD_ENTRIES = 5_000;
export const MAX_EXTRACTED_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_REQUEST_BYTES = 28 * 1024 * 1024;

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

export { sanitizeZipEntryPath };

export interface ZipExtractionResult {
  readonly extractedDir: string;
  readonly files: readonly string[];
  readonly totalBytes: number;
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
  const inspection = inspectZipArchive(buf);
  if (!inspection.valid) {
    throw new ApiHttpError(400, inspection.error, {
      code: inspection.code,
      param: 'file',
    });
  }

  // Upload-only stricter ZIP verification:
  // 1. Reject multi-disk or ZIP64 archives that could hide >1,000 files past standard 16-bit EOCD counts.
  if (inspection.isZip64OrMultiDisk) {
    throw new ApiHttpError(
      400,
      'ZIP archive rejected: ZIP64 and multi-disk archives are not supported for uploads.',
      { code: 'zip_unsupported_format', param: 'file' },
    );
  }
  // 2. Require EOCD central directory counts and bounds to match strictly.
  if (
    inspection.totalEntriesOnDisk !== inspection.totalEntriesDeclared ||
    inspection.cdEndOffset !== inspection.cdOffset + inspection.cdSize
  ) {
    throw new ApiHttpError(
      400,
      'ZIP archive rejected: malformed or inconsistent central directory header.',
      { code: 'invalid_zip', param: 'file' },
    );
  }
  // 3. Guard against directory-entry flooding attacks in the central directory.
  if (inspection.entries.length > MAX_ARCHIVE_CD_ENTRIES) {
    throw new ApiHttpError(
      400,
      `ZIP archive rejected: total central directory entries (${inspection.entries.length}) exceed the maximum upload limit (${MAX_ARCHIVE_CD_ENTRIES}).`,
      { code: 'zip_too_many_entries', param: 'file' },
    );
  }
  // 4. Strictly enforce maximum 1,000 files per uploaded ZIP archive before any decompression.
  if (inspection.fileEntries.length > MAX_ARCHIVE_FILES) {
    throw new ApiHttpError(
      400,
      `ZIP archive rejected: archive contains ${inspection.fileEntries.length} files, exceeding the maximum allowed file count of ${MAX_ARCHIVE_FILES} files for uploaded archives.`,
      { code: 'zip_too_many_files', param: 'file' },
    );
  }

  const safeSlug = sanitizeFilename(slug).replace(/\.zip$/i, '') || 'archive';
  const extractedDir = `${EXTRACTED_DIR}/${safeSlug}`;

  const seenPaths = new Set<string>();
  const planned: Array<ZipCentralEntry & { readonly relPath: string }> = [];
  for (const entry of inspection.entries) {
    if (entry.isEncrypted) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: encrypted entry "${entry.rawName}" cannot be scanned.`,
        { code: 'zip_encrypted_rejected', param: 'file' },
      );
    }
    if (entry.isSpecialFile) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: symlink or special file entry "${entry.rawName}" is not allowed.`,
        { code: 'zip_symlink_rejected', param: 'file' },
      );
    }
    if (!entry.relPath) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: unsafe path traversal entry "${entry.rawName}".`,
        { code: 'zip_slip_rejected', param: 'file' },
      );
    }
    if (entry.isDirectory) continue;

    if (seenPaths.has(entry.relPath)) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: duplicate entry path "${entry.relPath}" is not allowed.`,
        { code: 'zip_duplicate_entry', param: 'file' },
      );
    }
    seenPaths.add(entry.relPath);

    if (planned.length >= MAX_ARCHIVE_FILES) {
      throw new ApiHttpError(
        400,
        `ZIP archive rejected: exceeds maximum allowed file count (${MAX_ARCHIVE_FILES}).`,
        { code: 'zip_too_many_files', param: 'file' },
      );
    }
    if (entry.uncompressedSize > MAX_EXTRACTED_BYTES) {
      throw new ApiHttpError(
        400,
        `ZIP archive exceeds maximum extracted size (${MAX_EXTRACTED_BYTES / (1024 * 1024)} MB).`,
        { code: 'zip_too_large', param: 'file' },
      );
    }

    planned.push({ ...entry, relPath: entry.relPath });
  }

  let actualTotalBytes = 0;
  const validatedEntries: Array<{ readonly relPath: string; readonly output: Buffer }> = [];

  for (const entry of planned) {
    const remainingBudget = Math.max(1, MAX_EXTRACTED_BYTES - actualTotalBytes);
    const decoded = readZipEntryBuffer(buf, entry, remainingBudget);
    if (!decoded.ok) {
      throw new ApiHttpError(decoded.status, decoded.error, {
        code: decoded.code,
        param: 'file',
      });
    }

    const output = decoded.data;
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
  let storedBytes = data.byteLength;

  if (magic.kind === 'image') {
    if (ext && imageExtMime !== magic.mimeType) {
      throw new ApiHttpError(
        415,
        `File "${originalName}" contains ${magic.label} image bytes that do not match its extension ("${ext}").`,
        { code: 'file_type_mismatch', param: 'file' },
      );
    }
    if (data.byteLength > MAX_INPUT_IMAGE_BYTES) {
      throw new ApiHttpError(
        413,
        `Image "${originalName}" (${formatBytes(data.byteLength)}) exceeds the ${formatBytes(MAX_INPUT_IMAGE_BYTES)} image limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    const processed = await processImageForModel(data, { hintMimeType: magic.mimeType });
    if (!processed.ok) {
      throw new ApiHttpError(
        processed.code === 'exceeds_api_limit' || processed.code === 'input_too_large' ? 413 : 415,
        `Image "${originalName}" could not be processed: ${processed.message}`,
        { code: processed.code, param: 'file' },
      );
    }
    category = 'image';
    finalMime = processed.mimeType;
    formatLabel = 'IMG';
    storedBytes = processed.processedBytes;
    await writeBytesToEnv(env, workspacePath, processed.data);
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
    sizeBytes: storedBytes,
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
        const rawB64 = await env.readFile(ref.path, 'base64');
        const rawBuf = Buffer.from(rawB64, 'base64');
        const processed = await processImageForModel(rawBuf, {
          hintMimeType: (ref.mimeType as ImageMediaType) || 'image/png',
        });
        if (!processed.ok) {
          blocks.push({
            type: 'text',
            text: wrapInSystemReminder(
              `Image file attached: ${displayName} (path: ${ref.path}). ${processed.message}`,
            ),
          });
          continue;
        }
        blocks.push(
          ...normalizeAttachmentToBlocks(
            {
              type: 'file_image',
              path: ref.path,
              displayName,
              mimeType: processed.mimeType,
              sizeBytes: processed.processedBytes,
              base64Data: processed.base64,
              width: processed.width,
              height: processed.height,
              originalWidth: processed.originalWidth,
              originalHeight: processed.originalHeight,
              originalBytes: processed.originalBytes,
              resized: processed.resized,
              compressed: processed.compressed,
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
      const targetDir = ref.extractedDir ?? EXTRACTED_DIR;
      let entries: string[] = [];
      let totalUncompressedBytes: number | undefined;
      let extracted = Boolean(ref.extractedDir);

      if (ref.extractedDir) {
        try {
          const listed = await env.listFiles(ref.extractedDir, true);
          const fileEntries = listed.filter((item) => !item.isDirectory);
          if (fileEntries.length > 0) {
            entries = fileEntries.map((item) => item.path);
            let sum = 0;
            let hasAnySize = false;
            for (const item of fileEntries) {
              if (typeof item.sizeBytes === 'number') {
                sum += item.sizeBytes;
                hasAnySize = true;
              }
            }
            if (hasAnySize) totalUncompressedBytes = sum;
          }
        } catch {
          // Directory may not exist on disk yet; fall through to metadata or central-directory inspection.
        }
      }

      if (entries.length === 0 && Array.isArray(ref.extractedFiles) && ref.extractedFiles.length > 0) {
        entries = [...ref.extractedFiles];
      }

      if (entries.length === 0) {
        try {
          const zipB64 = await env.readFile(ref.path, 'base64');
          const inspection = inspectZipArchive(Buffer.from(zipB64, 'base64'));
          if (inspection.valid) {
            entries = inspection.fileEntries
              .map((entry) => entry.relPath)
              .filter((p): p is string => Boolean(p))
              .sort((a, b) => a.localeCompare(b));
            totalUncompressedBytes = inspection.totalUncompressedBytes;
            extracted = false;
          }
        } catch {
          // If neither extractedDir nor staged archive is readable, keep empty directory listing.
        }
      }

      blocks.push(
        ...normalizeAttachmentToBlocks({
          type: 'directory',
          path: targetDir,
          archivePath: ref.path,
          displayName,
          sizeBytes: ref.sizeBytes,
          totalUncompressedBytes,
          extracted,
          entries,
          hint: extracted
            ? `Use read, glob, or grep against these paths under ${targetDir}/, or call read({ path: "${ref.path}", entry: "<relative-entry>" }) to inspect an entry directly.`
            : `Call read({ path: "${ref.path}" }) for archive details or read({ path: "${ref.path}", entry: "<entry>" }) to read individual files inside this archive.`,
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
