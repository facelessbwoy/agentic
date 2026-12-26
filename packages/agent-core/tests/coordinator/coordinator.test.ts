import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_AGENT_DISALLOWED_TOOLS,
  CUSTOM_AGENT_DISALLOWED_TOOLS,
  ExtensionRegistry,
  InMemoryExecutionEnvironment,
  ModelCatalog,
  ProviderRegistry,
  SPAWN_AGENT_TOOL_NAME,
  SubagentRegistry,
  SystemPromptBuilder,
  ToolRegistry,
  createCoordinatorPromptSection,
  createDefaultToolRegistry,
  createSpawnAgentTool,
  createTextMessage,
  extractTextContent,
  filterToolsForAgent,
  queryLoop,
  createInitialLoopState,
  type AgentTool,
  type CatalogCapableProvider,
  type ContentBlock,
  type LLMStreamParams,
  type LoopEvent,
  type LoopTerminalResult,
  type ProviderId,
  type StreamChunk,
} from '../../src/index.js';

function makeDummyTool(name: string, isReadOnly = true): AgentTool {
  return {
    name,
    description: `Dummy tool ${name}`,
    isReadOnly,
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ content: `${name}:ok` }),
  };
}

function createScriptedProvider(
  id: ProviderId,
  handler: (callIndex: number, params: LLMStreamParams) => Promise<{
    content: ContentBlock[];
    stopReason?: 'end_turn' | 'tool_use';
    usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  }> | {
    content: ContentBlock[];
    stopReason?: 'end_turn' | 'tool_use';
    usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  },
): {
  provider: CatalogCapableProvider;
  calls: LLMStreamParams[];
} {
  const calls: LLMStreamParams[] = [];
  const provider: CatalogCapableProvider = {
    id,
    displayName: `Scripted ${id}`,
    async *stream(params: LLMStreamParams): AsyncIterable<StreamChunk> {
      const idx = calls.length;
      calls.push(params);
      const reply = await handler(idx, params);
      const usage = reply.usage ?? { inputTokens: 100, outputTokens: 25, totalTokens: 125 };
      const hasToolUse = reply.content.some((b) => b.type === 'tool_use');
      yield {
        type: 'message_complete',
        content: reply.content,
        stopReason: reply.stopReason ?? (hasToolUse ? 'tool_use' : 'end_turn'),
        usage,
      };
    },
  };
  return { provider, calls };
}

async function drainLoop(
  gen: AsyncGenerator<LoopEvent, LoopTerminalResult>,
): Promise<{ events: LoopEvent[]; result: LoopTerminalResult }> {
  const events: LoopEvent[] = [];
  while (true) {
    const next = await gen.next();
    if (next.done) {
      return { events, result: next.value };
    }
    events.push(next.value);
  }
}

test('1. filterToolsForAgent enforces all 4 defense-in-depth layers accurately', () => {
  const parentRegistry = createDefaultToolRegistry();
  parentRegistry.register(makeDummyTool(SPAWN_AGENT_TOOL_NAME, true));
  parentRegistry.register(makeDummyTool('ask_user', true));
  parentRegistry.register(makeDummyTool('enter_plan_mode', true));
  parentRegistry.register(makeDummyTool('schedule_cron', false));
  parentRegistry.register(makeDummyTool('team_create', false));
  parentRegistry.register(makeDummyTool('ui_modal_prompt', true));
  parentRegistry.register(makeDummyTool('mcp__search__query', true));

  // Verify constant sets match expectations.
  assert.ok(ALL_AGENT_DISALLOWED_TOOLS.has(SPAWN_AGENT_TOOL_NAME));
  assert.ok(CUSTOM_AGENT_DISALLOWED_TOOLS.has('schedule_cron'));

  // Built-in interactive agent at depth 1 (maxDepth 0): Layer 1 strips meta-tools,
  // Layer 2 does NOT strip custom-only tools for built-in.
  const builtInFilter = filterToolsForAgent(parentRegistry, {
    sourceTier: 'built-in',
    executionMode: 'interactive',
    depth: 1,
    maxDepth: 0,
    tools: ['*'],
  });
  assert.equal(builtInFilter.registry.has(SPAWN_AGENT_TOOL_NAME), false);
  assert.equal(builtInFilter.registry.has('ask_user'), false);
  assert.equal(builtInFilter.registry.has('schedule_cron'), true);
  assert.equal(builtInFilter.registry.has('team_create'), true);
  assert.ok(builtInFilter.blockedByLayer1.includes(SPAWN_AGENT_TOOL_NAME));
  assert.ok(builtInFilter.blockedByLayer1.includes('ask_user'));

  // Bounded recursion (depth 1 < maxDepth 2) permits spawn_agent.
  const recursiveFilter = filterToolsForAgent(parentRegistry, {
    sourceTier: 'built-in',
    depth: 1,
    maxDepth: 2,
    tools: ['*'],
  });
  assert.equal(recursiveFilter.registry.has(SPAWN_AGENT_TOOL_NAME), true);

  // Tier 2 workspace / Tier 3 plugin / API agent: Layer 2 strips CUSTOM_AGENT_DISALLOWED_TOOLS.
  const customFilter = filterToolsForAgent(parentRegistry, {
    sourceTier: 'workspace',
    executionMode: 'interactive',
    depth: 1,
    maxDepth: 0,
    tools: ['*'],
  });
  assert.equal(customFilter.registry.has('schedule_cron'), false);
  assert.equal(customFilter.registry.has('team_create'), false);
  assert.ok(customFilter.blockedByLayer2.includes('schedule_cron'));
  assert.ok(customFilter.blockedByLayer2.includes('team_create'));

  // Layer 3 background mode strips non-background interactive tools while keeping mcp__* and standard tools.
  const bgFilter = filterToolsForAgent(parentRegistry, {
    sourceTier: 'api',
    executionMode: 'background',
    depth: 1,
    maxDepth: 0,
    tools: ['*'],
  });
  assert.equal(bgFilter.registry.has('ui_modal_prompt'), false);
  assert.ok(bgFilter.blockedByLayer3.includes('ui_modal_prompt'));
  assert.equal(bgFilter.registry.has('mcp__search__query'), true);
  assert.equal(bgFilter.registry.has('read'), true);

  // Layer 4 allowlist + disallowedTools intersection + unknown tool tracking.
  const l4Filter = filterToolsForAgent(parentRegistry, {
    sourceTier: 'built-in',
    executionMode: 'interactive',
    tools: ['read', 'glob', 'bash', 'nonexistent_tool'],
    disallowedTools: ['bash'],
  });
  assert.deepEqual([...l4Filter.allowed].sort(), ['glob', 'read']);
  assert.ok(l4Filter.blockedByLayer4.includes('bash'));
  assert.deepEqual(l4Filter.unknownRequested, ['nonexistent_tool']);
});

test('2. SubagentRegistry loads Tier 1 built-ins, Tier 2 .agent/agents/*.md, Tier 3 plugins, and API agents', async () => {
  const env = new InMemoryExecutionEnvironment({
    cwd: '/agent-ws',
    files: {
      '.agent/agents/auditor.md': [
        '---',
        'name: security-auditor',
        'description: Audit source files for security flaws without editing.',
        'tools: [read, glob, grep]',
        'disallowedTools: [write, edit, bash]',
        'model: fast-audit-model',
        'maxTurns: 6',
        'skills: [sec-checklist]',
        '---',
        'You are a strict read-only security auditor.',
      ].join('\n'),
    },
  });

  const registry = new SubagentRegistry();
  // Tier 1 built-ins present
  assert.ok(registry.has('general-purpose'));
  assert.ok(registry.has('explore'));
  assert.ok(registry.has('plan'));
  assert.ok(registry.has('verifier'));

  // Tier 2 workspace markdown loaded strictly via ExecutionEnvironment
  const loaded = await registry.loadFromEnvironment(env);
  assert.equal(loaded.errors.length, 0);
  const auditor = registry.get('security-auditor');
  assert.ok(auditor);
  assert.equal(auditor.sourceTier, 'workspace');
  assert.equal(auditor.model, 'fast-audit-model');
  assert.equal(auditor.maxTurns, 6);
  assert.deepEqual(auditor.tools, ['read', 'glob', 'grep']);
  assert.deepEqual(auditor.disallowedTools, ['write', 'edit', 'bash']);
  assert.deepEqual(auditor.skills, ['sec-checklist']);
  assert.ok(auditor.systemPrompt.includes('read-only security auditor'));

  // Tier 3 plugin manifest agents
  registry.registerPluginAgents({
    id: 'qa-plugin',
    name: 'QA Plugin',
    version: '1.0.0',
    agents: [
      {
        agentType: 'qa-runner',
        whenToUse: 'Run integration checks for the QA plugin.',
        tools: ['read', 'bash'],
        systemPrompt: 'Execute QA checks thoroughly.',
      },
    ],
  });
  const qaAgent = registry.get('qa-runner');
  assert.equal(qaAgent?.sourceTier, 'plugin');
  assert.equal(qaAgent?.plugin, 'qa-plugin');

  // Programmatic API registration
  registry.registerAgent({
    agentType: 'api-summarizer',
    whenToUse: 'Summarize large reports concisely.',
    tools: ['read'],
    systemPrompt: 'Summarize clearly.',
    sourceTier: 'api',
  });
  assert.equal(registry.get('api-summarizer')?.sourceTier, 'api');

  // Dynamic spawn_agent description embeds all registered specialists
  const tool = createSpawnAgentTool({
    subagentRegistry: registry,
    providerRegistry: new ProviderRegistry(),
    parentToolRegistry: createDefaultToolRegistry(),
    defaultParentModelTarget: 'openai/main',
  });
  assert.equal(tool.isReadOnly, true);
  assert.equal(tool.isConcurrencySafe?.({} as never), true);
  const desc = typeof tool.description === 'function' ? tool.description() : tool.description;
  assert.ok(desc.includes('security-auditor'));
  assert.ok(desc.includes('qa-runner'));
  assert.ok(desc.includes('api-summarizer'));
});

test('3 & 4. Parallel spawn_agent execution, live event bubbling, context isolation, skill preloading, and per-subagent model routing', async () => {
  const env = new InMemoryExecutionEnvironment({
    cwd: '/coord-ws',
    files: {
      'a.txt': 'alpha',
      'b.txt': 'beta',
    },
  });

  const extensions = new ExtensionRegistry();
  extensions.registerSkill({
    id: 'brief-format',
    trigger: 'brief-format',
    frontmatter: {
      name: 'brief-format',
      description: 'Format findings as bullet list.',
    },
    promptTemplate: 'Always end findings with TAG:BRIEF_OK.',
  });

  const subagentRegistry = new SubagentRegistry();
  subagentRegistry.registerAgent({
    agentType: 'fast-reader',
    whenToUse: 'Quick read-only worker routed to fast model B.',
    tools: ['read'],
    model: 'model-b',
    skills: ['brief-format'],
    systemPrompt: 'You are a fast reader worker.',
    sourceTier: 'api',
  });

  let activeChildren = 0;
  let maxConcurrentChildren = 0;
  const childSystemPrompts: string[] = [];
  const childUserMessages: string[] = [];
  const modelsSeen: string[] = [];

  const { provider } = createScriptedProvider('openai', async (_idx, req) => {
    modelsSeen.push(req.config.model);

    if (req.config.model === 'model-a') {
      const hasToolResults = req.messages.some((m) => m.role === 'tool');
      if (!hasToolResults) {
        return {
          content: [
            {
              type: 'tool_use',
              id: 'spawn-1',
              name: SPAWN_AGENT_TOOL_NAME,
              input: {
                agent_type: 'fast-reader',
                description: 'Read file A',
                prompt: 'Inspect a.txt and report contents.',
              },
            },
            {
              type: 'tool_use',
              id: 'spawn-2',
              name: SPAWN_AGENT_TOOL_NAME,
              input: {
                agent_type: 'fast-reader',
                description: 'Read file B',
                prompt: 'Inspect b.txt and report contents.',
              },
            },
          ],
        };
      }
      return {
        content: [{ type: 'text', text: 'Synthesized results from both parallel workers.' }],
      };
    }

    // Child worker running on model-b: record isolation & overlap.
    childSystemPrompts.push(req.systemPrompt ?? '');
    childUserMessages.push(req.messages.map((m) => extractTextContent(m)).join('\n'));
    activeChildren++;
    maxConcurrentChildren = Math.max(maxConcurrentChildren, activeChildren);
    await new Promise((r) => setTimeout(r, 40));
    activeChildren--;

    return {
      content: [
        {
          type: 'text',
          text: `Worker (${req.config.model}) completed task: ${extractTextContent(req.messages[0]!)} TAG:BRIEF_OK`,
        },
      ],
    };
  });

  const catalog = new ModelCatalog();
  const providerRegistry = new ProviderRegistry({ catalog }).register(provider);
  const parentToolRegistry = createDefaultToolRegistry();
  parentToolRegistry.register(
    createSpawnAgentTool({
      subagentRegistry,
      providerRegistry,
      catalog,
      parentToolRegistry,
      defaultParentModelTarget: 'openai/model-a',
      env,
      extensions,
    }),
  );

  const builder = SystemPromptBuilder.withDefaults().addSection(
    createCoordinatorPromptSection({
      availableAgents: subagentRegistry.list(),
      mcpServerNames: ['docs-mcp'],
    }),
  );
  const builtPrompt = builder.build();
  assert.ok(builtPrompt.dynamicPart.includes('Coordinator Mode'));
  assert.ok(builtPrompt.dynamicPart.includes('docs-mcp'));

  const initialState = {
    ...createInitialLoopState('parent-coord-1', { modelTarget: 'openai/model-a' }),
    messages: [
      createTextMessage('user', 'SECRET_PARENT_TOKEN=do-not-leak. Coordinate two parallel workers.'),
    ],
  };

  const { events, result } = await drainLoop(
    queryLoop({
      initialState,
      modelTarget: 'openai/model-a',
      systemPrompt: builtPrompt.dynamicPart,
      providerRegistry,
      catalog,
      toolRegistry: parentToolRegistry,
      env,
    }),
  );

  assert.equal(result.reason, 'completed');
  // Verify concurrent Promise.all execution of both spawn_agent calls.
  assert.equal(maxConcurrentChildren, 2);

  // Verify model routing: parent ran on model-a, both children ran on model-b.
  assert.deepEqual(
    modelsSeen.sort(),
    ['model-a', 'model-a', 'model-b', 'model-b'],
  );

  // Verify live nested event bubbling in parent stream.
  const starts = events.filter((e) => e.type === 'subagent_start');
  const nested = events.filter((e) => e.type === 'subagent_event');
  const completes = events.filter((e) => e.type === 'subagent_complete');
  assert.equal(starts.length, 2);
  assert.ok(nested.length >= 2);
  assert.equal(completes.length, 2);
  assert.ok(starts.every((s) => s.type === 'subagent_start' && s.modelTarget === 'openai/model-b'));

  // Verify isolated context (parent secret never leaked) + preloaded skill injected.
  assert.equal(childUserMessages.length, 2);
  assert.equal(
    childUserMessages.some((m) => m.includes('SECRET_PARENT_TOKEN')),
    false,
  );
  assert.ok(childSystemPrompts.every((p) => p.includes('TAG:BRIEF_OK')));

  // Verify structured synthesis strings returned inside canonical role:"tool" messages.
  const toolResults = result.state.messages.filter((m) => m.role === 'tool');
  assert.equal(toolResults.length, 2);
  for (const msg of toolResults) {
    const block = msg.content.find((b) => b.type === 'tool_result');
    assert.ok(block && block.type === 'tool_result');
    const text = typeof block.content === 'string' ? block.content : '';
    assert.ok(text.includes('[Subagent fast-reader (sub_'));
    assert.ok(text.includes('status=completed'));
  }
});

test('5. Sub-agent maxTurns inherits 200-turn default ceiling while honoring AgentDefinition.maxTurns and maxTurnsOverride', async () => {
  const {
    DEFAULT_SUBAGENT_MAX_TURNS,
    GENERAL_PURPOSE_AGENT,
    runSubagent,
  } = await import('../../src/coordinator/index.js');

  assert.equal(DEFAULT_SUBAGENT_MAX_TURNS, 200);
  assert.equal(GENERAL_PURPOSE_AGENT.maxTurns, undefined);

  const env = new InMemoryExecutionEnvironment({
    cwd: '/turns-ws',
    files: { 'note.txt': 'hello' },
  });

  // Child needs 16 tool-using turns (> old 12-turn clamp) before completing cleanly.
  const { provider } = createScriptedProvider('openai', (idx) => {
    if (idx < 15) {
      return {
        content: [
          {
            type: 'tool_use',
            id: `read-${idx}`,
            name: 'read',
            input: { path: 'note.txt' },
          },
        ],
      };
    }
    return {
      content: [{ type: 'text', text: 'Completed 16 turns without premature cutoff.' }],
    };
  });

  const catalog = new ModelCatalog();
  const providerRegistry = new ProviderRegistry({ catalog }).register(provider);
  const parentToolRegistry = createDefaultToolRegistry();

  const defaultRun = await runSubagent({
    agent: GENERAL_PURPOSE_AGENT,
    parentToolCallId: 'call-default',
    description: 'Thorough 16-turn inspection',
    taskPrompt: 'Read note.txt iteratively 15 times then summarize.',
    parentModelTarget: 'openai/main',
    providerRegistry,
    catalog,
    parentToolRegistry,
    env,
  });

  assert.equal(defaultRun.status, 'completed');
  assert.equal(defaultRun.turnsUsed, 16);
  assert.ok(defaultRun.finalResponse.includes('Completed 16 turns'));

  // Honors explicit AgentDefinition.maxTurns
  const cappedAgent = {
    ...GENERAL_PURPOSE_AGENT,
    agentType: 'capped-worker',
    maxTurns: 3,
    sourceTier: 'api' as const,
  };
  const { provider: loopProvider } = createScriptedProvider('openai', (idx) => ({
    content: [
      { type: 'tool_use', id: `loop-${idx}`, name: 'read', input: { path: 'note.txt' } },
    ],
  }));
  const cappedRun = await runSubagent({
    agent: cappedAgent,
    parentToolCallId: 'call-capped',
    description: 'Capped at definition limit',
    taskPrompt: 'Keep reading.',
    parentModelTarget: 'openai/main',
    providerRegistry: new ProviderRegistry().register(loopProvider),
    parentToolRegistry,
    env,
  });
  assert.equal(cappedRun.status, 'max_turns');
  assert.equal(cappedRun.turnsUsed, 3);

  // Honors explicit SubagentRunOptions.maxTurnsOverride over AgentDefinition.maxTurns
  const overrideRun = await runSubagent({
    agent: cappedAgent,
    parentToolCallId: 'call-override',
    description: 'Overridden to 2 turns',
    taskPrompt: 'Keep reading.',
    parentModelTarget: 'openai/main',
    maxTurnsOverride: 2,
    providerRegistry: new ProviderRegistry().register(loopProvider),
    parentToolRegistry,
    env,
  });
  assert.equal(overrideRun.status, 'max_turns');
  assert.equal(overrideRun.turnsUsed, 2);
});

