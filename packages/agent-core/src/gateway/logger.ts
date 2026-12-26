/**
 * Structured, privacy-safe gateway logger and health/timing tracker.
 *
 * Redacts phone numbers / user JIDs and NEVER logs message bodies, API keys,
 * tokens, or auth credentials.
 */

import { randomBytes } from 'node:crypto';

export type GatewayLogLevel = 'info' | 'warn' | 'error';

export type GatewayLogEvent =
  | 'received'
  | 'dropped'
  | 'access_decision'
  | 'debounce_flush'
  | 'queued'
  | 'steered'
  | 'requeued'
  | 'turn_start'
  | 'model_request'
  | 'first_token'
  | 'tool_call'
  | 'reply_send'
  | 'turn_complete'
  | 'turn_timeout'
  | 'error'
  | 'presence_keepalive'
  | 'task_event';

export interface GatewayLogEntry {
  readonly ts: string;
  readonly level: GatewayLogLevel;
  readonly event: GatewayLogEvent;
  readonly corrId: string;
  readonly channelId?: string;
  readonly chatId?: string;
  readonly senderId?: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly durationMs?: number;
  readonly data?: Readonly<Record<string, string | number | boolean | undefined>>;
}

export interface GatewayErrorRecord {
  readonly ts: string;
  readonly corrId: string;
  readonly channelId?: string;
  readonly event: GatewayLogEvent;
  readonly message: string;
}

export interface GatewayTimingSummary {
  readonly count: number;
  readonly avgMs: number;
  readonly lastMs: number;
  readonly maxMs: number;
}

export interface GatewayHealthSnapshot {
  readonly healthy: boolean;
  readonly lastError?: GatewayErrorRecord;
  readonly recentErrorCount: number;
  readonly totalTurns: number;
  readonly failedTurns: number;
  readonly timedOutTurns: number;
  readonly lastTurnAt?: string;
  readonly timings: Readonly<{
    debounce?: GatewayTimingSummary;
    setup?: GatewayTimingSummary;
    ttft?: GatewayTimingSummary;
    tools?: GatewayTimingSummary;
    send?: GatewayTimingSummary;
    total?: GatewayTimingSummary;
  }>;
}

export type GatewayTimingKind = 'debounce' | 'setup' | 'ttft' | 'tools' | 'send' | 'total';

interface TimingBucket {
  count: number;
  sumMs: number;
  lastMs: number;
  maxMs: number;
}

export function createCorrelationId(prefix = 'gw'): string {
  return `${prefix}_${randomBytes(5).toString('hex')}`;
}

/**
 * Redacts phone numbers and numeric JIDs while preserving domain suffixes
 * (e.g. `256787400229@s.whatsapp.net` -> `256***229@s.whatsapp.net`).
 * Group JIDs (`@g.us`) are shortened consistently without leaking phone numbers.
 */
export function redactIdentifier(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0) {
    const userPart = trimmed.slice(0, atIdx);
    const domain = trimmed.slice(atIdx);
    if (domain === '@g.us') {
      return userPart.length > 6
        ? `${userPart.slice(0, 3)}***${userPart.slice(-3)}${domain}`
        : `***${domain}`;
    }
    const cleanUser = userPart.replace(/:.*$/, '');
    if (cleanUser.length <= 6) {
      return `***${domain}`;
    }
    return `${cleanUser.slice(0, 3)}***${cleanUser.slice(-3)}${domain}`;
  }

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 7) {
    if (digits.length <= 6) return '***';
    return `${digits.slice(0, 3)}***${digits.slice(-3)}`;
  }

  if (trimmed.length > 16) {
    return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
  }
  return trimmed;
}

const SECRET_VALUE_REGEX =
  /(sk-[a-zA-Z0-9_-]{8,}|AIza[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{12,}|Bearer\s+[a-zA-Z0-9._-]{8,}|[a-zA-Z0-9+/]{36,}={0,2})/g;

export function sanitizeLogMessage(raw: string): string {
  return raw
    .replace(SECRET_VALUE_REGEX, '[REDACTED]')
    .replace(/\b\+?\d{9,15}\b/g, (m) => redactIdentifier(m) ?? '***')
    .slice(0, 400);
}

export interface GatewayLoggerOptions {
  readonly sink?: (entry: GatewayLogEntry) => void;
  readonly maxErrors?: number;
}

export class GatewayLogger {
  private readonly sink?: (entry: GatewayLogEntry) => void;
  private readonly maxErrors: number;
  private readonly errors: GatewayErrorRecord[] = [];
  private readonly timingBuckets = new Map<GatewayTimingKind, TimingBucket>();
  private totalTurns = 0;
  private failedTurns = 0;
  private timedOutTurns = 0;
  private lastTurnAt?: string;

  public constructor(options: GatewayLoggerOptions = {}) {
    this.sink = options.sink;
    this.maxErrors = Math.max(5, options.maxErrors ?? 50);
  }

  public log(
    event: GatewayLogEvent,
    fields: {
      readonly corrId: string;
      readonly level?: GatewayLogLevel;
      readonly channelId?: string;
      readonly chatId?: string;
      readonly senderId?: string;
      readonly reason?: string;
      readonly detail?: string;
      readonly durationMs?: number;
      readonly data?: Readonly<Record<string, string | number | boolean | undefined>>;
    },
  ): GatewayLogEntry {
    const level: GatewayLogLevel =
      fields.level ?? (event === 'error' || event === 'turn_timeout' ? 'error' : 'info');
    const safeDetail = fields.detail ? sanitizeLogMessage(fields.detail) : undefined;
    const entry: GatewayLogEntry = {
      ts: new Date().toISOString(),
      level,
      event,
      corrId: fields.corrId,
      ...(fields.channelId ? { channelId: fields.channelId } : {}),
      ...(fields.chatId ? { chatId: redactIdentifier(fields.chatId) } : {}),
      ...(fields.senderId ? { senderId: redactIdentifier(fields.senderId) } : {}),
      ...(fields.reason ? { reason: fields.reason } : {}),
      ...(safeDetail ? { detail: safeDetail } : {}),
      ...(typeof fields.durationMs === 'number' ? { durationMs: Math.round(fields.durationMs) } : {}),
      ...(fields.data ? { data: fields.data } : {}),
    };

    if (event === 'turn_start') {
      this.totalTurns += 1;
      this.lastTurnAt = entry.ts;
    } else if (event === 'turn_timeout') {
      this.timedOutTurns += 1;
      this.failedTurns += 1;
      this.recordError(entry);
    } else if (event === 'error') {
      if (fields.reason === 'turn_error') {
        this.failedTurns += 1;
      }
      this.recordError(entry);
    }

    if (this.sink) {
      this.sink(entry);
    } else if (process.env.NODE_ENV !== 'test') {
      const line = JSON.stringify({ scope: 'gateway', ...entry });
      if (level === 'error') {
        console.error(line);
      } else if (level === 'warn') {
        console.warn(line);
      } else {
        console.log(line);
      }
    }

    return entry;
  }

  public recordTiming(kind: GatewayTimingKind, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const rounded = Math.round(durationMs);
    const existing = this.timingBuckets.get(kind);
    if (!existing) {
      this.timingBuckets.set(kind, { count: 1, sumMs: rounded, lastMs: rounded, maxMs: rounded });
    } else {
      existing.count += 1;
      existing.sumMs += rounded;
      existing.lastMs = rounded;
      if (rounded > existing.maxMs) existing.maxMs = rounded;
    }
  }

  private recordError(entry: GatewayLogEntry): void {
    this.errors.push({
      ts: entry.ts,
      corrId: entry.corrId,
      channelId: entry.channelId,
      event: entry.event,
      message: entry.detail ?? entry.reason ?? entry.event,
    });
    if (this.errors.length > this.maxErrors) {
      this.errors.splice(0, this.errors.length - this.maxErrors);
    }
  }

  public getRecentErrors(limit = 10): GatewayErrorRecord[] {
    return this.errors.slice(-Math.max(1, limit)).reverse();
  }

  public getHealthSnapshot(): GatewayHealthSnapshot {
    const summarize = (kind: GatewayTimingKind): GatewayTimingSummary | undefined => {
      const b = this.timingBuckets.get(kind);
      if (!b || b.count === 0) return undefined;
      return {
        count: b.count,
        avgMs: Math.round(b.sumMs / b.count),
        lastMs: b.lastMs,
        maxMs: b.maxMs,
      };
    };

    const lastError = this.errors[this.errors.length - 1];
    return {
      healthy: !lastError || (this.lastTurnAt !== undefined && this.lastTurnAt > lastError.ts),
      ...(lastError ? { lastError } : {}),
      recentErrorCount: this.errors.length,
      totalTurns: this.totalTurns,
      failedTurns: this.failedTurns,
      timedOutTurns: this.timedOutTurns,
      ...(this.lastTurnAt ? { lastTurnAt: this.lastTurnAt } : {}),
      timings: {
        debounce: summarize('debounce'),
        setup: summarize('setup'),
        ttft: summarize('ttft'),
        tools: summarize('tools'),
        send: summarize('send'),
        total: summarize('total'),
      },
    };
  }
}
