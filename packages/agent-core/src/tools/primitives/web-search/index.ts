import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import {
  WEB_SEARCH_TOOL_NAME,
  WEB_SEARCH_TOOL_PROMPT,
  buildWebSearchPrompt,
  type BuildWebSearchPromptOptions,
  type WebSearchLocationContext,
} from './prompt.js';
import {
  resolveDefaultSearchProvider,
  type SearchHit,
  type SearchProvider,
} from './providers.js';
import { webSearchToolSchema, type WebSearchToolInput } from './schema.js';
import { synthesizeSearchResults } from './synthesize.js';

export interface WebSearchToolOutput {
  readonly query: string;
  readonly provider: string;
  readonly results: readonly SearchHit[];
  readonly synthesized: boolean;
  readonly text: string;
}

export interface CreateWebSearchToolOptions {
  readonly provider?: SearchProvider;
  readonly maxResults?: number;
  readonly modelTargetOverride?: string;
  readonly now?: () => number;
  readonly timezone?: string | null;
  readonly userLocation?: WebSearchLocationContext;
}

export function createWebSearchTool(
  options: CreateWebSearchToolOptions = {},
): AgentTool<WebSearchToolInput, WebSearchToolOutput> {
  const maxResults = options.maxResults ?? 8;

  return {
    name: WEB_SEARCH_TOOL_NAME,
    description: buildWebSearchPrompt(options.now, {
      timezone: options.timezone,
      userLocation: options.userLocation,
    }),
    inputSchema: webSearchToolSchema,
    isReadOnly: true,
    isConcurrencySafe: () => true,

    async execute(input, context): Promise<ToolExecutionResult<WebSearchToolOutput>> {
      const query = input.query.trim();
      if (!query) {
        return {
          content: 'Error: Missing search query.',
          isError: true,
        };
      }

      if (
        input.allowed_domains &&
        input.allowed_domains.length > 0 &&
        input.blocked_domains &&
        input.blocked_domains.length > 0
      ) {
        return {
          content:
            'Error: Cannot specify both "allowed_domains" and "blocked_domains" in the same request.',
          isError: true,
        };
      }

      const provider = options.provider ?? resolveDefaultSearchProvider();

      try {
        const hits = await provider.search(query, {
          maxResults,
          allowedDomains: input.allowed_domains,
          blockedDomains: input.blocked_domains,
          signal: context.signal,
        });

        const synthesis = await synthesizeSearchResults(
          query,
          hits,
          context,
          options.modelTargetOverride,
        );

        return {
          content: synthesis.text,
          data: {
            query,
            provider: provider.name,
            results: hits,
            synthesized: synthesis.synthesized,
            text: synthesis.text,
          },
          metadata: {
            provider: provider.name,
            resultCount: hits.length,
            synthesized: synthesis.synthesized,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: `Web search failed via "${provider.name}": ${message}`,
          isError: true,
        };
      }
    },
  };
}

export const webSearchTool = createWebSearchTool();

export {
  WEB_SEARCH_TOOL_NAME,
  WEB_SEARCH_TOOL_PROMPT,
  buildWebSearchPrompt,
  webSearchToolSchema,
};
export type {
  BuildWebSearchPromptOptions,
  WebSearchLocationContext,
  WebSearchToolInput,
};
export * from './providers.js';
export * from './synthesize.js';
