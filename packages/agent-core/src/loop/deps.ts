/**
 * Injectable I/O dependency seam for `queryLoop`.
 *
 * Mirrors the reference repository's `QueryDeps` pattern so unit tests can
 * supply deterministic clocks, UUIDs, sleeps, loggers, and provider calls
 * without monkey-patching modules.
 */

import { randomUUID } from 'node:crypto';
import type { ProviderRegistry } from '../providers/index.js';
import type { LLMStreamParams, ProviderId, StreamChunk } from '../types/providers.js';
import { sleepWithAbort } from '../providers/types.js';

export interface LoopLogger {
  debug?(message: string, data?: Readonly<Record<string, unknown>>): void;
  warn?(message: string, data?: Readonly<Record<string, unknown>>): void;
  error?(message: string, data?: Readonly<Record<string, unknown>>): void;
}

export type LoopProviderCall = (
  target: string,
  params: Omit<LLMStreamParams, 'config'> & {
    readonly config: Omit<LLMStreamParams['config'], 'provider' | 'model'> & {
      readonly provider?: ProviderId;
      readonly model?: string;
    };
  },
) => AsyncIterable<StreamChunk>;

export interface LoopDeps {
  readonly now: () => number;
  readonly uuid: () => string;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly logger: LoopLogger;
  readonly providerCall: LoopProviderCall;
}

const NOOP_LOGGER: LoopLogger = {};

export function createProductionLoopDeps(
  providerRegistry: ProviderRegistry,
  overrides: Partial<LoopDeps> = {},
): LoopDeps {
  return {
    now: overrides.now ?? (() => Date.now()),
    uuid: overrides.uuid ?? (() => randomUUID()),
    sleep: overrides.sleep ?? sleepWithAbort,
    logger: overrides.logger ?? NOOP_LOGGER,
    providerCall:
      overrides.providerCall ??
      ((target, params) => providerRegistry.stream(target, params)),
  };
}
