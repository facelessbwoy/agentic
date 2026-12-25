/**
 * 15-minute TTL LRU cache keyed by `(normalizedUrl + prompt)`.
 */

export const WEB_FETCH_CACHE_TTL_MS = 15 * 60 * 1000;
export const WEB_FETCH_CACHE_MAX_ENTRIES = 128;

export interface WebFetchCacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

export class WebFetchCache<T> {
  private readonly store = new Map<string, WebFetchCacheEntry<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  public constructor(
    options: { readonly ttlMs?: number; readonly maxEntries?: number } = {},
  ) {
    this.ttlMs = options.ttlMs ?? WEB_FETCH_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? WEB_FETCH_CACHE_MAX_ENTRIES;
  }

  public static buildKey(normalizedUrl: string, prompt: string): string {
    return `${normalizedUrl}\n${prompt.trim()}`;
  }

  public get(key: string, nowMs = Date.now()): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (nowMs >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh LRU recency
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  public set(key: string, value: T, nowMs = Date.now()): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
    this.store.set(key, {
      value,
      expiresAt: nowMs + this.ttlMs,
    });
  }

  public clear(): void {
    this.store.clear();
  }

  public get size(): number {
    return this.store.size;
  }
}
