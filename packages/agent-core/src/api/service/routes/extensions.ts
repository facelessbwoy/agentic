/**
 * Runtime extension registration endpoints:
 * - `GET / POST / DELETE /v1/extensions/plugins`
 * - `GET / POST / DELETE /v1/extensions/skills`
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MARKETPLACE_SOURCE_IDS,
  installSkillFromMarketplace,
  type SkillMarketplaceSourceId,
} from '../../../extensions/skills/marketplace.js';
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
  await ctx.engine.initializeWorkspace();
  const skills = ctx.engine.extensions.listSkills().map((s) => ({
    id: s.id,
    trigger: s.trigger,
    name: s.frontmatter.name,
    description: s.frontmatter.description,
    argumentHint: s.frontmatter.argumentHint,
    tags: s.frontmatter.tags ?? [],
    source: s.source,
    baseDir: s.baseDir,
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

interface MarketplaceInstallBody {
  readonly skillId?: string;
  readonly source?: string;
}

function parseMarketplaceSourceParam(
  raw: string | null | undefined,
  allowAll: true,
): 'all' | SkillMarketplaceSourceId;
function parseMarketplaceSourceParam(
  raw: string | null | undefined,
  allowAll: false,
): SkillMarketplaceSourceId;
function parseMarketplaceSourceParam(
  raw: string | null | undefined,
  allowAll: boolean,
): 'all' | SkillMarketplaceSourceId {
  const normalized = (raw ?? (allowAll ? 'all' : '')).trim().toLowerCase();
  if (allowAll && (!normalized || normalized === 'all')) {
    return 'all';
  }
  if ((MARKETPLACE_SOURCE_IDS as readonly string[]).includes(normalized)) {
    return normalized as SkillMarketplaceSourceId;
  }
  throw new ApiHttpError(
    400,
    `Invalid marketplace source "${raw ?? ''}". Expected ${allowAll ? 'all, ' : ''}product, claude, or openai.`,
    { param: 'source', code: 'invalid_marketplace_source' },
  );
}

export async function handleMarketplaceSearchRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  await ctx.engine.initializeWorkspace();
  const url = new URL(req.url ?? '/', 'http://localhost');
  const query = url.searchParams.get('q') ?? '';
  const source = parseMarketplaceSourceParam(url.searchParams.get('source'), true);
  const rawLimit = Number(url.searchParams.get('limit') ?? '12');
  const limit = Number.isFinite(rawLimit) ? Math.min(30, Math.max(1, Math.floor(rawLimit))) : 12;

  const installedNames = new Set<string>();
  for (const s of ctx.engine.extensions.listSkills()) {
    installedNames.add(s.id.toLowerCase());
    installedNames.add(s.trigger.toLowerCase());
    installedNames.add(s.frontmatter.name.toLowerCase());
  }

  const { skills, errors } = await ctx.engine.marketplace.search({
    query,
    source,
    limit,
    installedNames,
  });

  sendJson(
    res,
    200,
    {
      object: 'list',
      query,
      source,
      data: skills,
      errors,
    },
    corsHeaders,
  );
}

export async function handleMarketplaceInstallRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  await ctx.engine.initializeWorkspace();
  const body = await readJsonBody<MarketplaceInstallBody>(req, ctx.maxBodyBytes);
  const skillId = body.skillId?.trim();
  if (!skillId) {
    throw new ApiHttpError(400, 'Marketplace install requires a non-empty "skillId".', {
      param: 'skillId',
      code: 'invalid_skill_id',
    });
  }
  const source = parseMarketplaceSourceParam(body.source, false);

  try {
    const installed = await installSkillFromMarketplace({
      marketplace: ctx.engine.marketplace,
      skillId,
      source,
      env: ctx.engine.env,
      extensions: ctx.engine.extensions,
    });

    sendJson(
      res,
      201,
      {
        installed: true,
        source: installed.source,
        baseDir: installed.installDir,
        filesWritten: installed.filesWritten,
        skill: {
          id: installed.skill.id,
          trigger: installed.skill.trigger,
          name: installed.skill.frontmatter.name,
          description: installed.skill.frontmatter.description,
          argumentHint: installed.skill.frontmatter.argumentHint,
          tags: installed.skill.frontmatter.tags ?? [],
          source: installed.skill.source,
          baseDir: installed.skill.baseDir,
        },
      },
      corsHeaders,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = /not found/i.test(message) ? 404 : 400;
    throw new ApiHttpError(status, message, { code: 'marketplace_install_failed' });
  }
}
