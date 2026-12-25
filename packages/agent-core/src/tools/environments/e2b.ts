/**
 * Zero-dependency E2B cloud sandbox `ExecutionEnvironment` backed by E2B's
 * REST API via standard `fetch`, enforcing the same workspace `cwd` boundary
 * checks as `LocalExecutionEnvironment`.
 */

import * as path from 'node:path';
import type {
  CommandExecOptions,
  CommandExecResult,
  ExecutionEnvironment,
  FileEntry,
  FileStatResult,
} from '../../types/tools.js';

export interface E2BExecutionEnvironmentOptions {
  readonly apiKey: string;
  readonly sandboxId: string;
  readonly baseUrl?: string;
  readonly cwd?: string;
  readonly allowOutsideCwd?: boolean;
  readonly defaultTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function createScopedSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  readonly signal: AbortSignal;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Command timed out after ${timeoutMs} ms.`));
        }, timeoutMs)
      : undefined;
  timer?.unref?.();

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export class E2BExecutionEnvironment implements ExecutionEnvironment {
  public readonly cwd: string;
  public readonly sandboxId: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly allowOutsideCwd: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  public constructor(options: E2BExecutionEnvironmentOptions) {
    if (!options.apiKey?.trim()) {
      throw new Error('E2BExecutionEnvironment requires a non-empty apiKey.');
    }
    if (!options.sandboxId?.trim()) {
      throw new Error('E2BExecutionEnvironment requires a non-empty sandboxId.');
    }

    this.apiKey = options.apiKey;
    this.sandboxId = options.sandboxId;
    this.baseUrl = (options.baseUrl ?? 'https://api.e2b.dev').replace(/\/+$/, '');
    this.cwd = path.posix.resolve(toPosix(options.cwd ?? '/home/user'));
    this.allowOutsideCwd = options.allowOutsideCwd === true;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  private resolveSafePath(inputPath: string): string {
    const resolved = path.posix.resolve(this.cwd, toPosix(inputPath));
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

  private sandboxUrl(suffix: string): string {
    return `${this.baseUrl}/sandboxes/${encodeURIComponent(this.sandboxId)}${suffix}`;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      ...extra,
    };
  }

  public async execCommand(
    command: string,
    options: CommandExecOptions = {},
  ): Promise<CommandExecResult> {
    const execCwd = options.cwd ? this.resolveSafePath(options.cwd) : this.cwd;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    if (options.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: '',
        stderr: 'Command aborted before execution.',
        timedOut: false,
      };
    }

    const { signal, didTimeout, cleanup } = createScopedSignal(options.signal, timeoutMs);
    try {
      const res = await this.fetchFn(this.sandboxUrl('/commands'), {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          command,
          cwd: execCwd,
          ...(options.env ? { env: options.env } : {}),
          timeoutMs,
        }),
        signal,
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        return {
          exitCode: 1,
          stdout: '',
          stderr: `E2B command execution failed (HTTP ${res.status})${bodyText ? `: ${bodyText}` : ''}`,
          timedOut: false,
        };
      }

      const payload = (await res.json()) as {
        exitCode?: number;
        exit_code?: number;
        stdout?: string;
        stderr?: string;
        timedOut?: boolean;
      };

      return {
        exitCode: payload.exitCode ?? payload.exit_code ?? 0,
        stdout: payload.stdout ?? '',
        stderr: payload.stderr ?? '',
        timedOut: payload.timedOut === true,
      };
    } catch (err) {
      if (didTimeout()) {
        return {
          exitCode: 124,
          stdout: '',
          stderr: `Command timed out after ${timeoutMs} ms.`,
          timedOut: true,
        };
      }
      if (options.signal?.aborted) {
        return {
          exitCode: 130,
          stdout: '',
          stderr: 'Command aborted.',
          timedOut: false,
        };
      }
      throw err;
    } finally {
      cleanup();
    }
  }

  public async readFile(
    filePath: string,
    encoding: 'utf8' | 'base64' = 'utf8',
  ): Promise<string> {
    const resolved = this.resolveSafePath(filePath);
    const params = new URLSearchParams({ path: resolved });
    const res = await this.fetchFn(this.sandboxUrl(`/files?${params.toString()}`), {
      method: 'GET',
      headers: this.authHeaders(),
    });

    if (res.status === 404) {
      throw new Error(`ENOENT: no such file "${filePath}"`);
    }
    if (!res.ok) {
      throw new Error(`E2B readFile failed for "${filePath}" (HTTP ${res.status}).`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    if (encoding === 'base64') {
      return Buffer.from(bytes).toString('base64');
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  public async writeFile(filePath: string, content: string): Promise<void> {
    const resolved = this.resolveSafePath(filePath);
    const params = new URLSearchParams({ path: resolved });
    const res = await this.fetchFn(this.sandboxUrl(`/files?${params.toString()}`), {
      method: 'PUT',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: resolved, content }),
    });

    if (!res.ok) {
      throw new Error(`E2B writeFile failed for "${filePath}" (HTTP ${res.status}).`);
    }
  }

  public async listFiles(
    dirPath: string,
    recursive = false,
  ): Promise<FileEntry[]> {
    const resolved = this.resolveSafePath(dirPath);
    const params = new URLSearchParams({
      path: resolved,
      recursive: recursive ? 'true' : 'false',
    });
    const res = await this.fetchFn(this.sandboxUrl(`/files/list?${params.toString()}`), {
      method: 'GET',
      headers: this.authHeaders({ Accept: 'application/json' }),
    });

    if (res.status === 404) {
      throw new Error(`ENOENT: no such directory "${dirPath}"`);
    }
    if (!res.ok) {
      throw new Error(`E2B listFiles failed for "${dirPath}" (HTTP ${res.status}).`);
    }

    const payload = (await res.json()) as {
      entries?: Array<{
        path: string;
        name?: string;
        isDirectory?: boolean;
        type?: string;
        sizeBytes?: number;
        size?: number;
      }>;
    };

    const entries = (payload.entries ?? []).map((entry) => {
      const normalizedAbs = path.posix.resolve(this.cwd, toPosix(entry.path));
      const rel = path.posix.relative(this.cwd, normalizedAbs);
      const isDirectory =
        entry.isDirectory === true || entry.type === 'dir' || entry.type === 'directory';
      return {
        path: rel || entry.path,
        name: entry.name ?? path.posix.basename(normalizedAbs),
        isDirectory,
        sizeBytes: entry.sizeBytes ?? entry.size,
      };
    });

    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  public async statFile(filePath: string): Promise<FileStatResult> {
    const resolved = this.resolveSafePath(filePath);
    const params = new URLSearchParams({ path: resolved });
    const res = await this.fetchFn(this.sandboxUrl(`/files/stat?${params.toString()}`), {
      method: 'GET',
      headers: this.authHeaders({ Accept: 'application/json' }),
    });

    if (res.status === 404) {
      return {
        exists: false,
        mtimeMs: 0,
        size: 0,
        isDirectory: false,
      };
    }
    if (!res.ok) {
      throw new Error(`E2B statFile failed for "${filePath}" (HTTP ${res.status}).`);
    }

    const payload = (await res.json()) as {
      exists?: boolean;
      mtimeMs?: number;
      size?: number;
      isDirectory?: boolean;
    };

    return {
      exists: payload.exists ?? true,
      mtimeMs: payload.mtimeMs ?? 0,
      size: payload.size ?? 0,
      isDirectory: payload.isDirectory === true,
    };
  }
}
