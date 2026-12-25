# Phase 6B: Web Research Tools (`web_fetch`, `web_search`) & `E2BExecutionEnvironment`

Exact architectural findings extracted from `https://github.com/yasasbanukaofficial/claude-code` (`src/tools/WebFetchTool/`, `src/tools/WebSearchTool/`, `src/constants/prompts.ts`, `src/utils/systemPrompt.ts`, and `src/utils/messages.ts`) and our clean-room, provider-neutral implementation plan for `packages/agent-core/`.

*(Temporary sparse clone `/tmp/ref-study-p6b` was deleted immediately after inspection.)*

---

## 1. Blueprint Findings from Reference Implementation

### 1.1 `WebFetchTool/` (`WebFetchTool.ts`, `prompt.ts`, `utils.ts`)
- **Schema & concurrency:** `{ url: string, prompt: string }`, `isReadOnly: true`, `isConcurrencySafe: true`, `maxResultSizeChars: 100_000`.
- **Prompt guidance (`prompt.ts`):**
  - Always warns that fetch fails for authenticated/private URLs (kept static to prevent prompt cache flickering).
  - Notes that HTTP URLs are automatically upgraded to HTTPS.
  - Documents the self-cleaning 15-minute cache.
  - Explains cross-host redirects: when a URL redirects to a different host, the tool stops and returns the redirect URL so the model issues a fresh fetch call explicitly.
- **Controlled redirect & fetch constants (`utils.ts`):**
  - `CACHE_TTL_MS = 15 * 60 * 1000` (15 minutes), `MAX_CACHE_SIZE_BYTES = 50MB` LRU cache.
  - `MAX_HTTP_CONTENT_LENGTH = 10 * 1024 * 1024` (10MB), `FETCH_TIMEOUT_MS = 60_000` (we default to `30_000ms` configurable), `MAX_REDIRECTS = 10` (we cap at `5` hops).
  - `MAX_MARKDOWN_LENGTH = 100_000` chars before secondary model extraction.
  - `isPermittedRedirect(originalUrl, redirectUrl)` checks protocol equality, port equality, absence of embedded credentials (`username`/`password`), and matching hostname (in our stricter SSRF guard, exact host match without cross-host jumps).
  - Follow `301`, `302`, `307`, `308` manually with `redirect: 'manual'`; on cross-host redirect return a structured notice:
    ```text
    REDIRECT DETECTED: The URL redirects to a different host.
    Original URL: ...
    Redirect URL: ...
    Status: <code> <statusText>
    To complete your request, call web_fetch again with:
    - url: "<redirectUrl>"
    - prompt: "<prompt>"
    ```
- **HTML-to-Markdown & Secondary LLM Extraction (`utils.ts`):**
  - Converts `text/html` to clean Markdown, capping content at `100_000` chars (with `\n\n[Content truncated due to length...]`).
  - Passes `{ markdownContent, prompt }` through `makeSecondaryModelPrompt()` with a **tool-less** model call (`tools: []`) to answer `prompt` grounded strictly in the fetched page content (enforcing concise output, <=125-char quotes for non-preapproved sources, no verbatim copying outside quotes).
  - **Clean-room adaptation:** Instead of hardcoding `queryHaiku()` or Turndown/Axios, we use a zero-dependency HTML-to-Markdown converter + strict SSRF/private-IP/metadata guard and invoke `ToolContext.activeModelTarget` via `ToolContext.providerRegistry` (with an optional override, falling back cleanly to truncated Markdown when no provider is injected).

### 1.2 `WebSearchTool/` (`WebSearchTool.ts`, `prompt.ts`)
- **Schema & concurrency:** `{ query: string, allowed_domains?: string[], blocked_domains?: string[] }`, `isReadOnly: true`, `isConcurrencySafe: true`. Rejects requests specifying **both** `allowed_domains` and `blocked_domains`.
- **Dynamic Date Interpolation (`prompt.ts`):**
  - Interpolates the current date/month-year directly into the tool prompt so the model anchors recency queries (`"latest React docs"` -> include current year, NOT last year).
  - Explicitly instructs a mandatory `Sources:` section listing relevant URLs as markdown hyperlinks (`- [Title](URL)`).
- **Provider-specific vs. Clean-room Synthesis (`WebSearchTool.ts`):**
  - The reference wraps Anthropic's proprietary server-side `web_search` tool block (`firstParty`/`vertex`/`foundry` only) and formats the response as:
    ```text
    Web search results for query: "<query>"

    <synthesis text>

    Links:
    - [Title](URL)
    ```
    plus a reminder to cite sources as markdown hyperlinks.
  - **Clean-room adaptation:** We never emit Anthropic or Google server-side `web_search` blocks. Instead, we define a pluggable `SearchProvider` interface with zero-dep `fetch` adapters (`Tavily`, `Brave`, `Serper`, `SearXNG`, `DuckDuckGo Lite`, and `InMemoryMockSearchProvider`), enforce deterministic `allowed_domains`/`blocked_domains` filtering, and run an internal **tool-less synthesis pass** on `ToolContext.activeModelTarget` followed by a deterministic `Links:` markdown list.

### 1.3 System Prompt Prefix Caching & Live Time (`systemPrompt.ts`, `prompts.ts`)
- `buildEffectiveSystemPrompt()` keeps static sections before dynamic boundaries so provider prompt caches maximize prefix hits.
- Date context uses **calendar date only** (`YYYY-MM-DD`, never ticking HH:MM:SS timestamps) inside the dynamic runtime section so prompt caches remain valid for the entire day.
- When the user explicitly asks for exact live wall-clock time, the model is instructed to run `date` via `bash` rather than guessing from the static calendar date.

### 1.4 Tool Response Structure (`messages.ts`)
- `mapToolResultToToolResultBlockParam(output, toolUseID)` returns canonical tool result content strings directly without wrapping in `<system-reminder>` XML tags.
- In our harness, every tool returns `ToolExecutionResult` which `orchestrator.ts` emits as a strict canonical `role: "tool"` message.

---

## 2. Clean-Room Implementation Architecture

1. **Active Model Context Forwarding (`ToolContext`):**
   - Add `activeModelTarget?: string`, `providerRegistry?: ProviderRegistry`, and `now?: () => number` to `ToolContext` (`src/types/tools.ts`) and `ToolDispatchContext` (`src/tools/orchestrator.ts`).
   - Thread them from `queryLoop()` (using the currently active `activeTarget`, which automatically tracks fallback model switches!) and `runSubagent()` (inheriting its own `modelTarget`).
2. **Dynamic Date & Live Clock Guidance (`src/prompts/defaults.ts`):**
   - Update `formatRuntimeContextSection()` so `Today's date is YYYY-MM-DD.` is always emitted (calendar date only for prefix-cache stability) with a brief note to run `date` via `bash` when exact live wall-clock time is requested.
3. **`web_fetch` (`src/tools/primitives/web-fetch/`):**
   - `htmlToMarkdown.ts`: `http://` -> `https://` upgrade, strict SSRF/protocol/private-IP/metadata validation, zero-dep HTML cleaner & Markdown converter.
   - `cache.ts`: 15-minute TTL LRU cache keyed by `(normalizedUrl + prompt)` using injectable `now`.
   - `prompt.ts`: static auth warning + concrete `<example>` extraction patterns + redirect guidance.
   - `index.ts`: manual redirect loop (same-host up to 5 hops; structured cross-host redirect notice), timeout guard (`30_000ms`), `100_000`-char cap, tool-less active-model extraction with Markdown fallback.
4. **`web_search` (`src/tools/primitives/web-search/`):**
   - `providers.ts`: `SearchProvider` interface, domain allow/block filtering, `TavilySearchProvider`, `BraveSearchProvider`, `SerperSearchProvider`, `SearxngSearchProvider`, `DuckDuckGoLiteSearchProvider`, `InMemoryMockSearchProvider`, and `resolveDefaultSearchProvider()`.
   - `prompt.ts`: `buildWebSearchPrompt(now?)` injecting `Today's date is YYYY-MM-DD` and current year `YYYY` plus concrete `<example>` patterns.
   - `synthesize.ts`: tool-less active-model synthesis with inline `[Title](URL)` citations + deterministic `Links:` markdown list.
   - `index.ts`: validates non-empty query and mutual exclusion of `allowed_domains`/`blocked_domains`.
5. **`E2BExecutionEnvironment` (`src/tools/environments/e2b.ts`):**
   - Implements full `ExecutionEnvironment` (`cwd`, `readFile`, `writeFile`, `listFiles`, `statFile`, `execCommand`) via standard `fetch` against E2B's REST API with zero external SDK deps, workspace path boundary checks, timeout handling, and `AbortSignal` support.
