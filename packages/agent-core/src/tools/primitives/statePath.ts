import * as path from 'node:path';
import type {
  ExecutionEnvironment,
  FileStatResult,
  ReadFileStateMap,
} from '../../types/tools.js';

export const UNREAD_FILE_ERROR =
  'File has not been read yet. Read it first before writing to it.';

export const STALE_FILE_ERROR =
  'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.';

export const IDENTICAL_EDIT_ERROR =
  'No changes to make: old_string and new_string are identical.';

/**
 * Canonicalize a workspace path so `./foo.ts`, `foo.ts`, and `a//b.ts` share
 * the same session-scoped `readFileState` key without relying on `node:fs`.
 */
export function normalizeStatePath(cwd: string, filePath: string): string {
  const posixCwd = cwd.replace(/\\/g, '/');
  const posixInput = filePath.replace(/\\/g, '/');
  return path.posix.resolve(posixCwd, posixInput);
}

/**
 * Safely query file metadata when the active `ExecutionEnvironment` implements
 * `statFile()`. Returns `undefined` when `statFile` is not supported.
 */
export async function safeStatFile(
  env: ExecutionEnvironment,
  filePath: string,
): Promise<FileStatResult | undefined> {
  if (typeof env.statFile !== 'function') {
    return undefined;
  }
  return env.statFile(filePath);
}

/**
 * Record a fresh read/write/edit timestamp for a file inside the session-scoped
 * `readFileState` map.
 */
export function recordFileState(
  readFileState: ReadFileStateMap | undefined,
  env: ExecutionEnvironment,
  filePath: string,
  options: { mtimeMs?: number; isPartial?: boolean } = {},
): void {
  if (!readFileState) return;
  const key = normalizeStatePath(env.cwd, filePath);
  readFileState.set(key, {
    readAt: Date.now(),
    mtimeMs: options.mtimeMs,
    isPartial: options.isPartial === true,
  });
}

/**
 * Enforce read-before-write/edit and stale-mtime freshness checks when a
 * session `readFileState` map is provided.
 */
export function checkReadFileGuard(
  readFileState: ReadFileStateMap | undefined,
  env: ExecutionEnvironment,
  filePath: string,
  stat: FileStatResult | undefined,
): string | null {
  if (!readFileState) return null;

  const key = normalizeStatePath(env.cwd, filePath);
  const entry = readFileState.get(key);
  if (!entry) {
    return UNREAD_FILE_ERROR;
  }

  if (
    stat &&
    stat.exists &&
    entry.mtimeMs !== undefined &&
    Math.abs(stat.mtimeMs - entry.mtimeMs) > 0
  ) {
    return STALE_FILE_ERROR;
  }

  return null;
}
