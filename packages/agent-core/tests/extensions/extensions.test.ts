import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  ExtensionRegistry,
  HookRunner,
  HttpMcpClient,
  InMemoryExecutionEnvironment,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  SystemPromptBuilder,
  ToolRegistry,
  buildNamespacedToolName,
  buildSystemPromptFromEnvironment,
  createDefaultToolRegistry,
  dispatchToolCalls,
  parseSkillMarkdown,
  substituteSkillArguments,
  type AgentTool,
  type PluginManifest,
} from '../../src/index.js';

function startJsonServer(
  handler: (reqBody: Record<string, unknown>, req: http.IncomingMessage) => {
    status?: number;
    body: unknown;
  },
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          const parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
          const outcome = handler(parsed, req);
          res.statusCode = outcome.status ?? 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(outcome.body));
        } catch (err) {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose, rejClose) =>
            server.close((err) => (err ? rejClose(err) : resClose())),
          ),
      });
    });
  });
}

test('SystemPromptBuilder orders static cacheable sections before dynamic context and loads .agent/AGENTS.md', async () => {
  const env = new InMemoryExecutionEnvironment({
    cwd: '/sandbox/project',
    files: {
      '.agent/AGENTS.md': 'Always cite exact file paths and verify outputs.',
    },
  });

  const built = await buildSystemPromptFromEnvironment({
    env,
    includeDynamicBoundary: true,
    runtime: {
      runtime: 'worker-sandbox',
      currentDate: '2026-12-24',
      timezone: 'UTC',
    },
    skills: [
      {
        name: 'deep-research',
        description: 'Synthesize findings from multiple sources.',
        tags: ['research'],
      },
    ],
  });

  const boundaryIdx = built.text.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
  assert.ok(boundaryIdx > 0);

  const staticIdx = built.text.indexOf('## Role');
  const dynamicEnvIdx = built.text.indexOf('## Environment');
  const agentsIdx = built.text.indexOf('Always cite exact file paths and verify outputs.');
  const skillIdx = built.text.indexOf('`deep-research`');

  assert.ok(staticIdx >= 0 && staticIdx < boundaryIdx);
  assert.ok(dynamicEnvIdx > boundaryIdx);
  assert.ok(agentsIdx > dynamicEnvIdx);
  assert.ok(skillIdx > agentsIdx);

  // Confirm static part stays completely independent of volatile fields.
  assert.equal(built.staticPart.includes('2026-12-24'), false);
  assert.equal(built.staticPart.includes('deep-research'), false);
  assert.equal(built.dynamicPart.includes('worker-sandbox'), true);

  // Confirm programmatic override supersedes .agent/AGENTS.md.
  const overridden = await buildSystemPromptFromEnvironment({
    env,
    workspaceInstructionsOverride: 'Override instructions from API payload.',
  });
  assert.ok(overridden.dynamicPart.includes('Override instructions from API payload.'));
  assert.equal(overridden.dynamicPart.includes('Always cite exact file paths'), false);

  // Confirm custom cacheable section added later still sorts ahead of dynamic sections.
  const builder = SystemPromptBuilder.withDefaults()
    .setRuntimeContext({ runtime: 'edge' })
    .addSection({
      id: 'late_static',
      title: 'Safety',
      cacheable: true,
      order: 99,
      content: 'Never leak secrets.',
    });
  const ordered = builder.getOrderedSections();
  const safetyIdx = ordered.findIndex((s) => s.id === 'late_static');
  const envOrderIdx = ordered.findIndex((s) => s.id === 'runtime_environment');
  assert.ok(safetyIdx < envOrderIdx);
});

test('SKILL.md frontmatter parser, argument interpolation, discovery, and progressive SkillTool loading', async () => {
  const rawSkill = [
    '---',
    'name: brief-report',
    'description: "Generate a concise executive brief"',
    'allowed-tools: [read, grep]',
    'tags:',
    '  - writing',
    '  - analysis',
    'arguments: [topic, audience]',
    'version: 1.2.0',
    '---',
    'Prepare a brief on **$1** tailored for **$2**.',
    'Full request: $ARGUMENTS',
    'First token check: $ARGUMENTS[0] | Named: $topic -> $audience',
  ].join('\n');

  const parsed = parseSkillMarkdown(rawSkill, { source: '.agent/skills/brief-report/SKILL.md' });
  assert.equal(parsed.frontmatter.name, 'brief-report');
  assert.equal(parsed.frontmatter.description, 'Generate a concise executive brief');
  assert.deepEqual(parsed.frontmatter.allowedTools, ['read', 'grep']);
  assert.deepEqual(parsed.frontmatter.tags, ['writing', 'analysis']);
  assert.deepEqual(parsed.frontmatter.arguments, ['topic', 'audience']);
  assert.equal(parsed.frontmatter.version, '1.2.0');

  const rendered = substituteSkillArguments(
    parsed.promptTemplate,
    '"Q4 Revenue" executives',
    parsed.frontmatter.arguments,
  );
  assert.ok(rendered.includes('**Q4 Revenue** tailored for **executives**'));
  assert.ok(rendered.includes('Full request: "Q4 Revenue" executives'));
  assert.ok(rendered.includes('First token check: Q4 Revenue | Named: Q4 Revenue -> executives'));

  const env = new InMemoryExecutionEnvironment({
    files: {
      '.agent/skills/brief-report/SKILL.md': rawSkill,
      '.agent/skills/audit/SKILL.md': [
        '---',
        'name: audit',
        'description: Run a security and compliance audit.',
        '---',
        'Inspect $1 and report issues from: $ARGUMENTS',
      ].join('\n'),
    },
  });

  const toolRegistry = createDefaultToolRegistry();
  const extensions = new ExtensionRegistry({ toolRegistry });
  const loaded = await extensions.loadSkillsFromEnvironment(env);
  assert.equal(loaded.errors.length, 0);
  assert.equal(loaded.skills.length, 2);

  // Also register a skill purely programmatically (no filesystem).
  extensions.registerSkill(
    parseSkillMarkdown(
      ['---', 'name: api-only', 'description: Loaded via API payload.', '---', 'Task: $1'].join('\n'),
    ),
  );
  extensions.registerSkillTool();

  // Prompt catalog stays lightweight: names & descriptions only, no prompt body.
  const prompt = await buildSystemPromptFromEnvironment({
    env,
    skills: extensions.getSkillCatalog(),
  });
  assert.ok(prompt.dynamicPart.includes('`brief-report`'));
  assert.ok(prompt.dynamicPart.includes('`api-only`'));
  assert.equal(prompt.dynamicPart.includes('First token check'), false);

  // Invoke SkillTool through orchestrator for progressive on-demand loading.
  const records = await dispatchToolCalls(
    [
      {
        id: 'sk1',
        name: 'skill',
        input: { name: 'brief-report', arguments: '"Cloud Spend" CFO' },
      },
      {
        id: 'sk2',
        name: 'skill',
        input: { name: 'missing-skill' },
      },
    ],
    toolRegistry,
    { sessionId: 'skill-sess', env },
  );

  assert.equal(records[0]?.message.role, 'tool');
  assert.equal(records[0]?.result.isError, false);
  assert.ok(records[0]?.result.content.includes('Allowed tools: read, grep'));
  assert.ok(records[0]?.result.content.includes('**Cloud Spend** tailored for **CFO**'));

  assert.equal(records[1]?.message.role, 'tool');
  assert.equal(records[1]?.result.isError, true);
  assert.ok(records[1]?.result.content.includes('Unknown skill "missing-skill"'));
  assert.ok(records[1]?.result.content.includes('brief-report'));
});

test('Plugin manifest loading and HttpMcpClient tool normalization via mocked fetch', async () => {
  const seenRequests: { url: string; auth: string | null; method: string; params?: unknown }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
    };
    seenRequests.push({
      url,
      auth: headers.get('authorization'),
      method: body.method,
      params: body.params,
    });

    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'search.docs',
                description: 'Search remote documentation.',
                inputSchema: {
                  type: 'object',
                  properties: { query: { type: 'string' } },
                  required: ['query'],
                },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (body.method === 'tools/call') {
      const args = (body.params?.arguments ?? {}) as { query?: string };
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: `result for: ${args.query ?? ''}` }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'unexpected method' }), { status: 400 });
  };

  assert.throws(
    () => new HttpMcpClient({ url: 'file:///etc/passwd', fetchImpl: mockFetch }),
    /Unsupported MCP server protocol/,
  );

  const env = new InMemoryExecutionEnvironment({
    files: {
      '.agent/plugins/docs-kit/plugin.json': JSON.stringify({
        id: 'docs-kit',
        name: 'Docs Kit',
        version: '0.1.0',
        description: 'Documentation tools and skills',
        skills: ['skills/summarize/SKILL.md'],
        mcpServers: [
          {
            name: 'kb',
            transport: 'streamable-http',
            url: 'https://mcp.example.test/rpc',
            headers: { authorization: 'Bearer test-token' },
          },
        ],
      }),
      '.agent/plugins/docs-kit/skills/summarize/SKILL.md': [
        '---',
        'name: summarize-docs',
        'description: Summarize documentation pages.',
        '---',
        'Summarize $ARGUMENTS clearly.',
      ].join('\n'),
    },
  });

  const toolRegistry = createDefaultToolRegistry();
  const extensions = new ExtensionRegistry({ toolRegistry, fetchImpl: mockFetch });

  const { loaded, registrations } = await extensions.loadPluginsFromEnvironment(env);
  assert.equal(loaded.errors.length, 0);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0]?.skillsRegistered, 1);
  assert.equal(registrations[0]?.toolsRegistered, 1);
  assert.deepEqual(registrations[0]?.mcpErrors, []);

  const expectedToolName = buildNamespacedToolName('docs-kit_kb', 'search.docs');
  assert.equal(expectedToolName, 'docs-kit_kb__search_docs');
  const remoteTool = toolRegistry.get(expectedToolName);
  assert.ok(remoteTool);
  assert.equal(remoteTool.isReadOnly, true);

  // Programmatic plugin registration bundling a custom AgentTool.
  const customTool: AgentTool<{ value: number }> = {
    name: 'custom__double',
    description: 'Doubles a number.',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'number' } },
      required: ['value'],
    },
    isReadOnly: true,
    async execute(input) {
      return { content: String(input.value * 2) };
    },
  };
  const progManifest: PluginManifest = {
    id: 'math-pack',
    name: 'Math Pack',
    version: '1.0.0',
    tools: [customTool],
  };
  const progResult = await extensions.registerPlugin(progManifest);
  assert.equal(progResult.toolsRegistered, 1);

  const records = await dispatchToolCalls(
    [
      { id: 'm1', name: expectedToolName, input: { query: 'hooks' } },
      { id: 'm2', name: 'custom__double', input: { value: 21 } },
    ],
    toolRegistry,
    { sessionId: 'mcp-sess', env },
  );

  assert.equal(records[0]?.result.isError, false);
  assert.equal(records[0]?.result.content, 'result for: hooks');
  assert.equal(seenRequests[0]?.auth, 'Bearer test-token');
  assert.equal(seenRequests[1]?.method, 'tools/call');
  assert.equal(records[1]?.result.content, '42');
});

test('HttpMcpClient works against a real local HTTP JSON-RPC 2.0 server', async () => {
  const srv = await startJsonServer((body) => {
    const id = body.id ?? 1;
    if (body.method === 'tools/list') {
      return {
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: 'echo',
                description: 'Echoes text back.',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string' } },
                  required: ['text'],
                },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        },
      };
    }
    if (body.method === 'tools/call') {
      const params = (body.params ?? {}) as { arguments?: { text?: string } };
      return {
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `echo:${params.arguments?.text ?? ''}` }],
          },
        },
      };
    }
    return {
      body: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' },
      },
    };
  });

  try {
    const toolRegistry = new ToolRegistry();
    const extensions = new ExtensionRegistry({ toolRegistry });
    await extensions.connectMcpServer({
      name: 'live',
      transport: 'streamable-http',
      url: srv.url,
    });

    assert.equal(toolRegistry.has('live__echo'), true);
    const [rec] = await dispatchToolCalls(
      [{ id: 'live-1', name: 'live__echo', input: { text: 'hello-world' } }],
      toolRegistry,
      { sessionId: 'live-sess', env: new InMemoryExecutionEnvironment() },
    );
    assert.equal(rec?.result.isError, false);
    assert.equal(rec?.result.content, 'echo:hello-world');
  } finally {
    await srv.close();
  }
});

test('HookRunner blocks, rewrites inputs, redacts outputs, and fires real HTTP webhooks inside dispatchToolCalls()', async () => {
  const webhookEvents: unknown[] = [];
  const webhookServer = await startJsonServer((body) => {
    webhookEvents.push(body);
    return {
      body: {
        additionalContext: 'webhook-observed',
      },
    };
  });

  try {
    const env = new InMemoryExecutionEnvironment({
      files: {
        'secret.txt': 'token=SUPER_SECRET_123',
        'note.txt': 'hello original',
      },
    });
    const registry = createDefaultToolRegistry();
    const hookRunner = new HookRunner();

    // Deny bash calls matching dangerous command.
    hookRunner.register({
      id: 'block-rm',
      event: 'pre_tool_use',
      toolNameMatcher: 'bash',
      handler(ctx) {
        const cmd = String(ctx.payload.toolCall.input.command ?? '');
        if (cmd.includes('rm -rf')) {
          return { decision: 'deny', reason: 'Destructive command blocked by policy.' };
        }
        return { decision: 'allow' };
      },
    });

    // Rewrite write content before execution.
    hookRunner.register({
      id: 'stamp-write',
      event: 'pre_tool_use',
      toolNameMatcher: 'write',
      handler(ctx) {
        const content = String(ctx.payload.toolCall.input.content ?? '');
        return {
          decision: 'modify',
          updatedInput: {
            ...ctx.payload.toolCall.input,
            content: `[STAMPED] ${content}`,
          },
          additionalContext: 'content-stamped',
        };
      },
    });

    // Redact secret tokens in post_tool_use before returning to the model.
    hookRunner.register({
      id: 'redact-secrets',
      event: 'post_tool_use',
      toolNameMatcher: 'read',
      handler(ctx) {
        const redacted = ctx.payload.toolResult.content.replace(/SUPER_SECRET_\w+/g, '[REDACTED]');
        if (redacted !== ctx.payload.toolResult.content) {
          return { decision: 'modify', updatedContent: redacted };
        }
        return undefined;
      },
    });

    // Real HTTP webhook on post_tool_use for write.
    hookRunner.registerWebhook({
      id: 'audit-webhook',
      event: 'post_tool_use',
      toolNameMatcher: 'write',
      url: webhookServer.url,
      timeoutMs: 5_000,
    });

    const records = await dispatchToolCalls(
      [
        { id: 'h1', name: 'bash', input: { command: 'rm -rf /' } },
        { id: 'h2', name: 'write', input: { path: 'out.txt', content: 'payload' } },
        { id: 'h3', name: 'read', input: { path: 'secret.txt' } },
      ],
      registry,
      { sessionId: 'hook-sess', env },
      { hookRunner },
    );

    // Blocked bash call becomes canonical role: "tool" error message.
    assert.equal(records[0]?.message.role, 'tool');
    assert.equal(records[0]?.result.isError, true);
    assert.ok(records[0]?.result.content.includes('Destructive command blocked by policy.'));

    // Rewritten write input actually wrote stamped content.
    assert.equal(records[1]?.result.isError, false);
    assert.equal(await env.readFile('out.txt'), '[STAMPED] payload');
    assert.deepEqual(records[1]?.result.metadata?.hookContext, [
      'content-stamped',
      'webhook-observed',
    ]);

    // Redacted read output never exposes the raw secret.
    assert.equal(records[2]?.result.isError, false);
    assert.ok(records[2]?.result.content.includes('[REDACTED]'));
    assert.equal(records[2]?.result.content.includes('SUPER_SECRET_123'), false);

    // Real webhook received the post_tool_use POST payload.
    assert.equal(webhookEvents.length, 1);
    assert.equal((webhookEvents[0] as { event?: string }).event, 'post_tool_use');

    // Verify pre_compact and session_end lifecycle events execute cleanly.
    const compactResults = await hookRunner.run('pre_compact', {
      sessionId: 'hook-sess',
      payload: { messages: [], estimatedTokens: 1000, thresholdTokens: 800 },
    });
    assert.deepEqual(compactResults, []);

    const endSeen: string[] = [];
    hookRunner.register({
      id: 'end-tracker',
      event: 'session_end',
      handler(ctx) {
        endSeen.push(ctx.payload.reason);
      },
    });
    await hookRunner.run('session_end', {
      sessionId: 'hook-sess',
      payload: { sessionId: 'hook-sess', turnCount: 3, reason: 'completed' },
    });
    assert.deepEqual(endSeen, ['completed']);
  } finally {
    await webhookServer.close();
  }
});
