/**
 * Tool-less active-model synthesis and deterministic `Links:` markdown formatter
 * mirroring `WebSearchTool.ts`.
 */

import type { ToolContext } from '../../../types/tools.js';
import type { SearchHit } from './providers.js';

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

  const stream = registry.stream(target, {
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: buildSynthesisPrompt(query, hits) }],
      },
    ],
    systemPrompt: 'You synthesize web search results into concise, well-cited answers using inline markdown hyperlinks.',
    tools: undefined,
    config: {},
    signal: context.signal,
  });

  let synthesizedText = '';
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

  const body = synthesizedText.trim() || formatRawSearchSummary(hits);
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
    synthesized: synthesizedText.trim().length > 0,
  };
}
