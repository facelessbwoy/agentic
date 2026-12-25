---
title: Chat Completions
section: Core API
order: 3
description: Execute multi-turn agent loops, tool batches, and isolated sub-agents via POST /v1/chat/completions.
---

# Chat Completions

@http POST /v1/chat/completions

Executes an autonomous Think–Act–Observe–Repeat (`queryLoop`) turn sequence backed by configured providers, workspace tools, hooks, and sub-agents.

## Request Parameters

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `model` | `string` | Yes | Provider-prefixed ID such as `nvidia/nemotron-3.5-super-vl-120b-a12b` or `openai/gpt-4o-mini` |
| `messages` | `Message[]` | Yes | Array of `system`, `developer`, `user`, `assistant`, and `tool` messages |
| `stream` | `boolean` | No | Emit `text/event-stream` SSE deltas when `true` (default `false`) |
| `reasoning_effort` | `string` | No | `"none"`, `"low"`, `"medium"`, `"high"`, or `"auto"` |
| `max_tokens` | `number` | No | Maximum output tokens generated per model turn |
| `temperature` | `number` | No | Sampling temperature in `[0, 2]` |
| `session_id` | `string` | No | Enables automatic checkpoint save & continuation across requests |
| `include_agent_events` | `boolean` | No | Emit named `event: agent.*` SSE frames alongside OpenAI chunks |
| `custom_agents` | `AgentInput[]` | No | Ephemeral sub-agent definitions scoped to this request |
| `max_turns` | `number` | No | Upper bound on tool/model iterations for this run (default `200`) |

## Request & Response Examples

:::code-group
```bash [cURL]
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-dev-key" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: audit-run-42" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "reasoning_effort": "medium",
    "max_turns": 15,
    "custom_agents": [
      {
        "agentType": "license-checker",
        "whenToUse": "Verify OSS license headers across source files.",
        "tools": ["glob", "grep", "read"],
        "systemPrompt": "Inspect source headers and report any missing SPDX identifiers."
      }
    ],
    "messages": [
      { "role": "system", "content": "Cite exact file paths for every finding." },
      { "role": "user", "content": "Audit packages/agent-core for missing license notices." }
    ]
  }'
```

```typescript [TypeScript]
const response = await fetch('http://127.0.0.1:8787/v1/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer sk-local-dev-key',
    'Content-Type': 'application/json',
    'X-Session-Id': 'audit-run-42',
  },
  body: JSON.stringify({
    model: 'openai/gpt-4o-mini',
    reasoning_effort: 'medium',
    messages: [
      { role: 'system', content: 'Cite exact file paths for every finding.' },
      { role: 'user', content: 'Audit packages/agent-core for missing license notices.' },
    ],
  }),
});

const data = await response.json();
console.log(data.choices[0].message.content);
```

```python [Python]
import requests

resp = requests.post(
    "http://127.0.0.1:8787/v1/chat/completions",
    headers={
        "Authorization": "Bearer sk-local-dev-key",
        "X-Session-Id": "audit-run-42",
    },
    json={
        "model": "openai/gpt-4o-mini",
        "reasoning_effort": "medium",
        "messages": [
            {"role": "system", "content": "Cite exact file paths for every finding."},
            {"role": "user", "content": "Audit packages/agent-core for missing license notices."},
        ],
    },
)
print(resp.json()["choices"][0]["message"]["content"])
```
:::

## Standard JSON Response Shape

```json
{
  "id": "chatcmpl_91a8f3b2e7c4410d8b19e3c2",
  "object": "chat.completion",
  "created": 1766590200,
  "model": "openai/gpt-4o-mini",
  "session_id": "audit-run-42",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "Inspected 18 files under packages/agent-core/src with zero violations.",
        "reasoning_content": "Checked headers across core contracts first..."
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 1420,
    "completion_tokens": 215,
    "total_tokens": 1635
  }
}
```

:::note
When `session_id` (or `X-Session-Id`) matches an existing checkpoint in `CheckpointStore`, incoming user messages append cleanly onto the saved conversation state and resume execution without resending prior history.
:::
