/**
 * `GET /v1/models` — Exposes live `ModelCatalog` entries formatted in OpenAI's
 * `{ object: "list", data: [...] }` schema enriched with context window and
 * capability metadata.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../middleware.js';
import type {
  AgentApiServiceContext,
  OpenAIModelObject,
  OpenAIModelsListResponse,
} from '../types.js';

export async function handleModelsListRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const created = Math.floor(ctx.startedAt / 1000);
  const models = await ctx.engine.catalog.listAllModels();

  const data: OpenAIModelObject[] = models.map((m) => ({
    id: `${m.provider}/${m.id}`,
    object: 'model',
    created,
    owned_by: m.provider,
    provider: m.provider,
    display_name: m.displayName ?? m.id,
    ...(m.description ? { description: m.description } : {}),
    context_window: m.contextWindow,
    max_output_tokens: m.maxOutputTokens,
    capabilities: {
      streaming: true,
      tools: Boolean(m.capabilities.toolCall),
      vision: Boolean(m.capabilities.vision),
      reasoning: Boolean(m.capabilities.reasoning),
    },
  }));

  const payload: OpenAIModelsListResponse = {
    object: 'list',
    data,
  };

  sendJson(res, 200, payload, corsHeaders);
}
