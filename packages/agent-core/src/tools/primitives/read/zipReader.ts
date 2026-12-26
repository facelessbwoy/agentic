/**
 * Pure-TypeScript ZIP archive central-directory inspector, safe single-entry
 * reader, and `read` tool handler for `.zip` archives.
 *
 * Aligns with `yasasbanukaofficial/claude-code` (`src/utils/dxt/zip.ts` +
 * `FileReadTool` binary safety) while allowing read-only inspection and
 * per-entry reading for both staged uploads and workspace `.zip` archives.
 */

import * as path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { detectMagicSignature, isValidUtf8Text } from '../../../api/service/fileMagic.js';
import {
  DEFAULT_MAX_DIR_ENTRIES,
  formatEmptyFileWarning,
  formatFileSize,
  formatNotebookCellsPreview,
  formatOffsetBeyondEofWarning,
  wrapInSystemReminder,
} from '../../../prompts/attachments.js';
import type { DocumentContentBlock, ImageContentBlock, ImageMediaType } from '../../../types/messages.js';
import type { ExecutionEnvironment, ToolContext } from '../../../types/tools.js';
import {
  formatImageProcessingSummary,
  processImageForModel,
} from '../../../utils/imageProcessor.js';
import { isVisionModelEnabled, readPdfFromBuffer } from './pdfReader.js';

export const MAX_ZIP_ARCHIVE_FILES = 1_000;
export const MAX_ZIP_EXTRACTED_BYTES = 25 * 1024 * 1024;
export const MAX_ZIP_ENTRY_READ_BYTES = 5 * 1024 * 1024;
export const MAX_ZIP_COMPRESSION_RATIO = 100;
const DEFAULT_READ_LIMIT = 2_000;
const MAX_LINE_LENGTH = 2_000;

const IMAGE_EXT_TO_MIME: Readonly<Record<string, ImageMediaType>> = {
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
  '.sh',
  '.toml',
  '.ini',
  '.env.example',
]);

const SAFE_EXTENSIONLESS_TEXT_NAMES = new Set([
  'readme',
  'license',
  'changelog',
  'contributing',
  'makefile',
  'dockerfile',
  'procfile',
  'gemfile',
  'rakefile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
]);

export interface ZipCentralEntry {
  readonly rawName: string;
  readonly relPath: string | null;
  readonly method: number;
  readonly flags: number;
  readonly isEncrypted: boolean;
  readonly isDirectory: boolean;
  readonly unixMode: number;
  readonly isSpecialFile: boolean;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export type ZipInspectionResult =
  | {
      readonly valid: true;
      readonly entries: readonly ZipCentralEntry[];
      readonly fileEntries: readonly ZipCentralEntry[];
      readonly totalDirectories: number;
      readonly totalCompressedBytes: number;
      readonly totalUncompressedBytes: number;
      readonly diskNumber: number;
      readonly cdStartDisk: number;
      readonly totalEntriesOnDisk: number;
      readonly totalEntriesDeclared: number;
      readonly cdOffset: number;
      readonly cdSize: number;
      readonly cdEndOffset: number;
      readonly isZip64OrMultiDisk: boolean;
      readonly warnings: readonly string[];
    }
  | {
      readonly valid: false;
      readonly code: string;
      readonly error: string;
    };

export interface ZipEntryReadSuccess {
  readonly ok: true;
  readonly data: Buffer;
}

export interface ZipEntryReadFailure {
  readonly ok: false;
  readonly code: string;
  readonly status: 400 | 413 | 415;
  readonly error: string;
}

export interface ZipReadResult {
  readonly content: string;
  readonly isError?: boolean;
  readonly images?: readonly ImageContentBlock[];
  readonly documents?: readonly DocumentContentBlock[];
  readonly metadata: Record<string, unknown>;
}

function getLowerExtension(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? filePath;
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot).toLowerCase();
}

function getBasename(filePath: string): string {
  return (filePath.split(/[\\/]/).pop() ?? filePath).trim();
}

function truncateLine(line: string): string {
  if (line.length <= MAX_LINE_LENGTH) {
    return line;
  }
  const omitted = line.length - MAX_LINE_LENGTH;
  return `${line.slice(0, MAX_LINE_LENGTH)}... [truncated, ${omitted} more chars]`;
}

/**
 * Normalizes and validates a relative ZIP archive entry path, rejecting absolute
 * paths, Windows drive letters, NUL bytes, and `..` path traversal segments.
 */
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

export function findEocdOffset(buf: Buffer): number {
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

/**
 * Inspects a ZIP buffer's End of Central Directory and Central Directory headers
 * without decompressing entries or mutating the workspace.
 */
export function inspectZipArchive(buf: Buffer): ZipInspectionResult {
  const magic = detectMagicSignature(buf);
  if (magic.kind === 'disallowed') {
    return {
      valid: false,
      code: magic.reason === 'executable' ? 'executable_content_rejected' : 'unsupported_media_type',
      error: `Not a valid ZIP archive: detected ${magic.reason} content (${magic.label}).`,
    };
  }
  if (magic.kind !== 'zip') {
    return {
      valid: false,
      code: 'invalid_zip',
      error: 'Invalid ZIP archive (missing PK local header signature).',
    };
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset === -1) {
    return {
      valid: false,
      code: 'invalid_zip',
      error: 'Malformed ZIP archive (missing central directory).',
    };
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const totalEntriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const isZip64OrMultiDisk =
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    totalEntriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdOffset === 0xffffffff ||
    cdSize === 0xffffffff;

  if (cdOffset + cdSize > buf.byteLength) {
    return {
      valid: false,
      code: 'invalid_zip',
      error: 'Malformed ZIP archive (truncated central directory).',
    };
  }

  const entries: ZipCentralEntry[] = [];
  const fileEntries: ZipCentralEntry[] = [];
  const warnings: string[] = [];
  let totalDirectories = 0;
  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.byteLength) {
      return {
        valid: false,
        code: 'invalid_zip',
        error: 'Malformed ZIP central directory entry.',
      };
    }
    const sig = buf.readUInt32LE(cursor);
    if (sig !== 0x02014b50) {
      return {
        valid: false,
        code: 'invalid_zip',
        error: 'Malformed ZIP central directory signature.',
      };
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
    if (cursor + 46 + nameLen > buf.byteLength) {
      return {
        valid: false,
        code: 'invalid_zip',
        error: 'Malformed ZIP central directory filename bounds.',
      };
    }
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const isEncrypted = (flags & 0x0001) !== 0;
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    const isSpecialFile = unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000;
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\') || unixMode === 0o040000;
    const relPath = sanitizeZipEntryPath(rawName);

    if (relPath === null) {
      warnings.push(`Unsafe path traversal entry ignored: "${rawName}"`);
    }
    if (isEncrypted) {
      warnings.push(`Encrypted entry "${rawName}" cannot be inspected`);
    }
    if (isSpecialFile) {
      warnings.push(`Symlink or special Unix file "${rawName}" is blocked`);
    }

    const entry: ZipCentralEntry = {
      rawName,
      relPath,
      method,
      flags,
      isEncrypted,
      isDirectory,
      unixMode,
      isSpecialFile,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    };
    entries.push(entry);

    if (isDirectory) {
      totalDirectories++;
    } else {
      fileEntries.push(entry);
      totalCompressedBytes += compressedSize;
      totalUncompressedBytes += uncompressedSize;
    }
  }

  return {
    valid: true,
    entries,
    fileEntries,
    totalDirectories,
    totalCompressedBytes,
    totalUncompressedBytes,
    diskNumber,
    cdStartDisk,
    totalEntriesOnDisk,
    totalEntriesDeclared: totalEntries,
    cdOffset,
    cdSize,
    cdEndOffset: cursor,
    isZip64OrMultiDisk,
    warnings,
  };
}

/**
 * Safely decompresses a single `ZipCentralEntry` from `buf` into memory with
 * strict header, encryption, bounds, compression-ratio, and size guards.
 */
export function readZipEntryBuffer(
  buf: Buffer,
  entry: ZipCentralEntry,
  maxOutputBytes = MAX_ZIP_ENTRY_READ_BYTES,
): ZipEntryReadSuccess | ZipEntryReadFailure {
  const entryName = entry.relPath ?? entry.rawName;
  if (!entry.relPath) {
    return {
      ok: false,
      code: 'zip_slip_rejected',
      status: 400,
      error: `ZIP archive rejected: unsafe path traversal entry "${entry.rawName}".`,
    };
  }
  if (entry.isEncrypted) {
    return {
      ok: false,
      code: 'zip_encrypted_rejected',
      status: 400,
      error: `ZIP archive rejected: encrypted entry "${entryName}" cannot be scanned.`,
    };
  }
  if (entry.isSpecialFile) {
    return {
      ok: false,
      code: 'zip_symlink_rejected',
      status: 400,
      error: `ZIP archive rejected: symlink or special file entry "${entryName}" is not allowed.`,
    };
  }
  if (entry.isDirectory) {
    return {
      ok: false,
      code: 'zip_entry_is_directory',
      status: 400,
      error: `Entry "${entryName}" is a directory, not a file.`,
    };
  }
  if (entry.uncompressedSize > maxOutputBytes) {
    return {
      ok: false,
      code: 'zip_too_large',
      status: 413,
      error: `ZIP entry "${entryName}" (${formatFileSize(entry.uncompressedSize)}) exceeds the ${formatFileSize(maxOutputBytes)} limit.`,
    };
  }
  if (entry.localHeaderOffset + 30 > buf.byteLength) {
    return {
      ok: false,
      code: 'invalid_zip',
      status: 400,
      error: `Malformed ZIP local header for "${entryName}".`,
    };
  }

  const localSig = buf.readUInt32LE(entry.localHeaderOffset);
  if (localSig !== 0x04034b50) {
    return {
      ok: false,
      code: 'invalid_zip',
      status: 400,
      error: `Invalid local file header signature for "${entryName}".`,
    };
  }

  const localFlags = buf.readUInt16LE(entry.localHeaderOffset + 6);
  if ((localFlags & 0x0001) !== 0) {
    return {
      ok: false,
      code: 'zip_encrypted_rejected',
      status: 400,
      error: `ZIP archive rejected: encrypted entry "${entryName}" cannot be scanned.`,
    };
  }

  const localNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
  const localExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.byteLength) {
    return {
      ok: false,
      code: 'invalid_zip',
      status: 400,
      error: `Truncated ZIP entry data for "${entryName}".`,
    };
  }

  const compressedSlice = buf.subarray(dataStart, dataEnd);
  let output: Buffer;

  if (entry.method === 0) {
    output = Buffer.from(compressedSlice);
  } else if (entry.method === 8) {
    try {
      output = inflateRawSync(compressedSlice, { maxOutputLength: Math.max(1, maxOutputBytes) });
    } catch {
      return {
        ok: false,
        code: 'zip_extract_failed',
        status: 400,
        error: `Failed to decompress ZIP entry "${entryName}" (corrupt stream or exceeds ${formatFileSize(maxOutputBytes)} limit).`,
      };
    }
    if (
      output.byteLength > 1024 * 1024 &&
      entry.compressedSize > 0 &&
      output.byteLength / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
    ) {
      return {
        ok: false,
        code: 'zip_bomb_detected',
        status: 400,
        error: `ZIP archive rejected: suspicious compression ratio in "${entryName}".`,
      };
    }
  } else {
    return {
      ok: false,
      code: 'zip_unsupported_method',
      status: 400,
      error: `Unsupported ZIP compression method ${entry.method} in "${entryName}".`,
    };
  }

  return { ok: true, data: output };
}

function normalizeWorkspaceRelPath(p: string): string {
  return path.posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '');
}

async function findExtractedDirForArchive(
  stateEnv: ExecutionEnvironment | undefined,
  archivePath: string,
): Promise<string | undefined> {
  if (!stateEnv) return undefined;
  try {
    const raw = await stateEnv.readFile('uploads-meta.json', 'utf8');
    const parsed = JSON.parse(raw) as Array<{
      path?: string;
      category?: string;
      extractedDir?: string;
    }>;
    if (!Array.isArray(parsed)) return undefined;
    const normalizedTarget = normalizeWorkspaceRelPath(archivePath);
    const match = parsed.find(
      (item) =>
        item &&
        item.category === 'zip' &&
        typeof item.path === 'string' &&
        normalizeWorkspaceRelPath(item.path) === normalizedTarget &&
        typeof item.extractedDir === 'string' &&
        item.extractedDir.length > 0,
    );
    return match?.extractedDir;
  } catch {
    return undefined;
  }
}

function formatArchiveEntryLine(entry: ZipCentralEntry): string {
  const displayPath = entry.relPath ?? entry.rawName;
  if (entry.isDirectory) {
    return `${displayPath.replace(/\/$/, '')}/ [dir]`;
  }
  const tags: string[] = [formatFileSize(entry.uncompressedSize)];
  if (entry.method === 8) tags.push('deflate');
  else if (entry.method === 0) tags.push('stored');
  if (entry.isEncrypted) tags.push('encrypted');
  if (!entry.relPath) tags.push('unsafe path');
  if (entry.isSpecialFile) tags.push('special file');
  return `${displayPath} (${tags.join(', ')})`;
}

/**
 * Reads either a ZIP archive manifest (`entry` omitted) or a specific entry inside
 * a ZIP archive (`entry` provided) without mutating disk.
 */
export async function readZipArchiveDocument(params: {
  readonly filePath: string;
  readonly entry?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly pages?: string;
  readonly context: ToolContext;
}): Promise<ZipReadResult> {
  const { filePath, entry, offset, limit, pages, context } = params;

  let b64: string;
  try {
    b64 = await context.env.readFile(filePath, 'base64');
  } catch (err) {
    return {
      content: `Cannot read ZIP archive "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      metadata: { path: filePath, kind: 'zip' },
    };
  }

  const zipBuf = Buffer.from(b64, 'base64');
  const inspection = inspectZipArchive(zipBuf);
  if (!inspection.valid) {
    return {
      content: `Cannot read ZIP archive "${filePath}": ${inspection.error}`,
      isError: true,
      metadata: { path: filePath, kind: 'zip', errorCode: inspection.code },
    };
  }

  const extractedDir = await findExtractedDirForArchive(context.stateEnv, filePath);

  if (!entry) {
    const sortedEntries = [...inspection.fileEntries].sort((a, b) =>
      (a.relPath ?? a.rawName).localeCompare(b.relPath ?? b.rawName),
    );
    const totalCount = sortedEntries.length;
    const startLine = offset ?? 1;
    const startIndex = startLine - 1;

    if (totalCount > 0 && startIndex >= totalCount) {
      return {
        content: wrapInSystemReminder(
          `Archive "${filePath}" has ${totalCount} file entries, which is shorter than the provided offset (${startLine}).`,
        ),
        isError: true,
        metadata: { path: filePath, kind: 'zip', totalFiles: totalCount },
      };
    }

    const maxVisible = Math.min(limit ?? DEFAULT_MAX_DIR_ENTRIES, DEFAULT_MAX_DIR_ENTRIES);
    const endIndex = Math.min(totalCount, startIndex + maxVisible);
    const visible = sortedEntries.slice(startIndex, endIndex);
    const remaining = totalCount - endIndex;

    const lines: string[] = [
      `ZIP archive: ${filePath} (${inspection.fileEntries.length} file${inspection.fileEntries.length === 1 ? '' : 's'}, ${inspection.totalDirectories} director${inspection.totalDirectories === 1 ? 'y' : 'ies'}, ${formatFileSize(zipBuf.byteLength)} archive -> ${formatFileSize(inspection.totalUncompressedBytes)} uncompressed)`,
    ];
    if (extractedDir) {
      lines.push(`Extracted directory: ${extractedDir}/`);
    }
    if (inspection.warnings.length > 0) {
      lines.push(`Warnings: ${inspection.warnings.join('; ')}`);
    }
    lines.push('');

    if (totalCount === 0) {
      lines.push('(archive contains no files)');
    } else {
      for (const item of visible) {
        lines.push(formatArchiveEntryLine(item));
      }
      if (remaining > 0) {
        lines.push(`… and ${remaining} more entries (use offset=${endIndex + 1} to paginate)`);
      }
    }

    const firstReadable = sortedEntries.find((item) => item.relPath && !item.isEncrypted && !item.isSpecialFile)?.relPath;
    lines.push('');
    if (extractedDir) {
      lines.push(
        `Hint: Files are already extracted under ${extractedDir}/. Use read, glob, or grep on extracted paths, or call read with \`entry\`${firstReadable ? ` (e.g. entry: "${firstReadable}")` : ''} to read directly from the archive.`,
      );
    } else if (firstReadable) {
      lines.push(
        `Hint: Call read({ path: "${filePath}", entry: "${firstReadable}" }) to inspect a file inside this archive without extracting it.`,
      );
    }

    return {
      content: lines.join('\n'),
      metadata: {
        path: filePath,
        kind: 'zip',
        extractedDir,
        totalFiles: inspection.fileEntries.length,
        totalDirectories: inspection.totalDirectories,
        totalUncompressedBytes: inspection.totalUncompressedBytes,
        totalCompressedBytes: inspection.totalCompressedBytes,
        truncated: remaining > 0,
      },
    };
  }

  // Reading a specific entry inside the ZIP archive
  const requestedNorm = sanitizeZipEntryPath(entry);
  if (!requestedNorm) {
    return {
      content: `Cannot read entry "${entry}" inside "${filePath}": invalid or unsafe archive path.`,
      isError: true,
      metadata: { path: filePath, entry, kind: 'zip_entry' },
    };
  }

  const normalizedSearch = requestedNorm.replace(/\/$/, '');
  const matchedEntry = inspection.fileEntries.find(
    (item) => item.relPath === normalizedSearch,
  );

  if (!matchedEntry) {
    const dirPrefix = `${normalizedSearch}/`;
    const subEntries = inspection.fileEntries.filter(
      (item) => item.relPath?.startsWith(dirPrefix),
    );
    if (subEntries.length > 0) {
      const visible = subEntries.slice(0, DEFAULT_MAX_DIR_ENTRIES);
      const list = [
        ...visible.map(formatArchiveEntryLine),
        ...(subEntries.length > DEFAULT_MAX_DIR_ENTRIES
          ? [`… and ${subEntries.length - DEFAULT_MAX_DIR_ENTRIES} more entries`]
          : []),
      ].join('\n');
      return {
        content: `Directory "${normalizedSearch}/" inside ZIP "${filePath}" (${subEntries.length} files):\n\n${list}`,
        metadata: {
          path: filePath,
          entry: normalizedSearch,
          kind: 'zip_directory',
          totalFiles: subEntries.length,
        },
      };
    }

    return {
      content: `Entry "${entry}" not found in ZIP archive "${filePath}". Call read({ path: "${filePath}" }) to list available entries.`,
      isError: true,
      metadata: { path: filePath, entry, kind: 'zip_entry' },
    };
  }

  const decoded = readZipEntryBuffer(zipBuf, matchedEntry, MAX_ZIP_ENTRY_READ_BYTES);
  if (!decoded.ok) {
    return {
      content: `Cannot read entry "${matchedEntry.relPath}" inside "${filePath}": ${decoded.error}`,
      isError: true,
      metadata: { path: filePath, entry: matchedEntry.relPath, kind: 'zip_entry', errorCode: decoded.code },
    };
  }

  const entryPath = matchedEntry.relPath!;
  const virtualPath = `${filePath}::${entryPath}`;
  const entryBuf = decoded.data;
  const entryExt = getLowerExtension(entryPath);
  const entryBase = getBasename(entryPath).toLowerCase();
  const magic = detectMagicSignature(entryBuf);

  if (magic.kind === 'disallowed') {
    return {
      content: `Cannot read entry "${entryPath}" inside "${filePath}": unsupported ${magic.reason} content detected (${magic.label}).`,
      isError: true,
      metadata: { path: filePath, entry: entryPath, kind: 'zip_entry' },
    };
  }

  if (magic.kind === 'zip' || entryExt === '.zip') {
    return {
      content: `Cannot read nested ZIP entry "${entryPath}" inside "${filePath}".`,
      isError: true,
      metadata: { path: filePath, entry: entryPath, kind: 'zip_entry' },
    };
  }

  if (magic.kind === 'pdf' || entryExt === '.pdf') {
    if (magic.kind !== 'pdf' || entryExt !== '.pdf') {
      return {
        content: `Cannot read entry "${entryPath}" inside "${filePath}": PDF magic bytes and ".pdf" extension do not match.`,
        isError: true,
        metadata: { path: filePath, entry: entryPath, kind: 'zip_entry' },
      };
    }
    const pdfRes = await readPdfFromBuffer({
      buffer: entryBuf,
      filePath: virtualPath,
      filename: entryPath,
      pages,
      env: context.env,
      stateEnv: context.stateEnv,
      activeModelTarget: context.activeModelTarget,
      visionEnabled: isVisionModelEnabled(context),
    });
    return {
      content: pdfRes.content,
      isError: pdfRes.isError,
      images: pdfRes.images,
      documents: pdfRes.documents,
      metadata: { ...pdfRes.metadata, archivePath: filePath, entry: entryPath },
    };
  }

  const imageExtMime = IMAGE_EXT_TO_MIME[entryExt];
  if (magic.kind === 'image' || imageExtMime) {
    if (magic.kind !== 'image' || !imageExtMime || imageExtMime !== magic.mimeType) {
      return {
        content: `Cannot read image entry "${entryPath}" inside "${filePath}": file bytes do not match valid ${imageExtMime ?? 'image'} magic bytes.`,
        isError: true,
        metadata: { path: filePath, entry: entryPath, kind: 'zip_entry' },
      };
    }
    if (!isVisionModelEnabled(context)) {
      return {
        content: `Image entry "${virtualPath}" (${magic.mimeType}, ${formatFileSize(entryBuf.byteLength)}). Active model does not support vision.`,
        metadata: {
          path: filePath,
          entry: entryPath,
          kind: 'image',
          mimeType: magic.mimeType,
          byteSize: entryBuf.byteLength,
        },
      };
    }
    const processed = await processImageForModel(entryBuf, { hintMimeType: magic.mimeType });
    if (!processed.ok) {
      return {
        content: `Cannot read image entry "${entryPath}" inside "${filePath}": ${processed.message}`,
        isError: true,
        metadata: { path: filePath, entry: entryPath, kind: 'zip_entry' },
      };
    }
    return {
      content: `Image entry loaded: "${virtualPath}" (${formatImageProcessingSummary(processed)}).`,
      images: [
        {
          type: 'image',
          mimeType: processed.mimeType,
          data: processed.base64,
          label: virtualPath,
          path: virtualPath,
        },
      ],
      metadata: {
        path: filePath,
        entry: entryPath,
        kind: 'image',
        mimeType: processed.mimeType,
        originalMimeType: processed.originalMimeType,
        byteSize: processed.processedBytes,
        originalBytes: processed.originalBytes,
        width: processed.width,
        height: processed.height,
        originalWidth: processed.originalWidth,
        originalHeight: processed.originalHeight,
        resized: processed.resized,
        compressed: processed.compressed,
      },
    };
  }

  const isAllowedText =
    TEXT_EXTENSIONS.has(entryExt) ||
    (entryExt === '' && SAFE_EXTENSIONLESS_TEXT_NAMES.has(entryBase)) ||
    isValidUtf8Text(entryBuf);

  if (!isAllowedText || !isValidUtf8Text(entryBuf)) {
    return {
      content: `Cannot read binary or non-UTF-8 entry "${entryPath}" inside "${filePath}".`,
      isError: true,
      metadata: { path: filePath, entry: entryPath, kind: 'zip_entry' },
    };
  }

  const rawText = entryBuf.toString('utf8');
  if (entryExt === '.ipynb') {
    const nb = formatNotebookCellsPreview(rawText);
    return {
      content: `[${virtualPath} — ${nb.cellCount} cell${nb.cellCount === 1 ? '' : 's'}${nb.strippedOutputs ? `, ${nb.strippedOutputs} binary output(s) stripped` : ''}]\n\n${nb.text}`,
      metadata: {
        path: filePath,
        entry: entryPath,
        kind: 'notebook',
        cellCount: nb.cellCount,
        strippedOutputs: nb.strippedOutputs,
      },
    };
  }

  if (rawText.length === 0) {
    return {
      content: formatEmptyFileWarning(virtualPath),
      metadata: { path: filePath, entry: entryPath, kind: 'zip_entry', totalLines: 0 },
    };
  }

  const lines = rawText.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = offset ?? 1;
  const startIndex = startLine - 1;

  if (startIndex >= totalLines) {
    return {
      content: formatOffsetBeyondEofWarning({ path: virtualPath, startLine, totalLines }),
      isError: true,
      metadata: { path: filePath, entry: entryPath, kind: 'zip_entry', totalLines },
    };
  }

  const readLimit = limit ?? DEFAULT_READ_LIMIT;
  const endIndex = Math.min(totalLines, startIndex + readLimit);
  const slice = lines.slice(startIndex, endIndex);
  const width = String(endIndex).length;
  const formatted = slice
    .map((line, idx) => `${String(startLine + idx).padStart(width, ' ')}\t${truncateLine(line)}`)
    .join('\n');

  const header = `[${virtualPath} — lines ${startLine}-${endIndex} of ${totalLines}]\n`;
  const footer =
    endIndex < totalLines && limit === undefined
      ? `\n\n[Showing first ${DEFAULT_READ_LIMIT} lines of ${totalLines}. Use offset/limit to read more.]`
      : '';

  return {
    content: `${header}${formatted}${footer}`,
    metadata: {
      path: filePath,
      entry: entryPath,
      kind: 'zip_entry',
      startLine,
      endLine: endIndex,
      totalLines,
    },
  };
}
