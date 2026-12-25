/**
 * Typed lifecycle hook engine supporting both in-process TypeScript handlers
 * and non-CLI HTTP webhook hooks (`fetch` POST with timeout).
 */

import type {
  HookContext,
  HookEvent,
  HookHandler,
  HookPayloadMap,
  HookRegistration,
  HookResult,
} from '../../types/skills.js';

export interface WebhookHookConfig<E extends HookEvent = HookEvent> {
  readonly id: string;
  readonly event: E;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly toolNameMatcher?: string;
  /** Optional custom fetch implementation (useful for unit tests). */
  readonly fetchImpl?: typeof fetch;
}

export interface PreToolUseOutcome {
  readonly decision: 'allow' | 'deny' | 'modify';
  readonly reason?: string;
  readonly updatedInput?: Record<string, unknown>;
  readonly additionalContext?: readonly string[];
}

export interface PostToolUseOutcome {
  readonly updatedContent?: string;
  readonly updatedIsError?: boolean;
  readonly updatedMetadata?: Readonly<Record<string, unknown>>;
  readonly additionalContext?: readonly string[];
}

function validateWebhookUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported webhook protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  return parsed.toString();
}

function matchesToolName(matcher: string | undefined, toolName: string | undefined): boolean {
  if (!matcher || matcher === '*') return true;
  if (!toolName) return false;
  if (matcher === toolName) return true;
  if (matcher.includes('*')) {
    const escaped = matcher.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(toolName);
  }
  return false;
}

export function createWebhookHookRegistration<E extends HookEvent>(
  config: WebhookHookConfig<E>,
): HookRegistration<E> {
  const safeUrl = validateWebhookUrl(config.url);
  const timeoutMs = config.timeoutMs ?? 10_000;
  const fetchImpl = config.fetchImpl ?? fetch;

  const handler: HookHandler<E> = async (context) => {
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`Webhook "${config.id}" timed out`)), timeoutMs)
        : undefined;
    timer?.unref?.();

    const onExternalAbort = (): void => controller.abort(context.signal?.reason);
    context.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const response = await fetchImpl(safeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...config.headers,
        },
        body: JSON.stringify({
          event: context.event,
          sessionId: context.sessionId,
          payload: context.payload,
          metadata: context.metadata,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        return undefined;
      }

      const text = await response.text();
      if (!text.trim()) return undefined;
      return JSON.parse(text) as HookResult;
    } finally {
      if (timer) clearTimeout(timer);
      context.signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    id: config.id,
    event: config.event,
    toolNameMatcher: config.toolNameMatcher,
    handler,
  };
}

export class HookRunner {
  private readonly registrations = new Map<string, HookRegistration<any>>();

  public constructor(initial: readonly HookRegistration<any>[] = []) {
    for (const reg of initial) {
      this.register(reg);
    }
  }

  public register<E extends HookEvent>(registration: HookRegistration<E>): this {
    this.registrations.set(registration.id, registration);
    return this;
  }

  public registerWebhook<E extends HookEvent>(config: WebhookHookConfig<E>): this {
    return this.register(createWebhookHookRegistration(config));
  }

  public unregister(id: string): boolean {
    return this.registrations.delete(id);
  }

  public list(event?: HookEvent): HookRegistration<any>[] {
    const all = Array.from(this.registrations.values());
    return event ? all.filter((r) => r.event === event) : all;
  }

  public async run<E extends HookEvent>(
    event: E,
    context: Omit<HookContext<E>, 'event'>,
    toolName?: string,
  ): Promise<HookResult[]> {
    const results: HookResult[] = [];
    const matching = this.list(event).filter((r) =>
      matchesToolName(r.toolNameMatcher, toolName),
    );

    for (const reg of matching) {
      const outcome = await reg.handler({
        event,
        ...context,
      });
      if (outcome) {
        results.push(outcome);
      }
    }

    return results;
  }

  public async runPreToolUse(
    context: {
      readonly sessionId: string;
      readonly payload: HookPayloadMap['pre_tool_use'];
      readonly signal?: AbortSignal;
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
  ): Promise<PreToolUseOutcome> {
    let currentInput = context.payload.toolCall.input;
    let modified = false;
    const additionalContext: string[] = [];

    const matching = this.list('pre_tool_use').filter((r) =>
      matchesToolName(r.toolNameMatcher, context.payload.toolCall.name),
    );

    for (const reg of matching) {
      const outcome = await reg.handler({
        event: 'pre_tool_use',
        sessionId: context.sessionId,
        signal: context.signal,
        metadata: context.metadata,
        payload: {
          ...context.payload,
          toolCall: {
            ...context.payload.toolCall,
            input: currentInput,
          },
        },
      });

      if (!outcome) continue;
      if (outcome.additionalContext) {
        additionalContext.push(outcome.additionalContext);
      }
      if (outcome.decision === 'deny') {
        return {
          decision: 'deny',
          reason: outcome.reason ?? `Blocked by hook "${reg.id}".`,
          additionalContext: additionalContext.length > 0 ? additionalContext : undefined,
        };
      }
      if (outcome.decision === 'modify' && outcome.updatedInput !== undefined) {
        currentInput = outcome.updatedInput;
        modified = true;
      }
    }

    return {
      decision: modified ? 'modify' : 'allow',
      updatedInput: modified ? currentInput : undefined,
      additionalContext: additionalContext.length > 0 ? additionalContext : undefined,
    };
  }

  public async runPostToolUse(
    context: {
      readonly sessionId: string;
      readonly payload: HookPayloadMap['post_tool_use'];
      readonly signal?: AbortSignal;
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
  ): Promise<PostToolUseOutcome> {
    let updatedContent: string | undefined;
    let updatedIsError: boolean | undefined;
    let updatedMetadata: Readonly<Record<string, unknown>> | undefined;
    const additionalContext: string[] = [];

    const matching = this.list('post_tool_use').filter((r) =>
      matchesToolName(r.toolNameMatcher, context.payload.toolCall.name),
    );

    for (const reg of matching) {
      const effectiveResult = {
        ...context.payload.toolResult,
        content: updatedContent ?? context.payload.toolResult.content,
        isError: updatedIsError ?? context.payload.toolResult.isError,
        metadata: updatedMetadata ?? context.payload.toolResult.metadata,
      };

      const outcome = await reg.handler({
        event: 'post_tool_use',
        sessionId: context.sessionId,
        signal: context.signal,
        metadata: context.metadata,
        payload: {
          ...context.payload,
          toolResult: effectiveResult,
        },
      });

      if (!outcome) continue;
      if (outcome.additionalContext) {
        additionalContext.push(outcome.additionalContext);
      }
      if (outcome.updatedContent !== undefined) {
        updatedContent = outcome.updatedContent;
      }
      if (outcome.updatedIsError !== undefined) {
        updatedIsError = outcome.updatedIsError;
      }
      if (outcome.updatedMetadata !== undefined) {
        updatedMetadata = outcome.updatedMetadata;
      }
    }

    return {
      updatedContent,
      updatedIsError,
      updatedMetadata,
      additionalContext: additionalContext.length > 0 ? additionalContext : undefined,
    };
  }
}
