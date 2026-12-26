/**
 * Format-specific file upload validation, staging, pure-TS ZIP extraction
 * (with strict Zip-Slip & size guards), `.ipynb` sanitization, and multimodal
 * attachment context builder for `@harness/agent-core`.
 */

import { randomUUID } from 'node:crypto';
import {
  formatFileSize,
  formatMediaUnsupportedModelReminder,
  formatNotebookCellsPreview,
  normalizeAttachmentToBlocks,
  renderSafeFileContextBlock,
  sanitizeUntrustedDisplayName,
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
import { extractOfficeTextInWorker } from '../../utils/documentWorker.js';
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
export const DEFAULT_CHANNEL_MEDIA_MAX_MB = 50;
export const DEFAULT_INLINE_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

const IMAGE_EXT_MIME: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const IMAGE_MIME_EXT: Readonly<Record<ImageMediaType, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const OFFICE_OPENXML_EXTS = new Set(['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp']);
const LEGACY_OFFICE_EXTS = new Set(['.doc', '.xls', '.ppt']);
const CFBF_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
const CHANNEL_EXTRA_TEXT_EXTS = new Set(['.htm', '.vcf', '.ics', '.ini', '.toml', '.sh']);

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
  '.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.m4b', '.aac', '.flac', '.aiff', '.mid', '.midi', '.wma', '.amr', '.weba',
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

function isLegacyOfficeCfbfBuffer(buf: Uint8Array, ext: string): boolean {
  if (!LEGACY_OFFICE_EXTS.has(ext) || buf.byteLength < CFBF_HEADER.length) return false;
  for (let i = 0; i < CFBF_HEADER.length; i++) {
    if (buf[i] !== CFBF_HEADER[i]) return false;
  }
  return true;
}

function replaceStoredExtension(storedName: string, newExt: string): string {
  const dot = storedName.lastIndexOf('.');
  const stem = dot > 0 ? storedName.slice(0, dot) : storedName;
  return `${stem}${newExt}`;
}

function resolveCanonicalAudioMime(ext: string, declaredMime: string, label?: string): string {
  const cleanDeclared = declaredMime.split(';')[0]?.trim().toLowerCase() || '';
  if (cleanDeclared.startsWith('audio/')) {
    return cleanDeclared === 'audio/mp3' ? 'audio/mpeg' : cleanDeclared;
  }
  if (ext === '.ogg' || ext === '.oga' || ext === '.opus' || label?.includes('Ogg')) return 'audio/ogg';
  if (ext === '.mp3' || label?.includes('MP3')) return 'audio/mpeg';
  if (ext === '.m4a' || ext === '.m4b' || label?.includes('M4A')) return 'audio/mp4';
  if (ext === '.wav' || label?.includes('WAV')) return 'audio/wav';
  if (ext === '.flac' || label?.includes('FLAC')) return 'audio/flac';
  if (ext === '.aac') return 'audio/aac';
  if (ext === '.amr' || label?.includes('AMR')) return 'audio/amr';
  return 'audio/ogg';
}

function resolveCanonicalVideoMime(ext: string, declaredMime: string, label?: string): string {
  const cleanDeclared = declaredMime.split(';')[0]?.trim().toLowerCase() || '';
  if (cleanDeclared.startsWith('video/')) {
    return cleanDeclared;
  }
  if (ext === '.webm' || label?.includes('WebM')) return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.avi' || label?.includes('AVI')) return 'video/x-msvideo';
  if (ext === '.3gp') return 'video/3gpp';
  return 'video/mp4';
}

function isGeminiModelTarget(modelTarget?: string): boolean {
  return Boolean(modelTarget && modelTarget.toLowerCase().startsWith('gemini/'));
}

export function validateNotDisallowed(
  filename: string,
  mimeType: string,
  options?: { readonly allowChannelMedia?: boolean },
): void {
  const ext = getExtension(filename);
  const mime = mimeType.toLowerCase().trim();
  const allowChannelMedia = options?.allowChannelMedia === true;

  if (filename.includes('\0')) {
    throw new ApiHttpError(400, 'Filename contains invalid null byte.', {
      code: 'invalid_filename',
      param: 'file',
    });
  }
  if (!allowChannelMedia && (mime.startsWith('audio/') || DISALLOWED_AUDIO_EXTS.has(ext))) {
    throw new ApiHttpError(
      415,
      `Audio files ("${filename}") are not supported. ${SUPPORTED_SUMMARY}`,
      { code: 'unsupported_media_type', param: 'file' },
    );
  }
  if (!allowChannelMedia && (mime.startsWith('video/') || DISALLOWED_VIDEO_EXTS.has(ext))) {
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
  /** When true, accepts safe messaging media (audio, video, Office docs, mismatched image extensions) into `uploads/`. Default false keeps strict Web `/v1/files` rules. */
  readonly allowChannelMedia?: boolean;
  /** Optional override byte limit for channel media (defaults to 50 MB when `allowChannelMedia` is true). */
  readonly maxBytes?: number;
  /** Optional messaging metadata persisted in `uploads-meta.json`. */
  readonly attachmentMeta?: {
    readonly ptt?: boolean;
    readonly ptv?: boolean;
    readonly animated?: boolean;
  };
}): Promise<UploadedFileRef> {
  const { data, env, stateEnv } = params;
  const allowChannelMedia = params.allowChannelMedia === true;
  const originalName = params.filename.trim() || 'upload';
  const ext = getExtension(originalName);
  const declaredMime = (params.mimeType || 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
  const channelMaxBytes =
    typeof params.maxBytes === 'number' && Number.isFinite(params.maxBytes) && params.maxBytes > 0
      ? Math.floor(params.maxBytes)
      : DEFAULT_CHANNEL_MEDIA_MAX_MB * 1024 * 1024;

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
  const isLegacyOfficeCfbf = allowChannelMedia && isLegacyOfficeCfbfBuffer(data, ext);
  const isChannelAudioMagic = allowChannelMedia && magic.kind === 'disallowed' && magic.reason === 'audio';
  const isChannelVideoMagic = allowChannelMedia && magic.kind === 'disallowed' && magic.reason === 'video';

  if (magic.kind === 'disallowed' && !isLegacyOfficeCfbf && !isChannelAudioMagic && !isChannelVideoMagic) {
    rejectDisallowedMagic(originalName, magic);
  }

  validateNotDisallowed(originalName, declaredMime, { allowChannelMedia });

  const sanitized = sanitizeFilename(originalName);
  const existingMeta = await loadUploadsMeta(stateEnv);
  let storedName = existingMeta.some((m) => m.filename === sanitized)
    ? `${Date.now().toString(36)}-${sanitized}`
    : sanitized;
  let workspacePath = `${UPLOADS_DIR}/${storedName}`;

  const ensureUniquePath = (candidate: string): string => {
    const base = existingMeta.some((m) => m.filename === candidate)
      ? `${Date.now().toString(36)}-${candidate}`
      : candidate;
    return base;
  };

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

  if (isChannelAudioMagic) {
    if (data.byteLength > channelMaxBytes) {
      throw new ApiHttpError(
        413,
        `Audio "${originalName}" (${formatBytes(data.byteLength)}) exceeds the ${formatBytes(channelMaxBytes)} limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    category = 'audio';
    finalMime = resolveCanonicalAudioMime(ext, declaredMime, magic.kind === 'disallowed' ? magic.label : undefined);
    formatLabel = params.attachmentMeta?.ptt ? 'VOICE' : 'AUDIO';
    await writeBytesToEnv(env, workspacePath, data);
  } else if (isChannelVideoMagic) {
    if (data.byteLength > channelMaxBytes) {
      throw new ApiHttpError(
        413,
        `Video "${originalName}" (${formatBytes(data.byteLength)}) exceeds the ${formatBytes(channelMaxBytes)} limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    category = 'video';
    finalMime = resolveCanonicalVideoMime(ext, declaredMime, magic.kind === 'disallowed' ? magic.label : undefined);
    formatLabel = params.attachmentMeta?.ptv ? 'VNOTE' : 'VIDEO';
    await writeBytesToEnv(env, workspacePath, data);
  } else if (isLegacyOfficeCfbf) {
    if (data.byteLength > channelMaxBytes) {
      throw new ApiHttpError(
        413,
        `Document "${originalName}" (${formatBytes(data.byteLength)}) exceeds the ${formatBytes(channelMaxBytes)} limit.`,
        { code: 'file_too_large', param: 'file' },
      );
    }
    category = 'office';
    finalMime = declaredMime === 'application/octet-stream' ? 'application/msword' : declaredMime;
    formatLabel = 'DOC';
    await writeBytesToEnv(env, workspacePath, data);
  } else if (magic.kind === 'image') {
    if (ext && imageExtMime !== magic.mimeType) {
      if (!allowChannelMedia) {
        throw new ApiHttpError(
          415,
          `File "${originalName}" contains ${magic.label} image bytes that do not match its extension ("${ext}").`,
          { code: 'file_type_mismatch', param: 'file' },
        );
      }
      storedName = ensureUniquePath(replaceStoredExtension(sanitized, IMAGE_MIME_EXT[magic.mimeType]));
      workspacePath = `${UPLOADS_DIR}/${storedName}`;
    } else if (allowChannelMedia && !ext) {
      storedName = ensureUniquePath(`${sanitized}${IMAGE_MIME_EXT[magic.mimeType]}`);
      workspacePath = `${UPLOADS_DIR}/${storedName}`;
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
      if (!allowChannelMedia) {
        throw new ApiHttpError(
          415,
          `File "${originalName}" contains PDF bytes disguised with extension ("${ext}").`,
          { code: 'file_type_mismatch', param: 'file' },
        );
      }
      storedName = ensureUniquePath(replaceStoredExtension(sanitized, '.pdf'));
      workspacePath = `${UPLOADS_DIR}/${storedName}`;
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
    if (allowChannelMedia && OFFICE_OPENXML_EXTS.has(ext)) {
      if (data.byteLength > channelMaxBytes) {
        throw new ApiHttpError(
          413,
          `Document "${originalName}" (${formatBytes(data.byteLength)}) exceeds the ${formatBytes(channelMaxBytes)} limit.`,
          { code: 'file_too_large', param: 'file' },
        );
      }
      category = 'office';
      finalMime =
        declaredMime === 'application/octet-stream'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : declaredMime;
      formatLabel = ext.slice(1).toUpperCase();
      await writeBytesToEnv(env, workspacePath, data);
    } else {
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
    }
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
      (allowChannelMedia && CHANNEL_EXTRA_TEXT_EXTS.has(ext)) ||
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
    ...(params.attachmentMeta?.ptt ? { ptt: true } : {}),
    ...(params.attachmentMeta?.ptv ? { ptv: true } : {}),
    ...(params.attachmentMeta?.animated ? { animated: true } : {}),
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
          const isOcrOnly = pdfRes.metadata.pathway === 'ocr_text';
          const isLargeScannedOcr = Boolean(pdfRes.metadata.largeScannedOcr);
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
                images: isOcrOnly ? undefined : pdfRes.images,
                textFallback: pdfRes.content,
                suppressReferenceNotice: isLargeScannedOcr,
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

    if (ref.category === 'audio' || ref.category === 'video') {
      const safeDisplayName = sanitizeUntrustedDisplayName(displayName, ref.category);
      const isAudio = ref.category === 'audio';
      const labelNoun = isAudio ? (ref.ptt ? 'voice note' : 'audio') : (ref.ptv ? 'video note' : 'video');
      if (isGeminiModelTarget(activeModelTarget) && ref.sizeBytes <= DEFAULT_INLINE_MEDIA_MAX_BYTES) {
        try {
          const b64 = await env.readFile(ref.path, 'base64');
          blocks.push(
            {
              type: 'text',
              text: wrapInSystemReminder(
                `Inbound ${labelNoun} "${safeDisplayName}" (${ref.mimeType}, ${formatFileSize(ref.sizeBytes)}) is saved at ${ref.path} and attached inline below.`,
              ),
            },
            {
              type: 'media',
              mediaKind: isAudio ? 'audio' : 'video',
              mimeType: ref.mimeType,
              data: b64,
              filename: safeDisplayName,
              label: safeDisplayName,
              ...(isAudio && ref.ptt ? { ptt: true } : {}),
              ...(!isAudio && ref.ptv ? { ptt: true } : {}),
            },
          );
        } catch {
          blocks.push({
            type: 'text',
            text: wrapInSystemReminder(`Attached ${labelNoun} unavailable at "${ref.path}".`),
          });
        }
      } else {
        blocks.push({
          type: 'text',
          text: formatMediaUnsupportedModelReminder({
            mediaKind: isAudio ? 'audio' : 'video',
            label: `${safeDisplayName} (${formatFileSize(ref.sizeBytes)})`,
            mimeType: ref.mimeType,
            path: ref.path,
            ptt: isAudio ? ref.ptt : ref.ptv,
          }),
        });
      }
      continue;
    }

    if (ref.category === 'office') {
      const safeDisplayName = sanitizeUntrustedDisplayName(displayName, 'document');
      const ext = getExtension(ref.filename || ref.originalName);
      let bodyText = `Office document saved at ${ref.path} (${formatFileSize(ref.sizeBytes)}). It was staged safely in the workspace; inspect its contents with shell/python or read tools if needed.`;
      if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx' || ext === '.odt' || ext === '.ods' || ext === '.odp') {
        try {
          const b64 = await env.readFile(ref.path, 'base64');
          const extracted = await extractOfficeTextInWorker(Buffer.from(b64, 'base64'), ext, {
            timeoutMs: 15_000,
          });
          if (extracted.ok && extracted.text.trim().length > 0) {
            const preview =
              extracted.text.length > MAX_TEXT_INLINE_CHARS
                ? `${extracted.text.slice(0, MAX_TEXT_INLINE_CHARS)}\n... [truncated, ${extracted.text.length - MAX_TEXT_INLINE_CHARS} more chars]`
                : extracted.text;
            bodyText =
              `Office document (${extracted.format}) saved at ${ref.path} (${formatFileSize(ref.sizeBytes)})${extracted.truncated ? ' [truncated]' : ''}:\n\n` +
              preview;
          } else if (!extracted.ok) {
            bodyText = `Office document saved at ${ref.path} (${formatFileSize(ref.sizeBytes)}). Automatic text extraction was unavailable (${extracted.reason}).`;
          }
        } catch {
          // Fall back cleanly to saved-path summary.
        }
      }
      blocks.push({
        type: 'text',
        text: wrapInSystemReminder(
          renderSafeFileContextBlock({
            filename: safeDisplayName,
            mimeType: ref.mimeType,
            content: bodyText,
          }),
        ),
      });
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
