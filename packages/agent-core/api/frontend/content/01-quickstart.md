---
title: Quickstart
section: Getting Started
order: 1
description: Run the OpenAI-compatible HTTP/SSE service and send your first agent request in minutes.
---

# Quickstart

The `@harness/agent-core` API service exposes full autonomous execution, tool orchestration, parallel sub-agents, durable session checkpoints, and dynamic extensions behind a drop-in OpenAI-compatible HTTP interface.

:::tip
Any official OpenAI SDK (`openai` for Node/TypeScript or Python) works immediately by setting `baseURL` to `http://127.0.0.1:8787/v1`.
:::

## Start the API Server

Launch the standalone `node:http` service directly or embed `createAgentApiService()` inside an existing server:

:::code-group
```bash [CLI Startup]
export NVIDIA_API_KEY="nvapi-your-key"
export AGENT_API_KEY="sk-local-dev-key"
export AGENT_API_PORT=8787

npx tsx packages/agent-core/src/api/service/index.ts
```

```typescript [Embedded Service]
import {
  AgentEngine,
  ProviderRegistry,
  OpenAIProvider,
  LocalExecutionEnvironment,
  SubagentRegistry,
  createDefaultToolRegistry,
  createAgentApiService,
} from '@harness/agent-core';

const registry = new ProviderRegistry().register(
  new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY! }),
);

const engine = new AgentEngine({
  providerRegistry: registry,
  toolRegistry: createDefaultToolRegistry(),
  env: new LocalExecutionEnvironment({ cwd: process.cwd() }),
  defaultModelTarget: 'openai/gpt-4o-mini',
});

const service = createAgentApiService({
  engine,
  subagentRegistry: new SubagentRegistry(),
  apiKeys: [process.env.AGENT_API_KEY!],
});

const { url } = await service.start(8787, '127.0.0.1');
console.log(`API service ready at ${url}`);
```
:::

## Your First Completion Request

Send a standard Chat Completions call using cURL or your preferred OpenAI client library.

@http POST /v1/chat/completions

:::code-group
```bash [cURL]
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-dev-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "session_id": "quickstart-demo",
    "messages": [
      { "role": "user", "content": "List the TypeScript files in src/ and summarize the layout." }
    ]
  }'
```

```typescript [TypeScript]
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: 'sk-local-dev-key',
});

const completion = await client.chat.completions.create({
  model: 'openai/gpt-4o-mini',
  messages: [
    { role: 'user', content: 'List the TypeScript files in src/ and summarize the layout.' },
  ],
});

console.log(completion.choices[0]?.message.content);
```

```python [Python]
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="sk-local-dev-key",
)

completion = client.chat.completions.create(
    model="openai/gpt-4o-mini",
    messages=[
        {"role": "user", "content": "List the TypeScript files in src/ and summarize the layout."}
    ],
)

print(completion.choices[0].message.content)
```
:::

## Health Check Probe

Verify service readiness, active provider registrations, and discovered model counts before routing traffic:

@http GET /health

```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptimeMs": 4128,
  "providers": ["nvidia", "openai"],
  "modelsCount": 42
}
```
