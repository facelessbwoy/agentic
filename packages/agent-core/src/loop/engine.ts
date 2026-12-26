/**
 * High-level `AgentEngine` facade tying together all `@harness/agent-core`
 * subsystems:
 * - `ProviderRegistry` & `ModelCatalog` (Phase 5A)
 * - `ToolRegistry` & `ExecutionEnvironment` (Phase 2)
 * - `SystemPromptBuilder`, `ExtensionRegistry`, `HookRunner` (Phase 3)
 * - `MemoryManager` & `autoDream` (Phase 4)
 * - `CheckpointStore` & `queryLoop` (Phase 5B)
 */

import {
  DEFAULT_PRODUCT_SKILL_IDS,
  ExtensionRegistry,
  SkillMarketplaceRegistry,
  createFindSkillsTool,
  createInstallSkillTool,
  getBuiltInProductSkill,
} from '../extensions/index.js';
import type { HookRunner } from '../extensions/hooks/runner.js';
import type { AutoDreamResult } from '../memory/dream/autoDream.js';
import { EnvMemoryStore, MemoryManager } from '../memory/index.js';
import {
  DEFAULT_WORKSPACE_INSTRUCTIONS_PATH,
  SystemPromptBuilder,
} from '../prompts/builder.js';
import type { PromptSection, PromptUserLocation, RuntimeEnvironmentMeta } from '../prompts/defaults.js';
import type { ModelCatalog, ProviderRegistry } from '../providers/index.js';
import { buildWebSearchPrompt } from '../tools/primitives/web-search/prompt.js';
import {
  getConfiguredDefaultTimezone,
  normalizeIanaTimezone,
} from '../utils/timezone.js';
import { UserLocationStore } from '../utils/userLocation.js';
import {
  createTextMessage,
  extractTextContent,
  type ContentBlock,
  type Message,
} from '../types/messages.js';
import type { ReasoningEffort } from '../types/providers.js';
import {
  createInitialLoopState,
  type CheckpointStore,
  type LoopState,
} from '../types/state.js';
import type { ExecutionEnvironment } from '../types/tools.js';
import { InMemoryExecutionEnvironment } from '../tools/environments/memory.js';
import { ToolRegistry, type AnyAgentTool } from '../tools/registry.js';
import { EnvCheckpointStore } from './checkpoint.js';
import type { LoopDeps } from './deps.js';
import type { SteeringGateDrainSource } from '../gateway/lanes.js';
import {
  queryLoop,
  type LoopEvent,
  type LoopTerminalReason,
  type LoopTerminalResult,
  type QueryLoopParams,
} from './queryLoop.js';

export interface AgentEngineOptions {
  readonly providerRegistry: ProviderRegistry;
  readonly catalog?: ModelCatalog;
  readonly toolRegistry: ToolRegistry;
  readonly extensions?: ExtensionRegistry;
  readonly marketplace?: SkillMarketplaceRegistry;
  /** Pre-install default native product skills (e.g., `platform-guide`) on initializeWorkspace (default: true). */
  readonly installDefaultProductSkills?: boolean;
  readonly hookRunner?: HookRunner;
  readonly memoryManager?: MemoryManager;
  readonly env: ExecutionEnvironment;
  /** Separate execution environment for runtime checkpoints, memory, and spilled tool outputs. */
  readonly stateEnv?: ExecutionEnvironment;
  readonly checkpointStore?: CheckpointStore;
  readonly locationStore?: UserLocationStore;
  /** Auto-load `.agent/AGENTS.md`, `.agent/skills/`, and `.agent/plugins/` on first run (default: true). */
  readonly autoLoadWorkspace?: boolean;
  readonly workspaceInstructionsPath?: string;
  readonly workspaceInstructionsOverride?: string;
  readonly runtimeMeta?: RuntimeEnvironmentMeta;
  readonly defaultModelTarget?: string;
  readonly defaultFallbackModelTarget?: string;
  /** Await gated `autoDream` consolidation after session end (default: false / non-blocking). */
  readonly awaitAutoDream?: boolean;
  /** Run gated `autoDream` consolidation on session completion (default: true when memoryManager is present). */
  readonly enableAutoDream?: boolean;
  readonly deps?: Partial<LoopDeps>;
  readonly onAutoDreamComplete?: (result: AutoDreamResult) => void;
}

export interface AgentRunParams {
  readonly sessionId: string;
  readonly input: string;
  readonly model?: string;
  readonly fallbackModel?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly maxTurns?: number;
  readonly maxTotalTokens?: number;
  readonly maxOutputTokensRecoveries?: number;
  readonly maxTransientRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly toolTimeoutMs?: number;
  readonly keepRecentMessages?: number;
  readonly defaultContextWindowTokens?: number;
  /** Explicit context window override taking precedence over ModelCatalog metadata. */
  readonly contextWindowOverride?: number;
  readonly workspaceInstructionsOverride?: string;
  readonly additionalSystemPrompt?: string;
  /** Structured per-turn prompt sections preserving cacheable vs dynamic prompt tiers. */
  readonly additionalSystemSections?: readonly PromptSection[];
  readonly initialMessages?: readonly Message[];
  /** Optional per-turn/per-scope MemoryManager overriding the engine-wide memory store. */
  readonly memoryManager?: MemoryManager;
  /** Optional per-run ExecutionEnvironment override (e.g. isolated background task working folder). */
  readonly env?: ExecutionEnvironment;
  /** Optional per-turn extra tools merged into an ephemeral ToolRegistry without mutating engine.toolRegistry. */
  readonly additionalTools?: readonly AnyAgentTool[];
  /** Optional tool names excluded from this run (e.g. prevent background workers from calling send_file/start_background_task). */
  readonly excludedToolNames?: readonly string[];
  /** Optional per-turn steering gate for mid-run message admission. */
  readonly steeringGate?: SteeringGateDrainSource;
  /** Optional per-turn IANA timezone (`null` forces explicit UTC fallback). */
  readonly userTimezone?: string | null;
  /** Optional per-turn user location (omitted in group chats). */
  readonly userLocation?: PromptUserLocation;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface AgentResumeParams extends Omit<AgentRunParams, 'sessionId' | 'input'> {
  readonly overrideInput?: string;
  readonly overrideContent?: readonly ContentBlock[];
}

function mapSessionEndReason(
  reason: LoopTerminalReason,
): 'completed' | 'aborted' | 'error' | 'max_turns' {
  switch (reason) {
    case 'completed':
      return 'completed';
    case 'aborted':
      return 'aborted';
    case 'max_turns':
      return 'max_turns';
    case 'budget_exceeded':
    case 'error':
      return 'error';
  }
}

export class AgentEngine {
  public readonly providerRegistry: ProviderRegistry;
  public readonly catalog: ModelCatalog;
  public readonly toolRegistry: ToolRegistry;
  public readonly extensions: ExtensionRegistry;
  public readonly marketplace: SkillMarketplaceRegistry;
  public readonly hookRunner: HookRunner;
  public readonly memoryManager: MemoryManager;
  public readonly env: ExecutionEnvironment;
  public readonly stateEnv: ExecutionEnvironment;
  public readonly checkpointStore: CheckpointStore;
  public readonly locationStore: UserLocationStore;
  private readonly options: AgentEngineOptions;
  private workspaceLoaded = false;

  public constructor(options: AgentEngineOptions) {
    this.options = options;
    this.providerRegistry = options.providerRegistry;
    this.catalog = options.catalog ?? options.providerRegistry.catalog;
    this.toolRegistry = options.toolRegistry;
    this.extensions =
      options.extensions ??
      new ExtensionRegistry({
        toolRegistry: options.toolRegistry,
        hookRunner: options.hookRunner,
      });
    this.marketplace = options.marketplace ?? SkillMarketplaceRegistry.createDefault();
    this.hookRunner = options.hookRunner ?? this.extensions.hooks;
    this.env = options.env;
    this.stateEnv = options.stateEnv ?? new InMemoryExecutionEnvironment({ cwd: '/harness-state' });
    this.memoryManager =
      options.memoryManager ?? new MemoryManager({ store: new EnvMemoryStore(this.stateEnv) });
    this.checkpointStore = options.checkpointStore ?? new EnvCheckpointStore(this.stateEnv);
    this.locationStore =
      options.locationStore ?? new UserLocationStore(this.stateEnv, undefined, options.deps?.now);
  }

  public get defaultFallbackModelTarget(): string | undefined {
    return this.options.defaultFallbackModelTarget;
  }

  public createScopedMemoryManager(scopeKey: string): MemoryManager {
    const safeScope =
      scopeKey
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'default';
    return new MemoryManager({
      store: new EnvMemoryStore(this.stateEnv, {
        baseDir: `.agent/memory/scopes/${safeScope}`,
      }),
    });
  }

  public async initializeWorkspace(force = false): Promise<void> {
    if (this.workspaceLoaded && !force) return;
    if (this.options.autoLoadWorkspace !== false) {
      await this.extensions.loadSkillsFromEnvironment(this.env);
      await this.extensions.loadPluginsFromEnvironment(this.env);
    }
    if (this.options.installDefaultProductSkills !== false) {
      for (const id of DEFAULT_PRODUCT_SKILL_IDS) {
        if (!this.extensions.getSkill(id)) {
          const entry = getBuiltInProductSkill(id);
          if (entry) {
            this.extensions.registerSkill(entry.definition);
          }
        }
      }
    }
    if (!this.toolRegistry.has('skill')) {
      this.extensions.registerSkillTool(this.toolRegistry);
    }
    if (!this.toolRegistry.has('find_skills')) {
      this.toolRegistry.register(createFindSkillsTool(this.marketplace, this.extensions));
    }
    if (!this.toolRegistry.has('install_skill')) {
      this.toolRegistry.register(createInstallSkillTool(this.marketplace, this.extensions));
    }
    this.workspaceLoaded = true;
  }

  private async assemblePrompts(
    overrideInstructions?: string,
    additionalSystemPrompt?: string,
    additionalSystemSections?: readonly PromptSection[],
    activeMemoryManager: MemoryManager | undefined = this.memoryManager,
    userTimezone?: string | null,
    userLocation?: PromptUserLocation,
  ): Promise<{
    readonly cacheableSystemPrompt: string;
    readonly dynamicSystemPrompt: string;
  }> {
    const builder = SystemPromptBuilder.withDefaults();
    const nowMs = this.options.deps?.now?.() ?? Date.now();

    builder.setRuntimeContext({
      cwd: this.env.cwd,
      nowMs,
      ...(this.options.runtimeMeta ?? {}),
      ...(userTimezone !== undefined ? { timezone: userTimezone } : {}),
      ...(userLocation !== undefined ? { userLocation } : {}),
    });

    const instructionsOverride =
      overrideInstructions ?? this.options.workspaceInstructionsOverride;
    if (instructionsOverride !== undefined) {
      builder.setWorkspaceInstructions(instructionsOverride, 'programmatic');
    } else if (this.options.autoLoadWorkspace !== false) {
      await builder.loadWorkspaceInstructions(
        this.env,
        this.options.workspaceInstructionsPath ?? DEFAULT_WORKSPACE_INSTRUCTIONS_PATH,
      );
    }

    if (activeMemoryManager) {
      const memSection = await activeMemoryManager.getPromptSection();
      builder.addSection(memSection);
    }

    builder.setPluginsStatus(
      this.extensions.listPlugins().map((p) => ({
        id: p.id,
        name: p.name,
        version: p.version,
        description: p.description,
        mcpServerCount: p.mcpServers?.length ?? 0,
        skillsCount: p.skills?.length ?? 0,
        agentsCount: p.agents?.length ?? 0,
      })),
    );

    builder.setSkillsCatalog(this.extensions.getSkillCatalog());

    if (additionalSystemSections && additionalSystemSections.length > 0) {
      for (const section of additionalSystemSections) {
        builder.addSection(section);
      }
    }

    if (additionalSystemPrompt && additionalSystemPrompt.trim().length > 0) {
      builder.addSection({
        id: 'api_request_system_instructions',
        title: 'Request Instructions',
        content: additionalSystemPrompt.trim(),
        cacheable: false,
      });
    }

    const built = builder.build();
    return {
      cacheableSystemPrompt: built.staticPart,
      dynamicSystemPrompt: built.dynamicPart,
    };
  }

  private buildSessionNote(result: LoopTerminalResult): string {
    const lastUser = [...result.state.messages]
      .reverse()
      .find((m) => m.role === 'user');
    const userText = lastUser ? extractTextContent(lastUser).slice(0, 400) : '';
    const finalSummary = result.finalText.slice(0, 600);
    return [
      `Session: ${result.state.sessionId} (${result.reason}, ${result.state.turnCount} turns)`,
      userText ? `Request: ${userText}` : '',
      finalSummary ? `Outcome: ${finalSummary}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async runPostSessionHooks(
    result: LoopTerminalResult,
    modelTarget: string,
    reasoningEffort?: ReasoningEffort,
    activeMemoryManager: MemoryManager | undefined = this.memoryManager,
    timezone?: string,
  ): Promise<void> {
    await this.hookRunner.run('session_end', {
      sessionId: result.state.sessionId,
      payload: {
        sessionId: result.state.sessionId,
        turnCount: result.state.turnCount,
        reason: mapSessionEndReason(result.reason),
      },
    });

    if (!activeMemoryManager) return;

    await activeMemoryManager.recordSessionCompleted();

    if (this.options.enableAutoDream === false) return;

    const resolved = this.providerRegistry.resolveTarget(modelTarget);
    const dreamPromise = activeMemoryManager
      .maybeRunAutoDream({
        provider: resolved.provider,
        modelConfig: {
          provider: resolved.providerId,
          model: resolved.modelId,
          reasoningEffort,
        },
        sessionNotes: [this.buildSessionNote(result)],
        timezone,
        now: this.options.deps?.now?.(),
      })
      .then((res) => {
        this.options.onAutoDreamComplete?.(res);
        return res;
      })
      .catch(() => undefined);

    if (this.options.awaitAutoDream) {
      await dreamPromise;
    }
  }

  private async *executeState(
    initialState: LoopState,
    params: {
      readonly modelTarget: string;
      readonly fallbackModelTarget?: string;
      readonly reasoningEffort?: ReasoningEffort;
      readonly temperature?: number;
      readonly maxOutputTokens?: number;
      readonly maxTurns?: number;
      readonly maxTotalTokens?: number;
      readonly maxOutputTokensRecoveries?: number;
      readonly maxTransientRetries?: number;
      readonly retryBaseDelayMs?: number;
      readonly toolTimeoutMs?: number;
      readonly keepRecentMessages?: number;
      readonly defaultContextWindowTokens?: number;
      readonly contextWindowOverride?: number;
      readonly workspaceInstructionsOverride?: string;
      readonly additionalSystemPrompt?: string;
      readonly additionalSystemSections?: readonly PromptSection[];
      readonly memoryManager?: MemoryManager;
      readonly env?: ExecutionEnvironment;
      readonly additionalTools?: readonly AnyAgentTool[];
      readonly excludedToolNames?: readonly string[];
      readonly steeringGate?: SteeringGateDrainSource;
      readonly userTimezone?: string | null;
      readonly userLocation?: PromptUserLocation;
      readonly signal?: AbortSignal;
    },
  ): AsyncGenerator<LoopEvent, LoopTerminalResult> {
    await this.initializeWorkspace();

    const activeMemoryManager = params.memoryManager ?? this.memoryManager;
    const excludedSet =
      params.excludedToolNames && params.excludedToolNames.length > 0
        ? new Set(params.excludedToolNames)
        : undefined;

    const explicitNullTz =
      params.userTimezone === null ||
      (params.userTimezone === undefined && this.options.runtimeMeta?.timezone === null);
    const effectiveLocation = params.userLocation ?? this.options.runtimeMeta?.userLocation;
    const effectiveTz = explicitNullTz
      ? undefined
      : normalizeIanaTimezone(
          params.userTimezone ??
            effectiveLocation?.timezone ??
            this.options.runtimeMeta?.timezone ??
            undefined,
        ) ?? getConfiguredDefaultTimezone();

    const hasAdditionalWebSearch = Boolean(
      params.additionalTools?.some((t) => t.name === 'web_search'),
    );
    const shouldCustomizeWebSearch =
      this.toolRegistry.has('web_search') &&
      !excludedSet?.has('web_search') &&
      !hasAdditionalWebSearch;

    const toolList = [
      ...this.toolRegistry.list().map((t) =>
        shouldCustomizeWebSearch && t.name === 'web_search'
          ? {
              ...t,
              description: buildWebSearchPrompt(this.options.deps?.now, {
                timezone: explicitNullTz ? null : effectiveTz,
                userLocation: effectiveLocation,
              }),
            }
          : t,
      ),
      ...(params.additionalTools ?? []),
    ].filter((t) => !excludedSet?.has(t.name));

    const effectiveToolRegistry =
      (params.additionalTools && params.additionalTools.length > 0) ||
      excludedSet ||
      shouldCustomizeWebSearch
        ? new ToolRegistry(toolList)
        : this.toolRegistry;

    const prompts = await this.assemblePrompts(
      params.workspaceInstructionsOverride,
      params.additionalSystemPrompt,
      params.additionalSystemSections,
      activeMemoryManager,
      params.userTimezone,
      params.userLocation,
    );

    const loopParams: QueryLoopParams = {
      initialState,
      modelTarget: params.modelTarget,
      fallbackModelTarget: params.fallbackModelTarget,
      cacheableSystemPrompt: prompts.cacheableSystemPrompt,
      systemPrompt: prompts.dynamicSystemPrompt,
      reasoningEffort: params.reasoningEffort,
      temperature: params.temperature,
      maxOutputTokens: params.maxOutputTokens,
      maxTurns: params.maxTurns,
      maxTotalTokens: params.maxTotalTokens,
      maxOutputTokensRecoveries: params.maxOutputTokensRecoveries,
      maxTransientRetries: params.maxTransientRetries,
      retryBaseDelayMs: params.retryBaseDelayMs,
      toolTimeoutMs: params.toolTimeoutMs,
      keepRecentMessages: params.keepRecentMessages,
      defaultContextWindowTokens: params.defaultContextWindowTokens,
      contextWindowOverride: params.contextWindowOverride,
      providerRegistry: this.providerRegistry,
      catalog: this.catalog,
      toolRegistry: effectiveToolRegistry,
      env: params.env ?? this.env,
      stateEnv: this.stateEnv,
      hookRunner: this.hookRunner,
      memoryManager: activeMemoryManager,
      checkpointStore: this.checkpointStore,
      steeringGate: params.steeringGate,
      signal: params.signal,
      deps: this.options.deps,
    };

    const generator = queryLoop(loopParams);
    let result: LoopTerminalResult;
    while (true) {
      const next = await generator.next();
      if (next.done) {
        result = next.value;
        break;
      }
      yield next.value;
    }

    await this.runPostSessionHooks(
      result,
      params.modelTarget,
      params.reasoningEffort,
      activeMemoryManager,
      effectiveTz,
    );
    return result;
  }

  public async *run(
    params: AgentRunParams,
  ): AsyncGenerator<LoopEvent, LoopTerminalResult> {
    const modelTarget = params.model ?? this.options.defaultModelTarget;
    if (!modelTarget) {
      throw new Error('AgentEngine.run() requires a model target or defaultModelTarget.');
    }

    const baseState = createInitialLoopState(params.sessionId, {
      ...params.metadata,
      modelTarget,
    });
    const initialState: LoopState = {
      ...baseState,
      messages:
        params.initialMessages && params.initialMessages.length > 0
          ? [...params.initialMessages]
          : [
              createTextMessage('user', params.input, {
                timestamp: this.options.deps?.now?.() ?? Date.now(),
              }),
            ],
    };

    return yield* this.executeState(initialState, {
      modelTarget,
      fallbackModelTarget: params.fallbackModel ?? this.options.defaultFallbackModelTarget,
      reasoningEffort: params.reasoningEffort,
      temperature: params.temperature,
      maxOutputTokens: params.maxOutputTokens,
      maxTurns: params.maxTurns,
      maxTotalTokens: params.maxTotalTokens,
      maxOutputTokensRecoveries: params.maxOutputTokensRecoveries,
      maxTransientRetries: params.maxTransientRetries,
      retryBaseDelayMs: params.retryBaseDelayMs,
      toolTimeoutMs: params.toolTimeoutMs,
      keepRecentMessages: params.keepRecentMessages,
      defaultContextWindowTokens: params.defaultContextWindowTokens,
      contextWindowOverride: params.contextWindowOverride,
      workspaceInstructionsOverride: params.workspaceInstructionsOverride,
      additionalSystemPrompt: params.additionalSystemPrompt,
      additionalSystemSections: params.additionalSystemSections,
      memoryManager: params.memoryManager,
      env: params.env,
      additionalTools: params.additionalTools,
      excludedToolNames: params.excludedToolNames,
      steeringGate: params.steeringGate,
      userTimezone: params.userTimezone,
      userLocation: params.userLocation,
      signal: params.signal,
    });
  }

  public async *resume(
    sessionId: string,
    overrideInput?: string,
    params: AgentResumeParams = {},
  ): AsyncGenerator<LoopEvent, LoopTerminalResult> {
    const saved = await this.checkpointStore.load(sessionId);
    if (!saved) {
      throw new Error(`No checkpoint found for session "${sessionId}".`);
    }

    const savedTarget =
      typeof saved.metadata.modelTarget === 'string'
        ? saved.metadata.modelTarget
        : undefined;
    const modelTarget = params.model ?? savedTarget ?? this.options.defaultModelTarget;
    if (!modelTarget) {
      throw new Error(
        `Cannot resume session "${sessionId}": no model target saved or provided.`,
      );
    }

    const nowTs = this.options.deps?.now?.() ?? Date.now();
    const resumedState: LoopState =
      params.overrideContent && params.overrideContent.length > 0
        ? {
            ...saved,
            messages: [
              ...saved.messages,
              {
                role: 'user',
                content: [...params.overrideContent],
                timestamp: nowTs,
              },
            ],
          }
        : overrideInput
          ? {
              ...saved,
              messages: [
                ...saved.messages,
                createTextMessage('user', overrideInput, { timestamp: nowTs }),
              ],
            }
          : saved;

    return yield* this.executeState(resumedState, {
      modelTarget,
      fallbackModelTarget: params.fallbackModel ?? this.options.defaultFallbackModelTarget,
      reasoningEffort: params.reasoningEffort,
      temperature: params.temperature,
      maxOutputTokens: params.maxOutputTokens,
      maxTurns: params.maxTurns,
      maxTotalTokens: params.maxTotalTokens,
      maxOutputTokensRecoveries: params.maxOutputTokensRecoveries,
      maxTransientRetries: params.maxTransientRetries,
      retryBaseDelayMs: params.retryBaseDelayMs,
      toolTimeoutMs: params.toolTimeoutMs,
      keepRecentMessages: params.keepRecentMessages,
      defaultContextWindowTokens: params.defaultContextWindowTokens,
      contextWindowOverride: params.contextWindowOverride,
      workspaceInstructionsOverride: params.workspaceInstructionsOverride,
      additionalSystemPrompt: params.additionalSystemPrompt,
      additionalSystemSections: params.additionalSystemSections,
      memoryManager: params.memoryManager,
      env: params.env,
      additionalTools: params.additionalTools,
      excludedToolNames: params.excludedToolNames,
      steeringGate: params.steeringGate,
      userTimezone: params.userTimezone,
      userLocation: params.userLocation,
      signal: params.signal,
    });
  }
}
