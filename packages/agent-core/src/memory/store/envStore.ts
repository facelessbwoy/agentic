/**
 * `ExecutionEnvironment`-backed durable memory store.
 *
 * Layout under `baseDir` (default `.agent/memory`):
 * - `MEMORY.md` — concise index capped at 200 lines / 25,000 bytes
 * - `topics/<slug>.md` — detailed durable topic files
 * - `.consolidation.json` — consolidation scheduling metadata
 * - `.consolidate-lock` — lock file with owner ID + expiration timestamp
 */

import type { ExecutionEnvironment } from '../../types/tools.js';
import {
  DEFAULT_LOCK_TTL_MS,
  MAX_INDEX_BYTES,
  MAX_INDEX_LINES,
  MEMORY_INDEX_FILENAME,
  createInitialConsolidationState,
  sanitizeTopicSlug,
  truncateMemoryIndex,
  type ConsolidationLock,
  type ConsolidationState,
  type IndexTruncationResult,
  type MemoryStore,
} from './types.js';

export const DEFAULT_MEMORY_DIR = '.agent/memory';

export interface EnvMemoryStoreOptions {
  readonly baseDir?: string;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
}

export class EnvMemoryStore implements MemoryStore {
  public readonly baseDir: string;
  private readonly maxIndexLines: number;
  private readonly maxIndexBytes: number;

  public constructor(
    private readonly env: ExecutionEnvironment,
    options: EnvMemoryStoreOptions = {},
  ) {
    this.baseDir = (options.baseDir ?? DEFAULT_MEMORY_DIR).replace(/\/+$/, '');
    this.maxIndexLines = options.maxIndexLines ?? MAX_INDEX_LINES;
    this.maxIndexBytes = options.maxIndexBytes ?? MAX_INDEX_BYTES;
  }

  private get indexPath(): string {
    return `${this.baseDir}/${MEMORY_INDEX_FILENAME}`;
  }

  private get topicsDir(): string {
    return `${this.baseDir}/topics`;
  }

  private get statePath(): string {
    return `${this.baseDir}/.consolidation.json`;
  }

  private get lockPath(): string {
    return `${this.baseDir}/.consolidate-lock`;
  }

  private topicPath(slug: string): string {
    const safe = sanitizeTopicSlug(slug);
    return `${this.topicsDir}/${safe}.md`;
  }

  public async readIndex(): Promise<string> {
    try {
      const raw = await this.env.readFile(this.indexPath, 'utf8');
      return truncateMemoryIndex(raw, this.maxIndexLines, this.maxIndexBytes).content;
    } catch {
      return '';
    }
  }

  public async writeIndex(content: string): Promise<IndexTruncationResult> {
    const truncated = truncateMemoryIndex(content, this.maxIndexLines, this.maxIndexBytes);
    await this.env.writeFile(this.indexPath, truncated.content);
    return truncated;
  }

  public async listTopics(): Promise<string[]> {
    try {
      const entries = await this.env.listFiles(this.topicsDir, false);
      return entries
        .filter((e) => !e.isDirectory && e.name.toLowerCase().endsWith('.md'))
        .map((e) => e.name.replace(/\.md$/i, ''))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  public async readTopic(slug: string): Promise<string | null> {
    try {
      return await this.env.readFile(this.topicPath(slug), 'utf8');
    } catch {
      return null;
    }
  }

  public async writeTopic(slug: string, content: string): Promise<void> {
    await this.env.writeFile(this.topicPath(slug), content.trim());
  }

  public async deleteTopic(slug: string): Promise<boolean> {
    const target = this.topicPath(slug);
    const existing = await this.readTopic(slug);
    if (existing === null) {
      return false;
    }
    // ExecutionEnvironment does not expose unlink; mark removed by emptying file cleanly via exec if available
    // or writing a tombstoned empty body.
    const res = await this.env.execCommand(`rm -f -- "${target}"`).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    }));
    if (res.exitCode !== 0) {
      await this.env.writeFile(target, '');
    }
    return true;
  }

  public async getConsolidationState(): Promise<ConsolidationState> {
    try {
      const raw = await this.env.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ConsolidationState>;
      return {
        lastConsolidatedAt:
          typeof parsed.lastConsolidatedAt === 'number' && Number.isFinite(parsed.lastConsolidatedAt)
            ? parsed.lastConsolidatedAt
            : 0,
        sessionsSinceLastConsolidation:
          typeof parsed.sessionsSinceLastConsolidation === 'number' &&
          Number.isFinite(parsed.sessionsSinceLastConsolidation)
            ? parsed.sessionsSinceLastConsolidation
            : 0,
        totalConsolidations:
          typeof parsed.totalConsolidations === 'number' ? parsed.totalConsolidations : 0,
        lastSummary: typeof parsed.lastSummary === 'string' ? parsed.lastSummary : undefined,
      };
    } catch {
      return createInitialConsolidationState();
    }
  }

  public async setConsolidationState(state: ConsolidationState): Promise<void> {
    await this.env.writeFile(this.statePath, JSON.stringify(state, null, 2));
  }

  private async readLock(): Promise<ConsolidationLock | null> {
    try {
      const raw = await this.env.readFile(this.lockPath, 'utf8');
      if (!raw.trim()) return null;
      const parsed = JSON.parse(raw) as Partial<ConsolidationLock>;
      if (
        typeof parsed.ownerId === 'string' &&
        typeof parsed.acquiredAt === 'number' &&
        typeof parsed.expiresAt === 'number'
      ) {
        return {
          ownerId: parsed.ownerId,
          acquiredAt: parsed.acquiredAt,
          expiresAt: parsed.expiresAt,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  public async tryAcquireLock(
    ownerId: string,
    now = Date.now(),
    ttlMs = DEFAULT_LOCK_TTL_MS,
  ): Promise<boolean> {
    const existing = await this.readLock();
    if (existing && existing.ownerId !== ownerId && existing.expiresAt > now) {
      return false;
    }

    const nextLock: ConsolidationLock = {
      ownerId,
      acquiredAt: now,
      expiresAt: now + ttlMs,
    };
    await this.env.writeFile(this.lockPath, JSON.stringify(nextLock));

    // Re-read check mirrors reference consolidationLock race guard.
    const verified = await this.readLock();
    return verified?.ownerId === ownerId;
  }

  public async releaseLock(ownerId: string): Promise<void> {
    const existing = await this.readLock();
    if (!existing || existing.ownerId !== ownerId) {
      return;
    }
    await this.env.writeFile(this.lockPath, '');
  }
}
