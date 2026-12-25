---
title: Heartbeat & Memory
section: Operations
order: 8
description: Trigger scheduled background autoDream memory consolidation and monitor service health.
---

# Heartbeat & Memory

Durable memory in `@harness/agent-core` never pollutes the tool list with manual remember/recall tools. Instead, memory consolidation runs automatically in the background through gated `MemoryManager.runAutoDream()` passes driven either post-session or via scheduled cron triggers.

## Cron Heartbeat Trigger

@http POST /v1/heartbeat

Evaluates the three cheap-to-expensive `autoDream` gates in strict order before calling any language model:

| Gate | Default Threshold | Behavior When Unmet |
| --- | --- | --- |
| `1. Time Gate` | `24 hours` since last run | Returns `skipped_time_gate` immediately with zero LLM cost |
| `2. Activity Gate` | `5 completed sessions` | Returns `skipped_activity_gate` immediately |
| `3. Concurrency Lock` | Atomic TTL lock (`MemoryStore`) | Prevents overlapping cron workers (`skipped_lock_held`) |

Pass `"force": true` only when triggering a manual consolidation pass outside the normal 24-hour / 5-session cadence.

:::code-group
```bash [cURL]
curl -s http://127.0.0.1:8787/v1/heartbeat \
  -H "Authorization: Bearer sk-local-dev-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "sessionNotes": [
      "Migrated authentication middleware to constant-time SHA-256 comparison.",
      "Raised sub-agent default turn ceiling to 200 turns."
    ],
    "force": false
  }'
```

```typescript [TypeScript]
const res = await fetch('http://127.0.0.1:8787/v1/heartbeat', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer sk-local-dev-key',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    sessionNotes: [
      'Migrated authentication middleware to constant-time SHA-256 comparison.',
    ],
  }),
});

const { dream } = await res.json();
console.log(dream.status, dream.topicsUpdated);
```
:::

## Dream Consolidation Output

```json
{
  "status": "ok",
  "dream": {
    "status": "consolidated",
    "topicsUpdated": ["architecture", "security"],
    "topicsDeleted": [],
    "indexTruncated": false,
    "state": {
      "lastConsolidatedAt": 1766590800000,
      "sessionsSinceLastConsolidation": 0
    }
  }
}
```

## Live Markdown Documentation Endpoints

The documentation frontend reads directly from the service's Markdown routes, letting teams publish doc edits immediately by saving `.md` files without rebuilding client bundles:

- @http GET /v1/docs/manifest — Returns sorted navigation metadata parsed from YAML frontmatter (`title`, `section`, `order`, `description`).
- @http GET /v1/docs/page/:slug — Validates slugs strictly against `^[a-zA-Z0-9_-]+$` and path boundaries before returning the requested `.md` document.
