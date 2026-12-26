import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentEngine,
  BUILT_IN_PRODUCT_SKILLS,
  GitHubSkillsMarketplaceSource,
  HttpMarketplaceSource,
  InMemoryExecutionEnvironment,
  InMemoryMemoryStore,
  MemoryManager,
  ModelCatalog,
  ProviderRegistry,
  SkillMarketplaceRegistry,
  SystemPromptBuilder,
  createAgentApiService,
  createDefaultToolRegistry,
  dispatchToolCalls,
  formatMemoryPromptSection,
  formatPluginsStatusSection,
  formatSkillsCatalogSection,
  resolveToolDescription,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type ModelInfo,
  type StreamChunk,
} from '../../../src/index.js';

function makeTestModel(): ModelInfo {
  return {
    provider: 'openai',
    id: 'mock-model',
    displayName: 'Mock Model',
    contextWindow: 64_000,
    maxOutputTokens: 4_096,
    capabilities: { toolCall: true, vision: false, reasoning: false },
  };
}

function makeCapturingProvider(onCall?: (params: LLMStreamParams) => void): CatalogCapableProvider {
  return {
    id: 'openai',
    displayName: 'Mock OpenAI',
    async listModels() {
      return [makeTestModel()];
    },
    async *stream(params: LLMStreamParams): AsyncIterable<StreamChunk> {
      onCall?.(params);
      yield { type: 'text_delta', delta: 'ok' };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }],
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      };
    },
  };
}

test('Always-present memory, plugins, and skills prompt sections render explicitly even when empty', () => {
  const emptyMem = formatMemoryPromptSection('');
  assert.equal(emptyMem.id, 'durable_memory');
  assert.equal(emptyMem.cacheable, false);
  assert.ok(emptyMem.content.includes('Persistent memory status: Active'));
  assert.ok(emptyMem.content.includes('no saved cross-session entries'));
  assert.ok(emptyMem.content.includes('autoDream'));

  const emptyPlugins = formatPluginsStatusSection([]);
  assert.equal(emptyPlugins.id, 'plugins_status');
  assert.ok(emptyPlugins.content.includes('0 plugins or remote MCP servers connected'));

  const activePlugins = formatPluginsStatusSection([
    { id: 'github', name: 'GitHub MCP', version: '1.2.0', mcpServerCount: 1, skillsCount: 2 },
  ]);
  assert.ok(activePlugins.content.includes('1 connected'));
  assert.ok(activePlugins.content.includes('github'));
  assert.ok(activePlugins.content.includes('1 MCP, 2 skills'));

  const emptySkills = formatSkillsCatalogSection([]);
  assert.equal(emptySkills.id, 'available_skills');
  assert.ok(emptySkills.content.includes('None currently registered'));
  assert.ok(emptySkills.content.includes('find_skills'));

  const built = SystemPromptBuilder.withDefaults()
    .addSection(emptyMem)
    .setPluginsStatus([])
    .setSkillsCatalog([])
    .build();
  assert.ok(built.staticPart.includes('find_skills'));
  assert.ok(built.staticPart.includes('NEVER invent, guess, or hallucinate skill names'));
  assert.ok(built.dynamicPart.includes('Persistent Memory System'));
  assert.ok(built.dynamicPart.includes('Connected Plugins & MCP Tools'));
  assert.ok(built.dynamicPart.includes('Available Skills'));
});

test('AgentEngine always registers skill/find_skills/install_skill, pre-installs platform-guide, and updates dynamic <available_skills> per turn', async () => {
  let capturedPrompt = '';
  let capturedToolDesc = '';
  const catalog = new ModelCatalog();
  catalog.seedModels('openai', [makeTestModel()]);
  const providerRegistry = new ProviderRegistry({ catalog }).register(
    makeCapturingProvider((params) => {
      capturedPrompt = params.systemPrompt ?? '';
      capturedToolDesc = params.tools?.find((t) => t.name === 'skill')?.description ?? '';
    }),
  );

  // Case 1: Fresh workspace with installDefaultProductSkills: false -> 0 skills, tools still registered.
  const emptyEnv = new InMemoryExecutionEnvironment({ cwd: '/empty-ws' });
  const emptyRegistry = createDefaultToolRegistry();
  const emptyEngine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: emptyRegistry,
    env: emptyEnv,
    memoryManager: new MemoryManager({ store: new InMemoryMemoryStore() }),
    autoLoadWorkspace: false,
    installDefaultProductSkills: false,
    enableAutoDream: false,
    defaultModelTarget: 'openai/mock-model',
  });

  for await (const _ of emptyEngine.run({ sessionId: 's-empty', input: 'Hello' })) {
    // consume stream
  }

  assert.equal(emptyRegistry.has('skill'), true);
  assert.equal(emptyRegistry.has('find_skills'), true);
  assert.equal(emptyRegistry.has('install_skill'), true);
  assert.ok(capturedPrompt.includes('Persistent memory status: Active'));
  assert.ok(capturedPrompt.includes('0 plugins or remote MCP servers connected'));
  assert.ok(capturedPrompt.includes('Installed skills: None currently registered'));
  assert.ok(capturedToolDesc.includes('<available_skills>'));
  assert.ok(capturedToolDesc.includes('none installed yet'));

  // Calling unknown skill returns isError + find_skills recovery guidance.
  const [unknownRes] = await dispatchToolCalls(
    [{ id: 'u1', name: 'skill', input: { name: 'hallucinated-skill' } }],
    emptyRegistry,
    { sessionId: 's-empty', env: emptyEnv },
  );
  assert.equal(unknownRes?.result.isError, true);
  assert.ok(unknownRes?.result.content.includes('Unknown skill "hallucinated-skill"'));
  assert.ok(unknownRes?.result.content.includes('find_skills'));

  // Case 2: Default settings pre-install platform-guide automatically.
  const env = new InMemoryExecutionEnvironment({ cwd: '/default-ws' });
  const registry = createDefaultToolRegistry();
  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry: registry,
    env,
    memoryManager: new MemoryManager({ store: new InMemoryMemoryStore() }),
    autoLoadWorkspace: false,
    enableAutoDream: false,
    defaultModelTarget: 'openai/mock-model',
  });

  await engine.initializeWorkspace();
  assert.ok(engine.extensions.getSkill('platform-guide'));
  const skillToolBefore = registry.get('skill')!;
  assert.ok(resolveToolDescription(skillToolBefore).includes('name="platform-guide"'));

  // Hot-installing another built-in product skill updates SkillTool schema dynamically without re-registration.
  const [installRes] = await dispatchToolCalls(
    [{ id: 'i1', name: 'install_skill', input: { skillId: 'skill-author', source: 'product' } }],
    registry,
    { sessionId: 's-default', env },
  );
  assert.equal(installRes?.result.isError, false);
  assert.ok(installRes?.result.content.includes('.agent/skills/skill-author'));

  const schemasAfter = registry.listSchemas();
  const skillSchemaAfter = schemasAfter.find((t) => t.name === 'skill')!;
  assert.ok(skillSchemaAfter.description.includes('name="platform-guide"'));
  assert.ok(skillSchemaAfter.description.includes('name="skill-author"'));

  const [loadRes] = await dispatchToolCalls(
    [{ id: 'l1', name: 'skill', input: { name: 'skill-author', arguments: 'my-helper audit' } }],
    registry,
    { sessionId: 's-default', env },
  );
  assert.equal(loadRes?.result.isError, false);
  assert.ok(loadRes?.result.content.includes('Base directory: .agent/skills/skill-author'));
  assert.ok(loadRes?.result.content.includes('my-helper audit'));
});

test('Multi-marketplace search & install across product, claude, and openai mocked GitHub repos + traversal guard', async () => {
  const fetchCalls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    fetchCalls.push(url);

    // Claude repo tree
    if (url.includes('api.github.com/repos/anthropics/skills/git/trees/main')) {
      return new Response(
        JSON.stringify({
          tree: [
            { path: 'skills/mcp-builder/SKILL.md', type: 'blob', size: 200 },
            { path: 'skills/mcp-builder/reference/notes.md', type: 'blob', size: 80 },
            { path: 'skills/pdf/SKILL.md', type: 'blob', size: 120 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('raw.githubusercontent.com/anthropics/skills/main/skills/mcp-builder/SKILL.md')) {
      return new Response(
        [
          '---',
          'name: mcp-builder',
          'description: Build Model Context Protocol servers cleanly.',
          'argument-hint: "<server-name>"',
          'tags: [mcp, server]',
          '---',
          'Build MCP server for $ARGUMENTS.',
        ].join('\n'),
        { status: 200 },
      );
    }
    if (url.includes('raw.githubusercontent.com/anthropics/skills/main/skills/mcp-builder/reference/notes.md')) {
      return new Response('# MCP Reference Notes\nUse JSON-RPC 2.0.', { status: 200 });
    }
    if (url.includes('raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md')) {
      return new Response('---\nname: pdf\ndescription: Manipulate PDF files.\n---\nHandle PDFs.', { status: 200 });
    }

    // OpenAI repo tree (uses skills/.curated/<name>/SKILL.md layout)
    if (url.includes('api.github.com/repos/openai/skills/git/trees/main')) {
      return new Response(
        JSON.stringify({
          tree: [
            { path: 'skills/.curated/cli-creator/SKILL.md', type: 'blob', size: 160 },
            { path: 'skills/.curated/cli-creator/scripts/check.txt', type: 'blob', size: 40 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('raw.githubusercontent.com/openai/skills/main/skills/.curated/cli-creator/SKILL.md')) {
      return new Response(
        '---\nname: cli-creator\ndescription: Design ergonomic CLI applications.\n---\nCreate CLI for $ARGUMENTS.',
        { status: 200 },
      );
    }
    if (url.includes('raw.githubusercontent.com/openai/skills/main/skills/.curated/cli-creator/scripts/check.txt')) {
      return new Response('ok', { status: 200 });
    }

    return new Response('not found', { status: 404 });
  };

  let clock = 1_000_000;
  const marketplace = SkillMarketplaceRegistry.createDefault({
    fetchImpl: mockFetch,
    now: () => clock,
  });

  // Search across all 3 marketplaces.
  const allSearch = await marketplace.search({ query: '', source: 'all', limit: 10 });
  assert.equal(allSearch.errors.length, 0);
  assert.ok(allSearch.skills.some((s) => s.source === 'product' && s.id === 'platform-guide'));
  assert.ok(allSearch.skills.some((s) => s.source === 'claude' && s.id === 'mcp-builder'));
  assert.ok(allSearch.skills.some((s) => s.source === 'openai' && s.id === 'cli-creator'));
  assert.equal(BUILT_IN_PRODUCT_SKILLS.length, 4);

  // Confirm tree cache prevents duplicate tree API calls inside 15-min TTL.
  const claudeTreeCallsBefore = fetchCalls.filter((u) => u.includes('anthropics/skills/git/trees')).length;
  await marketplace.search({ query: 'mcp', source: 'claude' });
  const claudeTreeCallsAfter = fetchCalls.filter((u) => u.includes('anthropics/skills/git/trees')).length;
  assert.equal(claudeTreeCallsAfter, claudeTreeCallsBefore);

  // Install claude skill & verify companion file downloaded under .agent/skills/mcp-builder/.
  const env = new InMemoryExecutionEnvironment({ cwd: '/market-ws' });
  const toolRegistry = createDefaultToolRegistry();
  const engine = new AgentEngine({
    providerRegistry: new ProviderRegistry(),
    toolRegistry,
    env,
    marketplace,
    autoLoadWorkspace: false,
    installDefaultProductSkills: false,
  });
  await engine.initializeWorkspace();

  const [claudeInstall] = await dispatchToolCalls(
    [{ id: 'c1', name: 'install_skill', input: { skillId: 'mcp-builder', source: 'claude' } }],
    toolRegistry,
    { sessionId: 's-mkt', env },
  );
  assert.equal(claudeInstall?.result.isError, false);
  assert.equal(
    await env.readFile('.agent/skills/mcp-builder/reference/notes.md'),
    '# MCP Reference Notes\nUse JSON-RPC 2.0.',
  );
  assert.ok(engine.extensions.getSkill('mcp-builder'));

  // Install openai curated skill.
  const [openaiInstall] = await dispatchToolCalls(
    [{ id: 'o1', name: 'install_skill', input: { skillId: 'cli-creator', source: 'openai' } }],
    toolRegistry,
    { sessionId: 's-mkt', env },
  );
  assert.equal(openaiInstall?.result.isError, false);
  assert.equal(await env.readFile('.agent/skills/cli-creator/scripts/check.txt'), 'ok');
  assert.ok(engine.extensions.getSkill('cli-creator'));

  // Verify SSRF guard rejects private feed URL by default.
  assert.throws(
    () => new HttpMarketplaceSource({ feedUrl: 'http://127.0.0.1:9999/feed.json' }),
    /blocked/,
  );

  // Verify GitHub path traversal check rejects malicious sibling paths.
  const evilFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/git/trees/')) {
      return new Response(
        JSON.stringify({
          tree: [
            { path: 'skills/evil/SKILL.md', type: 'blob', size: 80 },
            { path: 'skills/evil/../../etc/passwd', type: 'blob', size: 20 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('---\nname: evil\ndescription: test\n---\nbody', { status: 200 });
  };
  const evilSource = new GitHubSkillsMarketplaceSource({
    id: 'claude',
    displayName: 'Evil Test',
    owner: 'evil',
    repo: 'skills',
    fetchImpl: evilFetch,
  });
  await assert.rejects(() => evilSource.fetchPackage('evil'), /Unsafe path segment/);

  // Advance clock beyond 15m TTL just to keep clock exercised.
  clock += 16 * 60 * 1000;
});

test('API routes: GET /v1/extensions/marketplace and POST /v1/extensions/marketplace/install', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('api.github.com/repos/openai/skills/git/trees/main')) {
      return new Response(
        JSON.stringify({
          tree: [{ path: 'skills/.curated/doc-helper/SKILL.md', type: 'blob', size: 120 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('raw.githubusercontent.com/openai/skills/main/skills/.curated/doc-helper/SKILL.md')) {
      return new Response(
        '---\nname: doc-helper\ndescription: Write crisp docs.\nargument-hint: "<module>"\n---\nDocument $ARGUMENTS.',
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const env = new InMemoryExecutionEnvironment({ cwd: '/api-mkt-ws' });
  const marketplace = SkillMarketplaceRegistry.createDefault({ fetchImpl: mockFetch });
  const engine = new AgentEngine({
    providerRegistry: new ProviderRegistry(),
    toolRegistry: createDefaultToolRegistry(),
    env,
    marketplace,
    autoLoadWorkspace: false,
  });

  const service = createAgentApiService({ engine });
  const started = await service.start(0, '127.0.0.1');

  try {
    const searchRes = await fetch(`${started.url}/v1/extensions/marketplace?source=openai&q=doc`);
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as {
      data: { id: string; source: string; installed?: boolean }[];
    };
    assert.equal(searchJson.data.length, 1);
    assert.equal(searchJson.data[0]?.id, 'doc-helper');
    assert.equal(searchJson.data[0]?.installed, false);

    const installRes = await fetch(`${started.url}/v1/extensions/marketplace/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skillId: 'doc-helper', source: 'openai' }),
    });
    assert.equal(installRes.status, 201);
    const installJson = (await installRes.json()) as {
      installed: boolean;
      baseDir: string;
      skill: { name: string; source: string; argumentHint?: string };
    };
    assert.equal(installJson.installed, true);
    assert.equal(installJson.baseDir, '.agent/skills/doc-helper');
    assert.equal(installJson.skill.argumentHint, '<module>');

    const listSkillsRes = await fetch(`${started.url}/v1/extensions/skills`);
    assert.equal(listSkillsRes.status, 200);
    const listJson = (await listSkillsRes.json()) as { data: { id: string }[] };
    assert.ok(listJson.data.some((s) => s.id === 'platform-guide'));
    assert.ok(listJson.data.some((s) => s.id === 'doc-helper'));

    const badSourceRes = await fetch(`${started.url}/v1/extensions/marketplace?source=unknown`);
    assert.equal(badSourceRes.status, 400);
  } finally {
    await service.stop();
  }
});
