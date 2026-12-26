/**
 * Explicit, security-hardened `send_file(path, caption?)` tool replacing
 * automatic workspace diffing and attachment delivery.
 */

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { InMemoryExecutionEnvironment } from '../tools/environments/memory.js';
import type { AgentTool, ExecutionEnvironment } from '../types/tools.js';
import type { OutboundAttachment } from './types.js';

export const MAX_OUTBOUND_FILES_PER_TURN = 5;
export const MAX_OUTBOUND_FILE_BYTES = 15 * 1024 * 1024; // 15 MiB

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.3gp': 'video/3gpp',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const AUDIO_EXTS = new Set(['.mp3', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.wav']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.3gp']);
const VOICE_NOTE_EXTS = new Set(['.ogg', '.oga', '.opus']);

/** Directory segments denied at ANY depth inside the workspace. */
const DENIED_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.agent',
  '.agent-state',
  'whatsapp-auth',
  'telegram-auth',
  'discord-auth',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
]);

/** Exact basenames (lowercased) always refused. */
const DENIED_BASENAMES = new Set([
  'pairing.json',
  'connectors.json',
  'whatsapp-meta.json',
  'uploads-meta.json',
  'creds.json',
  'creds.json.bak',
  'credentials.json',
  'auth.json',
  'secrets.json',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.htpasswd',
]);

/** Sensitive filename patterns (lowercased basename). */
const DENIED_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env($|\.)/i,
  /\.(pem|key|p12|pfx|jks|keystore|ppk|secret|token|tokens|credentials)$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.|$)/i,
  /^creds(\.|$)/i,
  /^credentials(\.|$)/i,
  /^service[-_]account.*\.json$/i,
  /^firebase[-_]adminsdk.*\.json$/i,
  /^message-secret-.*\.json(\.bak)?$/i,
  /^sender-key-.*\.json(\.bak)?$/i,
  /^session-[0-9_.]+\.json(\.bak)?$/i,
  /^device-list-.*\.json(\.bak)?$/i,
  /(^|[-_.])(creds|credentials|secret|secrets|api[-_]?key|private[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token)([-_.]|$)/i,
  /whatsapp[-_]view[-_]once/i,
  /(^|[-_.])view[-_]?once([-_.]|$)/i,
];

function getExtension(filePath: string): string {
  const idx = filePath.lastIndexOf('.');
  return idx >= 0 ? filePath.slice(idx).toLowerCase() : '';
}

function isContained(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isContainedPosix(rootPath: string, candidatePath: string): boolean {
  const rel = path.posix.relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.posix.isAbsolute(rel));
}

function checkSegmentsAndBasename(normalizedRelPath: string): string | undefined {
  const clean = normalizedRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = clean.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0) {
    return 'Path must point to a file, not the workspace root.';
  }
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (seg === '..') {
      return 'Path traversal outside the workspace is refused.';
    }
    if (DENIED_DIR_SEGMENTS.has(lower)) {
      return `Sending files from "${seg}" is refused for security.`;
    }
  }
  const base = segments[segments.length - 1]!;
  const lowerBase = base.toLowerCase();
  if (/whatsapp[-_]view[-_]once/i.test(base) || /(^|[-_.])view[-_]?once([-_.]|$)/i.test(base)) {
    return `Sending view-once file "${base}" is refused for privacy.`;
  }
  if (DENIED_BASENAMES.has(lowerBase)) {
    return `Sending credential or state file "${base}" is refused for security.`;
  }
  for (const pattern of DENIED_BASENAME_PATTERNS) {
    if (pattern.test(base)) {
      return `Sending sensitive file "${base}" is refused for security.`;
    }
  }
  return undefined;
}

export interface SendFileValidationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly relPath?: string;
  readonly filename?: string;
}

export interface ValidateSendFileOptions {
  readonly env: ExecutionEnvironment;
  readonly stateEnv?: ExecutionEnvironment;
}

/**
 * Validates that a candidate path is a safe regular file inside the workspace,
 * resolving symlinks via `fs.realpath` when running on a real filesystem.
 */
export async function validateSendFilePath(
  rawPath: string,
  options: ValidateSendFileOptions,
): Promise<SendFileValidationResult> {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { ok: false, reason: 'File path is required.' };
  }
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath)) {
    return { ok: false, reason: 'File path contains invalid control characters.' };
  }

  const trimmed = rawPath.trim();
  const { env, stateEnv } = options;

  // Check if env is backed by the real OS filesystem (never collide virtual InMemory cwd like '/workspace' with host dirs).
  let workspaceRootReal: string | undefined;
  if (!(env instanceof InMemoryExecutionEnvironment)) {
    try {
      workspaceRootReal = await realpath(env.cwd);
    } catch {
      workspaceRootReal = undefined;
    }
  }

  if (workspaceRootReal) {
    const candidateAbs = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(workspaceRootReal, trimmed);

    // Check raw requested path containment first.
    if (!isContained(workspaceRootReal, candidateAbs)) {
      return { ok: false, reason: 'Refused: path resolves outside the workspace.' };
    }
    const rawRel = path.relative(workspaceRootReal, candidateAbs).split(path.sep).join('/');
    const rawDeny = checkSegmentsAndBasename(rawRel);
    if (rawDeny) {
      return { ok: false, reason: `Refused: ${rawDeny}` };
    }

    // Verify target exists and resolve symlinks completely.
    let targetStat;
    try {
      targetStat = await lstat(candidateAbs);
    } catch {
      return { ok: false, reason: `File not found: ${trimmed}` };
    }

    let targetReal: string;
    try {
      targetReal = await realpath(candidateAbs);
    } catch {
      return { ok: false, reason: `Refused: could not resolve real path for "${trimmed}".` };
    }

    if (!isContained(workspaceRootReal, targetReal)) {
      return {
        ok: false,
        reason: targetStat.isSymbolicLink()
          ? 'Refused: symlink escapes the workspace directory.'
          : 'Refused: real path is outside the workspace directory.',
      };
    }

    // Check real path against stateEnv.cwd (both realpath if on disk and resolved path).
    if (stateEnv?.cwd) {
      let stateRootReal: string;
      try {
        stateRootReal = await realpath(stateEnv.cwd);
      } catch {
        stateRootReal = path.resolve(stateEnv.cwd);
      }
      if (isContained(stateRootReal, targetReal)) {
        return { ok: false, reason: 'Refused: files inside the agent state directory cannot be sent.' };
      }
    }

    // Re-check resolved real relative path against denylist (catches symlinks pointing to .env, .git, etc.).
    const realRel = path.relative(workspaceRootReal, targetReal).split(path.sep).join('/');
    const realDeny = checkSegmentsAndBasename(realRel);
    if (realDeny) {
      return { ok: false, reason: `Refused: ${realDeny}` };
    }

    // Ensure it is a regular file (not directory, FIFO, socket, device).
    let realStat;
    try {
      realStat = await lstat(targetReal);
    } catch {
      return { ok: false, reason: `Refused: could not inspect real path for "${trimmed}".` };
    }
    if (realStat.isDirectory()) {
      return { ok: false, reason: 'Refused: path is a directory, not a file.' };
    }
    if (!realStat.isFile()) {
      return { ok: false, reason: 'Refused: path is not a regular file.' };
    }
    if (realStat.size === 0) {
      return { ok: false, reason: 'Refused: file is empty (0 bytes).' };
    }
    if (realStat.size > MAX_OUTBOUND_FILE_BYTES) {
      return {
        ok: false,
        reason: `Refused: file exceeds the ${Math.round(MAX_OUTBOUND_FILE_BYTES / (1024 * 1024))} MB limit.`,
      };
    }

    return {
      ok: true,
      relPath: realRel,
      filename: path.posix.basename(realRel),
    };
  }

  // Fallback for virtual/in-memory environments (no OS directory on disk).
  const posixCwd = path.posix.resolve('/', env.cwd.replace(/\\/g, '/'));
  const normalizedInput = trimmed.replace(/\\/g, '/');
  const candidatePosix = path.posix.isAbsolute(normalizedInput)
    ? path.posix.normalize(normalizedInput)
    : path.posix.resolve(posixCwd, normalizedInput);

  if (!isContainedPosix(posixCwd, candidatePosix)) {
    return { ok: false, reason: 'Refused: path resolves outside the workspace.' };
  }

  const relPosix = path.posix.relative(posixCwd, candidatePosix);
  const deny = checkSegmentsAndBasename(relPosix);
  if (deny) {
    return { ok: false, reason: `Refused: ${deny}` };
  }

  if (stateEnv?.cwd) {
    const statePosix = path.posix.resolve('/', stateEnv.cwd.replace(/\\/g, '/'));
    if (isContainedPosix(statePosix, candidatePosix)) {
      return { ok: false, reason: 'Refused: files inside the agent state directory cannot be sent.' };
    }
  }

  if (typeof env.statFile === 'function') {
    const stat = await env.statFile(relPosix).catch(() => undefined);
    if (!stat || !stat.exists) {
      return { ok: false, reason: `File not found: ${trimmed}` };
    }
    if (stat.isDirectory) {
      return { ok: false, reason: 'Refused: path is a directory, not a file.' };
    }
    if (stat.size > MAX_OUTBOUND_FILE_BYTES) {
      return {
        ok: false,
        reason: `Refused: file exceeds the ${Math.round(MAX_OUTBOUND_FILE_BYTES / (1024 * 1024))} MB limit.`,
      };
    }
  }

  return {
    ok: true,
    relPath: relPosix,
    filename: path.posix.basename(relPosix),
  };
}

export interface CreateSendFileToolOptions {
  readonly env: ExecutionEnvironment;
  readonly stateEnv?: ExecutionEnvironment;
  readonly attachments: OutboundAttachment[];
  readonly maxFiles?: number;
  readonly maxBytes?: number;
}

export function createSendFileTool(
  options: CreateSendFileToolOptions,
): AgentTool<{ path: string; caption?: string }> {
  const maxFiles = options.maxFiles ?? MAX_OUTBOUND_FILES_PER_TURN;
  const maxBytes = options.maxBytes ?? MAX_OUTBOUND_FILE_BYTES;

  return {
    name: 'send_file',
    isReadOnly: false,
    description:
      'Explicitly attach and send a workspace file to the user in this chat reply. Files are NOT sent automatically — call this tool only for deliverables the user should receive. Enforces workspace confinement, blocks symlinks/secrets/.env/.git/node_modules/state files, max 15 MB per file, and max 5 files per turn.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Workspace-relative path to the file to send (for example, "reports/summary.csv").',
        },
        caption: {
          type: 'string',
          description: 'Optional short caption to accompany the sent file.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(input) {
      if (options.attachments.length >= maxFiles) {
        return {
          content: `Refused: maximum of ${maxFiles} files per turn has already been reached.`,
          isError: true,
        };
      }

      const validation = await validateSendFilePath(String(input.path ?? ''), {
        env: options.env,
        stateEnv: options.stateEnv,
      });
      if (!validation.ok || !validation.relPath || !validation.filename) {
        return {
          content: validation.reason ?? 'Refused: invalid file path.',
          isError: true,
        };
      }

      let data: Buffer;
      try {
        const b64 = await options.env.readFile(validation.relPath, 'base64');
        data = Buffer.from(b64, 'base64');
      } catch (err) {
        return {
          content: `Failed to read "${validation.relPath}": ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }

      if (data.byteLength === 0) {
        return {
          content: `Refused: "${validation.relPath}" is empty (0 bytes).`,
          isError: true,
        };
      }
      if (data.byteLength > maxBytes) {
        return {
          content: `Refused: "${validation.relPath}" (${data.byteLength} bytes) exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
          isError: true,
        };
      }

      const ext = getExtension(validation.relPath);
      const caption =
        typeof input.caption === 'string' && input.caption.trim().length > 0
          ? input.caption.trim()
          : undefined;

      options.attachments.push({
        filename: validation.filename,
        path: validation.relPath,
        mimeType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
        data,
        isImage: IMAGE_EXTS.has(ext),
        ...(AUDIO_EXTS.has(ext) ? { isAudio: true, ...(VOICE_NOTE_EXTS.has(ext) ? { ptt: true } : {}) } : {}),
        ...(VIDEO_EXTS.has(ext) ? { isVideo: true } : {}),
        ...(caption ? { caption } : {}),
      });

      return {
        content: `Queued "${validation.relPath}" (${data.byteLength} bytes) to be sent with this reply (${options.attachments.length}/${maxFiles} files this turn).`,
        data: {
          path: validation.relPath,
          filename: validation.filename,
          sizeBytes: data.byteLength,
          caption,
        },
      };
    },
  };
}

/**
 * Validates and loads an explicit list of workspace file paths (e.g. files
 * reported by a background task) using the exact same `send_file` security rules.
 */
export async function loadValidatedAttachments(
  paths: readonly string[],
  options: {
    readonly env: ExecutionEnvironment;
    readonly stateEnv?: ExecutionEnvironment;
    readonly maxFiles?: number;
    readonly maxBytes?: number;
  },
): Promise<OutboundAttachment[]> {
  const maxFiles = options.maxFiles ?? MAX_OUTBOUND_FILES_PER_TURN;
  const maxBytes = options.maxBytes ?? MAX_OUTBOUND_FILE_BYTES;
  const attachments: OutboundAttachment[] = [];

  for (const rawPath of paths) {
    if (attachments.length >= maxFiles) break;
    const validation = await validateSendFilePath(rawPath, {
      env: options.env,
      stateEnv: options.stateEnv,
    });
    if (!validation.ok || !validation.relPath || !validation.filename) continue;
    try {
      const b64 = await options.env.readFile(validation.relPath, 'base64');
      const data = Buffer.from(b64, 'base64');
      if (data.byteLength === 0 || data.byteLength > maxBytes) continue;
      const ext = getExtension(validation.relPath);
      attachments.push({
        filename: validation.filename,
        path: validation.relPath,
        mimeType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
        data,
        isImage: IMAGE_EXTS.has(ext),
        ...(AUDIO_EXTS.has(ext) ? { isAudio: true, ...(VOICE_NOTE_EXTS.has(ext) ? { ptt: true } : {}) } : {}),
        ...(VIDEO_EXTS.has(ext) ? { isVideo: true } : {}),
      });
    } catch {
      // Skip unreadable files.
    }
  }
  return attachments;
}
