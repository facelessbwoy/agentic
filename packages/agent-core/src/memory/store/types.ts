/**
 * Pluggable durable memory contracts, 4-category taxonomy, index line/byte
 * capping helpers, and SystemPromptBuilder integration.
 *
 * Notice: No manual `remember` or `recall` AgentTools are defined. Memory is
 * maintained automatically through prompt injection and gated consolidation.
 */

import type { PromptSection } from '../../prompts/defaults.js';
import type { MemoryCategory } from '../../types/state.js';

export const MEMORY_INDEX_FILENAME = 'MEMORY.md';
export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_BYTES = 25_000;
export const DEFAULT_LOCK_TTL_MS = 60 * 60 * 1000; // 1 hour

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'user',
  'feedback',
  'project',
  'reference',
] as const;

export function parseMemoryCategory(raw: unknown): MemoryCategory | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return MEMORY_CATEGORIES.find((cat) => cat === normalized);
}

export interface ConsolidationState {
  readonly lastConsolidatedAt: number;
  readonly sessionsSinceLastConsolidation: number;
  readonly totalConsolidations?: number;
  readonly lastSummary?: string;
}

export interface ConsolidationLock {
  readonly ownerId: string;
  readonly acquiredAt: number;
  readonly expiresAt: number;
}

export function createInitialConsolidationState(): ConsolidationState {
  return {
    lastConsolidatedAt: 0,
    sessionsSinceLastConsolidation: 0,
    totalConsolidations: 0,
  };
}

export interface IndexTruncationResult {
  readonly content: string;
  readonly lineCount: number;
  readonly byteCount: number;
  readonly wasLineTruncated: boolean;
  readonly wasByteTruncated: boolean;
}

export function sanitizeTopicSlug(slug: string): string {
  const cleaned = slug
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!cleaned) {
    throw new Error(`Invalid memory topic slug: "${slug}".`);
  }
  return cleaned;
}

export function truncateMemoryIndex(
  raw: string,
  maxLines = MAX_INDEX_LINES,
  maxBytes = MAX_INDEX_BYTES,
): IndexTruncationResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      content: '',
      lineCount: 0,
      byteCount: 0,
      wasLineTruncated: false,
      wasByteTruncated: false,
    };
  }

  const lines = trimmed.split(/\r?\n/);
  const lineCount = lines.length;
  const byteCount = Buffer.byteLength(trimmed, 'utf8');
  const wasLineTruncated = lineCount > maxLines;
  const wasByteTruncated = byteCount > maxBytes;

  if (!wasLineTruncated && !wasByteTruncated) {
    return {
      content: trimmed,
      lineCount,
      byteCount,
      wasLineTruncated: false,
      wasByteTruncated: false,
    };
  }

  let candidate = wasLineTruncated ? lines.slice(0, maxLines).join('\n') : trimmed;
  if (Buffer.byteLength(candidate, 'utf8') > maxBytes) {
    // Cut on a clean line boundary under maxBytes.
    const candidateLines = candidate.split('\n');
    const kept: string[] = [];
    let runningBytes = 0;
    for (const line of candidateLines) {
      const addition = (kept.length === 0 ? 0 : 1) + Buffer.byteLength(line, 'utf8');
      if (runningBytes + addition > maxBytes) break;
      kept.push(line);
      runningBytes += addition;
    }
    candidate = kept.join('\n');
  }

  return {
    content: candidate,
    lineCount,
    byteCount,
    wasLineTruncated,
    wasByteTruncated,
  };
}

export function formatMemoryPromptSection(
  indexContent: string,
  options: { readonly maxLines?: number; readonly maxBytes?: number } = {},
): PromptSection {
  const maxLines = options.maxLines ?? MAX_INDEX_LINES;
  const maxBytes = options.maxBytes ?? MAX_INDEX_BYTES;
  const truncated = truncateMemoryIndex(indexContent, maxLines, maxBytes);
  if (!truncated.content) {
    return {
      id: 'durable_memory',
      title: 'Persistent Memory System',
      cacheable: false,
      order: 25,
      content: [
        'Persistent memory status: Active (no saved cross-session entries recorded yet for this workspace).',
        'Durable memories are organized into categories (`user`, `feedback`, `project`, `reference`) in `MEMORY.md` and topic files (capped at 200 lines / 25 KB), automatically consolidated after sessions via `autoDream`.',
        'There are no manual `remember` or `recall` tools — relevant cross-session facts are surfaced here automatically.',
      ].join('\n'),
    };
  }

  const notes: string[] = [];
  if (truncated.wasLineTruncated) {
    notes.push(`truncated from ${truncated.lineCount} to ${maxLines} lines`);
  }
  if (truncated.wasByteTruncated) {
    notes.push(`truncated from ${truncated.byteCount} to ${maxBytes} bytes`);
  }

  const warning =
    notes.length > 0
      ? `\n\n[Memory index notice: ${notes.join('; ')}. Keep MEMORY.md concise.]`
      : '';

  return {
    id: 'durable_memory',
    title: 'Persistent Memory System',
    cacheable: false,
    order: 25,
    content: [
      'Persistent memory status: Active (consolidated automatically via `autoDream`; categories: `user`, `feedback`, `project`, `reference` — non-derivable context only).',
      'Persistent Memory Index (`MEMORY.md`, capped at 200 lines / 25 KB):',
      '',
      truncated.content + warning,
    ].join('\n'),
  };
}

export interface MemoryStore {
  readIndex(): Promise<string>;
  writeIndex(content: string): Promise<IndexTruncationResult>;
  listTopics(): Promise<string[]>;
  readTopic(slug: string): Promise<string | null>;
  writeTopic(slug: string, content: string): Promise<void>;
  deleteTopic(slug: string): Promise<boolean>;
  getConsolidationState(): Promise<ConsolidationState>;
  setConsolidationState(state: ConsolidationState): Promise<void>;
  tryAcquireLock(ownerId: string, now?: number, ttlMs?: number): Promise<boolean>;
  releaseLock(ownerId: string): Promise<void>;
}
