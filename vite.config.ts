import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
      {
        name: 'serve-markdown-docs-dev',
        configureServer(server) {
          const docsDir = path.resolve(__dirname, 'packages/agent-core/api/frontend/content');
          const safeSlugRe = /^[a-zA-Z0-9_-]+$/;

          const parseMeta = (slug: string, md: string) => {
            const norm = md.replace(/\r\n/g, '\n');
            let title = slug.replace(/^\d+-/, '').replace(/-/g, ' ');
            let section = 'Documentation';
            let order = 999;
            let description: string | undefined;
            if (norm.startsWith('---\n')) {
              const end = norm.indexOf('\n---', 4);
              if (end !== -1) {
                for (const line of norm.slice(4, end).split('\n')) {
                  const idx = line.indexOf(':');
                  if (idx <= 0) continue;
                  const k = line.slice(0, idx).trim();
                  const v = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
                  if (k === 'title' && v) title = v;
                  else if (k === 'section' && v) section = v;
                  else if (k === 'description' && v) description = v;
                  else if (k === 'order' && Number.isFinite(Number(v))) order = Number(v);
                }
              }
            }
            return { slug, title, section, order, ...(description ? { description } : {}) };
          };

          server.middlewares.use((req, res, next) => {
            const urlPath = (req.url || '/').split('?')[0] || '/';
            if (req.method === 'GET' && urlPath === '/v1/docs/manifest') {
              try {
                const entries = fs.readdirSync(docsDir).filter((f) => f.endsWith('.md')).sort();
                const items = entries
                  .map((file) => {
                    const slug = file.slice(0, -3);
                    if (!safeSlugRe.test(slug)) return null;
                    const target = path.resolve(docsDir, file);
                    if (!target.startsWith(docsDir + path.sep)) return null;
                    return parseMeta(slug, fs.readFileSync(target, 'utf8'));
                  })
                  .filter((x): x is NonNullable<typeof x> => x !== null)
                  .sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
                const sections = Array.from(new Set(items.map((i) => i.section)));
                res.setHeader('content-type', 'application/json; charset=utf-8');
                res.end(JSON.stringify({ items, sections }));
                return;
              } catch {
                res.statusCode = 404;
                res.end(JSON.stringify({ error: { message: 'Docs directory unavailable' } }));
                return;
              }
            }

            if (req.method === 'GET' && urlPath.startsWith('/v1/docs/page/')) {
              const rawSlug = urlPath.slice('/v1/docs/page/'.length);
              let slug = '';
              try {
                slug = decodeURIComponent(rawSlug).trim();
              } catch {
                res.statusCode = 400;
                res.setHeader('content-type', 'application/json; charset=utf-8');
                res.end(JSON.stringify({ error: { message: 'Malformed docs slug' } }));
                return;
              }
              if (!safeSlugRe.test(slug)) {
                res.statusCode = 400;
                res.setHeader('content-type', 'application/json; charset=utf-8');
                res.end(JSON.stringify({ error: { message: 'Invalid docs slug' } }));
                return;
              }
              const target = path.resolve(docsDir, `${slug}.md`);
              if (!target.startsWith(docsDir + path.sep) || !fs.existsSync(target)) {
                res.statusCode = 404;
                res.setHeader('content-type', 'application/json; charset=utf-8');
                res.end(JSON.stringify({ error: { message: 'Docs page not found' } }));
                return;
              }
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ slug, content: fs.readFileSync(target, 'utf8') }));
              return;
            }

            if (req.method === 'GET' && urlPath === '/v1/models') {
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(
                JSON.stringify({
                  object: 'list',
                  data: [
                    {
                      id: 'gpt-4o',
                      object: 'model',
                      created: 1715367049,
                      owned_by: 'openai',
                      displayName: 'GPT-4o',
                      provider: 'openai',
                      contextWindow: 128000,
                      maxOutputTokens: 4096,
                      capabilities: { streaming: true, tools: true, vision: true, reasoning: false },
                    },
                    {
                      id: 'gpt-4o-mini',
                      object: 'model',
                      created: 1721299999,
                      owned_by: 'openai',
                      displayName: 'GPT-4o Mini',
                      provider: 'openai',
                      contextWindow: 128000,
                      maxOutputTokens: 16384,
                      capabilities: { streaming: true, tools: true, vision: false, reasoning: false },
                    },
                    {
                      id: 'o1',
                      object: 'model',
                      created: 1726000000,
                      owned_by: 'openai',
                      displayName: 'OpenAI o1',
                      provider: 'openai',
                      contextWindow: 200000,
                      maxOutputTokens: 100000,
                      capabilities: { streaming: true, tools: true, vision: true, reasoning: true },
                    },
                    {
                      id: 'meta/llama-3.3-70b-instruct',
                      object: 'model',
                      created: 1730000000,
                      owned_by: 'nvidia',
                      displayName: 'Llama 3.3 70B',
                      provider: 'nvidia',
                      contextWindow: 131072,
                      maxOutputTokens: 4096,
                      capabilities: { streaming: true, tools: true, vision: false, reasoning: false },
                    },
                  ],
                }),
              );
              return;
            }

            if (req.method === 'GET' && urlPath === '/v1/extensions/skills') {
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(
                JSON.stringify({
                  object: 'list',
                  data: [
                    {
                      id: 'skill-cloudsql',
                      name: 'cloudsql-schema',
                      description: 'PostgreSQL schema migrations and Drizzle ORM generation',
                      trigger: 'schema',
                    },
                    {
                      id: 'skill-seo',
                      name: 'applet-seo',
                      description: 'Structured metadata and social share cards',
                      trigger: 'seo',
                    },
                  ],
                }),
              );
              return;
            }

            if (req.method === 'GET' && urlPath === '/v1/extensions/plugins') {
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(
                JSON.stringify({
                  object: 'list',
                  data: [
                    {
                      id: 'plugin-github',
                      name: 'github-mcp',
                      version: '1.2.0',
                      description: 'GitHub repositories, issues, and PR management via MCP',
                      skillsCount: 0,
                      agentsCount: 0,
                      mcpServers: [{ name: 'github', transport: 'sse' }],
                    },
                  ],
                }),
              );
              return;
            }

            if (req.method === 'POST' && urlPath === '/v1/chat/completions') {
              let body = '';
              req.on('data', (chunk) => {
                body += chunk;
              });
              req.on('end', () => {
                try {
                  const parsed = JSON.parse(body || '{}');
                  const messages = parsed.messages || [];
                  const lastMsg = messages[messages.length - 1]?.content || 'Hello agent';
                  const model = parsed.model || 'gpt-4o';

                  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
                  res.setHeader('cache-control', 'no-cache, no-transform');
                  res.setHeader('connection', 'keep-alive');
                  res.setHeader('x-accel-buffering', 'no');

                  // Helper to send SSE
                  const send = (data: unknown, event?: string) => {
                    if (event) res.write(`event: ${event}\n`);
                    res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
                  };

                  let step = 0;
                  const interval = setInterval(() => {
                    step++;
                    if (step === 1) {
                      // Reasoning delta
                      send({
                        id: 'chatcmpl-preview',
                        object: 'chat.completion.chunk',
                        choices: [{ index: 0, delta: { reasoning_content: `Analyzing prompt: "${lastMsg}". Formulating tool execution plan for workspace validation...` } }],
                      });
                    } else if (step === 2) {
                      // Tool call start
                      send({
                        id: 'chatcmpl-preview',
                        object: 'chat.completion.chunk',
                        choices: [
                          {
                            index: 0,
                            delta: {
                              tool_calls: [
                                {
                                  index: 0,
                                  id: 'call_bash_001',
                                  type: 'function',
                                  function: { name: 'bash', arguments: '{"command": "git status --short"}' },
                                },
                              ],
                            },
                          },
                        ],
                      });
                    } else if (step === 3) {
                      // Tool call result
                      send(
                        {
                          turnCount: 1,
                          toolCallId: 'call_bash_001',
                          toolName: 'bash',
                          durationMs: 42,
                          spilled: false,
                        },
                        'agent.tool_result',
                      );
                    } else if (step === 4) {
                      // Checkpoint event
                      send({ sessionId: parsed.session_id || 'preview-session', turnCount: 1 }, 'agent.checkpoint_saved');
                    } else if (step === 5) {
                      // Final answer delta
                      send({
                        id: 'chatcmpl-preview',
                        object: 'chat.completion.chunk',
                        choices: [
                          {
                            index: 0,
                            delta: {
                              content: `Autonomous agent loop executed successfully using ${model}. All tool actions, reasoning traces, and checkpoint states verified.`,
                            },
                          },
                        ],
                      });
                    } else if (step === 6) {
                      // Usage
                      send({
                        id: 'chatcmpl-preview',
                        object: 'chat.completion.chunk',
                        usage: { prompt_tokens: 340, completion_tokens: 120, total_tokens: 460 },
                      });
                      send('[DONE]');
                      clearInterval(interval);
                      res.end();
                    }
                  }, 120);

                  req.on('close', () => {
                    clearInterval(interval);
                  });
                } catch {
                  res.statusCode = 400;
                  res.end(JSON.stringify({ error: { message: 'Invalid JSON body' } }));
                }
              });
              return;
            }

            next();
          });
        },
      },
    ],
    // Pre-bundle pre-installed React hook libraries at boot so lazy discovery
    // with HMR disabled cannot split React across mismatched .vite/deps hashes.
    optimizeDeps: {
      include: ['react', 'react-dom', 'react-dom/client', 'lucide-react'],
    },
    resolve: {
      dedupe: ['react', 'react-dom', 'lucide-react'],
      alias: {
        '@': path.resolve(__dirname, '.'),
        '@docs': path.resolve(__dirname, 'packages/agent-core/api/frontend/src'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
