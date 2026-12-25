---
title: Sessions & Resume
section: State & Persistence
order: 6
description: Inspect saved loop checkpoints and resume paused or interrupted agent runs cleanly.
---

# Sessions & Resume

Every turn inside `AgentEngine` persists a full canonical `LoopState` snapshot via `CheckpointStore`. Clients can inspect historical messages, token totals, compaction boundaries, or resume paused sessions without re-sending earlier conversation transcripts.

## Inspect Session State

@http GET /v1/sessions/:sessionId

:::code-group
```bash [cURL]
curl -s http://127.0.0.1:8787/v1/sessions/audit-run-42 \
  -H "Authorization: Bearer sk-local-dev-key"
```

```typescript [TypeScript]
const res = await fetch('http://127.0.0.1:8787/v1/sessions/audit-run-42', {
  headers: { Authorization: 'Bearer sk-local-dev-key' },
});
const checkpoint = await res.json();
console.log(checkpoint.turnCount, checkpoint.totalUsage);
```
:::

```json
{
  "sessionId": "audit-run-42",
  "turnCount": 4,
  "totalUsage": {
    "inputTokens": 3840,
    "outputTokens": 512,
    "totalTokens": 4352
  },
  "compaction": {
    "autoCompactCount": 0,
    "consecutiveFailures": 0
  },
  "messageCount": 9,
  "messages": [],
  "metadata": {
    "modelTarget": "openai/gpt-4o-mini"
  }
}
```

## Resume Checkpointed Run

@http POST /v1/sessions/:sessionId/resume

Continues from the persisted checkpoint with an optional follow-up user prompt (`input`), optional model override (`model`), and either synchronous JSON (`stream: false`) or multiplexed SSE (`stream: true`).

:::code-group
```bash [cURL]
curl -N http://127.0.0.1:8787/v1/sessions/audit-run-42/resume \
  -H "Authorization: Bearer sk-local-dev-key" \
  -H "Content-Type: application/json" \
  -d '{
    "input": "Now generate the remediation patch and verify tests pass.",
    "reasoning_effort": "high",
    "stream": true,
    "include_agent_events": true
  }'
```

```typescript [TypeScript]
const res = await fetch('http://127.0.0.1:8787/v1/sessions/audit-run-42/resume', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer sk-local-dev-key',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    input: 'Now generate the remediation patch and verify tests pass.',
    stream: false,
  }),
});

const completion = await res.json();
console.log(completion.choices[0].message.content);
```
:::

:::tip
You do not have to call `/resume` explicitly when staying inside an OpenAI client loop: passing the same `session_id` or `X-Session-Id` header on `POST /v1/chat/completions` automatically detects and resumes any matching checkpoint.
:::
