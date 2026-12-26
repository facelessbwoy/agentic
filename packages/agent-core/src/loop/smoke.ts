/**
 * Runnable real-LLM smoke test script.
 *
 * Usage:
 *   npx tsx packages/agent-core/src/loop/smoke.ts
 *
 * Auto-detects whichever API key is present in `process.env`:
 *   GEMINI_API_KEY | NVIDIA_API_KEY | OPENAI_API_KEY | ANTHROPIC_API_KEY
 * Optionally set `AGENT_SMOKE_MODEL` to pin a specific model ID.
 */

import {
  AnthropicProvider,
  DEFAULT_MODELS_DEV_URL,
  GeminiProvider,
  ModelCatalog,
  NvidiaNimProvider,
  OpenAIProvider,
  PollinationsProvider,
  ProviderRegistry,
  type CatalogCapableProvider,
} from '../providers/index.js';
import { InMemoryExecutionEnvironment, createDefaultToolRegistry } from '../tools/index.js';
import { EnvMemoryStore, MemoryManager } from '../memory/index.js';
import { InMemoryCheckpointStore } from './checkpoint.js';
import { AgentEngine } from './engine.js';
import { loadLocalEnv } from './envLoader.js';

function detectProvider(): { provider: CatalogCapableProvider; label: string } | null {
  const candidates: Record<string, { provider: CatalogCapableProvider; label: string } | undefined> = {
    nvidia: process.env.NVIDIA_API_KEY?.trim()
      ? { label: 'nvidia', provider: new NvidiaNimProvider({ apiKey: process.env.NVIDIA_API_KEY.trim() }) }
      : undefined,
    openai: process.env.OPENAI_API_KEY?.trim()
      ? { label: 'openai', provider: new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY.trim() }) }
      : undefined,
    anthropic: process.env.ANTHROPIC_API_KEY?.trim()
      ? { label: 'anthropic', provider: new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY.trim() }) }
      : undefined,
    gemini: process.env.GEMINI_API_KEY?.trim()
      ? { label: 'gemini', provider: new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY.trim() }) }
      : undefined,
    pollinations: process.env.POLLINATIONS_API_KEY?.trim()
      ? {
          label: 'pollinations',
          provider: new PollinationsProvider({ apiKey: process.env.POLLINATIONS_API_KEY.trim() }),
        }
      : {
          label: 'pollinations-free',
          provider: new PollinationsProvider({ mode: 'keyless' }),
        },
  };

  const preferred = process.env.AGENT_SMOKE_PROVIDER?.trim().toLowerCase();
  if (preferred && candidates[preferred]) return candidates[preferred]!;
  for (const key of ['nvidia', 'openai', 'anthropic', 'gemini', 'pollinations']) {
    if (candidates[key]) return candidates[key]!;
  }
  return null;
}

async function main(): Promise<void> {
  loadLocalEnv();
  const detected = detectProvider();
  if (!detected) {
    console.error(
      'No provider API key detected. Set one of: GEMINI_API_KEY, NVIDIA_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY.',
    );
    process.exitCode = 1;
    return;
  }

  const catalog = new ModelCatalog({ metadataUrl: DEFAULT_MODELS_DEV_URL });
  const providerRegistry = new ProviderRegistry({ catalog }).register(detected.provider);
  const env = new InMemoryExecutionEnvironment({ cwd: '/smoke-workspace' });
  const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/smoke-state' });
  const toolRegistry = createDefaultToolRegistry();
  const memoryManager = new MemoryManager({ store: new EnvMemoryStore(stateEnv) });
  const checkpointStore = new InMemoryCheckpointStore();

  let modelId = process.env.AGENT_SMOKE_MODEL;
  if (!modelId) {
    console.log(`Discovering live models from ${detected.label}...`);
    const models = await catalog.listProviderModels(detected.provider.id);
    if (models.length === 0) {
      throw new Error(
        `No models returned by ${detected.label}. Set AGENT_SMOKE_MODEL explicitly.`,
      );
    }
    const preferred =
      models.find((m) => m.capabilities.toolCall === true && (m.contextWindow ?? 0) >= 32_768) ??
      models.find((m) => m.capabilities.toolCall === true);
    if (!preferred) {
      throw new Error(
        `No tool-capable model found for ${detected.label} (${models.length} models returned). Set AGENT_SMOKE_MODEL explicitly.`,
      );
    }
    modelId = preferred.id;
  }

  const target = `${detected.provider.id}/${modelId}`;
  console.log(`Running multi-turn smoke task with target: ${target}\n`);

  const engine = new AgentEngine({
    providerRegistry,
    catalog,
    toolRegistry,
    memoryManager,
    env,
    stateEnv,
    checkpointStore,
    enableAutoDream: false,
  });

  const prompt = [
    'Use your tools to complete these steps inside the workspace:',
    '1. Create "notes/hello.txt" with two lines: "alpha" and "beta".',
    '2. Read "notes/hello.txt" back.',
    '3. Edit "notes/hello.txt" to replace "beta" with "gamma".',
    '4. Respond with a one-sentence confirmation of the final file contents.',
  ].join('\n');

  const stream = engine.run({
    sessionId: 'smoke-session',
    input: prompt,
    model: target,
    maxTurns: 8,
  });

  let finalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for await (const event of stream) {
    switch (event.type) {
      case 'turn_start':
        console.log(`\n[Turn ${event.turnCount}] (${event.modelTarget})`);
        break;
      case 'model_chunk':
        if (event.chunk.type === 'text_delta') {
          process.stdout.write(event.chunk.delta);
        } else if (event.chunk.type === 'thinking_delta') {
          process.stdout.write(`[think] ${event.chunk.delta}`);
        } else if (event.chunk.type === 'tool_call_start') {
          console.log(`\n  -> tool_call: ${event.chunk.toolName} (${event.chunk.toolCallId})`);
        }
        break;
      case 'tool_result':
        console.log(
          `  <- tool_result (${event.call.name}, ${event.durationMs}ms): ${event.message.role}`,
        );
        break;
      case 'recovery':
        console.log(`  ! recovery [${event.kind}] attempt=${event.attempt} ${event.detail ?? ''}`);
        break;
      case 'loop_complete':
        finalUsage = {
          inputTokens: event.state.tokenUsage.inputTokens,
          outputTokens: event.state.tokenUsage.outputTokens,
          totalTokens:
            event.state.tokenUsage.totalTokens ??
            event.state.tokenUsage.inputTokens + event.state.tokenUsage.outputTokens,
        };
        if (event.reason === 'error') {
          console.error(`\n\nSmoke loop error: ${event.error ?? 'Unknown error'}`);
          process.exitCode = 1;
        }
        console.log(`\n\nCompleted with reason="${event.reason}"`);
        break;
      default:
        break;
    }
  }

  console.log('Usage:', JSON.stringify(finalUsage));
  console.log('Workspace snapshot:', JSON.stringify(env.snapshot(), null, 2));
}

main().catch((err) => {
  console.error('Smoke test failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
