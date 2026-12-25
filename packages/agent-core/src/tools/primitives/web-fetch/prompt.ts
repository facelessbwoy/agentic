export const WEB_FETCH_TOOL_NAME = 'web_fetch' as const;

export const WEB_FETCH_TOOL_PROMPT = [
  'IMPORTANT: `web_fetch` will fail for authenticated or private URLs (e.g., private docs, internal intranets, localhost, or private IP ranges).',
  '',
  'Fetch content from a public URL, convert HTML to clean Markdown, and extract the requested information using a targeted prompt.',
  '',
  'Usage notes:',
  '- Prefer URLs returned by `web_search` or provided by the user instead of guessing URLs.',
  '- `http://` URLs are automatically upgraded to `https://`.',
  '- Private/loopback/metadata hosts (`localhost`, `.local`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.169.254`, `::1`) are blocked.',
  '- Results are cached for 15 minutes keyed by `(normalizedUrl, prompt)`.',
  '- Same-host redirects (`301`/`302`/`307`/`308`) are followed automatically (up to 5 hops). If a URL redirects to a different host, the tool stops and returns the redirect URL so you can explicitly call `web_fetch` again with the new URL.',
  '- This tool is read-only and safe to invoke in parallel across independent URLs.',
  '',
  '<example>',
  'user: "Summarize the breaking changes in the release notes at https://example.com/releases/v2"',
  'tool: web_fetch({ url: "https://example.com/releases/v2", prompt: "List every breaking change and migration step mentioned on this page." })',
  '</example>',
  '',
  '<example>',
  'user: "Check pricing tiers from the search result URL"',
  'tool: web_fetch({ url: "https://example.com/pricing", prompt: "Extract plan names, monthly/annual prices, and key quota limits as a concise markdown table." })',
  '</example>',
].join('\n');

export function makeWebFetchExtractionPrompt(
  markdownContent: string,
  userPrompt: string,
): string {
  return [
    'Web page content:',
    '---',
    markdownContent,
    '---',
    userPrompt,
    '',
    'Instructions:',
    '- Provide a concise, accurate answer grounded ONLY in the content above.',
    '- Use short quotation marks (<=125 characters) for exact phrases and paraphrase surrounding details.',
    '- If the page does not contain the requested information, state that explicitly.',
  ].join('\n');
}
