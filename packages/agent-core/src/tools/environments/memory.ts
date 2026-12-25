/**
 * In-memory `ExecutionEnvironment` providing a virtual POSIX filesystem and
 * pluggable mock command runner for deterministic unit tests.
 */

import * as path from 'node:path';
import type {
  CommandExecOptions,
  CommandExecResult,
  ExecutionEnvironment,
  FileEntry,
  FileStatResult,
} from '../../types/tools.js';

export type MockCommandHandler = (
  command: string,
  options: CommandExecOptions,
  env: InMemoryExecutionEnvironment,
) => Promise<CommandExecResult> | CommandExecResult;

export interface InMemoryExecutionEnvironmentOptions {
  readonly cwd?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly allowOutsideCwd?: boolean;
  readonly commandHandler?: MockCommandHandler;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

interface MemoryFileRecord {
  readonly content: string;
  readonly binary?: Buffer;
  readonly mtimeMs: number;
}

export class InMemoryExecutionEnvironment implements ExecutionEnvironment {
  public readonly cwd: string;
  private readonly allowOutsideCwd: boolean;
  private readonly files = new Map<string, MemoryFileRecord>();
  private readonly commandHandler?: MockCommandHandler;
  private lastMtimeMs = 0;

  public constructor(options: InMemoryExecutionEnvironmentOptions = {}) {
    this.cwd = path.posix.resolve(toPosix(options.cwd ?? '/workspace'));
    this.allowOutsideCwd = options.allowOutsideCwd === true;
    this.commandHandler = options.commandHandler;

    if (options.files) {
      for (const [filePath, content] of Object.entries(options.files)) {
        const resolved = this.resolvePath(filePath);
        this.files.set(resolved, {
          content,
          mtimeMs: this.nextMtimeMs(),
        });
      }
    }
  }

  private nextMtimeMs(): number {
    const now = Date.now();
    const next = now > this.lastMtimeMs ? now : this.lastMtimeMs + 1;
    this.lastMtimeMs = next;
    return next;
  }

  private resolvePath(inputPath: string): string {
    const normalizedInput = toPosix(inputPath);
    const resolved = path.posix.resolve(this.cwd, normalizedInput);
    if (!this.allowOutsideCwd) {
      const rel = path.posix.relative(this.cwd, resolved);
      if (rel.startsWith('..') || path.posix.isAbsolute(rel)) {
        throw new Error(
          `Path "${inputPath}" escapes working directory "${this.cwd}".`,
        );
      }
    }
    return resolved;
  }

  public snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [absPath, record] of this.files.entries()) {
      const rel = path.posix.relative(this.cwd, absPath);
      out[rel.length > 0 ? rel : absPath] = record.content;
    }
    return out;
  }

  public hasFile(filePath: string): boolean {
    try {
      return this.files.has(this.resolvePath(filePath));
    } catch {
      return false;
    }
  }

  public async execCommand(
    command: string,
    options: CommandExecOptions = {},
  ): Promise<CommandExecResult> {
    if (options.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: '',
        stderr: 'Command aborted before execution.',
        timedOut: false,
      };
    }

    if (options.cwd) {
      this.resolvePath(options.cwd);
    }

    if (this.commandHandler) {
      return this.commandHandler(command, options, this);
    }

    return {
      exitCode: 1,
      stdout: '',
      stderr: `No mock command handler configured for command: ${command}`,
      timedOut: false,
    };
  }

  public async readFile(
    filePath: string,
    encoding: 'utf8' | 'base64' = 'utf8',
  ): Promise<string> {
    const resolved = this.resolvePath(filePath);
    const record = this.files.get(resolved);
    if (record === undefined) {
      throw new Error(`ENOENT: no such file "${filePath}"`);
    }
    if (encoding === 'base64') {
      return (record.binary ?? Buffer.from(record.content, 'utf8')).toString('base64');
    }
    return record.binary ? record.binary.toString('utf8') : record.content;
  }

  public async writeFile(filePath: string, content: string): Promise<void> {
    const resolved = this.resolvePath(filePath);
    this.files.set(resolved, {
      content,
      mtimeMs: this.nextMtimeMs(),
    });
  }

  public async writeBinaryFile(filePath: string, data: Uint8Array): Promise<void> {
    const resolved = this.resolvePath(filePath);
    const buf = Buffer.from(data);
    this.files.set(resolved, {
      content: '',
      binary: buf,
      mtimeMs: this.nextMtimeMs(),
    });
  }

  public async deleteFile(filePath: string): Promise<void> {
    const resolved = this.resolvePath(filePath);
    if (this.files.has(resolved)) {
      this.files.delete(resolved);
      return;
    }
    const prefix = resolved.endsWith('/') ? resolved : `${resolved}/`;
    for (const key of Array.from(this.files.keys())) {
      if (key.startsWith(prefix)) {
        this.files.delete(key);
      }
    }
  }

  public async listFiles(
    dirPath: string,
    recursive = false,
  ): Promise<FileEntry[]> {
    const targetDir = this.resolvePath(dirPath);
    const prefix = targetDir.endsWith('/') ? targetDir : `${targetDir}/`;
    const seen = new Map<string, FileEntry>();

    let matchedAny = targetDir === this.cwd;

    for (const [absPath, record] of this.files.entries()) {
      if (!absPath.startsWith(prefix)) continue;
      matchedAny = true;

      const remainder = absPath.slice(prefix.length);
      const segments = remainder.split('/').filter((s) => s.length > 0);
      if (segments.length === 0) continue;

      if (!recursive) {
        const first = segments[0]!;
        const childAbs = path.posix.join(targetDir, first);
        const relPath = path.posix.relative(this.cwd, childAbs);
        const isDirectory = segments.length > 1;
        if (!seen.has(childAbs)) {
          seen.set(childAbs, {
            path: relPath,
            name: first,
            isDirectory,
            sizeBytes: isDirectory ? undefined : (record.binary?.byteLength ?? Buffer.byteLength(record.content, 'utf8')),
          });
        }
      } else {
        let currentAbs = targetDir;
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i]!;
          currentAbs = path.posix.join(currentAbs, seg);
          const relPath = path.posix.relative(this.cwd, currentAbs);
          const isDirectory = i < segments.length - 1;
          if (!seen.has(currentAbs)) {
            seen.set(currentAbs, {
              path: relPath,
              name: seg,
              isDirectory,
              sizeBytes: isDirectory ? undefined : (record.binary?.byteLength ?? Buffer.byteLength(record.content, 'utf8')),
            });
          }
        }
      }
    }

    if (!matchedAny) {
      throw new Error(`ENOENT: no such directory "${dirPath}"`);
    }

    return Array.from(seen.values()).sort((a, b) => a.path.localeCompare(b.path));
  }

  public async statFile(filePath: string): Promise<FileStatResult> {
    const resolved = this.resolvePath(filePath);
    const direct = this.files.get(resolved);
    if (direct !== undefined) {
      return {
        exists: true,
        mtimeMs: direct.mtimeMs,
        size: direct.binary?.byteLength ?? Buffer.byteLength(direct.content, 'utf8'),
        isDirectory: false,
      };
    }

    const prefix = resolved.endsWith('/') ? resolved : `${resolved}/`;
    if (resolved === this.cwd) {
      return {
        exists: true,
        mtimeMs: this.lastMtimeMs,
        size: 0,
        isDirectory: true,
      };
    }

    let latestChildMtime = 0;
    let isDir = false;
    for (const [absPath, record] of this.files.entries()) {
      if (absPath.startsWith(prefix)) {
        isDir = true;
        if (record.mtimeMs > latestChildMtime) {
          latestChildMtime = record.mtimeMs;
        }
      }
    }

    if (isDir) {
      return {
        exists: true,
        mtimeMs: latestChildMtime,
        size: 0,
        isDirectory: true,
      };
    }

    return {
      exists: false,
      mtimeMs: 0,
      size: 0,
      isDirectory: false,
    };
  }
}
