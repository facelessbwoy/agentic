/**
 * Tool-less active-model synthesis and deterministic `Links:` markdown formatter
 * mirroring `WebSearchTool.ts`.
 */

import type { ToolContext } from '../../../types/tools.js';
import type { SearchHit } from './providers.js';

export const DEFAULT_SYNTHESIS_TIMEOUT_MS = 15_000;
export const DEFAULT_SYNTHESIS_MAX_TOKENS = 700;

export function formatSearchLinksList(hits: readonly SearchHit[]): string {
  if (hits.length === 0) {
    return 'Links:\n(No links found.)';
  }
  const lines = hits.map((hit) => `- [${hit.title.replace(/[\[\]]/g, '')}](${hit.url})`);
  return `Links:\n${lines.join('\n')}`;
}

export function formatRawSearchSummary(hits: readonly SearchHit[]): string {
  if (hits.length === 0) {
    return 'No matching results found.';
  }
  return hits
    .map((hit, idx) => {
      const dateSuffix = hit.publishedDate ? ` (${hit.publishedDate})` : '';
      const snippet = hit.snippet ? `\n  ${hit.snippet}` : '';
      return `${idx + 1}. [${hit.title}](${hit.url})${dateSuffix}${snippet}`;
    })
    .join('\n\n');
}

function buildSynthesisPrompt(query: string, hits: readonly SearchHit[]): string {
  const formattedSources = hits
    .map((hit, idx) => {
      const dateLine = hit.publishedDate ? `Published: ${hit.publishedDate}\n` : '';
      return `[${idx + 1}] Title: ${hit.title}\nURL: ${hit.url}\n${dateLine}Snippet: ${hit.snippet}`;
    })
    .join('\n\n');

  return [
    `Search query: "${query}"`,
    '',
    'Search results:',
    '---',
    formattedSources,
    '---',
    '',
    'Instructions:',
    '- Synthesize a concise, accurate answer grounded strictly in the search results above.',
    '- Cite claims inline using markdown hyperlinks formatted as `[Title](URL)` pointing strictly to URLs listed above.',
    '- Do not invent facts or URLs not present in the results.',
  ].join('\n');
}

export async function synthesizeSearchResults(
  query: string,
  hits: readonly SearchHit[],
  context: ToolContext,
  modelTargetOverride?: string,
  timeoutMs = DEFAULT_SYNTHESIS_TIMEOUT_MS,
): Promise<{ readonly text: string; readonly synthesized: boolean }> {
  const linksSection = formatSearchLinksList(hits);
  const header = `Web search results for query: "${query}"`;

  if (hits.length === 0) {
    return {
      text: `${header}\n\nNo results found.\n\n${linksSection}`,
      synthesized: false,
    };
  }

  const registry = context.providerRegistry;
  const target = modelTargetOverride ?? context.activeModelTarget;

  if (!registry || !target) {
    return {
      text: `${header}\n\n${formatRawSearchSummary(hits)}\n\n${linksSection}`,
      synthesized: false,
    };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(context.signal?.reason);
  if (context.signal) {
    if (context.signal.aborted) {
      throw context.signal.reason ?? new Error('Search cancelled.');
    }
    context.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutErr = new Error(`Search synthesis timed out after ${timeoutMs}ms.`);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutErr);
      reject(timeoutErr);
    }, Math.max(200, timeoutMs));
  });
  timeoutPromise.catch(() => undefined);

  let synthesizedText = '';
  try {
    const consume = async (): Promise<void> => {
      const stream = registry.stream(target, {
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: buildSynthesisPrompt(query, hits) }],
          },
        ],
        systemPrompt:
          'You synthesize web search results into concise, well-cited answers using inline markdown hyperlinks.',
        tools: undefined,
        config: {
          maxOutputTokens: DEFAULT_SYNTHESIS_MAX_TOKENS,
          reasoningEffort: 'none',
        },
        signal: controller.signal,
      });

      for await (const chunk of stream) {
        if (chunk.type === 'text_delta') {
          synthesizedText += chunk.delta;
        } else if (chunk.type === 'message_complete' && synthesizedText.length === 0) {
          for (const block of chunk.content) {
            if (block.type === 'text') {
              synthesizedText += block.text;
            }
          }
        } else if (chunk.type === 'error') {
          throw new Error(chunk.error.message);
        }
      }
    };

    await Promise.race([consume(), timeoutPromise]);
  } catch (err) {
    // Propagate explicit caller cancellation; fall back to raw hits on slow/failing synthesis.
    if (context.signal?.aborted) {
      throw err;
    }
    synthesizedText = '';
  } finally {
    if (timer) clearTimeout(timer);
    context.signal?.removeEventListener('abort', onParentAbort);
  }

  const trimmed = synthesizedText.trim();
  const body = trimmed || formatRawSearchSummary(hits);
  return {
    text: [
      header,
      '',
      body,
      '',
      linksSection,
      '',
      'REMINDER: Include relevant sources above in your response using markdown hyperlinks.',
    ].join('\n'),
    synthesized: trimmed.length > 0,
  };
}
