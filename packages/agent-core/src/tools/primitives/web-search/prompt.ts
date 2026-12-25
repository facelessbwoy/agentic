export const WEB_SEARCH_TOOL_NAME = 'web_search' as const;

export function buildWebSearchPrompt(now: () => number = Date.now): string {
  const isoDate = new Date(now()).toISOString().slice(0, 10);
  const currentYear = isoDate.slice(0, 4);

  return [
    'Search the public web for up-to-date facts, documentation, news, and primary sources.',
    '',
    `CRITICAL: Today's date is ${isoDate}. Always include the current year (${currentYear}) in search queries when looking for recent or up-to-date information, documentation, releases, or current events.`,
    '',
    'Requirements:',
    '- After answering the user using search results, ALWAYS include a `Sources:` section listing all relevant URLs as markdown hyperlinks: `- [Title](URL)`.',
    '- Do NOT specify both `allowed_domains` and `blocked_domains` in the same call.',
    '- Do NOT duplicate `site:` operators inside `query` when passing `allowed_domains`.',
    '- This tool is read-only and safe to call in parallel for independent queries.',
    '',
    '<example>',
    `user: "What are the latest TypeScript release notes?"`,
    `tool: web_search({ query: "TypeScript release notes ${currentYear}", allowed_domains: ["typescriptlang.org", "github.com"] })`,
    '</example>',
    '',
    '<example>',
    `user: "Find recent benchmarks excluding low-signal aggregator sites"`,
    `tool: web_search({ query: "LLM inference throughput benchmark ${currentYear}", blocked_domains: ["example-spam.com"] })`,
    '</example>',
  ].join('\n');
}

export const WEB_SEARCH_TOOL_PROMPT = buildWebSearchPrompt();
