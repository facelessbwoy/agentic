/**
 * Built-in `CheckpointStore` implementations for stateless/serverless loop
 * resumption (`InMemoryCheckpointStore` and `EnvCheckpointStore`).
 */

import type { CheckpointMetadata, CheckpointStore, LoopState } from '../types/state.js';
import type { ExecutionEnvironment } from '../types/tools.js';

export const DEFAULT_CHECKPOINTS_DIR = '.agent/checkpoints';

export function sanitizeSessionId(sessionId: string): string {
  const cleaned = sessionId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!cleaned || !/[a-zA-Z0-9]/.test(cleaned)) {
    throw new Error(`Invalid checkpoint sessionId: "${sessionId}".`);
  }
  return cleaned.slice(0, 128);
}

function cloneState(state: LoopState): LoopState {
  return JSON.parse(JSON.stringify(state)) as LoopState;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly records = new Map<
    string,
    { readonly state: LoopState; readonly updatedAt: number }
  >();

  public async save(sessionId: string, state: LoopState): Promise<void> {
    this.records.set(sessionId, {
      state: cloneState(state),
      updatedAt: Date.now(),
    });
  }

  public async load(sessionId: string): Promise<LoopState | null> {
    const entry = this.records.get(sessionId);
    return entry ? cloneState(entry.state) : null;
  }

  public async delete(sessionId: string): Promise<void> {
    this.records.delete(sessionId);
  }

  public async list(): Promise<CheckpointMetadata[]> {
    return Array.from(this.records.entries())
      .map(([sessionId, entry]) => ({
        sessionId,
        updatedAt: entry.updatedAt,
        turnCount: entry.state.turnCount,
        messageCount: entry.state.messages.length,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

export interface EnvCheckpointStoreOptions {
  readonly baseDir?: string;
}

export class EnvCheckpointStore implements CheckpointStore {
  public readonly baseDir: string;

  public constructor(
    private readonly env: ExecutionEnvironment,
    options: EnvCheckpointStoreOptions = {},
  ) {
    this.baseDir = (options.baseDir ?? DEFAULT_CHECKPOINTS_DIR).replace(/\/+$/, '');
  }

  private filePath(sessionId: string): string {
    return `${this.baseDir}/${sanitizeSessionId(sessionId)}.json`;
  }

  public async save(sessionId: string, state: LoopState): Promise<void> {
    const payload = {
      sessionId,
      updatedAt: Date.now(),
      state,
    };
    await this.env.writeFile(this.filePath(sessionId), JSON.stringify(payload, null, 2));
  }

  public async load(sessionId: string): Promise<LoopState | null> {
    try {
      const raw = await this.env.readFile(this.filePath(sessionId), 'utf8');
      if (!raw.trim()) return null;
      const parsed = JSON.parse(raw) as { state?: LoopState };
      return parsed.state ?? null;
    } catch {
      return null;
    }
  }

  public async delete(sessionId: string): Promise<void> {
    const target = this.filePath(sessionId);
    const res = await this.env.execCommand(`rm -f -- "${target}"`).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    }));
    if (res.exitCode !== 0) {
      await this.env.writeFile(target, '');
    }
  }

  public async list(): Promise<CheckpointMetadata[]> {
    try {
      const entries = await this.env.listFiles(this.baseDir, false);
      const metas: CheckpointMetadata[] = [];
      for (const entry of entries) {
        if (entry.isDirectory || !entry.name.endsWith('.json')) continue;
        try {
          const raw = await this.env.readFile(entry.path, 'utf8');
          if (!raw.trim()) continue;
          const parsed = JSON.parse(raw) as {
            sessionId?: string;
            updatedAt?: number;
            state?: LoopState;
          };
          if (parsed.state) {
            metas.push({
              sessionId: parsed.sessionId ?? entry.name.replace(/\.json$/i, ''),
              updatedAt: parsed.updatedAt ?? 0,
              turnCount: parsed.state.turnCount,
              messageCount: parsed.state.messages.length,
            });
          }
        } catch {
          // Skip malformed entries.
        }
      }
      return metas.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }
}
