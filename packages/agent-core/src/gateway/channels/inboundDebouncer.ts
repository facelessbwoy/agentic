/**
 * OpenClaw-inspired Inbound Message Debouncer / Batcher.
 *
 * Clean-room implementation mirroring OpenClaw's `createInboundDebouncer`
 * (`messages.inbound.debounceMs` / `byChannel.whatsapp`):
 * - Batches rapid consecutive text-only messages from the same chat/sender key
 *   within `debounceMs` into a single coherent agent turn.
 * - Caps total wait time via `maxWaitMs` so continuous typing still flushes.
 * - Bounds memory via `maxTrackedKeys` (flushing the oldest pending key first).
 * - Immediately flushes any pending buffer and bypasses debouncing when
 *   `shouldDebounce(item)` returns `false` (e.g. media attachments or control
 *   commands like `/stop`, `/reset`, `/new`, `/status`).
 */

export const DEFAULT_INBOUND_DEBOUNCE_MS = 800;
export const DEFAULT_INBOUND_MAX_WAIT_MS = 8_000;
export const DEFAULT_INBOUND_MAX_TRACKED_KEYS = 2_048;

const CONTROL_COMMAND_REGEX = /^(?:@[\w.-]+\s+)?\/(?:stop|reset|new|status|tasks|continue|activation|clear|help)(?:\s|$)/i;

export function isInboundControlCommand(text: string | undefined): boolean {
  if (!text) return false;
  return CONTROL_COMMAND_REGEX.test(text.trim());
}

export interface InboundDebouncerOptions<T> {
  /** Idle window in milliseconds before flushing a buffered key (`0` disables debouncing). */
  readonly debounceMs: number;
  /** Maximum total milliseconds a batch may stay buffered before forced flush. */
  readonly maxWaitMs?: number;
  /** Maximum number of simultaneous pending keys tracked in memory. */
  readonly maxTrackedKeys?: number;
  /** Return the batching key for `item`, or `null`/`undefined` to bypass batching. */
  readonly buildKey: (item: T) => string | null | undefined;
  /** Return `false` to flush any pending buffer for the key and immediately dispatch `item`. */
  readonly shouldDebounce?: (item: T) => boolean;
  /** Optional per-key override for the idle debounce window. */
  readonly resolveDebounceMs?: (item: T) => number;
  /** Called with buffered items in chronological arrival order when a key flushes. */
  readonly onFlush: (items: T[], key: string) => Promise<void> | void;
  /** Optional error callback when `onFlush` throws or rejects. */
  readonly onError?: (err: unknown, items: T[], key: string) => void;
}

export interface InboundDebouncer<T> {
  enqueue(item: T): Promise<void>;
  hasPending(key: string): boolean;
  flushKey(key: string): Promise<void>;
  flushAll(): Promise<void>;
  dispose(): void;
}

interface PendingBuffer<T> {
  readonly key: string;
  readonly items: T[];
  readonly firstEnqueuedAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

export function createInboundDebouncer<T>(
  options: InboundDebouncerOptions<T>,
): InboundDebouncer<T> {
  const defaultDebounceMs = Math.max(0, Math.floor(options.debounceMs));
  const maxWaitMs = Math.max(
    defaultDebounceMs,
    Math.floor(options.maxWaitMs ?? DEFAULT_INBOUND_MAX_WAIT_MS),
  );
  const maxTrackedKeys = Math.max(
    1,
    Math.floor(options.maxTrackedKeys ?? DEFAULT_INBOUND_MAX_TRACKED_KEYS),
  );

  const buffers = new Map<string, PendingBuffer<T>>();
  let disposed = false;

  const invokeFlush = async (items: T[], key: string): Promise<void> => {
    if (items.length === 0) return;
    try {
      await options.onFlush(items, key);
    } catch (err) {
      options.onError?.(err, items, key);
    }
  };

  const clearBufferTimer = (buf: PendingBuffer<T>): void => {
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = undefined;
    }
  };

  const flushKey = async (key: string): Promise<void> => {
    const buf = buffers.get(key);
    if (!buf) return;
    buffers.delete(key);
    clearBufferTimer(buf);
    await invokeFlush(buf.items, key);
  };

  const flushOldestIfFull = async (incomingKey: string): Promise<void> => {
    if (buffers.has(incomingKey) || buffers.size < maxTrackedKeys) return;
    const oldestKey = buffers.keys().next().value;
    if (typeof oldestKey === 'string') {
      await flushKey(oldestKey);
    }
  };

  const scheduleFlush = (buf: PendingBuffer<T>, requestedMs: number): void => {
    clearBufferTimer(buf);
    const elapsed = Date.now() - buf.firstEnqueuedAt;
    const remainingCap = Math.max(0, maxWaitMs - elapsed);
    const delay = Math.min(Math.max(0, requestedMs), remainingCap);

    buf.timer = setTimeout(() => {
      void flushKey(buf.key);
    }, delay);
    buf.timer.unref?.();
  };

  const enqueue = async (item: T): Promise<void> => {
    const rawKey = options.buildKey(item);
    const key = typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : undefined;
    const itemDebounceMs = Math.max(
      0,
      Math.floor(options.resolveDebounceMs?.(item) ?? defaultDebounceMs),
    );
    const allowDebounce =
      !disposed &&
      key !== undefined &&
      itemDebounceMs > 0 &&
      (options.shouldDebounce ? options.shouldDebounce(item) : true);

    if (!key) {
      await invokeFlush([item], '');
      return;
    }

    if (!allowDebounce) {
      // Preserve arrival order: flush anything buffered for this key before bypassing.
      await flushKey(key);
      await invokeFlush([item], key);
      return;
    }

    await flushOldestIfFull(key);

    let buf = buffers.get(key);
    if (!buf) {
      buf = {
        key,
        items: [],
        firstEnqueuedAt: Date.now(),
      };
      buffers.set(key, buf);
    }
    buf.items.push(item);
    scheduleFlush(buf, itemDebounceMs);
  };

  const hasPending = (key: string): boolean => buffers.has(key);

  const flushAll = async (): Promise<void> => {
    const keys = Array.from(buffers.keys());
    await Promise.allSettled(keys.map((key) => flushKey(key)));
  };

  const dispose = (): void => {
    disposed = true;
    for (const buf of buffers.values()) {
      clearBufferTimer(buf);
    }
    buffers.clear();
  };

  return {
    enqueue,
    hasPending,
    flushKey,
    flushAll,
    dispose,
  };
}
