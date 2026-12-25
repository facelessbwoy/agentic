---
title: Authentication & Security
section: Getting Started
order: 2
description: Bearer token verification, CORS allowlists, request size limits, and safe error envelopes.
---

# Authentication & Security

Every endpoint under `/v1/*` validates Bearer credentials whenever one or more keys are configured in `AGENT_API_KEY` or `createAgentApiService({ apiKeys })`.

## Bearer Header Format

Include the key in the standard `Authorization` HTTP header on all API requests:

```http
Authorization: Bearer sk-local-dev-key
Content-Type: application/json
```

Tokens are hashed with SHA-256 and verified using constant-time byte comparison (`crypto.timingSafeEqual`) so key validation leaks zero timing side channels.

:::note
`GET /health` remains unauthenticated so container orchestration and load balancer readiness probes succeed without holding API secrets.
:::

## Request Limits & CORS Policy

| Safeguard | Default | Configuration Option |
| --- | --- | --- |
| Maximum JSON body | `2 MiB` (`2,097,152` bytes) | `maxBodyBytes` |
| Allowed CORS origins | `*` (no credentials) | `allowedOrigins: string[]` |
| Private extension URLs | Blocked (SSRF guard) | `allowPrivateExtensionUrls` |
| Docs slug pattern | `^[a-zA-Z0-9_-]+$` | Enforced automatically |

When a request payload exceeds `maxBodyBytes`, the service returns HTTP `413` with an OpenAI-formatted error envelope:

```json
{
  "error": {
    "message": "Request body exceeded limit of 2097152 bytes.",
    "type": "invalid_request_error",
    "param": null,
    "code": "payload_too_large"
  }
}
```

## Standard Error Codes

| HTTP Status | `error.type` | Common Cause |
| --- | --- | --- |
| `400` | `invalid_request_error` | Missing `messages`, malformed JSON, invalid URL, or invalid slug |
| `401` | `authentication_error` | Missing or invalid `Authorization: Bearer` token |
| `404` | `not_found_error` | Unknown session ID, extension ID, doc page, or route |
| `413` | `invalid_request_error` | Request payload exceeds `maxBodyBytes` |
| `500` | `server_error` | Unhandled provider or runtime execution fault |

:::warning
Never pass loopback (`127.0.0.1`), cloud metadata (`169.254.169.254`), or RFC-1918 addresses when registering dynamic MCP servers in production. Outbound extension URLs to private IP ranges are blocked unless `allowPrivateExtensionUrls: true` is explicitly set in local test harnesses.
:::
