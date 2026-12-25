/**
 * Phase 3: Unified ExtensionRegistry coordinating skills, plugins, remote HTTP
 * MCP servers, and typed lifecycle hooks across both workspace discovery
 * (`.agent/skills/`, `.agent/plugins/`) and programmatic API/UI registration.
 */

export const EXTENSIONS_MODULE_PHASE = 3 as const;

export * from './skills/parser.js';
export * from './skills/loader.js';
export * from './skills/skillTool.js';
export * from './skills/productSkills.js';
export * from './skills/marketplace.js';
export * from './skills/marketplaceTools.js';
export * from './plugins/mcpHttp.js';
export * from './plugins/loader.js';
export * from './hooks/runner.js';

import type { SkillCatalogEntry } from '../prompts/defaults.js';
import type { ToolRegistry } from '../tools/registry.js';
import type {
  HookEvent,
  HookRegistration,
  McpServerConfig,
  PluginManifest,
  SkillDefinition,
} from '../types/skills.js';
import type { AgentTool, ExecutionEnvironment } from '../types/tools.js';
import {
  DEFAULT_PLUGINS_DIR,
  loadPluginsFromEnvironment,
  type LoadPluginsResult,
  type WebhookHookManifestEntry,
} from './plugins/loader.js';
import {
  HttpMcpClient,
  loadRemoteMcpTools,
  type McpCallToolResult,
} from './plugins/mcpHttp.js';
import {
  DEFAULT_SKILLS_DIR,
  loadSkillsFromEnvironment,
  type LoadSkillsResult,
} from './skills/loader.js';
import { createSkillTool, type SkillToolInput, type SkillToolOutput } from './skills/skillTool.js';
import { HookRunner, type WebhookHookConfig } from './hooks/runner.js';

export interface ExtensionRegistryOptions {
  readonly toolRegistry?: ToolRegistry;
  readonly hookRunner?: HookRunner;
  readonly fetchImpl?: typeof fetch;
  readonly mcpTimeoutMs?: number;
}

export interface RegisterPluginOptions {
  /** Automatically discover and register tools from remote HTTP MCP servers (default: true). */
  readonly connectMcp?: boolean;
  /** Optional webhook hook entries bundled alongside a plugin manifest. */
  readonly webhooks?: readonly WebhookHookManifestEntry[];
  readonly signal?: AbortSignal;
}

export interface RegisterPluginResult {
  readonly pluginId: string;
  readonly skillsRegistered: number;
  readonly toolsRegistered: number;
  readonly hooksRegistered: number;
  readonly mcpErrors: readonly { readonly server: string; readonly error: string }[];
}

interface RegisteredPluginResources {
  readonly skillIds: string[];
  readonly toolNames: string[];
  readonly hookIds: string[];
}

export class ExtensionRegistry {
  private readonly skillsById = new Map<string, SkillDefinition>();
  private readonly pluginsById = new Map<string, PluginManifest>();
  private readonly pluginResources = new Map<string, RegisteredPluginResources>();
  private readonly fetchImpl?: typeof fetch;
  private readonly mcpTimeoutMs?: number;
  public readonly hooks: HookRunner;
  public readonly tools?: ToolRegistry;

  public constructor(options: ExtensionRegistryOptions = {}) {
    this.tools = options.toolRegistry;
    this.hooks = options.hookRunner ?? new HookRunner();
    this.fetchImpl = options.fetchImpl;
    this.mcpTimeoutMs = options.mcpTimeoutMs;
  }

  public registerSkill(skill: SkillDefinition): this {
    this.skillsById.set(skill.id.toLowerCase(), skill);
    return this;
  }

  public getSkill(nameOrTrigger: string): SkillDefinition | undefined {
    const key = nameOrTrigger.trim().toLowerCase();
    const direct = this.skillsById.get(key);
    if (direct) return direct;

    for (const skill of this.skillsById.values()) {
      if (skill.frontmatter.name.toLowerCase() === key) return skill;
      if (skill.trigger.toLowerCase() === key) return skill;
      if (skill.frontmatter.triggers?.some((t) => t.toLowerCase() === key)) return skill;
    }
    return undefined;
  }

  public unregisterSkill(nameOrId: string): boolean {
    const target = this.getSkill(nameOrId);
    if (!target) return false;
    return this.skillsById.delete(target.id.toLowerCase());
  }

  public listSkills(): SkillDefinition[] {
    return Array.from(this.skillsById.values()).sort((a, b) =>
      a.frontmatter.name.localeCompare(b.frontmatter.name),
    );
  }

  public getSkillCatalog(): SkillCatalogEntry[] {
    return this.listSkills().map((skill) => ({
      name: skill.frontmatter.name,
      description: skill.frontmatter.description,
      tags: skill.frontmatter.tags,
      argumentHint: skill.frontmatter.argumentHint,
      source: skill.source,
    }));
  }

  public createSkillTool(): AgentTool<SkillToolInput, SkillToolOutput> {
    return createSkillTool({
      getSkill: (name) => this.getSkill(name),
      listSkills: () => this.listSkills(),
    });
  }

  public registerSkillTool(toolRegistry?: ToolRegistry): AgentTool<SkillToolInput, SkillToolOutput> {
    const tool = this.createSkillTool();
    const target = toolRegistry ?? this.tools;
    target?.register(tool);
    return tool;
  }

  public async loadSkillsFromEnvironment(
    env: ExecutionEnvironment,
    skillsDir = DEFAULT_SKILLS_DIR,
  ): Promise<LoadSkillsResult> {
    const result = await loadSkillsFromEnvironment(env, skillsDir);
    for (const skill of result.skills) {
      this.registerSkill(skill);
    }
    return result;
  }

  public registerHook<E extends HookEvent>(registration: HookRegistration<E>): this {
    this.hooks.register(registration);
    return this;
  }

  public registerWebhook<E extends HookEvent>(config: WebhookHookConfig<E>): this {
    this.hooks.registerWebhook({
      ...config,
      fetchImpl: config.fetchImpl ?? this.fetchImpl,
    });
    return this;
  }

  public async connectMcpServer(
    config: McpServerConfig,
    options: {
      readonly namespace?: string;
      readonly toolRegistry?: ToolRegistry;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<AgentTool<Record<string, unknown>, McpCallToolResult>[]> {
    if (config.disabled) {
      return [];
    }
    const client = HttpMcpClient.fromConfig(config, {
      fetchImpl: this.fetchImpl,
      timeoutMs: this.mcpTimeoutMs,
    });
    const namespace = options.namespace ?? config.name;
    const remoteTools = await loadRemoteMcpTools(client, namespace, options.signal);
    const targetRegistry = options.toolRegistry ?? this.tools;
    if (targetRegistry) {
      for (const tool of remoteTools) {
        targetRegistry.register(tool);
      }
    }
    return remoteTools;
  }

  public async registerPlugin(
    manifest: PluginManifest,
    options: RegisterPluginOptions = {},
  ): Promise<RegisterPluginResult> {
    if (this.pluginsById.has(manifest.id)) {
      this.unregisterPlugin(manifest.id);
    }
    this.pluginsById.set(manifest.id, manifest);
    const resources: RegisteredPluginResources = {
      skillIds: [],
      toolNames: [],
      hookIds: [],
    };
    this.pluginResources.set(manifest.id, resources);

    let skillsRegistered = 0;
    let toolsRegistered = 0;
    let hooksRegistered = 0;
    const mcpErrors: { server: string; error: string }[] = [];

    if (manifest.skills) {
      for (const skill of manifest.skills) {
        this.registerSkill(skill);
        resources.skillIds.push(skill.id.toLowerCase());
        skillsRegistered++;
      }
    }

    if (manifest.tools && this.tools) {
      for (const tool of manifest.tools) {
        this.tools.register(tool);
        resources.toolNames.push(tool.name);
        toolsRegistered++;
      }
    }

    if (manifest.hooks) {
      for (const hook of manifest.hooks) {
        this.hooks.register(hook);
        resources.hookIds.push(hook.id);
        hooksRegistered++;
      }
    }

    if (options.webhooks) {
      for (const wh of options.webhooks) {
        const hookId = `${manifest.id}:${wh.id}`;
        this.registerWebhook({
          id: hookId,
          event: wh.event,
          url: wh.url,
          headers: wh.headers,
          timeoutMs: wh.timeoutMs,
          toolNameMatcher: wh.toolNameMatcher,
        });
        resources.hookIds.push(hookId);
        hooksRegistered++;
      }
    }

    if (options.connectMcp !== false && manifest.mcpServers) {
      for (const server of manifest.mcpServers) {
        if (server.disabled) continue;
        try {
          const namespace = `${manifest.id}_${server.name}`;
          const remoteTools = await this.connectMcpServer(server, {
            namespace,
            signal: options.signal,
          });
          for (const rt of remoteTools) {
            resources.toolNames.push(rt.name);
          }
          toolsRegistered += remoteTools.length;
        } catch (err) {
          mcpErrors.push({
            server: server.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      pluginId: manifest.id,
      skillsRegistered,
      toolsRegistered,
      hooksRegistered,
      mcpErrors,
    };
  }

  public unregisterPlugin(id: string): boolean {
    if (!this.pluginsById.has(id)) {
      return false;
    }
    const resources = this.pluginResources.get(id);
    if (resources) {
      for (const skillId of resources.skillIds) {
        this.skillsById.delete(skillId);
      }
      if (this.tools) {
        for (const toolName of resources.toolNames) {
          this.tools.unregister(toolName);
        }
      }
      for (const hookId of resources.hookIds) {
        this.hooks.unregister(hookId);
      }
      this.pluginResources.delete(id);
    }
    return this.pluginsById.delete(id);
  }

  public async loadPluginsFromEnvironment(
    env: ExecutionEnvironment,
    pluginsDir = DEFAULT_PLUGINS_DIR,
    options: { readonly connectMcp?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<{
    readonly loaded: LoadPluginsResult;
    readonly registrations: readonly RegisterPluginResult[];
  }> {
    const loaded = await loadPluginsFromEnvironment(env, pluginsDir);
    const registrations: RegisterPluginResult[] = [];
    for (const record of loaded.plugins) {
      const reg = await this.registerPlugin(record.manifest, {
        connectMcp: options.connectMcp,
        webhooks: record.webhooks,
        signal: options.signal,
      });
      registrations.push(reg);
    }
    return { loaded, registrations };
  }

  public getPlugin(id: string): PluginManifest | undefined {
    return this.pluginsById.get(id);
  }

  public listPlugins(): PluginManifest[] {
    return Array.from(this.pluginsById.values());
  }
}
