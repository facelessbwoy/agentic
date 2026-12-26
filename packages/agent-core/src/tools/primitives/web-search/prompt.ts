import {
  formatTimestampInTimezone,
  getConfiguredDefaultTimezone,
  normalizeIanaTimezone,
} from '../../../utils/timezone.js';

export const WEB_SEARCH_TOOL_NAME = 'web_search' as const;

export interface WebSearchLocationContext {
  readonly city?: string;
  readonly region?: string;
  readonly country?: string;
  readonly countryCode?: string;
  readonly currency?: string;
  readonly timezone?: string;
}

export interface BuildWebSearchPromptOptions {
  readonly timezone?: string | null;
  readonly userLocation?: WebSearchLocationContext;
}

export function buildWebSearchPrompt(
  now: () => number = Date.now,
  options: BuildWebSearchPromptOptions = {},
): string {
  const effectiveTz =
    options.timezone === null
      ? 'UTC'
      : normalizeIanaTimezone(options.timezone ?? options.userLocation?.timezone) ??
        getConfiguredDefaultTimezone();
  const isoDate = formatTimestampInTimezone(now(), effectiveTz).isoDate;
  const currentYear = isoDate.slice(0, 4);

  const loc = options.userLocation;
  const city = loc?.city?.trim() || '';
  const region = loc?.region?.trim() || '';
  const country = loc?.country?.trim() || '';
  const currency = loc?.currency?.trim().toUpperCase() || '';
  const hasFullLocation = Boolean(city && region && country);

  const locationLines = hasFullLocation
    ? [
        '',
        `User locale: ${city}, ${region}, ${country}${currency ? ` (local currency: ${currency})` : ''}.`,
        'Prefer the provided user location when searching for products, places, people, objects and similar topics, unless the user asks for another location. When searching products or any market or pricing information, use the local currency of the user\'s locale. Do not default to dollars unless no locale is provided.',
        "Don't pretend a converted price is a local listing: state the source currency and, if converting, the rate and its date. Don't add location to searches where it is irrelevant.",
      ]
    : [];

  return [
    'Search the public web for up-to-date facts, documentation, news, and primary sources.',
    '',
    `CRITICAL: Today's date is ${isoDate}. Always include the current year (${currentYear}) in search queries when looking for recent or up-to-date information, documentation, releases, or current events.`,
    ...locationLines,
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
