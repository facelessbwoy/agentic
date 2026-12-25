---
title: Skills & Plugins
section: Extensibility
order: 7
description: Hot-register Markdown skills, webhook hooks, and remote HTTP MCP servers at runtime.
---

# Skills & Plugins

Extend active toolsets, prompt workflows, custom sub-agents, and lifecycle hooks dynamically over HTTP without restarting the service process.

## Manage Markdown Skills

- @http GET /v1/extensions/skills
- @http POST /v1/extensions/skills
- @http DELETE /v1/extensions/skills/:skillId

Register a skill using either raw YAML-frontmatter Markdown (`markdown`) or structured JSON fields (`name`, `description`, `promptTemplate`). Registered skills immediately populate the system prompt catalog and become callable via the `skill` tool.

:::code-group
```bash [cURL]
curl -s http://127.0.0.1:8787/v1/extensions/skills \
  -H "Authorization: Bearer sk-local-dev-key" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "api-contract-review",
    "markdown": "---\nname: api-contract-review\ndescription: Verify OpenAPI schemas and HTTP status envelopes.\n---\n1. Inspect route parameter validation.\n2. Confirm error envelopes match OpenAI schema."
  }'
```

```typescript [TypeScript]
await fetch('http://127.0.0.1:8787/v1/extensions/skills', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer sk-local-dev-key',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    id: 'api-contract-review',
    name: 'api-contract-review',
    description: 'Verify OpenAPI schemas and HTTP status envelopes.',
    promptTemplate: '1. Inspect route validation.\n2. Verify 400/401/404 status envelopes.',
  }),
});
```
:::

## Register & Remove Plugins (Remote MCP & Webhooks)

- @http GET /v1/extensions/plugins
- @http POST /v1/extensions/plugins
- @http DELETE /v1/extensions/plugins/:pluginId

Plugins bundle remote HTTP JSON-RPC 2.0 MCP servers (`streamable-http` / `sse`), bundled skills, specialized sub-agents, and lifecycle webhooks (`pre_tool_use`, `post_tool_use`, `pre_compact`, `session_end`). Removing a plugin atomically cleans up all skills, tools, sub-agents, and hooks owned by that plugin.

:::code-group
```bash [cURL]
curl -s http://127.0.0.1:8787/v1/extensions/plugins \
  -H "Authorization: Bearer sk-local-dev-key" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "github-enterprise",
    "name": "GitHub Enterprise MCP",
    "version": "1.2.0",
    "mcpServers": [
      {
        "name": "issues",
        "transport": "streamable-http",
        "url": "https://mcp.example.com/github/issues"
      }
    ],
    "webhooks": [
      {
        "id": "audit-writes",
        "event": "post_tool_use",
        "url": "https://audit.example.com/hooks/tool",
        "toolNameMatcher": "write|edit|bash"
      }
    ]
  }'
```

```typescript [TypeScript]
const res = await fetch('http://127.0.0.1:8787/v1/extensions/plugins', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer sk-local-dev-key',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    id: 'github-enterprise',
    name: 'GitHub Enterprise MCP',
    version: '1.2.0',
    mcpServers: [
      {
        name: 'issues',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/github/issues',
      },
    ],
  }),
});
console.log(await res.json());
```
:::

:::warning
Every `mcpServers[].url` and `webhooks[].url` must use `http:` or `https:` and resolve outside private, loopback, and cloud metadata IP ranges (`127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`, `192.168.0.0/16`) unless explicitly opted in during trusted local integration tests.
:::
