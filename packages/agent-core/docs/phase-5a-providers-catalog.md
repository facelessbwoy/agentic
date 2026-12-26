# Phase 5A: Modular Multi-Provider Layer, Shared OpenAI-Compat Base & Live Model Catalog

This document records the reference blueprint findings from `src/services/api/` and `src/utils/model/` in `yasasbanukaofficial/claude-code`, followed by our clean-room, provider-blind multi-provider architecture inside `packages/agent-core/src/providers/`.

---

## 1. Reference Blueprint Inspection Notes

Inspecting `src/services/api/` and `src/utils/model/` (removing the temporary clone immediately afterward) surfaced three key operational patterns:

1. **Streaming Retry & Transient Error Classification (`src/services/api/withRetry.ts`)**
   - Separates retryable capacity/transport failures (`429` rate limit, `529` overloaded, `5xx` server errors, `408`/`504` timeouts, stale socket drops) from fatal client errors (`400`/`401`/`403`/`404`) and user aborts.
   - Uses exponential backoff (`BASE_DELAY_MS = 500`, bounded overloaded retries `MAX_529_RETRIES = 3`, hard cap on max backoff) so transient congestion does not abort multi-turn agent loops.

2. **Normalized Error Taxonomy (`src/services/api/errors.ts`)**
   - Explicitly classifies `prompt_too_long` / context-length errors separately from auth, rate-limit, timeout, and overloaded errors so upstream orchestration and compaction layers can trigger recovery deterministically.

3. **Effort / Thinking Capability Gating (`src/utils/effort.ts`, `src/utils/model/`)**
   - Demonstrates why reasoning/effort parameters must be gated on model capabilities: sending thinking or effort parameters to models that do not advertise support causes `400 Bad Request` rejections.
   - Whereas the reference repo relies on hardcoded Anthropic-only model allowlists (`modelSupportsEffort`, `modelSupportsMaxEffort`, `antModels.ts`), our clean-room design replaces hardcoded lists completely with live provider model discovery merged with external open metadata (`models.dev`).

---

## 2. Clean-Room Provider-Blind Architecture

### Design Rules
- **Provider-blind routing:** `ProviderRegistry` registers `LLMProvider` instances by `providerId` (`anthropic`, `openai`, `nvidia`, `gemini`, or custom OpenAI-compatible IDs like `openrouter`). Callers pass unified targets (`providerId` + `modelId` or `"providerId/modelId"`) without branching on vendor names.
- **Zero hardcoded model lists:** No provider folder ships fixed model ID arrays.
- **Dynamic reasoning gating:** Every provider resolves `ModelInfo.capabilities.reasoning` from `ModelCatalog` (or explicit request `capabilities`) before serializing wire payloads. When `capabilities.reasoning === false`, reasoning/thinking parameters are omitted automatically.
- **Zero SDK bloat:** Every provider streams directly via standard `fetch` and our shared zero-dependency SSE parser (`sse.ts`), with explicit `http:` / `https:` URL validation and retry/backoff classification.

### Directory Layout

```text
packages/agent-core/
├── docs/
│   └── phase-5a-providers-catalog.md
└── src/providers/
    ├── index.ts                 # Public exports, ProviderRegistry, parseModelTarget() & retry/error helpers
    ├── types.ts                 # ModelInfo, ModelCapabilities, ReasoningEffort, ProviderConfig
    ├── catalog.ts               # ModelCatalog (TTL cache + live listModels() + models.dev enrichment)
    ├── sse.ts                   # Zero-dependency SSE async event parser
    ├── openai-compat/
    │   ├── base.ts              # OpenAICompatBase & GenericOpenAICompatProvider
    │   ├── helpers.ts           # Shared Chat Completions translation & incremental tool/reasoning assembly
    │   └── pollinations.ts      # PollinationsProvider (free keyless text.pollinations.ai/openai + keyed gen.pollinations.ai/v1)
    ├── openai/
    │   ├── index.ts             # OpenAIProvider extending OpenAICompatBase
    │   ├── translation.ts       # Maps reasoningEffort -> reasoning_effort when supported
    │   ├── api.ts               # OpenAI endpoint defaults & error normalization
    │   └── models.ts            # Live GET /v1/models fetcher & normalizer
    ├── nvidia/
    │   ├── index.ts             # NvidiaNimProvider extending OpenAICompatBase
    │   ├── translation.ts       # NVIDIA NIM chat_template_kwargs / reasoning_effort hooks
    │   ├── api.ts               # NVIDIA NIM endpoint defaults & error normalization
    │   └── models.ts            # Live GET /v1/models fetcher & normalizer
    ├── anthropic/
    │   ├── index.ts             # AnthropicProvider implementing LLMProvider
    │   ├── translation.ts       # Top-level cached system blocks, grouped role:"tool" -> user tool_result, thinking
    │   ├── api.ts               # fetch() streaming client + retry/529 classification
    │   └── models.ts            # Live GET /v1/models fetcher & capability normalizer
    └── gemini/
        ├── index.ts             # GeminiProvider implementing LLMProvider
        ├── translation.ts       # systemInstruction, model role, functionCall/functionResponse, thinkingConfig
        ├── api.ts               # fetch() ?alt=sse streaming client + retry/error classification
        └── models.ts            # Live GET /v1beta/models fetcher & capability normalizer
```

### Key Provider Translation Guarantees
- **OpenAI-compatible shared base (`openai-compat/`):** Maps canonical `role: "tool"` -> `{ role: "tool", tool_call_id, content }`, assembles incremental `delta.tool_calls` fragments across chunks, maps `delta.reasoning_content` / `delta.reasoning` -> `thinking_delta`, and maps `delta.content` -> `text_delta`.
- **Pollinations (`openai-compat/pollinations.ts`):** Extends `OpenAICompatBase` supporting both the free keyless OpenAI endpoint (`https://text.pollinations.ai/openai`, enriched via `https://text.pollinations.ai/models`, omitting `Authorization`) and the API-key-required endpoint (`https://gen.pollinations.ai/v1`, filtering `category === 'text'` chat models and normalizing array `capabilities`, `tools`, `reasoning`, `vision`, and HTTP `402` pollen-balance errors).
- **OpenAI (`openai/`):** Extends `OpenAICompatBase` and sets `reasoning_effort` only when `capabilities.reasoning` is `true` (and `reasoningEffort !== 'auto'`).
- **NVIDIA NIM (`nvidia/`):** Extends `OpenAICompatBase` and configures `chat_template_kwargs: { thinking: ... }` (plus optional `reasoning_effort` when explicitly requested) only when `capabilities.reasoning` is `true`, keeping vendor quirks isolated from OpenAI.
- **Anthropic (`anthropic/`):** Extracts canonical `role: "system"` into top-level `system` blocks attaching `cache_control: { type: "ephemeral" }` to cacheable segments (`SYSTEM_PROMPT_DYNAMIC_BOUNDARY` split or explicit cacheable system text), groups consecutive canonical `role: "tool"` messages into a single `role: "user"` message containing `tool_result` blocks, and emits `thinking` / `output_config` only when `capabilities.reasoning` is `true`.
- **Gemini (`gemini/`):** Maps `system` -> `systemInstruction`, `assistant` -> `model`, `tool_use` -> `functionCall`, and canonical `role: "tool"` -> `functionResponse`, attaching `generationConfig.thinkingConfig` only when `capabilities.reasoning` is `true`.

---

## 3. Verification

Unit and mock-`fetch` tests in `packages/agent-core/src/providers/providers.test.ts` verify:
1. `ProviderRegistry` uniform routing for `"anthropic/..."`, `"openai/..."`, `"nvidia/..."`, and `"gemini/..."` with zero vendor branching.
2. `OpenAIProvider` and `NvidiaNimProvider` inheriting shared `OpenAICompatBase` plumbing, applying vendor-specific reasoning hooks, streaming `reasoning_content` -> `thinking_delta`, and omitting reasoning params when `capabilities.reasoning === false`.
3. `anthropic/translation.ts` grouping consecutive `role: "tool"` messages into `role: "user"` `tool_result` blocks, marking static system blocks with `cache_control: { type: "ephemeral" }`, and gating `thinking` on capabilities.
4. `gemini/translation.ts` mapping `functionCall` / `functionResponse`, `systemInstruction`, `model` role, and capability-gated `thinkingConfig`.
5. `ModelCatalog` merging live `listModels()` responses with `models.dev`-style metadata and honoring TTL caching.
6. SSE parsing across fragmented chunks and multi-line `data:` payloads plus transient retry classification (`429`, `529`, `503`).
