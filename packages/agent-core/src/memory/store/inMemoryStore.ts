/**
 * Stateless / unit-test `MemoryStore` backed purely by in-memory Maps.
 */

import {
  DEFAULT_LOCK_TTL_MS,
  MAX_INDEX_BYTES,
  MAX_INDEX_LINES,
  createInitialConsolidationState,
  sanitizeTopicSlug,
  truncateMemoryIndex,
  type ConsolidationLock,
  type ConsolidationState,
  type IndexTruncationResult,
  type MemoryStore,
} from './types.js';

export interface InMemoryMemoryStoreOptions {
  readonly initialIndex?: string;
  readonly initialTopics?: Readonly<Record<string, string>>;
  readonly initialState?: ConsolidationState;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
}

export class InMemoryMemoryStore implements MemoryStore {
  private index = '';
  private readonly topics = new Map<string, string>();
  private state: ConsolidationState;
  private lock: ConsolidationLock | null = null;
  private readonly maxIndexLines: number;
  private readonly maxIndexBytes: number;

  public constructor(options: InMemoryMemoryStoreOptions = {}) {
    this.maxIndexLines = options.maxIndexLines ?? MAX_INDEX_LINES;
    this.maxIndexBytes = options.maxIndexBytes ?? MAX_INDEX_BYTES;
    this.state = options.initialState ?? createInitialConsolidationState();

    if (options.initialIndex) {
      this.index = truncateMemoryIndex(
        options.initialIndex,
        this.maxIndexLines,
        this.maxIndexBytes,
      ).content;
    }
    if (options.initialTopics) {
      for (const [slug, content] of Object.entries(options.initialTopics)) {
        this.topics.set(sanitizeTopicSlug(slug), content);
      }
    }
  }

  public async readIndex(): Promise<string> {
    return truncateMemoryIndex(this.index, this.maxIndexLines, this.maxIndexBytes).content;
  }

  public async writeIndex(content: string): Promise<IndexTruncationResult> {
    const truncated = truncateMemoryIndex(content, this.maxIndexLines, this.maxIndexBytes);
    this.index = truncated.content;
    return truncated;
  }

  public async listTopics(): Promise<string[]> {
    return Array.from(this.topics.keys()).sort((a, b) => a.localeCompare(b));
  }

  public async readTopic(slug: string): Promise<string | null> {
    return this.topics.get(sanitizeTopicSlug(slug)) ?? null;
  }

  public async writeTopic(slug: string, content: string): Promise<void> {
    this.topics.set(sanitizeTopicSlug(slug), content.trim());
  }

  public async deleteTopic(slug: string): Promise<boolean> {
    return this.topics.delete(sanitizeTopicSlug(slug));
  }

  public async getConsolidationState(): Promise<ConsolidationState> {
    return { ...this.state };
  }

  public async setConsolidationState(state: ConsolidationState): Promise<void> {
    this.state = { ...state };
  }

  public async tryAcquireLock(
    ownerId: string,
    now = Date.now(),
    ttlMs = DEFAULT_LOCK_TTL_MS,
  ): Promise<boolean> {
    if (this.lock && this.lock.ownerId !== ownerId && this.lock.expiresAt > now) {
      return false;
    }
    this.lock = {
      ownerId,
      acquiredAt: now,
      expiresAt: now + ttlMs,
    };
    return true;
  }

  public async releaseLock(ownerId: string): Promise<void> {
    if (this.lock?.ownerId === ownerId) {
      this.lock = null;
    }
  }
}
