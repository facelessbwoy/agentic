/**
 * Zero-dependency HTTP middleware utilities:
 * - Constant-time Bearer token authentication
 * - Explicit CORS headers without unsafe credential reflection
 * - Size-bounded JSON body parser (returns 413 on overflow)
 * - Outbound URL validation for runtime plugin/MCP/webhook registration
 * - Standard OpenAI JSON error envelope serialization
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OpenAIErrorEnvelope } from './types.js';

export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

export class ApiHttpError extends Error {
  public readonly status: number;
  public readonly type: string;
  public readonly code: string | null;
  public readonly param: string | null;

  public constructor(
    status: number,
    message: string,
    options: {
      readonly type?: string;
      readonly code?: string | null;
      readonly param?: string | null;
    } = {},
  ) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.type = options.type ?? defaultErrorTypeForStatus(status);
    this.code = options.code ?? null;
    this.param = options.param ?? null;
  }
}

function defaultErrorTypeForStatus(status: number): string {
  switch (status) {
    case 400:
    case 413:
    case 422:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 409:
      return 'conflict_error';
    case 429:
      return 'rate_limit_error';
    default:
      return 'server_error';
  }
}

export function buildCorsHeaders(
  req: IncomingMessage,
  allowedOrigins?: readonly string[],
): Record<string, string> {
  const baseHeaders: Record<string, string> = {
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers':
      'Authorization, Content-Type, X-Session-Id, X-Agent-Events',
    'access-control-max-age': '86400',
  };

  if (allowedOrigins && allowedOrigins.length > 0) {
    const reqOrigin = req.headers.origin;
    if (reqOrigin && allowedOrigins.includes(reqOrigin)) {
      baseHeaders['access-control-allow-origin'] = reqOrigin;
      baseHeaders.vary = 'Origin';
    } else if (allowedOrigins.includes('*')) {
      baseHeaders['access-control-allow-origin'] = '*';
    }
    return baseHeaders;
  }

  baseHeaders['access-control-allow-origin'] = '*';
  return baseHeaders;
}

export function applyHeaders(
  res: ServerResponse,
  headers: Readonly<Record<string, string>>,
): void {
  for (const [k, v] of Object.entries(headers)) {
    res.setHeader(k, v);
  }
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function authenticateBearerRequest(
  req: IncomingMessage,
  apiKeys: readonly string[],
): void {
  if (apiKeys.length === 0) {
    return;
  }

  const rawHeader = req.headers.authorization;
  if (typeof rawHeader !== 'string') {
    throw new ApiHttpError(401, 'Missing Authorization Bearer header.', {
      type: 'authentication_error',
      code: 'missing_api_key',
    });
  }

  const match = /^Bearer\s+(.+)$/i.exec(rawHeader.trim());
  if (!match || !match[1]) {
    throw new ApiHttpError(401, 'Invalid Authorization header format. Expected Bearer token.', {
      type: 'authentication_error',
      code: 'invalid_api_key',
    });
  }

  const providedDigest = sha256Digest(match[1].trim());
  let matched = false;
  for (const candidate of apiKeys) {
    const expectedDigest = sha256Digest(candidate);
    if (timingSafeEqual(providedDigest, expectedDigest)) {
      matched = true;
    }
  }

  if (!matched) {
    throw new ApiHttpError(401, 'Invalid API key provided.', {
      type: 'authentication_error',
      code: 'invalid_api_key',
    });
  }
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: ApiHttpError): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        req.pause();
        fail(
          new ApiHttpError(413, `Request body exceeded limit of ${maxBytes} bytes.`, {
            type: 'invalid_request_error',
            code: 'payload_too_large',
          }),
        );
        return;
      }
      chunks.push(buf);
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(
        new ApiHttpError(400, `Request stream failed: ${err.message}`, {
          code: 'request_read_error',
        }),
      );
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({} as T);
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(
            new ApiHttpError(400, 'Request body must be a JSON object.', {
              code: 'invalid_json_type',
            }),
          );
          return;
        }
        resolve(parsed as T);
      } catch {
        reject(
          new ApiHttpError(400, 'Malformed JSON request body.', {
            code: 'invalid_json',
          }),
        );
      }
    });
  });
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  corsHeaders: Readonly<Record<string, string>> = {},
): void {
  if (res.headersSent || res.writableEnded) return;
  applyHeaders(res, corsHeaders);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

export function sendErrorEnvelope(
  res: ServerResponse,
  err: unknown,
  corsHeaders: Readonly<Record<string, string>> = {},
): void {
  if (res.writableEnded) return;
  const httpErr =
    err instanceof ApiHttpError
      ? err
      : new ApiHttpError(
          500,
          err instanceof Error ? err.message : 'Internal server error',
          { type: 'server_error', code: 'internal_error' },
        );

  const envelope: OpenAIErrorEnvelope = {
    error: {
      message: httpErr.message,
      type: httpErr.type,
      param: httpErr.param,
      code: httpErr.code,
    },
  };

  if (res.headersSent) {
    res.write(`data: ${JSON.stringify(envelope)}\n\n`);
    res.end();
    return;
  }

  sendJson(res, httpErr.status, envelope, corsHeaders);
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true;
  }

  return false;
}

export function validateExtensionUrl(
  rawUrl: string,
  allowPrivate = false,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiHttpError(400, `Invalid URL "${rawUrl}".`, { param: 'url' });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiHttpError(
      400,
      `Unsupported URL scheme "${parsed.protocol}". Only http and https are permitted.`,
      { param: 'url' },
    );
  }

  if (!allowPrivate && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new ApiHttpError(
      400,
      `Private or loopback host "${parsed.hostname}" is not permitted for remote extensions.`,
      { param: 'url', code: 'ssrf_blocked' },
    );
  }

  return parsed.toString();
}
