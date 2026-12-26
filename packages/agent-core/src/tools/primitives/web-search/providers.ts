/**
 * Provider-neutral `SearchProvider` abstraction and zero-dependency `fetch`
 * adapters for Tavily, Brave, Serper, SearXNG, DuckDuckGo Lite, and mock tests.
 */

export interface SearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly publishedDate?: string;
}

export interface SearchOptions {
  readonly maxResults?: number;
  readonly allowedDomains?: readonly string[];
  readonly blockedDomains?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface SearchProvider {
  readonly name: string;
  search(query: string, options?: SearchOptions): Promise<SearchHit[]>;
}

export const DEFAULT_SEARCH_TIMEOUT_MS = 12_000;

async function fetchWithSearchTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const parent = init.signal;
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      throw parent.reason ?? new Error('Search aborted.');
    }
    parent.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Web search request timed out after ${timeoutMs}ms.`));
  }, Math.max(200, timeoutMs));
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  }
}

function normalizeDomainPattern(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^\*\./, '')
    .replace(/^www\./, '');
}

export function hostnameMatchesDomain(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  const target = normalizeDomainPattern(domain);
  if (!target) return false;
  return host === target || host.endsWith(`.${target}`);
}

export function filterSearchHitsByDomain(
  hits: readonly SearchHit[],
  allowedDomains?: readonly string[],
  blockedDomains?: readonly string[],
): SearchHit[] {
  const allowed = (allowedDomains ?? []).map(normalizeDomainPattern).filter(Boolean);
  const blocked = (blockedDomains ?? []).map(normalizeDomainPattern).filter(Boolean);

  if (allowed.length === 0 && blocked.length === 0) {
    return [...hits];
  }

  return hits.filter((hit) => {
    let hostname: string;
    try {
      hostname = new URL(hit.url).hostname;
    } catch {
      return false;
    }

    if (allowed.length > 0) {
      return allowed.some((domain) => hostnameMatchesDomain(hostname, domain));
    }
    if (blocked.length > 0) {
      return !blocked.some((domain) => hostnameMatchesDomain(hostname, domain));
    }
    return true;
  });
}

function extractDomainListForQuery(domains?: readonly string[]): string[] {
  return (domains ?? []).map(normalizeDomainPattern).filter(Boolean);
}

// ---------------------------------------------------------------------------
// 1. Tavily (TAVILY_API_KEY)
// ---------------------------------------------------------------------------

export interface TavilySearchProviderOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export class TavilySearchProvider implements SearchProvider {
  public readonly name = 'tavily';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  public constructor(options: TavilySearchProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.TAVILY_API_KEY ?? '';
    this.baseUrl = (options.baseUrl ?? 'https://api.tavily.com').replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  public async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    if (!this.apiKey) {
      throw new Error('TavilySearchProvider requires TAVILY_API_KEY.');
    }
    const includeDomains = extractDomainListForQuery(options.allowedDomains);
    const excludeDomains = extractDomainListForQuery(options.blockedDomains);

    const res = await fetchWithSearchTimeout(this.fetchFn, `${this.baseUrl}/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        query,
        max_results: options.maxResults ?? 8,
        ...(includeDomains.length > 0 ? { include_domains: includeDomains } : {}),
        ...(excludeDomains.length > 0 ? { exclude_domains: excludeDomains } : {}),
      }),
      signal: options.signal,
    });

    if (!res.ok) {
      throw new Error(`Tavily search failed with HTTP ${res.status}.`);
    }

    const data = (await res.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        content?: string;
        published_date?: string;
      }>;
    };

    const hits: SearchHit[] = (data.results ?? [])
      .filter((item): item is { title?: string; url: string; content?: string; published_date?: string } =>
        typeof item.url === 'string' && item.url.length > 0,
      )
      .map((item) => ({
        title: item.title?.trim() || item.url,
        url: item.url,
        snippet: item.content?.trim() ?? '',
        publishedDate: item.published_date,
      }));

    return filterSearchHitsByDomain(hits, options.allowedDomains, options.blockedDomains);
  }
}

// ---------------------------------------------------------------------------
// 2. Brave Search (BRAVE_SEARCH_API_KEY)
// ---------------------------------------------------------------------------

export interface BraveSearchProviderOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export class BraveSearchProvider implements SearchProvider {
  public readonly name = 'brave';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  public constructor(options: BraveSearchProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.BRAVE_SEARCH_API_KEY ?? '';
    this.baseUrl = (options.baseUrl ?? 'https://api.search.brave.com').replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  public async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    if (!this.apiKey) {
      throw new Error('BraveSearchProvider requires BRAVE_SEARCH_API_KEY.');
    }

    const params = new URLSearchParams({
      q: query,
      count: String(options.maxResults ?? 8),
    });

    const res = await fetchWithSearchTimeout(
      this.fetchFn,
      `${this.baseUrl}/res/v1/web/search?${params.toString()}`,
      {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': this.apiKey,
      },
      signal: options.signal,
    });

    if (!res.ok) {
      throw new Error(`Brave search failed with HTTP ${res.status}.`);
    }

    const data = (await res.json()) as {
      web?: {
        results?: Array<{
          title?: string;
          url?: string;
          description?: string;
          age?: string;
          page_age?: string;
        }>;
      };
    };

    const hits: SearchHit[] = (data.web?.results ?? [])
      .filter((item): item is { title?: string; url: string; description?: string; age?: string; page_age?: string } =>
        typeof item.url === 'string' && item.url.length > 0,
      )
      .map((item) => ({
        title: item.title?.trim() || item.url,
        url: item.url,
        snippet: item.description?.trim() ?? '',
        publishedDate: item.page_age ?? item.age,
      }));

    return filterSearchHitsByDomain(hits, options.allowedDomains, options.blockedDomains);
  }
}

// ---------------------------------------------------------------------------
// 3. Serper (SERPER_API_KEY)
// ---------------------------------------------------------------------------

export interface SerperSearchProviderOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export class SerperSearchProvider implements SearchProvider {
  public readonly name = 'serper';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  public constructor(options: SerperSearchProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.SERPER_API_KEY ?? '';
    this.baseUrl = (options.baseUrl ?? 'https://google.serper.dev').replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  public async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    if (!this.apiKey) {
      throw new Error('SerperSearchProvider requires SERPER_API_KEY.');
    }

    const res = await fetchWithSearchTimeout(this.fetchFn, `${this.baseUrl}/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': this.apiKey,
      },
      body: JSON.stringify({
        q: query,
        num: options.maxResults ?? 8,
      }),
      signal: options.signal,
    });

    if (!res.ok) {
      throw new Error(`Serper search failed with HTTP ${res.status}.`);
    }

    const data = (await res.json()) as {
      organic?: Array<{
        title?: string;
        link?: string;
        snippet?: string;
        date?: string;
      }>;
    };

    const hits: SearchHit[] = (data.organic ?? [])
      .filter((item): item is { title?: string; link: string; snippet?: string; date?: string } =>
        typeof item.link === 'string' && item.link.length > 0,
      )
      .map((item) => ({
        title: item.title?.trim() || item.link,
        url: item.link,
        snippet: item.snippet?.trim() ?? '',
        publishedDate: item.date,
      }));

    return filterSearchHitsByDomain(hits, options.allowedDomains, options.blockedDomains);
  }
}

// ---------------------------------------------------------------------------
// 4. SearXNG (SEARXNG_BASE_URL)
// ---------------------------------------------------------------------------

export interface SearxngSearchProviderOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export class SearxngSearchProvider implements SearchProvider {
  public readonly name = 'searxng';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  public constructor(options: SearxngSearchProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.SEARXNG_BASE_URL ?? '').replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  public async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    if (!this.baseUrl) {
      throw new Error('SearxngSearchProvider requires SEARXNG_BASE_URL.');
    }

    const params = new URLSearchParams({
      q: query,
      format: 'json',
    });

    const res = await fetchWithSearchTimeout(
      this.fetchFn,
      `${this.baseUrl}/search?${params.toString()}`,
      {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: options.signal,
    });

    if (!res.ok) {
      throw new Error(`SearXNG search failed with HTTP ${res.status}.`);
    }

    const data = (await res.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        content?: string;
        publishedDate?: string;
      }>;
    };

    const hits: SearchHit[] = (data.results ?? [])
      .filter((item): item is { title?: string; url: string; content?: string; publishedDate?: string } =>
        typeof item.url === 'string' && item.url.length > 0,
      )
      .slice(0, options.maxResults ?? 8)
      .map((item) => ({
        title: item.title?.trim() || item.url,
        url: item.url,
        snippet: item.content?.trim() ?? '',
        publishedDate: item.publishedDate,
      }));

    return filterSearchHitsByDomain(hits, options.allowedDomains, options.blockedDomains);
  }
}

// ---------------------------------------------------------------------------
// 5. DuckDuckGo Lite (Zero-API-key fallback)
// ---------------------------------------------------------------------------

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const href = rawHref.replace(/&amp;/g, '&').trim();
  if (href.startsWith('//')) {
    return unwrapDuckDuckGoUrl(`https:${href}`);
  }
  try {
    const parsed = new URL(href);
    const target = parsed.searchParams.get('uddg');
    if (target) {
      return decodeURIComponent(target);
    }
    return parsed.toString();
  } catch {
    return href;
  }
}

export function parseDuckDuckGoLiteHtml(html: string, maxResults = 8): SearchHit[] {
  const hits: SearchHit[] = [];
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const snippetRegex = /<td\b[^>]*class=["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi;

  const links: Array<{ url: string; title: string; index: number }> = [];
  let anchorMatch: RegExpExecArray | null;
  while ((anchorMatch = anchorRegex.exec(html)) !== null) {
    const attrs = anchorMatch[1] ?? '';
    if (!/\bclass=["'][^"']*\bresult-link\b[^"']*["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref=["']([^"']+)["']/i);
    const rawHref = hrefMatch?.[1] ?? '';
    const rawTitle = anchorMatch[2] ?? '';
    const url = unwrapDuckDuckGoUrl(rawHref);
    if (!/^https?:\/\//i.test(url)) continue;
    links.push({
      url,
      title: stripHtmlTags(rawTitle) || url,
      index: anchorMatch.index,
    });
  }

  const snippets: Array<{ text: string; index: number }> = [];
  let snippetMatch: RegExpExecArray | null;
  while ((snippetMatch = snippetRegex.exec(html)) !== null) {
    snippets.push({
      text: stripHtmlTags(snippetMatch[1] ?? ''),
      index: snippetMatch.index,
    });
  }

  for (let i = 0; i < links.length && hits.length < maxResults; i++) {
    const link = links[i]!;
    const nextLinkIndex = links[i + 1]?.index ?? Number.POSITIVE_INFINITY;
    const matchedSnippet = snippets.find(
      (s) => s.index > link.index && s.index < nextLinkIndex,
    );
    hits.push({
      title: link.title,
      url: link.url,
      snippet: matchedSnippet?.text ?? '',
    });
  }

  return hits;
}

export interface DuckDuckGoLiteSearchProviderOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly userAgent?: string;
}

export class DuckDuckGoLiteSearchProvider implements SearchProvider {
  public readonly name = 'duckduckgo-lite';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly userAgent: string;

  public constructor(options: DuckDuckGoLiteSearchProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://lite.duckduckgo.com').replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
    this.userAgent = options.userAgent ?? 'agent-core/1.0 (+web_search)';
  }

  public async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    const body = new URLSearchParams({ q: query });
    const res = await fetchWithSearchTimeout(this.fetchFn, `${this.baseUrl}/lite/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': this.userAgent,
      },
      body: body.toString(),
      signal: options.signal,
    });

    if (!res.ok) {
      throw new Error(`DuckDuckGo Lite search failed with HTTP ${res.status}.`);
    }

    const html = await res.text();
    const hits = parseDuckDuckGoLiteHtml(html, options.maxResults ?? 8);
    return filterSearchHitsByDomain(hits, options.allowedDomains, options.blockedDomains);
  }
}

// ---------------------------------------------------------------------------
// 6. InMemoryMockSearchProvider (deterministic unit tests)
// ---------------------------------------------------------------------------

export type MockSearchHandler = (
  query: string,
  options: SearchOptions,
) => Promise<SearchHit[]> | SearchHit[];

export class InMemoryMockSearchProvider implements SearchProvider {
  public readonly name = 'mock';
  private readonly handler: MockSearchHandler;

  public constructor(hitsOrHandler: readonly SearchHit[] | MockSearchHandler) {
    if (typeof hitsOrHandler === 'function') {
      this.handler = hitsOrHandler;
    } else {
      const staticHits = [...hitsOrHandler];
      this.handler = () => staticHits;
    }
  }

  public async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    const raw = await this.handler(query, options);
    const filtered = filterSearchHitsByDomain(
      raw,
      options.allowedDomains,
      options.blockedDomains,
    );
    return options.maxResults !== undefined
      ? filtered.slice(0, options.maxResults)
      : filtered;
  }
}

/**
 * Select the highest-priority configured SearchProvider from environment
 * variables, falling back to zero-API-key `DuckDuckGoLiteSearchProvider`.
 */
export function resolveDefaultSearchProvider(): SearchProvider {
  if (process.env.TAVILY_API_KEY?.trim()) {
    return new TavilySearchProvider();
  }
  if (process.env.BRAVE_SEARCH_API_KEY?.trim()) {
    return new BraveSearchProvider();
  }
  if (process.env.SERPER_API_KEY?.trim()) {
    return new SerperSearchProvider();
  }
  if (process.env.SEARXNG_BASE_URL?.trim()) {
    return new SearxngSearchProvider();
  }
  return new DuckDuckGoLiteSearchProvider();
}
