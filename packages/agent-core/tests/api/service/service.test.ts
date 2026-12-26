import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentEngine,
  InMemoryExecutionEnvironment,
  InMemoryMemoryStore,
  MemoryManager,
  ModelCatalog,
  ProviderRegistry,
  SubagentRegistry,
  createAgentApiService,
  createDefaultToolRegistry,
  type CatalogCapableProvider,
  type ContentBlock,
  type LLMStreamParams,
  type ModelInfo,
  type StreamChunk,
} from '../../../src/index.js';

function makeTestModelInfo(): ModelInfo {
  return {
    provider: 'openai',
    id: 'test-flagship',
    displayName: 'Test Flagship',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    capabilities: {
      toolCall: true,
      vision: false,
      reasoning: true,
    },
  };
}

function createMockProvider(
  streamFn: (params: LLMStreamParams) => AsyncIterable<StreamChunk>,
): CatalogCapableProvider {
  return {
    id: 'openai',
    displayName: 'Mock OpenAI',
    async listModels() {
      return [makeTestModelInfo()];
    },
    stream: streamFn,
  };
}

function parseSseFrames(raw: string): Array<{ event?: string; data: string }> {
  const blocks = raw.split(/\n\n+/);
  const frames: Array<{ event?: string; data: string }> = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    frames.push({
      event: eventName,
      data: dataLines.join('\n'),
    });
  }
  return frames;
}

test('API service: auth, models, OpenAI chat completions JSON & streaming SSE with agent.* events, abort, sessions, extensions, heartbeat, and docs', async () => {
  const docsDir = await mkdtemp(path.join(tmpdir(), 'harness-api-docs-'));
  await writeFile(
    path.join(docsDir, '01-quickstart.md'),
    '---\ntitle: Quickstart\nsection: Getting Started\norder: 1\ndescription: Boot the service\n---\n# Quickstart\n\nHello world.\n',
    'utf8',
  );
  await writeFile(
    path.join(docsDir, '02-auth.md'),
    '---\ntitle: Authentication\nsection: Security\norder: 2\n---\n# Authentication\n\nUse Bearer keys.\n',
    'utf8',
  );

  // Local mock JSON-RPC 2.0 HTTP MCP server
  const mcpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      res.setHeader('content-type', 'application/json');
      if (rpc.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'ping_remote',
                  description: 'Remote ping tool',
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: 'pong' }], isError: false },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const mcpAddr = mcpServer.address();
  const mcpPort = typeof mcpAddr === 'object' && mcpAddr ? mcpAddr.port : 0;

  let abortObserved = false;

  const provider = createMockProvider(async function* (params) {
    // Heartbeat / autoDream prompt detection
    const sys = params.systemPrompt ?? '';
    const lastText = JSON.stringify(params.messages);
    if (sys.includes('memory consolidation') || lastText.includes('<session_notes>')) {
      yield {
        type: 'message_complete',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              topics: { project: '# Project\nVerified API service.' },
              index: '# Memory Index\n- Verified API service.',
            }),
          },
        ],
        stopReason: 'end_turn',
        usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
      };
      return;
    }

    // Abort simulation for slow stream
    if (lastText.includes('TRIGGER_SLOW_ABORT')) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        params.signal?.addEventListener(
          'abort',
          () => {
            abortObserved = true;
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      yield {
        type: 'message_complete',
        content: [{ type: 'text', text: 'Aborted' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
      return;
    }

    // Tool-calling turn for streaming agent.* event verification
    const hasToolResult = params.messages.some((m) => m.role === 'tool');
    if (lastText.includes('USE_READ_TOOL') && !hasToolResult) {
      yield {
        type: 'thinking_delta',
        delta: 'Inspecting workspace file first. ',
      };
      yield {
        type: 'tool_call_start',
        toolCallId: 'tc-read-1',
        toolName: 'read',
      };
      yield {
        type: 'tool_call_delta',
        toolCallId: 'tc-read-1',
        argumentsDelta: '{"path":"hello.txt"}',
      };
      const content: ContentBlock[] = [
        { type: 'thinking', thinking: 'Inspecting workspace file first.' },
        { type: 'tool_use', id: 'tc-read-1', name: 'read', input: { path: 'hello.txt' } },
      ];
      yield {
        type: 'message_complete',
        content,
        stopReason: 'tool_use',
        usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155 },
      };
      return;
    }

    // Standard streamed text deltas
    yield { type: 'thinking_delta', delta: 'Formulating answer. ' };
    yield { type: 'text_delta', delta: 'Hello ' };
    yield { type: 'text_delta', delta: 'OpenAI!' };
    yield {
      type: 'message_complete',
      content: [
        { type: 'thinking', thinking: 'Formulating answer.' },
        { type: 'text', text: 'Hello OpenAI!' },
      ],
      stopReason: 'end_turn',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    };
  });

  const catalog = new ModelCatalog();
  catalog.seedModels('openai', [makeTestModelInfo()]);
  const providerRegistry = new ProviderRegistry({ catalog }).register(provider);
  const env = new InMemoryExecutionEnvironment({
    cwd: '/api-test-ws',
    files: { 'hello.txt': 'file-body-content' },
  });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/api-test-state' });
  const memoryManager = new MemoryManager({ store: new InMemoryMemoryStore() });
  const toolRegistry = createDefaultToolRegistry();
  const subagentRegistry = new SubagentRegistry();

  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry,
    env,
    stateEnv,
    memoryManager,
    autoLoadWorkspace: false,
    enableAutoDream: false,
    defaultModelTarget: 'openai/test-flagship',
  });

  const service = createAgentApiService({
    engine,
    subagentRegistry,
    docsDir,
    apiKeys: ['sk-test-secret-123'],
    maxBodyBytes: 32 * 1024,
    allowPrivateExtensionUrls: false,
    version: '6c-test',
  });

  const started = await service.start(0, '127.0.0.1');
  const baseUrl = started.url;
  const authHeaders = {
    authorization: 'Bearer sk-test-secret-123',
    'content-type': 'application/json',
  };

  try {
    // 1. Health endpoint open; /v1/models requires valid Bearer key
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { status: string; version: string };
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.version, '6c-test');

    const unauthRes = await fetch(`${baseUrl}/v1/models`);
    assert.equal(unauthRes.status, 401);
    const wrongKeyRes = await fetch(`${baseUrl}/v1/models`, {
      headers: { authorization: 'Bearer wrong-key' },
    });
    assert.equal(wrongKeyRes.status, 401);

    const modelsRes = await fetch(`${baseUrl}/v1/models`, {
      headers: { authorization: 'Bearer sk-test-secret-123' },
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as {
      object: string;
      data: Array<{
        id: string;
        context_window: number;
        capabilities: { reasoning: boolean; tools: boolean };
      }>;
    };
    assert.equal(modelsJson.object, 'list');
    assert.equal(modelsJson.data[0]?.id, 'openai/test-flagship');
    assert.equal(modelsJson.data[0]?.context_window, 128_000);
    assert.equal(modelsJson.data[0]?.capabilities.reasoning, true);

    // 2. Body size limit (413) and malformed JSON (400)
    const tooLargeRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ model: 'openai/test-flagship', pad: 'x'.repeat(40_000) }),
    });
    assert.equal(tooLargeRes.status, 413);

    const badJsonRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 3. Non-streaming POST /v1/chat/completions + session persistence
    const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'openai/test-flagship',
        session_id: 'sess-sync-1',
        reasoning_effort: 'medium',
        messages: [
          { role: 'system', content: 'Be precise.' },
          { role: 'user', content: 'Say hello!' },
        ],
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = (await chatRes.json()) as {
      object: string;
      session_id: string;
      choices: Array<{
        finish_reason: string;
        message: { role: string; content: string; reasoning_content?: string };
      }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    assert.equal(chatJson.object, 'chat.completion');
    assert.equal(chatJson.session_id, 'sess-sync-1');
    assert.equal(chatJson.choices[0]?.message.content, 'Hello OpenAI!');
    assert.equal(chatJson.choices[0]?.message.reasoning_content, 'Formulating answer.');
    assert.equal(chatJson.choices[0]?.finish_reason, 'stop');
    assert.equal(chatJson.usage.total_tokens, 100);

    // 4. GET /v1/sessions/:id & POST /v1/sessions/:id/resume
    const sessionRes = await fetch(`${baseUrl}/v1/sessions/sess-sync-1`, {
      headers: authHeaders,
    });
    assert.equal(sessionRes.status, 200);
    const sessionJson = (await sessionRes.json()) as { sessionId: string; messageCount: number };
    assert.equal(sessionJson.sessionId, 'sess-sync-1');
    assert.ok(sessionJson.messageCount >= 2);

    const resumeRes = await fetch(`${baseUrl}/v1/sessions/sess-sync-1/resume`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ input: 'Follow up question', stream: false }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeJson = (await resumeRes.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(resumeJson.choices[0]?.message.content, 'Hello OpenAI!');

    // 5. Streaming SSE with x-agent-events: true + tool_result + checkpoint_saved
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-agent-events': 'true' },
      body: JSON.stringify({
        model: 'openai/test-flagship',
        session_id: 'sess-stream-1',
        stream: true,
        messages: [{ role: 'user', content: 'Please USE_READ_TOOL on hello.txt' }],
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.headers.get('content-type')?.includes('text/event-stream'));
    const rawSse = await streamRes.text();
    const frames = parseSseFrames(rawSse);

    const unnamedChunks = frames.filter((f) => !f.event && f.data !== '[DONE]');
    const parsedChunks = unnamedChunks.map((f) => JSON.parse(f.data) as {
      object: string;
      choices: Array<{
        delta: { content?: string; reasoning_content?: string; tool_calls?: unknown[] };
        finish_reason: string | null;
      }>;
    });
    assert.ok(parsedChunks.some((c) => c.choices[0]?.delta.tool_calls));
    assert.ok(parsedChunks.some((c) => c.choices[0]?.delta.content === 'Hello '));
    assert.ok(parsedChunks.some((c) => c.choices[0]?.finish_reason === 'stop'));
    assert.equal(frames.at(-1)?.data, '[DONE]');

    assert.ok(frames.some((f) => f.event === 'agent.tool_result'));
    assert.ok(frames.some((f) => f.event === 'agent.checkpoint_saved'));
    const toolResult = JSON.parse(frames.find((f) => f.event === 'agent.tool_result')!.data);
    assert.equal(typeof toolResult.output, 'string');
    assert.equal(typeof toolResult.isError, 'boolean');
    assert.ok(frames.some((f) => f.event === 'agent.turn_start'));
    const runComplete = JSON.parse(frames.find((f) => f.event === 'agent.run_complete')!.data);
    assert.equal(runComplete.reason, 'completed');

    // 6. Client abort propagation
    const abortCtrl = new AbortController();
    const abortPromise = fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      signal: abortCtrl.signal,
      body: JSON.stringify({
        model: 'openai/test-flagship',
        stream: true,
        messages: [{ role: 'user', content: 'TRIGGER_SLOW_ABORT' }],
      }),
    })
      .then(async (res) => {
        abortCtrl.abort();
        await res.text().catch(() => undefined);
      })
      .catch(() => undefined);
    setTimeout(() => abortCtrl.abort(), 80);
    await abortPromise;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(abortObserved, true);

    // 7. Extensions CRUD (skills + SSRF block + MCP plugin add/remove)
    const skillCreateRes = await fetch(`${baseUrl}/v1/extensions/skills`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'api-checklist',
        name: 'api-checklist',
        description: 'Validate API specs',
        promptTemplate: 'Always validate status codes.',
      }),
    });
    assert.equal(skillCreateRes.status, 201);

    const skillListRes = await fetch(`${baseUrl}/v1/extensions/skills`, { headers: authHeaders });
    const skillListJson = (await skillListRes.json()) as { data: Array<{ id: string }> };
    assert.ok(skillListJson.data.some((s) => s.id === 'api-checklist'));

    const skillDeleteRes = await fetch(`${baseUrl}/v1/extensions/skills/api-checklist`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(skillDeleteRes.status, 200);

    // Private SSRF blocked by default
    const ssrfRes = await fetch(`${baseUrl}/v1/extensions/plugins`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'bad-ssrf-plugin',
        name: 'Bad SSRF Plugin',
        mcpServers: [
          { name: 'meta', transport: 'streamable-http', url: 'http://169.254.169.254/latest' },
        ],
      }),
    });
    assert.equal(ssrfRes.status, 400);

    // Trusted internal MCP registration via opt-in service instance
    const trustedService = createAgentApiService({
      engine,
      subagentRegistry,
      allowPrivateExtensionUrls: true,
    });
    const trustedStarted = await trustedService.start(0, '127.0.0.1');
    try {
      const pluginCreateRes = await fetch(`${trustedStarted.url}/v1/extensions/plugins`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'remote-mcp-plugin',
          name: 'Remote MCP Plugin',
          mcpServers: [
            {
              name: 'ping',
              transport: 'streamable-http',
              url: `http://127.0.0.1:${mcpPort}/mcp`,
            },
          ],
        }),
      });
      assert.equal(pluginCreateRes.status, 201);
      const pluginJson = (await pluginCreateRes.json()) as {
        registration: { toolsRegistered: number };
      };
      assert.equal(pluginJson.registration.toolsRegistered, 1);
      assert.equal(toolRegistry.has('remote-mcp-plugin_ping__ping_remote'), true);

      const pluginDeleteRes = await fetch(
        `${trustedStarted.url}/v1/extensions/plugins/remote-mcp-plugin`,
        { method: 'DELETE' },
      );
      assert.equal(pluginDeleteRes.status, 200);
      assert.equal(toolRegistry.has('remote-mcp-plugin_ping__ping_remote'), false);
    } finally {
      await trustedService.stop();
    }

    // 8. POST /v1/heartbeat triggers MemoryManager.runAutoDream
    const heartbeatRes = await fetch(`${baseUrl}/v1/heartbeat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'openai/test-flagship',
        force: true,
        sessionNotes: ['Session 1 verified streaming and tools.'],
      }),
    });
    assert.equal(heartbeatRes.status, 200);
    const heartbeatJson = (await heartbeatRes.json()) as {
      status: string;
      dream: { status: string };
    };
    assert.equal(heartbeatJson.status, 'ok');
    assert.equal(heartbeatJson.dream.status, 'consolidated');

    // 9. Docs manifest, clean .md delivery & strict path traversal rejection
    const manifestRes = await fetch(`${baseUrl}/v1/docs/manifest`, { headers: authHeaders });
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as {
      items: Array<{ slug: string; title: string; section: string; order: number }>;
    };
    assert.deepEqual(
      manifestJson.items.map((i) => i.slug),
      ['01-quickstart', '02-auth'],
    );

    const pageRes = await fetch(`${baseUrl}/v1/docs/page/01-quickstart`, {
      headers: authHeaders,
    });
    assert.equal(pageRes.status, 200);
    const pageJson = (await pageRes.json()) as { slug: string; content: string };
    assert.equal(pageJson.slug, '01-quickstart');
    assert.ok(pageJson.content.includes('# Quickstart'));

    const traversalRes = await fetch(`${baseUrl}/v1/docs/page/..%2F..%2Fetc%2Fpasswd`, {
      headers: authHeaders,
    });
    assert.equal(traversalRes.status, 400);
  } finally {
    await service.stop();
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    await rm(docsDir, { recursive: true, force: true });
  }
});
