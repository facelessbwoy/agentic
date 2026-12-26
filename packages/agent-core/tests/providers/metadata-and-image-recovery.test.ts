import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { queryLoop } from '../../src/loop/queryLoop.js';
import { InMemoryExecutionEnvironment } from '../../src/tools/environments/memory.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import type { LLMStreamParams, StreamChunk } from '../../src/types/providers.js';
import { parseAnthropicModelEntry } from '../../src/providers/anthropic/models.js';
import { enrichModelWithMetadata } from '../../src/providers/catalog.js';
import { parseGeminiModelEntry } from '../../src/providers/gemini/models.js';
import { parseNvidiaModelEntry } from '../../src/providers/nvidia/models.js';
import { parseOpenAIModelEntry } from '../../src/providers/openai/models.js';
import { ProviderRegistry } from '../../src/providers/index.js';
import { createNormalizedError, type CatalogCapableProvider } from '../../src/providers/types.js';

describe('Provider-native model metadata & graceful image fallback', () => {
  it('extracts real provider metadata fields across NVIDIA, OpenAI, Gemini, and Anthropic', () => {
    const nvRich = parseNvidiaModelEntry({
      id: 'nvidia/nemotron-vl-12b',
      name: 'Nemotron VL 12B',
      description: 'Multimodal vision-language model',
      context_length: 128_000,
      max_output_tokens: 8_192,
      input_modalities: ['text', 'image'],
      supported_parameters: ['tools', 'reasoning', 'structured_outputs'],
    });
    assert.equal(nvRich.displayName, 'Nemotron VL 12B');
    assert.equal(nvRich.description, 'Multimodal vision-language model');
    assert.equal(nvRich.contextWindow, 128_000);
    assert.equal(nvRich.maxOutputTokens, 8_192);
    assert.equal(nvRich.capabilities.vision, true);
    assert.equal(nvRich.capabilities.toolCall, true);
    assert.equal(nvRich.capabilities.reasoning, true);
    assert.equal(nvRich.capabilities.structuredOutput, true);

    const oai = parseOpenAIModelEntry({
      id: 'gpt-4.1',
      context_window: 1_000_000,
      max_completion_tokens: 32_768,
      architecture: { modality: 'text+image->text' },
    });
    assert.equal(oai.contextWindow, 1_000_000);
    assert.equal(oai.maxOutputTokens, 32_768);
    assert.equal(oai.capabilities.vision, true);

    const gem = parseGeminiModelEntry({
      name: 'models/gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      description: 'Fast multimodal model',
      inputTokenLimit: 1_048_576,
      outputTokenLimit: 65_536,
      thinking: true,
      inputModalities: ['TEXT', 'IMAGE'],
    });
    assert.equal(gem.description, 'Fast multimodal model');
    assert.equal(gem.capabilities.vision, true);
    assert.equal(gem.capabilities.reasoning, true);

    const ant = parseAnthropicModelEntry({
      id: 'claude-sonnet-4',
      display_name: 'Claude Sonnet 4',
      max_input_tokens: 200_000,
      max_tokens: 64_000,
      capabilities: {
        thinking: { supported: true },
        image_input: { supported: true },
      },
    });
    assert.equal(ant.contextWindow, 200_000);
    assert.equal(ant.maxOutputTokens, 64_000);
    assert.equal(ant.capabilities.vision, true);
    assert.equal(ant.capabilities.reasoning, true);
  });

  it('uses modalities.input for vision and lets provider-native metadata win over models.dev', () => {
    const providerModel = parseNvidiaModelEntry({
      id: 'vendor/custom-vl',
      name: 'Native Display Name',
      context_length: 256_000,
      capabilities: { vision: true, tool_call: true, reasoning: true },
    });
    const enriched = enrichModelWithMetadata(providerModel, {
      nvidia: {
        id: 'nvidia',
        models: {
          'VENDOR/CUSTOM-VL': {
            name: 'Stale models.dev Name',
            description: 'From models.dev',
            attachment: false,
            modalities: { input: ['text'] },
            limit: { context: 32_000, output: 4_096 },
          },
        },
      },
    });
    assert.equal(enriched.displayName, 'Native Display Name');
    assert.equal(enriched.contextWindow, 256_000);
    assert.equal(enriched.maxOutputTokens, 4_096);
    assert.equal(enriched.description, 'From models.dev');
    assert.equal(enriched.capabilities.vision, true);

    // Sparse model without vision gets vision=true from modalities.input even when attachment is omitted.
    const sparse = parseNvidiaModelEntry({ id: 'google/gemma-3-12b-it' });
    const enrichedSparse = enrichModelWithMetadata(sparse, {
      nvidia: {
        id: 'nvidia',
        models: {
          'google/gemma-3-12b-it': {
            name: 'Gemma 3 12B IT',
            modalities: { input: ['text', 'image'], output: ['text'] },
          },
        },
      },
    });
    assert.equal(enrichedSparse.capabilities.vision, true);
  });

  it('recovers smoothly when provider rejects an image turn (e.g. content safety screening unavailable)', async () => {
    const calls: LLMStreamParams[] = [];
    const provider: CatalogCapableProvider = {
      id: 'nvidia',
      displayName: 'Mock NVIDIA',
      async *stream(params: LLMStreamParams): AsyncIterable<StreamChunk> {
        calls.push(params);
        if (calls.length === 1) {
          yield {
            type: 'error',
            error: createNormalizedError(
              'nvidia',
              'server_error',
              'content safety screening is temporarily unavailable',
              { statusCode: 503, retryable: false },
            ),
          };
          return;
        }
        yield {
          type: 'text_delta',
          delta: 'I could not inspect your image right now because content safety screening is temporarily unavailable. You can try again shortly or describe it in text.',
        };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          content: [
            {
              type: 'text',
              text: 'I could not inspect your image right now because content safety screening is temporarily unavailable. You can try again shortly or describe it in text.',
            },
          ],
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        };
      },
    };

    const registry = new ProviderRegistry().register(provider);
    const gen = queryLoop({
      providerRegistry: registry,
      toolRegistry: new ToolRegistry(),
      env: new InMemoryExecutionEnvironment({ cwd: '/ws' }),
      modelTarget: 'nvidia/test-vl',
      maxTransientRetries: 0,
      initialState: {
        sessionId: 'sess_img_recover',
        turnCount: 0,
        messages: [
          {
            id: 'u1',
            role: 'user',
            timestamp: Date.now(),
            content: [
              { type: 'image', mimeType: 'image/png', data: 'AAAA', label: 'screen.png', path: 'uploads/screen.png' },
              { type: 'text', text: 'What is on this screen?' },
            ],
          },
        ],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        compactionFailures: 0,
        metadata: {},
      },
    });

    const events = [];
    let terminal;
    while (true) {
      const next = await gen.next();
      if (next.done) {
        terminal = next.value;
        break;
      }
      events.push(next.value);
    }

    assert.equal(terminal.reason, 'completed');
    assert.equal(calls.length, 2);
    assert.ok(events.some((e) => e.type === 'recovery' && e.kind === 'image_fallback'));
    assert.match(terminal.finalText, /content safety screening is temporarily unavailable/i);

    const retryMsg = calls[1]!.messages[0]!;
    assert.ok(retryMsg.content.every((b) => b.type !== 'image'));
    assert.ok(
      retryMsg.content.some(
        (b) =>
          b.type === 'text' &&
          b.text.includes('<system-reminder>') &&
          b.text.includes('screen.png') &&
          b.text.includes('content safety screening is temporarily unavailable'),
      ),
    );
  });
});
