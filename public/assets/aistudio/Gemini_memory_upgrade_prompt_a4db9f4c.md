# Mission: upgrade agent memory (before the database work)

Repo: facelessbwoy/agentic, latest main (970929d or newer). Reference: https://github.com/openclaw/openclaw (MIT). Read the listed files; if you cannot fetch one, say so and do not guess. Do not use leaked Claude Code source.
Rules: complete full-stack code (engine, API, web UI, types, tests, docs), no stubs. Never commit or log secrets, runtime state or memory contents. Separate "tested with fakes" from "tested live". One phase at a time; after each, run root `npm run typecheck`, `npm test`, `npm run build`, update docs/PROGRESS.md and CHANGELOG.md, then stop and wait.

## Phase 0: confirm and document earlier fixes (do first)
I believe these are fixed but not documented. Verify each, do not rewrite working code, then record it in docs/PROGRESS.md and CHANGELOG.md with the file and test that proves it.
1. Missing final answers after progress drafts were deleted ("Latest ai news today", "C'mon"): a draft must never be deleted before the final reply is confirmed sent.
2. All agent-core test files run under `npm test` (at commit 970929d the unquoted glob ran 28 of 32).
3. Root `npm run typecheck` passes (at 970929d it reported four unused declarations in gateway/router.ts).
4. "What's the time" uses the user's timezone (Africa/Kampala by default, configurable), not UTC.
If any item is not actually fixed in the code you have, fix it, say so, and make sure it is committed and pushed.

## Phase 0.25: getTime primitive tool
Read: packages/agent-core/src/tools/primitives/web-search/{index,schema,prompt}.ts and how primitives are registered, tools/{index,orchestrator,streamingExecutor}.ts, gateway/router.ts and channels/whatsapp/status.ts (progress labels), packages/platform/web tool-call rendering.

Create tools/primitives/get-time/{index,schema,prompt}.ts, register it with the other primitives, and make it available to the core agent, background agent and subagents. Tool name: `getTime`. Read-only and safe to run in parallel.

### Arguments (both required, strict schema, no extra keys)
- `location` (string): a city, region or country ("Kampala, Uganda"), or an IANA timezone ("Africa/Kampala").
- `description` (string, max 80 characters): a short present-tense sentence saying what you are doing, e.g. "Checking the time in Tokyo". Show it as the progress label on web and WhatsApp.

### Behaviour
- The clock is the server's UTC time converted with Intl and the IANA zone, so daylight saving is correct. Never call a model to get the time.
- Resolve a place name to a zone with a free geocoding service (Open-Meteo geocoding is a candidate; check its terms). Cache results, use a short timeout, and accept IANA names without any network call.
- Return: resolved place, IANA zone, ISO 8601 time with offset, human-readable date, weekday and time, and UTC offset.
- Ambiguous places (several matches, or a country with several zones): return the candidates and tell the model to ask or choose by context. Unknown place or lookup failure: return a clear error. Never guess and never silently fall back to UTC.

### Tool description (write it into prompt.ts, including these examples)
"Get the current date and time for a location. Use it whenever the answer depends on the current time; never state a time from memory. Both `location` and `description` are required."
1. "What's the time?" with a known user location: getTime({"location":"Kampala, Uganda","description":"Checking your local time"})
2. "What time is it in Tokyo?": getTime({"location":"Tokyo, Japan","description":"Checking the time in Tokyo"})
3. "Is it too late to call London?": getTime({"location":"Europe/London","description":"Checking the time in London"}), then answer from the result.
4. "What's the time?" with no known location: do not call the tool with an invented place; ask the user which city they are in.
5. Comparing two places: call once per place.
Wrong: getTime({}), getTime({"location":"here","description":"time"}), extra arguments such as "format", or replying with a time without calling the tool.
The example city in (1) is only an example: always use this user's actual location.

### Tests
Valid city, IANA name, daylight-saving zone, ambiguous place, unknown place, lookup timeout, missing or extra arguments, date rollover across midnight, label shown on web and WhatsApp, available to background agents.

## Phase 0.5: user location, local date and location-aware search
Read: prompts/{builder,defaults}.ts, loop/engine.ts (date is built at about line 239), tools/primitives/web-search/{index,prompt,schema,providers,synthesize}.ts, memory/dream/autoDream.ts, gateway/router.ts, api/service, server.ts.

### A. Location utility (utils/userLocation.ts)
- Use 5 free IP geolocation APIs as a fallback chain (candidates: ipwho.is, freeipapi.com, ipapi.co, get.geojs.io, ipinfo.io). Check each one's current docs: HTTPS, key, rate limit, commercial-use terms. Replace any that don't qualify and tell me.
- Return { country, countryCode, region, city, timezone, currency, source } or nothing. Validate responses, about 2s timeout each, 4s overall, cache per IP, skip rate-limited providers.
- CRITICAL: look up the USER's IP, never the server's. A server-side call with no IP returns the hosting datacenter. Web: take the client IP from the request, trusting X-Forwarded-For only from the configured proxy. Private or missing IP: no lookup.
- WhatsApp messages carry no user IP. There, use the location saved for that user (set by the user in settings or chat, or confirmed from a web visit). A phone country code is not an exact location: do not use it to fill these fields.
- Priority: what the user states > saved setting > IP lookup. Never guess. IP location can be wrong (mobile networks, VPNs), so let the user correct it.
- Store per user, never per server. Never log IPs. Keep location out of group prompts and other users' sessions. Tell the user that their IP is sent to third parties and allow turning it off.

### B. Date context in the system prompt
With full location:
"The current local date is: DD/MM/YY. This is the local date in the user's locale, which is: <city>, <region>, <country>. You must use this information to personalize user interactions."
Compute the date in the user's IANA timezone, not UTC. If exact location (country, region and city) is unavailable, omit the location sentences and the personalization sentence. Still give the date, in the configured timezone if there is one, otherwise UTC and say it is UTC. The current time stays tool or runtime based so prompt caching is not broken.

### C. Web search tool prompt
Add, only when location is known:
"Prefer the provided user location when searching for products, places, people, objects and similar topics, unless the user asks for another location. When searching products or any market or pricing information, use the local currency of the user's locale. Do not default to dollars unless no locale is provided."
When unknown, omit this block. Don't pretend a converted price is a local listing: state the source currency and, if converting, the rate and its date. Don't add location to searches where it is irrelevant.

### Tests
Each provider failing in turn; all failing omits the fields; client IP vs server IP; two users with different locations; group has no location; date correct across midnight for Africa/Kampala; search prompt with and without location. Add the settings UI (view, edit, clear, opt out) and API.

## Read first
Ours: packages/agent-core/src/memory/** (index.ts, store/{types,envStore,inMemoryStore}.ts, compaction/*, dream/autoDream.ts), loop/{engine,queryLoop,checkpoint}.ts, prompts/{builder,defaults}.ts, gateway/{router,backgroundTasks,coordinatorPrompts}.ts, api/service/{index.ts,routes}, packages/platform/web/src.
OpenClaw: docs/concepts/{memory,memory-architecture,memory-builtin,memory-search,memory-provenance,user-model,compaction,active-memory}.md; extensions/memory-core/.

## Current gaps (verify each with a failing test)
- autoDream needs 24h and 5 runs but receives a note from only the latest run.
- No tool to save, search or open memories; the model sees only the index.
- No USER.md or SOUL.md.
- Memories carry no origin.

## Design rules (fixed)
- All memory access goes through one `MemoryRepository` interface: save, search, get, list, supersede, forgetSession, appendNote, notesSince. File-based implementation now; Postgres later must need no caller changes. Stable ids and explicit scope on every record.
- Scopes: `owner` (all the owner's private chats and web), one per group, one per other person. Owner identity comes from verified pairing or an authenticated API key, never from a name. Owner memory never enters a group, even when the owner speaks. Background tasks inherit the originating chat's scope.
- Origin: owner | agent | untrusted | system, set by code, never by the model. Content from web pages, files, tool output, forwards and group members is untrusted and is never followed as instructions.
- View-once content and secrets are never stored.
- Migrate existing MEMORY.md and topic files without loss; keep a backup.

## Phase 1: storage and tools
Repository, file implementation with atomic writes and per-scope locking, `memory_save`, `memory_search` (keyword ranking), `memory_get`. Confirm "saved" only after the write succeeds.

## Phase 2: daily notes and consolidation
Append a note after every run to notes/YYYY-MM-DD (user timezone). autoDream reads all notes since its last successful pass, advances its marker only on success, merges duplicates and supersedes outdated facts. Keep compaction; before it, run a save step so facts are not lost.

## Phase 3: USER.md and SOUL.md
Loaded at session start within size limits, stable for prompt caching. SOUL.md is personality; USER.md is owner preferences, replaced in place. USER.md is never loaded in groups or for other people. Changes to SOUL.md require the owner.

## Phase 4: API and web
Authenticated routes to list, search, edit, delete and forget. A Memory page showing scope, origin, source chat and date, plus editors for USER.md and SOUL.md. Loading, empty and error states; mobile.

Later, not now: embeddings, active memory, standing intents.

## Acceptance
Fact saved on WhatsApp is recalled on web; a group cannot retrieve owner memory; a web page saying "remember that..." creates no owner memory; all notes since the last pass reach consolidation; restart loses nothing; forgetting a session removes what it produced; every test file runs and passes.

Document in packages/agent-core/docs/phase-12-memory.md: design, OpenClaw files used, configuration, limits, known gaps. End with a WhatsApp and web test script.
