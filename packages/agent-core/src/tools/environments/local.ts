/**
 * Local Node.js `ExecutionEnvironment` backed by `node:fs/promises` and
 * `node:child_process.spawn`, with working-directory sandboxing checks to
 * prevent accidental path traversal outside `cwd` unless explicitly allowed.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  CommandExecOptions,
  CommandExecResult,
  ExecutionEnvironment,
  FileEntry,
  FileStatResult,
} from '../../types/tools.js';

export interface LocalExecutionEnvironmentOptions {
  readonly cwd?: string;
  /** Disable cwd boundary enforcement when explicit host-wide access is required. */
  readonly allowOutsideCwd?: boolean;
  /** Default timeout in ms for `execCommand` when not specified per call. */
  readonly defaultTimeoutMs?: number;
  /** Shell binary or `true` to use platform default shell. */
  readonly shell?: string | boolean;
  /** Extra environment variables inherited by spawned commands. */
  readonly env?: Readonly<Record<string, string>>;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export class LocalExecutionEnvironment implements ExecutionEnvironment {
  public readonly cwd: string;
  private readonly allowOutsideCwd: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly shell: string | boolean;
  private readonly baseEnv: Readonly<Record<string, string>>;

  public constructor(options: LocalExecutionEnvironmentOptions = {}) {
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.allowOutsideCwd = options.allowOutsideCwd === true;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.shell = options.shell ?? true;
    this.baseEnv = options.env ?? {};
  }

  private async resolveSafePath(inputPath: string): Promise<string> {
    const resolved = path.resolve(this.cwd, inputPath);
    if (this.allowOutsideCwd) {
      return resolved;
    }

    if (!isInsideRoot(this.cwd, resolved)) {
      throw new Error(
        `Path "${inputPath}" escapes working directory "${this.cwd}".`,
      );
    }

    // Verify nearest existing ancestor after symlink resolution so symlinks cannot escape cwd.
    let canonicalRoot = this.cwd;
    try {
      canonicalRoot = await fs.realpath(this.cwd);
    } catch {
      let rootCursor = this.cwd;
      const tail: string[] = [];
      while (true) {
        const parent = path.dirname(rootCursor);
        if (parent === rootCursor) break;
        tail.unshift(path.basename(rootCursor));
        rootCursor = parent;
        try {
          const realAncestor = await fs.realpath(rootCursor);
          canonicalRoot = path.join(realAncestor, ...tail);
          break;
        } catch {
          // Keep walking upward until an existing ancestor is found.
        }
      }
    }

    let cursor = resolved;
    while (true) {
      try {
        const realCursor = await fs.realpath(cursor);
        const cursorIsCwdAncestor = cursor !== this.cwd && isInsideRoot(cursor, this.cwd);
        const withinRoot = isInsideRoot(canonicalRoot, realCursor);
        const validMissingCwdAncestor =
          cursorIsCwdAncestor && isInsideRoot(realCursor, canonicalRoot);
        if (!withinRoot && !validMissingCwdAncestor) {
          throw new Error(
            `Path "${inputPath}" resolves outside working directory "${this.cwd}".`,
          );
        }
        break;
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined;
        if (code === 'ENOENT') {
          const parent = path.dirname(cursor);
          if (parent === cursor) break;
          cursor = parent;
          continue;
        }
        throw err;
      }
    }

    return resolved;
  }

  public async execCommand(
    command: string,
    options: CommandExecOptions = {},
  ): Promise<CommandExecResult> {
    const execCwd = options.cwd
      ? await this.resolveSafePath(options.cwd)
      : this.cwd;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    if (options.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: '',
        stderr: 'Command aborted before execution.',
        timedOut: false,
      };
    }

    return new Promise<CommandExecResult>((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let settled = false;

      const child = spawn(command, {
        cwd: execCwd,
        shell: this.shell,
        env: {
          ...process.env,
          ...this.baseEnv,
          ...options.env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const killChild = (): void => {
        if (!child.killed) {
          child.kill('SIGTERM');
          const hardKill = setTimeout(() => {
            if (!child.killed) {
              child.kill('SIGKILL');
            }
          }, 1_000);
          hardKill.unref?.();
        }
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              killChild();
            }, timeoutMs)
          : undefined;
      timer?.unref?.();

      const onAbort = (): void => {
        killChild();
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        const aborted = options.signal?.aborted === true && !timedOut;
        const exitCode = code ?? (timedOut ? 124 : aborted ? 130 : 1);
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        resolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: aborted && stderr.length === 0 ? 'Command aborted.' : stderr,
          timedOut,
        });
      });
    });
  }

  public async readFile(
    filePath: string,
    encoding: 'utf8' | 'base64' = 'utf8',
  ): Promise<string> {
    const resolved = await this.resolveSafePath(filePath);
    return fs.readFile(resolved, { encoding });
  }

  public async writeFile(filePath: string, content: string): Promise<void> {
    const resolved = await this.resolveSafePath(filePath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, content, 'utf8');
  }

  public async writeBinaryFile(filePath: string, data: Uint8Array): Promise<void> {
    const resolved = await this.resolveSafePath(filePath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, data);
  }

  public async deleteFile(filePath: string): Promise<void> {
    const resolved = await this.resolveSafePath(filePath);
    await fs.rm(resolved, { recursive: true, force: true });
  }

  public async listFiles(
    dirPath: string,
    recursive = false,
  ): Promise<FileEntry[]> {
    const targetDir = await this.resolveSafePath(dirPath);
    const results: FileEntry[] = [];

    const walk = async (currentDir: string): Promise<void> => {
      const dirents = await fs.readdir(currentDir, { withFileTypes: true });
      for (const dirent of dirents) {
        const fullPath = path.join(currentDir, dirent.name);
        const relativePath = toPosix(path.relative(this.cwd, fullPath));
        const isDirectory = dirent.isDirectory();

        let sizeBytes: number | undefined;
        if (!isDirectory) {
          try {
            const stat = await fs.stat(fullPath);
            sizeBytes = stat.size;
          } catch {
            sizeBytes = undefined;
          }
        }

        results.push({
          path: relativePath,
          name: dirent.name,
          isDirectory,
          sizeBytes,
        });

        if (recursive && isDirectory) {
          await walk(fullPath);
        }
      }
    };

    await walk(targetDir);
    results.sort((a, b) => a.path.localeCompare(b.path));
    return results;
  }

  public async statFile(filePath: string): Promise<FileStatResult> {
    const resolved = await this.resolveSafePath(filePath);
    try {
      const stat = await fs.stat(resolved);
      return {
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        isDirectory: stat.isDirectory(),
      };
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          exists: false,
          mtimeMs: 0,
          size: 0,
          isDirectory: false,
        };
      }
      throw err;
    }
  }
}
