/**
 * Runtime extension registration endpoints:
 * - `GET / POST / DELETE /v1/extensions/plugins`
 * - `GET / POST / DELETE /v1/extensions/skills`
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseSkillMarkdown } from '../../../extensions/skills/parser.js';
import type { WebhookHookManifestEntry } from '../../../extensions/plugins/loader.js';
import type {
  McpServerConfig,
  PluginManifest,
  SkillDefinition,
} from '../../../types/skills.js';
import {
  ApiHttpError,
  readJsonBody,
  sendJson,
  validateExtensionUrl,
} from '../middleware.js';
import type { AgentApiServiceContext } from '../types.js';

interface CreatePluginBody {
  readonly id?: string;
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly mcpServers?: readonly McpServerConfig[];
  readonly webhooks?: readonly WebhookHookManifestEntry[];
  readonly agents?: PluginManifest['agents'];
  readonly skills?: readonly {
    readonly id?: string;
    readonly name?: string;
    readonly description?: string;
    readonly trigger?: string;
    readonly promptTemplate?: string;
    readonly markdown?: string;
  }[];
  readonly connectMcp?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface CreateSkillBody {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly trigger?: string;
  readonly triggers?: readonly string[];
  readonly promptTemplate?: string;
  readonly tags?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly markdown?: string;
  readonly source?: string;
}

function parseOrBuildSkill(body: CreateSkillBody): SkillDefinition {
  if (typeof body.markdown === 'string' && body.markdown.trim().length > 0) {
    const slug = body.id?.trim() || body.name?.trim() || 'api-skill';
    const parsed = parseSkillMarkdown(body.markdown, {
      fallbackName: slug,
      source: body.source ?? 'api',
    });
    return body.id?.trim()
      ? { ...parsed, id: body.id.trim() }
      : parsed;
  }

  const name = body.name?.trim();
  const description = body.description?.trim();
  const promptTemplate = body.promptTemplate?.trim();
  if (!name || !description || !promptTemplate) {
    throw new ApiHttpError(
      400,
      'Skill payload requires either "markdown" or "name", "description", and "promptTemplate".',
      { code: 'invalid_skill_payload' },
    );
  }

  const id = body.id?.trim() || name;
  return {
    id,
    trigger: body.trigger?.trim() || id,
    frontmatter: {
      name,
      description,
      triggers: body.triggers,
      tags: body.tags,
      allowedTools: body.allowedTools,
    },
    promptTemplate,
    source: body.source ?? 'api',
  };
}

export async function handleListPluginsRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const plugins = ctx.engine.extensions.listPlugins().map((p) => ({
    id: p.id,
    name: p.name,
    version: p.version,
    description: p.description,
    skillsCount: p.skills?.length ?? 0,
    agentsCount: p.agents?.length ?? 0,
    mcpServers: p.mcpServers?.map((s) => ({
      name: s.name,
      transport: s.transport,
      url: s.url,
      disabled: s.disabled ?? false,
    })),
    metadata: p.metadata,
  }));

  sendJson(res, 200, { object: 'list', data: plugins }, corsHeaders);
}

export async function handleCreatePluginRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const body = await readJsonBody<CreatePluginBody>(req, ctx.maxBodyBytes);

  const id = body.id?.trim();
  const name = body.name?.trim() || id;
  if (!id || !name) {
    throw new ApiHttpError(400, 'Plugin payload requires a non-empty "id".', {
      param: 'id',
    });
  }

  if (body.mcpServers) {
    for (const server of body.mcpServers) {
      if (server.url) {
        validateExtensionUrl(server.url, ctx.allowPrivateExtensionUrls);
      }
    }
  }

  if (body.webhooks) {
    for (const hook of body.webhooks) {
      validateExtensionUrl(hook.url, ctx.allowPrivateExtensionUrls);
    }
  }

  const parsedSkills: SkillDefinition[] = (body.skills ?? []).map((s, idx) =>
    parseOrBuildSkill({
      ...s,
      id: s.id ?? `${id}:skill-${idx}`,
      source: `plugin:${id}`,
    }),
  );

  const manifest: PluginManifest = {
    id,
    name,
    version: body.version?.trim() || '1.0.0',
    description: body.description,
    skills: parsedSkills.length > 0 ? parsedSkills : undefined,
    agents: body.agents,
    mcpServers: body.mcpServers,
    metadata: body.metadata,
  };

  const result = await ctx.engine.extensions.registerPlugin(manifest, {
    connectMcp: body.connectMcp,
    webhooks: body.webhooks,
  });

  if (manifest.agents && ctx.subagentRegistry) {
    ctx.subagentRegistry.registerPluginAgents(manifest);
  }

  if (ctx.engine.extensions.listSkills().length > 0 && !ctx.engine.toolRegistry.has('skill')) {
    ctx.engine.extensions.registerSkillTool(ctx.engine.toolRegistry);
  }

  sendJson(res, 201, { plugin: manifest.id, registration: result }, corsHeaders);
}

export async function handleDeletePluginRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  pluginId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const existing = ctx.engine.extensions.getPlugin(pluginId);
  if (!existing) {
    throw new ApiHttpError(404, `Plugin "${pluginId}" not found.`, {
      param: 'pluginId',
      code: 'plugin_not_found',
    });
  }

  if (existing.agents && ctx.subagentRegistry) {
    for (const agent of existing.agents) {
      ctx.subagentRegistry.unregisterAgent(agent.agentType);
    }
  }

  ctx.engine.extensions.unregisterPlugin(pluginId);
  sendJson(res, 200, { deleted: true, id: pluginId }, corsHeaders);
}

export async function handleListSkillsRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const skills = ctx.engine.extensions.listSkills().map((s) => ({
    id: s.id,
    trigger: s.trigger,
    name: s.frontmatter.name,
    description: s.frontmatter.description,
    tags: s.frontmatter.tags ?? [],
    source: s.source,
  }));

  sendJson(res, 200, { object: 'list', data: skills }, corsHeaders);
}

export async function handleCreateSkillRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const body = await readJsonBody<CreateSkillBody>(req, ctx.maxBodyBytes);
  const skill = parseOrBuildSkill(body);

  ctx.engine.extensions.registerSkill(skill);
  if (!ctx.engine.toolRegistry.has('skill')) {
    ctx.engine.extensions.registerSkillTool(ctx.engine.toolRegistry);
  }

  sendJson(
    res,
    201,
    {
      skill: {
        id: skill.id,
        trigger: skill.trigger,
        name: skill.frontmatter.name,
        description: skill.frontmatter.description,
      },
    },
    corsHeaders,
  );
}

export async function handleDeleteSkillRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  skillId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const removed = ctx.engine.extensions.unregisterSkill(skillId);
  if (!removed) {
    throw new ApiHttpError(404, `Skill "${skillId}" not found.`, {
      param: 'skillId',
      code: 'skill_not_found',
    });
  }

  sendJson(res, 200, { deleted: true, id: skillId }, corsHeaders);
}
