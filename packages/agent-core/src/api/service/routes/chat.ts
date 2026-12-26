/**
 * `POST /v1/chat/completions` — OpenAI Chat Completions compatible route
 * supporting synchronous JSON, standard SSE `chat.completion.chunk` streaming,
 * optional `event: agent.*` SSE multiplexing, stateful `session_id` resume,
 * request-scoped `custom_agents`, and HTTP disconnect cancellation.
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentDefinition } from '../../../coordinator/types.js';
import {
  DEFAULT_MAX_TURNS,
  type LoopEvent,
  type LoopTerminalResult,
} from '../../../loop/queryLoop.js';
import { selectPreferredModel } from '../../../providers/catalog.js';
import type { ContentBlock, Message } from '../../../types/messages.js';
import { buildAttachmentContext } from '../files.js';
import { resolveTurnLocationForHttp } from './location.js';
import {
  ApiHttpError,
  applyHeaders,
  readJsonBody,
  sendJson,
} from '../middleware.js';
import {
  createStreamChunkMapperState,
  formatSseFrame,
  loopEventToAgentSse,
  loopEventToOpenAiChunks,
  mapOpenAiMessagesToHarness,
  mapTerminalReasonToFinishReason,
  mapUsageToOpenAi,
  terminalResultToOpenAiCompletion,
} from '../openaiMapper.js';
import type {
  AgentApiServiceContext,
  OpenAIChatCompletionRequest,
  OpenAICustomAgentInput,
} from '../types.js';

async function resolveDefaultModelTarget(
  ctx: AgentApiServiceContext,
  requested?: string,
): Promise<string> {
  const candidate = requested?.trim();
  if (candidate && candidate.length > 0) {
    return candidate;
  }
  const models = await ctx.engine.catalog.listAllModels();
  const preferred = selectPreferredModel(models);
  if (preferred) {
    return `${preferred.provider}/${preferred.id}`;
  }
  throw new ApiHttpError(400, 'Missing required field "model".', {
    param: 'model',
    code: 'missing_model',
  });
}

function registerInlineCustomAgents(
  ctx: AgentApiServiceContext,
  inputs?: readonly OpenAICustomAgentInput[],
): () => void {
  if (!inputs || inputs.length === 0 || !ctx.subagentRegistry) {
    return () => {};
  }

  const registry = ctx.subagentRegistry;
  const previouslyExisting = new Map<string, AgentDefinition | undefined>();

  for (const item of inputs) {
    if (!item.agentType || !item.whenToUse || !item.systemPrompt) {
      throw new ApiHttpError(
        400,
        'Each custom_agents entry requires "agentType", "whenToUse", and "systemPrompt".',
        { param: 'custom_agents' },
      );
    }
    if (!previouslyExisting.has(item.agentType)) {
      previouslyExisting.set(item.agentType, registry.get(item.agentType));
    }
    registry.registerAgent({
      agentType: item.agentType,
      whenToUse: item.whenToUse,
      systemPrompt: item.systemPrompt,
      tools: item.tools ?? ['read', 'glob', 'grep'],
      disallowedTools: item.disallowedTools,
      model: item.model,
      reasoningEffort: item.reasoningEffort,
      maxTurns: item.maxTurns,
      skills: item.skills,
      sourceTier: 'api',
    });
  }

  return () => {
    for (const [agentType, prev] of previouslyExisting.entries()) {
      if (prev) {
        registry.registerAgent(prev);
      } else {
        registry.unregisterAgent(agentType);
      }
    }
  };
}

export async function executeChatRun(params: {
  readonly ctx: AgentApiServiceContext;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly corsHeaders: Readonly<Record<string, string>>;
  readonly modelTarget: string;
  readonly sessionId: string;
  readonly resumeFromCheckpoint: boolean;
  readonly inputText: string;
  readonly overrideContent?: readonly ContentBlock[];
  readonly initialMessages?: ReturnType<typeof mapOpenAiMessagesToHarness>['messages'];
  readonly additionalSystemPrompt?: string;
  readonly body: Partial<OpenAIChatCompletionRequest>;
  readonly stream: boolean;
  readonly includeAgentEvents: boolean;
  readonly cleanup?: () => void;
}): Promise<void> {
  const {
    ctx,
    req,
    res,
    corsHeaders,
    modelTarget,
    sessionId,
    resumeFromCheckpoint,
    inputText,
    initialMessages,
    additionalSystemPrompt,
    body,
    stream,
    includeAgentEvents,
    cleanup,
  } = params;

  const controller = new AbortController();
  const handleDisconnect = (): void => {
    if (!res.writableEnded && !controller.signal.aborted) {
      controller.abort(new Error('HTTP client disconnected'));
    }
  };
  req.on('close', handleDisconnect);
  res.on('close', handleDisconnect);

  const completionId = `chatcmpl_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const maxOutputTokens = body.max_completion_tokens ?? body.max_tokens;

  try {
    // `turnCount` is cumulative across a resumed session, while `max_turns` is a
    // per-request budget: offset it so long conversations keep working.
    const priorTurns = resumeFromCheckpoint
      ? ((await ctx.engine.checkpointStore.load(sessionId))?.turnCount ?? 0)
      : 0;

    const { userTimezone, userLocation } = await resolveTurnLocationForHttp({
      req,
      ctx,
      bodyUser: body.user,
      isGroup: body.metadata?.isGroup === true,
    });

    const generator = resumeFromCheckpoint
      ? ctx.engine.resume(sessionId, inputText || undefined, {
          overrideContent: params.overrideContent,
          model: modelTarget,
          fallbackModel: body.fallback_model,
          reasoningEffort: body.reasoning_effort,
          temperature: body.temperature,
          maxOutputTokens,
          maxTurns: priorTurns + (body.max_turns ?? DEFAULT_MAX_TURNS),
          additionalSystemPrompt,
          userTimezone,
          userLocation,
          signal: controller.signal,
        })
      : ctx.engine.run({
          sessionId,
          input: inputText,
          initialMessages,
          additionalSystemPrompt,
          model: modelTarget,
          fallbackModel: body.fallback_model,
          reasoningEffort: body.reasoning_effort,
          temperature: body.temperature,
          maxOutputTokens,
          maxTurns: body.max_turns,
          userTimezone,
          userLocation,
          metadata: {
            ...(body.metadata ?? {}),
            ...(body.user ? { user: body.user } : {}),
            sessionId,
          },
          signal: controller.signal,
        });

    if (!stream) {
      let terminal: LoopTerminalResult | undefined;
      while (true) {
        const next = await generator.next();
        if (next.done) {
          terminal = next.value;
          break;
        }
      }

      const completion = terminalResultToOpenAiCompletion({
        id: completionId,
        created,
        model: modelTarget,
        result: terminal,
        sessionId,
      });

      sendJson(res, 200, completion, corsHeaders);
      return;
    }

    // Streaming SSE response
    applyHeaders(res, corsHeaders);
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-session-id', sessionId);
    res.flushHeaders?.();

    const chunkState = createStreamChunkMapperState(completionId, created, modelTarget);
    let terminal: LoopTerminalResult | undefined;

    while (true) {
      if (controller.signal.aborted || res.writableEnded) {
        await generator.return(undefined as never).catch(() => undefined);
        return;
      }

      const next = await generator.next();
      if (next.done) {
        terminal = next.value;
        break;
      }

      const event: LoopEvent = next.value;

      // 1. Standard OpenAI `chat.completion.chunk` frames
      const openAiChunks = loopEventToOpenAiChunks(event, chunkState);
      for (const frame of openAiChunks) {
        if (!res.writableEnded) {
          res.write(formatSseFrame(frame));
        }
      }

      // 2. Named `event: agent.*` SSE extensions (opt-in)
      if (includeAgentEvents) {
        const agentSse = loopEventToAgentSse(event);
        if (agentSse && !res.writableEnded) {
          res.write(formatSseFrame(agentSse.data as object, agentSse.event));
        }
      }
    }

    if (!res.writableEnded && terminal) {
      const usage = mapUsageToOpenAi(terminal.state.tokenUsage);
      const finishReason = mapTerminalReasonToFinishReason(terminal.reason, false);
      res.write(
        formatSseFrame({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: modelTarget,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: finishReason,
            },
          ],
          usage,
        }),
      );
      res.write(formatSseFrame('[DONE]'));
      res.end();
    }
  } finally {
    req.off('close', handleDisconnect);
    res.off('close', handleDisconnect);
    cleanup?.();
  }
}

export async function handleChatCompletionsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const body = await readJsonBody<Partial<OpenAIChatCompletionRequest>>(req, ctx.maxBodyBytes);

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new ApiHttpError(400, '"messages" must be a non-empty array.', {
      param: 'messages',
      code: 'invalid_messages',
    });
  }

  const modelTarget = await resolveDefaultModelTarget(ctx, body.model);
  const headerSessionId =
    typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'].trim() : '';
  const sessionId =
    typeof body.session_id === 'string' && body.session_id.trim().length > 0
      ? body.session_id.trim()
      : headerSessionId || `sess_${randomUUID().slice(0, 12)}`;

  const headerAgentEvents =
    typeof req.headers['x-agent-events'] === 'string' &&
    req.headers['x-agent-events'].trim().toLowerCase() === 'true';
  const includeAgentEvents = body.include_agent_events === true || headerAgentEvents;
  const stream = body.stream === true;

  const mapped = mapOpenAiMessagesToHarness(body.messages);
  let initialMessages: readonly Message[] = mapped.messages;
  let overrideContent: ContentBlock[] | undefined;

  if (Array.isArray(body.attachments) && body.attachments.length > 0) {
    const slash = modelTarget.indexOf('/');
    const providerId = slash === -1 ? '' : modelTarget.slice(0, slash);
    const modelId = slash === -1 ? modelTarget : modelTarget.slice(slash + 1);
    const modelInfo =
      providerId && ctx.engine.catalog
        ? await ctx.engine.catalog.resolveModel(providerId as never, modelId).catch(() => undefined)
        : undefined;
    const visionEnabled = modelInfo?.capabilities.vision !== false;
    const attachmentBlocks = await buildAttachmentContext({
      attachments: body.attachments,
      env: ctx.engine.env,
      stateEnv: ctx.engine.stateEnv,
      activeModelTarget: modelTarget,
      visionEnabled,
    });
    if (attachmentBlocks.length > 0) {
      const nextMessages = [...mapped.messages];
      const lastIdx = nextMessages.length - 1;
      const lastMsg = nextMessages[lastIdx];
      if (lastMsg && lastMsg.role === 'user') {
        const combined: ContentBlock[] = [...attachmentBlocks, ...lastMsg.content];
        nextMessages[lastIdx] = { ...lastMsg, content: combined };
        overrideContent = combined;
      } else {
        const combined: ContentBlock[] = [
          ...attachmentBlocks,
          ...(mapped.lastUserText ? [{ type: 'text' as const, text: mapped.lastUserText }] : []),
        ];
        nextMessages.push({
          id: `msg_att_${Date.now()}`,
          role: 'user',
          content: combined,
          timestamp: Date.now(),
        });
        overrideContent = combined;
      }
      initialMessages = nextMessages;
    }
  }

  const existingCheckpoint =
    body.session_id || headerSessionId
      ? await ctx.engine.checkpointStore.load(sessionId)
      : null;

  const cleanupAgents = registerInlineCustomAgents(ctx, body.custom_agents);

  await executeChatRun({
    ctx,
    req,
    res,
    corsHeaders,
    modelTarget,
    sessionId,
    resumeFromCheckpoint: Boolean(existingCheckpoint && (mapped.lastUserText || overrideContent)),
    inputText: mapped.lastUserText,
    overrideContent,
    initialMessages,
    additionalSystemPrompt: mapped.systemPrompt,
    body,
    stream,
    includeAgentEvents,
    cleanup: cleanupAgents,
  });
}
