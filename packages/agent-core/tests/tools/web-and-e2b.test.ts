import assert from 'node:assert/strict';
import test from 'node:test';
import { queryLoop } from '../../src/loop/queryLoop.js';
import { formatRuntimeContextSection } from '../../src/prompts/defaults.js';
import { ProviderRegistry, type CatalogCapableProvider } from '../../src/providers/index.js';
import { createTextMessage } from '../../src/types/messages.js';
import type { LLMStreamParams, StreamChunk } from '../../src/types/providers.js';
import { createInitialLoopState } from '../../src/types/state.js';
import type { AgentTool } from '../../src/types/tools.js';
import {
  BraveSearchProvider,
  DuckDuckGoLiteSearchProvider,
  E2BExecutionEnvironment,
  InMemoryExecutionEnvironment,
  InMemoryMockSearchProvider,
  SearxngSearchProvider,
  SerperSearchProvider,
  TavilySearchProvider,
  ToolRegistry,
  WEB_FETCH_CACHE_TTL_MS,
  WebFetchCache,
  type WebFetchToolOutput,
  buildWebSearchPrompt,
  createDefaultToolRegistry,
  createWebFetchTool,
  createWebSearchTool,
  dispatchToolCalls,
  htmlToMarkdown,
  normalizeAndValidateFetchUrl,
  parseDuckDuckGoLiteHtml,
  partitionToolCalls,
} from '../../src/tools/index.js';

function createRecordingProvider(
  providerId: 'openai' | 'anthropic',
  reply: (params: LLMStreamParams) => string,
): {
  readonly provider: CatalogCapableProvider;
  readonly calls: LLMStreamParams[];
} {
  const calls: LLMStreamParams[] = [];
  const provider: CatalogCapableProvider = {
    id: providerId,
    displayName: `Mock ${providerId}`,
    async *stream(params): AsyncIterable<StreamChunk> {
      calls.push(params);
      const text = reply(params);
      yield { type: 'text_delta', delta: text };
      yield {
        type: 'message_complete',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        content: [{ type: 'text', text }],
      };
    },
    async listModels() {
      return [];
    },
  };
  return { provider, calls };
}

test('web_fetch SSRF guard upgrades http->https and blocks private/loopback/metadata/non-http URLs', () => {
  const upgraded = normalizeAndValidateFetchUrl('http://example.com/docs?a=1');
  assert.equal(upgraded.ok, true);
  if (upgraded.ok) {
    assert.equal(upgraded.url, 'https://example.com/docs?a=1');
    assert.equal(upgraded.upgradedFromHttp, true);
  }

  const blocked = [
    'file:///etc/passwd',
    'ftp://example.com/file',
    'javascript:alert(1)',
    'https://user:pass@example.com/',
    'http://localhost:3000/secret',
    'http://api.local/internal',
    'http://127.0.0.1/admin',
    'http://127.5.5.5/',
    'http://10.0.0.1/meta',
    'http://172.16.4.2/',
    'http://192.168.1.25/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://0.0.0.0/',
  ];

  for (const url of blocked) {
    const res = normalizeAndValidateFetchUrl(url);
    assert.equal(res.ok, false, `Expected "${url}" to be blocked`);
  }
});

test('web_fetch converts HTML to clean Markdown, follows same-host redirects, stops on cross-host redirects, caches for 15m, and extracts via active model', async () => {
  let fakeNow = Date.parse('2026-12-24T12:00:00Z');
  const seenUrls: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    seenUrls.push(url);
    assert.equal(init?.redirect, 'manual');

    if (url === 'https://docs.example.com/start') {
      return new Response(null, {
        status: 301,
        headers: { Location: '/final' },
      });
    }
    if (url === 'https://docs.example.com/final') {
      return new Response(
        '<html><head><title>Ignored</title><style>.x{}</style></head><body><nav>Menu</nav><script>evil()</script><article><h1>Release v2</h1><p>Added <strong>streaming</strong> support.</p><a href="https://docs.example.com/guide">Guide</a></article><footer>Copyright</footer></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    }
    if (url === 'https://docs.example.com/jump') {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://other.example.org/landing' },
      });
    }
    if (url === 'https://docs.example.com/ssrf-hop') {
      return new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      });
    }
    if (url === 'https://docs.example.com/loop') {
      return new Response(null, {
        status: 302,
        headers: { Location: '/loop' },
      });
    }
    return new Response('Not Found', { status: 404 });
  };

  // Sanity check htmlToMarkdown directly
  const md = htmlToMarkdown('<script>bad()</script><h2>Hi</h2><pre><code class="language-ts">const a = 1;</code></pre><p>Tom &amp; Jerry</p>');
  assert.equal(md.includes('bad()'), false);
  assert.ok(md.includes('## Hi'));
  assert.ok(md.includes('```ts\nconst a = 1;\n```'));
  assert.ok(md.includes('Tom & Jerry'));

  const cache = new WebFetchCache<WebFetchToolOutput>();
  const fetchTool = createWebFetchTool({ fetchImpl: mockFetch, cache });
  const env = new InMemoryExecutionEnvironment();

  const { provider, calls } = createRecordingProvider('openai', () => 'Release v2 adds streaming support.');
  const providerRegistry = new ProviderRegistry().register(provider);

  // 1. Same-host redirect + active-model tool-less extraction
  const [okRec] = await dispatchToolCalls(
    [{ id: 'wf1', name: 'web_fetch', input: { url: 'http://docs.example.com/start', prompt: 'What is new?' } }],
    new ToolRegistry([fetchTool]),
    {
      sessionId: 'wf-test',
      env,
      activeModelTarget: 'openai/main-model',
      providerRegistry,
      now: () => fakeNow,
    },
  );
  assert.equal(okRec?.result.isError, false);
  assert.equal(okRec?.result.content, 'Release v2 adds streaming support.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.config.model, 'main-model');
  assert.equal(calls[0]?.tools, undefined);
  const sentPrompt = calls[0]?.messages[0]?.content[0];
  assert.ok(sentPrompt && sentPrompt.type === 'text' && sentPrompt.text.includes('# Release v2'));
  assert.equal(sentPrompt.text.includes('evil()'), false);
  assert.equal(sentPrompt.text.includes('Menu'), false);

  // 2. Cache hit within 15 minutes does not refetch or re-call model
  const fetchCountBefore = seenUrls.length;
  fakeNow += 5 * 60 * 1000;
  const [cacheHit] = await dispatchToolCalls(
    [{ id: 'wf2', name: 'web_fetch', input: { url: 'https://docs.example.com/start', prompt: 'What is new?' } }],
    new ToolRegistry([fetchTool]),
    {
      sessionId: 'wf-test',
      env,
      activeModelTarget: 'openai/main-model',
      providerRegistry,
      now: () => fakeNow,
    },
  );
  assert.equal(cacheHit?.result.content, 'Release v2 adds streaming support.');
  assert.equal(seenUrls.length, fetchCountBefore);
  assert.equal(calls.length, 1);

  // 3. Cache expires after 15 minutes; fallback without provider returns Markdown
  fakeNow += WEB_FETCH_CACHE_TTL_MS;
  const [expiredFallback] = await dispatchToolCalls(
    [{ id: 'wf3', name: 'web_fetch', input: { url: 'https://docs.example.com/start', prompt: 'What is new?' } }],
    new ToolRegistry([fetchTool]),
    { sessionId: 'wf-test', env, now: () => fakeNow },
  );
  assert.equal(expiredFallback?.result.isError, false);
  assert.ok(expiredFallback?.result.content.includes('# Release v2'));
  assert.ok(expiredFallback?.result.content.includes('[Guide](https://docs.example.com/guide)'));

  // 4. Cross-host redirect returns structured notice (no silent follow)
  const [redirectRec] = await dispatchToolCalls(
    [{ id: 'wf4', name: 'web_fetch', input: { url: 'https://docs.example.com/jump', prompt: 'Summarize' } }],
    new ToolRegistry([fetchTool]),
    { sessionId: 'wf-test', env, now: () => fakeNow },
  );
  assert.equal(redirectRec?.result.isError, false);
  assert.ok(redirectRec?.result.content.includes('REDIRECT DETECTED'));
  assert.ok(redirectRec?.result.content.includes('https://other.example.org/landing'));
  assert.equal(seenUrls.includes('https://other.example.org/landing'), false);

  // 5. Redirect to metadata IP blocked
  const [ssrfRedirect] = await dispatchToolCalls(
    [{ id: 'wf5', name: 'web_fetch', input: { url: 'https://docs.example.com/ssrf-hop', prompt: 'Read' } }],
    new ToolRegistry([fetchTool]),
    { sessionId: 'wf-test', env, now: () => fakeNow },
  );
  assert.equal(ssrfRedirect?.result.isError, true);
  assert.ok(ssrfRedirect?.result.content.includes('blocked'));

  // 6. Same-host redirect loop capped at 5 hops
  const [loopRec] = await dispatchToolCalls(
    [{ id: 'wf6', name: 'web_fetch', input: { url: 'https://docs.example.com/loop', prompt: 'Read' } }],
    new ToolRegistry([fetchTool]),
    { sessionId: 'wf-test', env, now: () => fakeNow },
  );
  assert.equal(loopRec?.result.isError, true);
  assert.ok(loopRec?.result.content.includes('Too many same-host redirects'));
});

test('web_search interpolates current date, enforces domain filters, parses adapters, and synthesizes with active model', async () => {
  const fixedNow = () => Date.parse('2026-12-24T18:44:00Z');
  const prompt = buildWebSearchPrompt(fixedNow);
  assert.ok(prompt.includes("Today's date is 2026-12-24"));
  assert.ok(prompt.includes('current year (2026)'));
  assert.ok(prompt.includes('Sources:'));

  // System prompt calendar date & live bash date guidance
  const envSection = formatRuntimeContextSection({
    cwd: '/work',
    currentDate: '2026-12-24T18:44:00Z',
  });
  assert.ok(envSection.content.includes("Today's date is 2026-12-24."));
  assert.equal(envSection.content.includes('18:44:00'), false);
  assert.ok(envSection.content.includes('`date`'));

  const mockProvider = new InMemoryMockSearchProvider([
    {
      title: 'TypeScript Docs',
      url: 'https://www.typescriptlang.org/docs/release-notes',
      snippet: 'Latest TypeScript release notes for 2026.',
      publishedDate: '2026-11-01',
    },
    {
      title: 'Blog Post',
      url: 'https://sub.example.com/ts-post',
      snippet: 'Community overview.',
    },
    {
      title: 'Spam Aggregator',
      url: 'https://spam.invalid/ts',
      snippet: 'Low quality.',
    },
  ]);

  const { provider, calls } = createRecordingProvider(
    'anthropic',
    () => 'TypeScript published new release notes in [TypeScript Docs](https://www.typescriptlang.org/docs/release-notes).',
  );
  const providerRegistry = new ProviderRegistry().register(provider);
  const searchTool = createWebSearchTool({ provider: mockProvider, now: fixedNow });
  const env = new InMemoryExecutionEnvironment();

  const [conflictRec, allowedRec, blockedRec] = await dispatchToolCalls(
    [
      {
        id: 'ws0',
        name: 'web_search',
        input: { query: 'ts', allowed_domains: ['typescriptlang.org'], blocked_domains: ['spam.invalid'] },
      },
      {
        id: 'ws1',
        name: 'web_search',
        input: { query: 'TypeScript 2026', allowed_domains: ['typescriptlang.org'] },
      },
      {
        id: 'ws2',
        name: 'web_search',
        input: { query: 'TypeScript 2026', blocked_domains: ['spam.invalid'] },
      },
    ],
    new ToolRegistry([searchTool]),
    {
      sessionId: 'ws-test',
      env,
      activeModelTarget: 'anthropic/sonnet-test',
      providerRegistry,
      now: fixedNow,
    },
  );

  assert.equal(conflictRec?.result.isError, true);
  assert.ok(conflictRec?.result.content.includes('Cannot specify both'));

  assert.equal(allowedRec?.result.isError, false);
  assert.ok(allowedRec?.result.content.includes('TypeScript published new release notes'));
  assert.ok(allowedRec?.result.content.includes('- [TypeScript Docs](https://www.typescriptlang.org/docs/release-notes)'));
  assert.equal(allowedRec?.result.content.includes('spam.invalid'), false);
  assert.equal(calls[0]?.tools, undefined);
  assert.equal(calls[0]?.config.model, 'sonnet-test');

  assert.equal(blockedRec?.result.isError, false);
  assert.ok(blockedRec?.result.content.includes('sub.example.com'));
  assert.equal(blockedRec?.result.content.includes('spam.invalid'), false);

  // DuckDuckGo Lite HTML parser + uddg unwrapping
  const ddgHtml = `
    <table>
      <tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Farticle" class="result-link">Example Article</a></td></tr>
      <tr><td class="result-snippet">A great <b>summary</b> snippet.</td></tr>
    </table>`;
  const ddgHits = parseDuckDuckGoLiteHtml(ddgHtml);
  assert.equal(ddgHits.length, 1);
  assert.equal(ddgHits[0]?.url, 'https://example.com/article');
  assert.equal(ddgHits[0]?.snippet, 'A great summary snippet.');

  // Adapter wire tests (Tavily, Brave, Serper, SearXNG, DuckDuckGo Lite)
  const adapterFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('api.tavily.com')) {
      return Response.json({ results: [{ title: 'T1', url: 'https://t.example.com', content: 'tavily hit' }] });
    }
    if (url.includes('api.search.brave.com')) {
      return Response.json({ web: { results: [{ title: 'B1', url: 'https://b.example.com', description: 'brave hit' }] } });
    }
    if (url.includes('google.serper.dev')) {
      return Response.json({ organic: [{ title: 'S1', link: 'https://s.example.com', snippet: 'serper hit' }] });
    }
    if (url.includes('searx.local')) {
      return Response.json({ results: [{ title: 'X1', url: 'https://x.example.com', content: 'searx hit' }] });
    }
    return new Response(ddgHtml, { status: 200 });
  };

  assert.equal((await new TavilySearchProvider({ apiKey: 'k', fetchImpl: adapterFetch }).search('q'))[0]?.title, 'T1');
  assert.equal((await new BraveSearchProvider({ apiKey: 'k', fetchImpl: adapterFetch }).search('q'))[0]?.title, 'B1');
  assert.equal((await new SerperSearchProvider({ apiKey: 'k', fetchImpl: adapterFetch }).search('q'))[0]?.title, 'S1');
  assert.equal((await new SearxngSearchProvider({ baseUrl: 'https://searx.local', fetchImpl: adapterFetch }).search('q'))[0]?.title, 'X1');
  assert.equal((await new DuckDuckGoLiteSearchProvider({ fetchImpl: adapterFetch }).search('q'))[0]?.title, 'Example Article');
});

test('web_fetch and web_search batch concurrently in partitionToolCalls', () => {
  const registry = createDefaultToolRegistry();
  const batches = partitionToolCalls(
    [
      { id: 'c1', name: 'web_search', input: { query: 'a' } },
      { id: 'c2', name: 'web_fetch', input: { url: 'https://example.com', prompt: 'p' } },
      { id: 'c3', name: 'bash', input: { command: 'echo hi' } },
    ],
    registry,
  );
  assert.deepEqual(
    batches.map((b) => ({ safe: b.isConcurrencySafe, ids: b.calls.map((c) => c.id) })),
    [
      { safe: true, ids: ['c1', 'c2'] },
      { safe: false, ids: ['c3'] },
    ],
  );
});

test('E2BExecutionEnvironment implements ExecutionEnvironment over fetch with cwd boundary checks', async () => {
  const requests: Array<{ url: string; method: string; auth: string | null }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers.get('authorization'),
    });

    if (url.includes('/files/list')) {
      return Response.json({
        entries: [
          { path: '/home/user/src/b.ts', isDirectory: false, size: 10 },
          { path: '/home/user/src/a.ts', isDirectory: false, size: 5 },
        ],
      });
    }
    if (url.includes('/files/stat')) {
      if (url.includes('missing.txt')) {
        return new Response('Not found', { status: 404 });
      }
      return Response.json({ exists: true, mtimeMs: 123456, size: 7, isDirectory: false });
    }
    if (url.includes('/files') && init?.method === 'PUT') {
      return Response.json({ ok: true });
    }
    if (url.includes('/files') && (!init?.method || init.method === 'GET')) {
      if (url.includes('missing.txt')) {
        return new Response('Not found', { status: 404 });
      }
      return new Response('hello e2b', { status: 200 });
    }
    if (url.includes('/commands')) {
      return Response.json({ exitCode: 0, stdout: 'sandbox-ok\n', stderr: '' });
    }
    return new Response('Unexpected', { status: 500 });
  };

  const e2b = new E2BExecutionEnvironment({
    apiKey: 'e2b_test_key',
    sandboxId: 'sbx-123',
    fetchImpl: mockFetch,
  });

  await e2b.writeFile('src/new.txt', 'hello e2b');
  assert.equal(await e2b.readFile('src/new.txt'), 'hello e2b');
  assert.equal(
    await e2b.readFile('src/new.txt', 'base64'),
    Buffer.from('hello e2b', 'utf8').toString('base64'),
  );
  await assert.rejects(() => e2b.readFile('missing.txt'), /ENOENT/);

  const entries = await e2b.listFiles('src', true);
  assert.deepEqual(
    entries.map((e) => e.path),
    ['src/a.ts', 'src/b.ts'],
  );

  const stat = await e2b.statFile('src/a.ts');
  assert.equal(stat.exists, true);
  assert.equal(stat.mtimeMs, 123456);
  const missingStat = await e2b.statFile('missing.txt');
  assert.equal(missingStat.exists, false);

  const cmd = await e2b.execCommand('echo hi');
  assert.equal(cmd.exitCode, 0);
  assert.equal(cmd.stdout, 'sandbox-ok\n');

  await assert.rejects(() => e2b.readFile('../outside.txt'), /escapes working directory/);
  await assert.rejects(() => e2b.writeFile('/etc/passwd', 'no'), /escapes working directory/);

  assert.ok(requests.every((r) => r.auth === 'Bearer e2b_test_key'));
  assert.ok(requests.every((r) => r.url.includes('/sandboxes/sbx-123/')));
});

test('queryLoop forwards activeModelTarget, providerRegistry, and now() to tools', async () => {
  const fixedClock = 1_766_592_000_000;
  let observedTarget: string | undefined;
  let observedHasRegistry = false;
  let observedNow: number | undefined;

  const probeTool: AgentTool<Record<string, unknown>> = {
    name: 'probe_ctx',
    description: 'Captures ToolContext',
    inputSchema: { type: 'object', properties: {} },
    isReadOnly: true,
    async execute(_input, ctx) {
      observedTarget = ctx.activeModelTarget;
      observedHasRegistry = Boolean(ctx.providerRegistry);
      observedNow = ctx.now?.();
      return { content: 'probed' };
    },
  };

  let turn = 0;
  const provider: CatalogCapableProvider = {
    id: 'openai',
    displayName: 'Mock OpenAI',
    async *stream(): AsyncIterable<StreamChunk> {
      turn++;
      if (turn === 1) {
        yield {
          type: 'message_complete',
          stopReason: 'tool_use',
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          content: [{ type: 'tool_use', id: 'p1', name: 'probe_ctx', input: {} }],
        };
      } else {
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          content: [{ type: 'text', text: 'Done' }],
        };
      }
    },
    async listModels() {
      return [];
    },
  };

  const registry = new ProviderRegistry().register(provider);
  const gen = queryLoop({
    initialState: {
      ...createInitialLoopState('ctx-forward-test'),
      messages: [createTextMessage('user', 'run probe')],
    },
    modelTarget: 'openai/active-test-model',
    providerRegistry: registry,
    toolRegistry: new ToolRegistry([probeTool]),
    env: new InMemoryExecutionEnvironment(),
    now: () => fixedClock,
  });

  while (true) {
    const next = await gen.next();
    if (next.done) {
      assert.equal(next.value.reason, 'completed');
      break;
    }
  }

  assert.equal(observedTarget, 'openai/active-test-model');
  assert.equal(observedHasRegistry, true);
  assert.equal(observedNow, fixedClock);
});
