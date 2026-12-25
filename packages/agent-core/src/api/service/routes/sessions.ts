/**
 * Session inspection and checkpoint resume endpoints:
 * - `GET /v1/sessions/:sessionId`
 * - `POST /v1/sessions/:sessionId/resume`
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ReasoningEffort } from '../../../types/providers.js';
import { ApiHttpError, readJsonBody, sendJson } from '../middleware.js';
import type { AgentApiServiceContext } from '../types.js';
import { executeChatRun } from './chat.js';

interface SessionResumeRequestBody {
  readonly input?: string;
  readonly model?: string;
  readonly fallback_model?: string;
  readonly reasoning_effort?: ReasoningEffort;
  readonly temperature?: number;
  readonly max_tokens?: number;
  readonly max_completion_tokens?: number;
  readonly max_turns?: number;
  readonly stream?: boolean;
  readonly include_agent_events?: boolean;
}

export async function handleGetSessionRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  sessionId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const checkpoint = await ctx.engine.checkpointStore.load(sessionId);
  if (!checkpoint) {
    throw new ApiHttpError(404, `Session checkpoint "${sessionId}" not found.`, {
      code: 'session_not_found',
      param: 'sessionId',
    });
  }

  sendJson(
    res,
    200,
    {
      sessionId: checkpoint.sessionId,
      turnCount: checkpoint.turnCount,
      totalUsage: checkpoint.tokenUsage,
      compaction: checkpoint.compaction,
      messageCount: checkpoint.messages.length,
      messages: checkpoint.messages,
      metadata: checkpoint.metadata,
    },
    corsHeaders,
  );
}

export async function handleResumeSessionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  sessionId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const checkpoint = await ctx.engine.checkpointStore.load(sessionId);
  if (!checkpoint) {
    throw new ApiHttpError(404, `Session checkpoint "${sessionId}" not found.`, {
      code: 'session_not_found',
      param: 'sessionId',
    });
  }

  const body = await readJsonBody<SessionResumeRequestBody>(req, ctx.maxBodyBytes);

  const savedTarget =
    typeof checkpoint.metadata.modelTarget === 'string'
      ? checkpoint.metadata.modelTarget
      : undefined;
  const catalogModels = body.model?.trim() || savedTarget
    ? []
    : await ctx.engine.catalog.listAllModels();
  const fallbackModel = catalogModels[0];
  const modelTarget =
    body.model?.trim() ||
    savedTarget ||
    (fallbackModel ? `${fallbackModel.provider}/${fallbackModel.id}` : '');

  if (!modelTarget) {
    throw new ApiHttpError(400, 'Cannot resume session without a model target.', {
      param: 'model',
    });
  }

  const headerAgentEvents =
    typeof req.headers['x-agent-events'] === 'string' &&
    req.headers['x-agent-events'].trim().toLowerCase() === 'true';
  const includeAgentEvents = body.include_agent_events === true || headerAgentEvents;

  await executeChatRun({
    ctx,
    req,
    res,
    corsHeaders,
    modelTarget,
    sessionId,
    resumeFromCheckpoint: true,
    inputText: typeof body.input === 'string' ? body.input : '',
    body: {
      model: modelTarget,
      fallback_model: body.fallback_model,
      reasoning_effort: body.reasoning_effort,
      temperature: body.temperature,
      max_tokens: body.max_tokens,
      max_completion_tokens: body.max_completion_tokens,
      max_turns: body.max_turns,
      stream: body.stream,
      include_agent_events: includeAgentEvents,
    },
    stream: body.stream === true,
    includeAgentEvents,
  });
}
