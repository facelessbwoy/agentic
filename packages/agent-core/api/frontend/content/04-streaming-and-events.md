---
title: Streaming & Agent Events
section: Core API
order: 4
description: Consume standard OpenAI SSE chunks alongside real-time structured agent.* telemetry events.
---

# Streaming & Agent Events

Setting `"stream": true` switches `POST /v1/chat/completions` to `text/event-stream` using Server-Sent Events (SSE). Standard OpenAI SDK clients parse the default unnamed `data:` frames without modification, while custom frontends can opt into rich `agent.*` lifecycle telemetry.

## Enabling Structured Agent Events

Activate named agent events via either request body or HTTP header:

- Body field: `"include_agent_events": true`
- HTTP header: `X-Agent-Events: true`

:::tip
OpenAI SDKs ignore named SSE `event:` frames (`event: agent.*`) automatically, allowing one endpoint to serve both drop-in SDKs and observability UIs simultaneously.
:::

## Stream Consumption Examples

:::code-group
```bash [cURL]
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-dev-key" \
  -H "Content-Type: application/json" \
  -H "X-Agent-Events: true" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "stream": true,
    "messages": [
      { "role": "user", "content": "Inspect README.md and run a quick verification subagent." }
    ]
  }'
```

```typescript [TypeScript]
const response = await fetch('http://127.0.0.1:8787/v1/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer sk-local-dev-key',
    'Content-Type': 'application/json',
    'X-Agent-Events': 'true',
  },
  body: JSON.stringify({
    model: 'openai/gpt-4o-mini',
    stream: true,
    include_agent_events: true,
    messages: [{ role: 'user', content: 'Inspect README.md and summarize.' }],
  }),
});

const reader = response.body!.getReader();
const decoder = new TextDecoder();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  process.stdout.write(decoder.decode(value));
}
```
:::

## SSE Frame Catalogue

| Event Name | Payload Summary | Emitted When |
| --- | --- | --- |
| `(default chunk)` | `object: "chat.completion.chunk"` with `delta.content`, `delta.reasoning_content`, `delta.tool_calls` | During every streamed token or tool call delta |
| `agent.tool_result` | `{ turnCount, toolCallId, toolName, input, output, isError, truncated, durationMs, spilled, spilledPath }` | Immediately after a tool batch completes execution |
| `agent.subagent_start` | `{ subagentId, parentToolCallId, agentType, description, modelTarget }` | When coordinator spawns an isolated child agent |
| `agent.subagent_event` | `{ subagentId, parentToolCallId, innerType }` | Real-time inner progress bubbled from a child loop |
| `agent.subagent_complete` | `{ subagentId, agentType, status, turnsUsed, usage, outputPreview }` | When a spawned child agent terminates |
| `agent.compaction` | `{ tier, tokensSaved, status, summaryText }` | When Tier 1 micro-compact or Tier 2 auto-compact runs |
| `agent.checkpoint_saved` | `{ sessionId, turnCount }` | After every turn persists state to `CheckpointStore` |
| `agent.turn_start` | `{ turnCount, modelTarget }` | Before each model call |
| `agent.recovery` | `{ kind, attempt, detail }` | Output continuation, reactive compaction or model fallback |
| `agent.run_complete` | `{ reason, turnCount, error }` | Once, when the loop ends |

`output` is capped at 20,000 characters per frame.

## Example Multiplexed Wire Trace

```text
data: {"id":"chatcmpl_7f21","object":"chat.completion.chunk","created":1766590201,"model":"openai/gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":""}}]},"finish_reason":null}]}

event: agent.tool_result
data: {"turnCount":1,"toolCallId":"call_1","toolName":"read","durationMs":4,"spilled":false}

data: {"id":"chatcmpl_7f21","object":"chat.completion.chunk","created":1766590202,"model":"openai/gpt-4o-mini","choices":[{"index":0,"delta":{"content":"README confirms zero setup dependencies."},"finish_reason":null}]}

event: agent.checkpoint_saved
data: {"sessionId":"sess_9a81f2","turnCount":2}

data: {"id":"chatcmpl_7f21","object":"chat.completion.chunk","created":1766590202,"model":"openai/gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":410,"completion_tokens":28,"total_tokens":438}}

data: [DONE]
```

## Disconnect Cancellation

Closing the HTTP TCP connection on the client triggers `req.on('close')` inside the service handler, immediately aborting the shared `AbortController` passed to active LLM streams, tool subprocesses, and any running sub-agents.
