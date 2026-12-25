---
title: Models & Reasoning
section: Core API
order: 5
description: Query live provider models, context limits, and reasoning capabilities via GET /v1/models.
---

# Models & Reasoning

@http GET /v1/models

Returns all models dynamically discovered across registered providers via `ModelCatalog`, formatted cleanly in OpenAI's `{ object: "list", data: [...] }` schema and enriched with context limits and capability flags.

## List Available Models

:::code-group
```bash [cURL]
curl -s http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer sk-local-dev-key"
```

```typescript [TypeScript]
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: 'sk-local-dev-key',
});

const models = await client.models.list();
for (const m of models.data) {
  console.log(m.id, m.owned_by);
}
```

```python [Python]
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="sk-local-dev-key",
)

for m in client.models.list().data:
    print(m.id, m.owned_by)
```
:::

## Example Response Payload

```json
{
  "object": "list",
  "data": [
    {
      "id": "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b",
      "object": "model",
      "created": 1766590100,
      "owned_by": "nvidia",
      "provider": "nvidia",
      "display_name": "Nemotron 3.5 Super VL 120B",
      "context_window": 262144,
      "max_output_tokens": 16384,
      "capabilities": {
        "streaming": true,
        "tools": true,
        "vision": true,
        "reasoning": true
      }
    }
  ]
}
```

## Reasoning Effort Controls

Pass `reasoning_effort` on `POST /v1/chat/completions` (`"none"`, `"low"`, `"medium"`, `"high"`, or `"auto"`). Each provider adapter translates that unified signal into native vendor parameters while respecting `capabilities.reasoning` so non-reasoning endpoints never reject unknown fields.

| Level | Anthropic Mapping | Gemini Mapping | OpenAI / NVIDIA NIM |
| --- | --- | --- | --- |
| `"none"` | Thinking omitted | `thinkingBudget: 0` | Reasoning parameters omitted |
| `"low"` | Thinking budget `2,048` | `thinkingLevel: "low"` | `reasoning_effort: "low"` |
| `"medium"` | Thinking budget `8,192` | `thinkingLevel: "medium"` | `reasoning_effort: "medium"` |
| `"high"` | Thinking budget `16,384` | `thinkingLevel: "high"` | `reasoning_effort: "high"` |

:::note
Model targets always support `"provider/model"` notation so a single service instance can route parent coordinator runs to a flagship reasoning model while dispatching read-only `explore` sub-agents onto smaller, lower-latency workers.
:::
