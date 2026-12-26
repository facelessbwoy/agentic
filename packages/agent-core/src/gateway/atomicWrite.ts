/**
 * Atomic file write helper (temp file + rename) for durable gateway persistence.
 * Falls back cleanly to `env.writeFile` for virtual/in-memory environments.
 */

import { mkdir, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { InMemoryExecutionEnvironment } from '../tools/environments/memory.js';
import type { ExecutionEnvironment } from '../types/tools.js';

export async function atomicWriteFile(
  env: ExecutionEnvironment,
  relPath: string,
  content: string,
): Promise<void> {
  if (env instanceof InMemoryExecutionEnvironment) {
    await env.writeFile(relPath, content);
    return;
  }

  const targetAbs = path.resolve(env.cwd, relPath);
  const rootAbs = path.resolve(env.cwd);
  const relCheck = path.relative(rootAbs, targetAbs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`Refusing atomic write outside environment root: ${relPath}`);
  }

  const dirAbs = path.dirname(targetAbs);
  await mkdir(dirAbs, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const tmpAbs = `${targetAbs}.${suffix}.tmp`;
  await writeFile(tmpAbs, content, 'utf8');
  await rename(tmpAbs, targetAbs);
}
