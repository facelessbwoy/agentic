/**
 * Health check and background maintenance endpoints:
 * - `GET /health`
 * - `POST /v1/heartbeat` (runs gated `MemoryManager.runAutoDream()`)
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  getConfiguredDefaultTimezone,
  normalizeIanaTimezone,
} from '../../../utils/timezone.js';
import { ApiHttpError, readJsonBody, sendJson } from '../middleware.js';
import type { AgentApiServiceContext } from '../types.js';

interface HeartbeatRequestBody {
  readonly model?: string;
  readonly sessionNotes?: readonly string[];
  readonly force?: boolean;
  readonly timezone?: string;
}

export async function handleHealthRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const providers = ctx.engine.providerRegistry.list().map((p) => p.id);
  const modelsCount = (await ctx.engine.catalog.listAllModels()).length;

  sendJson(
    res,
    200,
    {
      status: 'ok',
      version: ctx.version,
      uptimeMs: Date.now() - ctx.startedAt,
      providers,
      modelsCount,
    },
    corsHeaders,
  );
}

export async function handleHeartbeatRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const body = await readJsonBody<HeartbeatRequestBody>(req, ctx.maxBodyBytes);

  const catalogModels = body.model?.trim()
    ? []
    : await ctx.engine.catalog.listAllModels();
  const catalogFirst = catalogModels[0];
  const fallbackTarget = catalogFirst
    ? `${catalogFirst.provider}/${catalogFirst.id}`
    : `${ctx.engine.providerRegistry.list()[0]?.id ?? 'openai'}/default`;

  const target = body.model?.trim() || fallbackTarget;
  let resolved: ReturnType<typeof ctx.engine.providerRegistry.resolveTarget>;
  try {
    resolved = ctx.engine.providerRegistry.resolveTarget(target);
  } catch (err) {
    throw new ApiHttpError(
      400,
      err instanceof Error ? err.message : `Unable to resolve model "${target}".`,
      { param: 'model' },
    );
  }

  const notes = Array.isArray(body.sessionNotes)
    ? body.sessionNotes.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
    : [];

  const headerUser =
    typeof req.headers['x-user-id'] === 'string' && req.headers['x-user-id'].trim()
      ? req.headers['x-user-id'].trim()
      : 'web:owner';
  const storedLoc = await ctx.engine.locationStore?.getRecord(headerUser).catch(() => undefined);
  const timezone =
    normalizeIanaTimezone(body.timezone) ??
    storedLoc?.timezone ??
    getConfiguredDefaultTimezone();

  const result = await ctx.engine.memoryManager.runAutoDream({
    provider: resolved.provider,
    modelConfig: {
      provider: resolved.providerId,
      model: resolved.modelId,
    },
    sessionNotes: notes,
    timezone,
    force: body.force === true,
  });

  sendJson(
    res,
    200,
    {
      status: 'ok',
      dream: result,
    },
    corsHeaders,
  );
}
