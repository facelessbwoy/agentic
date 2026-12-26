/**
 * OpenClaw-inspired Priority Lane Scheduler & Mid-Run Steering Gate.
 *
 * Mirrors OpenClaw's verified mechanisms:
 * - `src/process/command-queue.state.ts`: 3-tier priority FIFOs
 *   (`foreground = 1`, `normal = 0`, `background = -1`) with
 *   `PRIORITY_HEAD_START_MS = 15_000` so live human messages jump ahead of
 *   background announces without starving background work forever.
 * - `src/auto-reply/reply/queue/`: queue cap (`DEFAULT_QUEUE_CAP = 20`) with
 *   overflow summarization (`summarySources`) and `protectFromQueueOverflow`.
 * - `src/agents/embedded-agent-runner/run/attempt-steering-admission.ts`:
 *   explicit `accepting -> paused -> closed` steering gate recovering any
 *   unconsumed `withdrawnMail` so messages at turn boundaries are never lost.
 */

export type QueuePriority = -1 | 0 | 1;

export const PRIORITY_BACKGROUND: QueuePriority = -1;
export const PRIORITY_NORMAL: QueuePriority = 0;
export const PRIORITY_FOREGROUND: QueuePriority = 1;

/** Priority head start in ms (matches OpenClaw `PRIORITY_HEAD_START_MS = 15_000`). */
export const PRIORITY_HEAD_START_MS = 15_000;

/** Maximum pending items queued per session lane before overflow summarization triggers. */
export const DEFAULT_QUEUE_CAP = 20;

export interface LaneEntry<T = unknown> {
  readonly id: string;
  readonly priority: QueuePriority;
  readonly enqueuedAt: number;
  readonly sequence: number;
  readonly protectFromQueueOverflow: boolean;
  readonly summaryText?: string;
  readonly payload: T;
  readonly run: (overflowSummary?: string) => Promise<void>;
  readonly onDropped?: (reason: 'overflow' | 'cleared') => void;
  resolve: () => void;
  reject: (err: unknown) => void;
}

export interface LaneOverflowSummaryEntry {
  readonly enqueuedAt: number;
  readonly summary: string;
}

/**
 * Exact OpenClaw priority comparator:
 * `left.enqueuedAt - right.enqueuedAt + (right.priority - left.priority) * PRIORITY_HEAD_START_MS || left.sequence - right.sequence`
 */
export function compareLaneEntries(
  left: Pick<LaneEntry, 'enqueuedAt' | 'priority' | 'sequence'>,
  right: Pick<LaneEntry, 'enqueuedAt' | 'priority' | 'sequence'>,
  headStartMs = PRIORITY_HEAD_START_MS,
): number {
  return (
    left.enqueuedAt -
      right.enqueuedAt +
      (right.priority - left.priority) * headStartMs ||
    left.sequence - right.sequence
  );
}

interface PriorityBucket<T> {
  readonly items: LaneEntry<T>[];
}

interface SessionLaneState<T> {
  readonly foreground: PriorityBucket<T>;
  readonly normal: PriorityBucket<T>;
  readonly background: PriorityBucket<T>;
  readonly summarySources: LaneOverflowSummaryEntry[];
  activeCount: number;
  draining: boolean;
}

export interface PriorityLaneSchedulerOptions {
  readonly cap?: number;
  readonly headStartMs?: number;
  readonly maxConcurrentPerLane?: number;
  readonly now?: () => number;
}

export interface EnqueueLaneItemOptions<T> {
  readonly id?: string;
  readonly priority: QueuePriority;
  readonly protectFromQueueOverflow?: boolean;
  readonly summaryText?: string;
  readonly payload: T;
  readonly run: (overflowSummary?: string) => Promise<void>;
  readonly onDropped?: (reason: 'overflow' | 'cleared') => void;
}

export interface EnqueueLaneResult {
  readonly promise: Promise<void>;
  readonly droppedCount: number;
  readonly position: number;
}

function formatOverflowSummary(entries: readonly LaneOverflowSummaryEntry[]): string | undefined {
  if (entries.length === 0) return undefined;
  const lines = entries.slice(-12).map((entry) => `- ${entry.summary}`);
  const omitted = entries.length > 12 ? `\n(${entries.length - 12} earlier message(s) omitted)` : '';
  return `[Summary of ${entries.length} earlier queued message(s) condensed due to backlog]:\n${lines.join('\n')}${omitted}`;
}

export class PriorityLaneScheduler<T = unknown> {
  private readonly lanes = new Map<string, SessionLaneState<T>>();
  private readonly cap: number;
  private readonly headStartMs: number;
  private readonly maxConcurrentPerLane: number;
  private readonly now: () => number;
  private nextSequence = 1;
  private nextId = 1;

  public constructor(options: PriorityLaneSchedulerOptions = {}) {
    this.cap = Math.max(1, Math.floor(options.cap ?? DEFAULT_QUEUE_CAP));
    this.headStartMs = Math.max(0, Math.floor(options.headStartMs ?? PRIORITY_HEAD_START_MS));
    this.maxConcurrentPerLane = Math.max(1, Math.floor(options.maxConcurrentPerLane ?? 1));
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreateLane(laneKey: string): SessionLaneState<T> {
    let lane = this.lanes.get(laneKey);
    if (!lane) {
      lane = {
        foreground: { items: [] },
        normal: { items: [] },
        background: { items: [] },
        summarySources: [],
        activeCount: 0,
        draining: false,
      };
      this.lanes.set(laneKey, lane);
    }
    return lane;
  }

  private getBucket(lane: SessionLaneState<T>, priority: QueuePriority): PriorityBucket<T> {
    if (priority === PRIORITY_FOREGROUND) return lane.foreground;
    if (priority === PRIORITY_BACKGROUND) return lane.background;
    return lane.normal;
  }

  private countPending(lane: SessionLaneState<T>): number {
    return (
      lane.foreground.items.length +
      lane.normal.items.length +
      lane.background.items.length
    );
  }

  private peekNext(lane: SessionLaneState<T>): LaneEntry<T> | undefined {
    const candidates = [
      lane.foreground.items[0],
      lane.normal.items[0],
      lane.background.items[0],
    ].filter((entry): entry is LaneEntry<T> => entry !== undefined);

    if (candidates.length === 0) return undefined;
    let best = candidates[0]!;
    for (let i = 1; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      if (compareLaneEntries(candidate, best, this.headStartMs) < 0) {
        best = candidate;
      }
    }
    return best;
  }

  private dequeueNext(lane: SessionLaneState<T>): LaneEntry<T> | undefined {
    const next = this.peekNext(lane);
    if (!next) return undefined;
    const bucket = this.getBucket(lane, next.priority);
    const idx = bucket.items.indexOf(next);
    if (idx !== -1) {
      bucket.items.splice(idx, 1);
    }
    return next;
  }

  private applyOverflowSummarize(lane: SessionLaneState<T>): number {
    let dropped = 0;
    while (this.countPending(lane) >= this.cap) {
      // Drop oldest unprotected item first (background -> normal -> foreground).
      const candidateOrder: PriorityBucket<T>[] = [
        lane.background,
        lane.normal,
        lane.foreground,
      ];
      let evicted: LaneEntry<T> | undefined;
      for (const bucket of candidateOrder) {
        const idx = bucket.items.findIndex((item) => !item.protectFromQueueOverflow);
        if (idx !== -1) {
          evicted = bucket.items.splice(idx, 1)[0];
          break;
        }
      }
      if (!evicted) {
        // Every queued entry is protected; evict oldest background/normal/foreground.
        for (const bucket of candidateOrder) {
          if (bucket.items.length > 0) {
            evicted = bucket.items.shift();
            break;
          }
        }
      }
      if (!evicted) break;

      dropped += 1;
      if (evicted.summaryText && evicted.summaryText.trim().length > 0) {
        lane.summarySources.push({
          enqueuedAt: evicted.enqueuedAt,
          summary: evicted.summaryText.trim().slice(0, 240),
        });
      }
      evicted.onDropped?.('overflow');
      evicted.resolve();
    }
    return dropped;
  }

  private retireIfIdle(laneKey: string, lane: SessionLaneState<T>): void {
    if (
      lane.activeCount === 0 &&
      !lane.draining &&
      this.countPending(lane) === 0 &&
      lane.summarySources.length === 0
    ) {
      this.lanes.delete(laneKey);
    }
  }

  private pump(laneKey: string): void {
    const lane = this.lanes.get(laneKey);
    if (!lane || lane.draining) return;
    lane.draining = true;

    try {
      while (lane.activeCount < this.maxConcurrentPerLane) {
        const entry = this.dequeueNext(lane);
        if (!entry) break;

        const overflowSummary =
          entry.priority >= PRIORITY_NORMAL && lane.summarySources.length > 0
            ? formatOverflowSummary(lane.summarySources.splice(0))
            : undefined;

        lane.activeCount += 1;
        Promise.resolve()
          .then(() => entry.run(overflowSummary))
          .then(
            () => entry.resolve(),
            (err) => entry.reject(err),
          )
          .finally(() => {
            lane.activeCount -= 1;
            this.pump(laneKey);
            this.retireIfIdle(laneKey, lane);
          });
      }
    } finally {
      lane.draining = false;
      this.retireIfIdle(laneKey, lane);
    }
  }

  public enqueue(laneKey: string, options: EnqueueLaneItemOptions<T>): EnqueueLaneResult {
    const lane = this.getOrCreateLane(laneKey);
    const droppedCount = this.applyOverflowSummarize(lane);
    const position = this.countPending(lane) + 1;

    let resolveFn!: () => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const entry: LaneEntry<T> = {
      id: options.id ?? `lane-${this.nextId++}`,
      priority: options.priority,
      enqueuedAt: this.now(),
      sequence: this.nextSequence++,
      protectFromQueueOverflow: options.protectFromQueueOverflow ?? false,
      summaryText: options.summaryText,
      payload: options.payload,
      run: options.run,
      onDropped: options.onDropped,
      resolve: resolveFn,
      reject: rejectFn,
    };

    this.getBucket(lane, entry.priority).items.push(entry);
    this.pump(laneKey);

    return { promise, droppedCount, position };
  }

  public clearPending(laneKey: string, predicate?: (entry: LaneEntry<T>) => boolean): number {
    const lane = this.lanes.get(laneKey);
    if (!lane) return 0;
    let cleared = 0;
    for (const bucket of [lane.foreground, lane.normal, lane.background]) {
      for (let i = bucket.items.length - 1; i >= 0; i--) {
        const entry = bucket.items[i]!;
        if (!predicate || predicate(entry)) {
          bucket.items.splice(i, 1);
          cleared += 1;
          entry.onDropped?.('cleared');
          entry.resolve();
        }
      }
    }
    if (!predicate) {
      lane.summarySources.length = 0;
    }
    this.retireIfIdle(laneKey, lane);
    return cleared;
  }

  public getActiveLaneCount(): number {
    let active = 0;
    for (const lane of this.lanes.values()) {
      if (lane.activeCount > 0 || this.countPending(lane) > 0) {
        active += 1;
      }
    }
    return active;
  }

  public getPendingCount(laneKey?: string): number {
    if (laneKey !== undefined) {
      const lane = this.lanes.get(laneKey);
      return lane ? this.countPending(lane) : 0;
    }
    let total = 0;
    for (const lane of this.lanes.values()) {
      total += this.countPending(lane);
    }
    return total;
  }

  public async waitForAll(): Promise<void> {
    const waitOne = async (): Promise<void> => {
      while (this.getActiveLaneCount() > 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await waitOne();
  }
}

export type SteeringGatePhase = 'accepting' | 'paused' | 'closed';

export interface SteeringMailItem<T = unknown> {
  readonly id: string;
  readonly text: string;
  readonly receivedAt: number;
  readonly source: 'user' | 'background_announce';
  readonly payload?: T;
}

export interface SteeringGateDrainSource {
  readonly accepting: boolean;
  drain(): SteeringMailItem<unknown>[];
}

/**
 * Per-turn mid-run steering gate modeled on OpenClaw's `attempt-steering-admission.ts`.
 *
 * Lifecycle:
 * 1. `accepting`: incoming messages can be admitted into the active turn.
 * 2. `paused`: temporarily blocks new admissions while flushing/committing a step.
 * 3. `closed`: permanently sealed; returns any unconsumed `withdrawnMail` so the
 *    caller can immediately fall back to normal queued execution without losing a message.
 */
export class SteeringGate<T = unknown> implements SteeringGateDrainSource {
  private _phase: SteeringGatePhase = 'accepting';
  private readonly buffer: SteeringMailItem<T>[] = [];
  private readonly consumedIds: string[] = [];
  private readonly drainedItems: SteeringMailItem<T>[] = [];
  private readonly maxItems: number;
  private onAdmit?: (item: SteeringMailItem<T>) => void;

  public constructor(options: { readonly maxItems?: number; readonly onAdmit?: (item: SteeringMailItem<T>) => void } = {}) {
    this.maxItems = Math.max(1, Math.floor(options.maxItems ?? DEFAULT_QUEUE_CAP));
    this.onAdmit = options.onAdmit;
  }

  public get phase(): SteeringGatePhase {
    return this._phase;
  }

  public get closed(): boolean {
    return this._phase === 'closed';
  }

  public get accepting(): boolean {
    return this._phase === 'accepting';
  }

  public get pendingCount(): number {
    return this.buffer.length;
  }

  public tryAdmit(item: SteeringMailItem<T>): boolean {
    if (this._phase !== 'accepting') {
      return false;
    }
    if (this.buffer.length >= this.maxItems) {
      return false;
    }
    this.buffer.push(item);
    this.onAdmit?.(item);
    return true;
  }

  public drain(): SteeringMailItem<T>[] {
    if (this.buffer.length === 0) {
      return [];
    }
    const items = this.buffer.splice(0, this.buffer.length);
    for (const item of items) {
      this.consumedIds.push(item.id);
      this.drainedItems.push(item);
    }
    return items;
  }

  public getConsumedIds(): readonly string[] {
    return this.consumedIds;
  }

  public getDrainedItems(): readonly SteeringMailItem<T>[] {
    return this.drainedItems;
  }

  public pause(): void {
    if (this._phase !== 'closed') {
      this._phase = 'paused';
    }
  }

  public resume(): void {
    if (this._phase === 'paused') {
      this._phase = 'accepting';
    }
  }

  /**
   * Seals the gate permanently and returns any unconsumed items (`withdrawnMail`)
   * so they fall back cleanly to the session's foreground queue.
   */
  public close(): SteeringMailItem<T>[] {
    this._phase = 'closed';
    this.onAdmit = undefined;
    if (this.buffer.length === 0) {
      return [];
    }
    return this.buffer.splice(0, this.buffer.length);
  }
}
