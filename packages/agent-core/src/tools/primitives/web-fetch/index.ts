import type { AgentTool, ToolContext, ToolExecutionResult } from '../../../types/tools.js';
import { WebFetchCache } from './cache.js';
import {
  MAX_FETCH_MARKDOWN_CHARS,
  htmlToMarkdown,
  isSameHostRedirect,
  normalizeAndValidateFetchUrl,
  truncateMarkdown,
} from './htmlToMarkdown.js';
import {
  WEB_FETCH_TOOL_NAME,
  WEB_FETCH_TOOL_PROMPT,
  makeWebFetchExtractionPrompt,
} from './prompt.js';
import { webFetchToolSchema, type WebFetchToolInput } from './schema.js';

export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 30_000;
export const MAX_WEB_FETCH_REDIRECTS = 5;
export const MAX_WEB_FETCH_BYTES = 10 * 1024 * 1024;

export interface WebFetchToolOutput {
  readonly url: string;
  readonly finalUrl: string;
  readonly statusCode: number;
  readonly contentType: string;
  readonly bytes: number;
  readonly result: string;
  readonly cached: boolean;
  readonly redirectedCrossHost?: boolean;
  readonly redirectUrl?: string;
}

export interface CreateWebFetchToolOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxMarkdownChars?: number;
  readonly modelTargetOverride?: string;
  readonly cache?: WebFetchCache<WebFetchToolOutput>;
  readonly userAgent?: string;
}

const DEFAULT_CACHE = new WebFetchCache<WebFetchToolOutput>();

function getRedirectStatusText(code: number): string {
  switch (code) {
    case 301:
      return 'Moved Permanently';
    case 302:
      return 'Found';
    case 307:
      return 'Temporary Redirect';
    case 308:
      return 'Permanent Redirect';
    default:
      return 'Redirect';
  }
}

async function runToollessExtraction(
  markdown: string,
  userPrompt: string,
  context: ToolContext,
  modelTargetOverride?: string,
): Promise<string | null> {
  const registry = context.providerRegistry;
  const target = modelTargetOverride ?? context.activeModelTarget;
  if (!registry || !target) {
    return null;
  }

  const extractionPrompt = makeWebFetchExtractionPrompt(markdown, userPrompt);
  const stream = registry.stream(target, {
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: extractionPrompt }],
      },
    ],
    systemPrompt: 'You extract accurate, concise answers strictly from provided web page content.',
    tools: undefined,
    config: {},
    signal: context.signal,
  });

  let text = '';
  for await (const chunk of stream) {
    if (chunk.type === 'text_delta') {
      text += chunk.delta;
    } else if (chunk.type === 'message_complete' && text.length === 0) {
      for (const block of chunk.content) {
        if (block.type === 'text') {
          text += block.text;
        }
      }
    } else if (chunk.type === 'error') {
      throw new Error(chunk.error.message);
    }
  }

  return text.trim() || 'No response from model.';
}

function createCombinedSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs} ms.`));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export function createWebFetchTool(
  options: CreateWebFetchToolOptions = {},
): AgentTool<WebFetchToolInput, WebFetchToolOutput> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_WEB_FETCH_REDIRECTS;
  const maxMarkdownChars = options.maxMarkdownChars ?? MAX_FETCH_MARKDOWN_CHARS;
  const cache = options.cache ?? DEFAULT_CACHE;
  const userAgent = options.userAgent ?? 'agent-core/1.0 (+web_fetch)';

  return {
    name: WEB_FETCH_TOOL_NAME,
    description: WEB_FETCH_TOOL_PROMPT,
    inputSchema: webFetchToolSchema,
    isReadOnly: true,
    isConcurrencySafe: () => true,

    async execute(input, context): Promise<ToolExecutionResult<WebFetchToolOutput>> {
      const validation = normalizeAndValidateFetchUrl(input.url);
      if (!validation.ok) {
        return {
          content: validation.reason,
          isError: true,
        };
      }

      const nowMs = context.now ? context.now() : Date.now();
      const cacheKey = WebFetchCache.buildKey(validation.url, input.prompt);
      const cached = cache.get(cacheKey, nowMs);
      if (cached) {
        const hit: WebFetchToolOutput = { ...cached, cached: true };
        return {
          content: hit.result,
          data: hit,
          metadata: { cached: true, statusCode: hit.statusCode, finalUrl: hit.finalUrl },
        };
      }

      let currentUrl = validation.url;
      let hops = 0;
      let response: Response;

      const { signal, cleanup } = createCombinedSignal(context.signal, timeoutMs);
      try {
        while (true) {
          response = await fetchFn(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: {
              Accept: 'text/markdown, text/html, text/plain;q=0.9, */*;q=0.1',
              'User-Agent': userAgent,
            },
          });

          if ([301, 302, 307, 308].includes(response.status)) {
            const location = response.headers.get('location');
            if (!location) {
              return {
                content: `Redirect (${response.status}) from "${currentUrl}" missing Location header.`,
                isError: true,
              };
            }

            let resolvedRedirect: string;
            try {
              resolvedRedirect = new URL(location, currentUrl).toString();
            } catch {
              return {
                content: `Invalid redirect Location "${location}" from "${currentUrl}".`,
                isError: true,
              };
            }

            // Re-validate redirect target against SSRF rules
            const redirectCheck = normalizeAndValidateFetchUrl(resolvedRedirect);
            if (!redirectCheck.ok) {
              return {
                content: `Redirect target blocked: ${redirectCheck.reason}`,
                isError: true,
              };
            }

            if (!isSameHostRedirect(currentUrl, redirectCheck.url)) {
              const statusText = getRedirectStatusText(response.status);
              const notice = [
                'REDIRECT DETECTED: The URL redirects to a different host.',
                `Original URL: ${currentUrl}`,
                `Redirect URL: ${redirectCheck.url}`,
                `Status: ${response.status} ${statusText}`,
                '',
                'To complete your request, call `web_fetch` again with these parameters:',
                `- url: "${redirectCheck.url}"`,
                `- prompt: "${input.prompt}"`,
              ].join('\n');

              const redirectOutput: WebFetchToolOutput = {
                url: validation.url,
                finalUrl: currentUrl,
                statusCode: response.status,
                contentType: response.headers.get('content-type') ?? '',
                bytes: Buffer.byteLength(notice, 'utf8'),
                result: notice,
                cached: false,
                redirectedCrossHost: true,
                redirectUrl: redirectCheck.url,
              };
              return {
                content: notice,
                data: redirectOutput,
                metadata: {
                  redirectedCrossHost: true,
                  redirectUrl: redirectCheck.url,
                  statusCode: response.status,
                },
              };
            }

            hops++;
            if (hops > maxRedirects) {
              return {
                content: `Too many same-host redirects (exceeded ${maxRedirects}) while fetching "${validation.url}".`,
                isError: true,
              };
            }
            currentUrl = redirectCheck.url;
            continue;
          }

          break;
        }

        if (!response.ok) {
          return {
            content: `Failed to fetch "${currentUrl}": HTTP ${response.status} ${response.statusText}`.trim(),
            isError: true,
            metadata: { statusCode: response.status, finalUrl: currentUrl },
          };
        }

        const contentLengthHeader = response.headers.get('content-length');
        if (contentLengthHeader && Number(contentLengthHeader) > MAX_WEB_FETCH_BYTES) {
          return {
            content: `Response from "${currentUrl}" exceeds maximum allowed size (${MAX_WEB_FETCH_BYTES} bytes).`,
            isError: true,
          };
        }

        const rawBytes = new Uint8Array(await response.arrayBuffer());
        if (rawBytes.byteLength > MAX_WEB_FETCH_BYTES) {
          return {
            content: `Response from "${currentUrl}" exceeds maximum allowed size (${MAX_WEB_FETCH_BYTES} bytes).`,
            isError: true,
          };
        }

        const contentType = response.headers.get('content-type') ?? '';
        const rawText = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
        const markdown = contentType.toLowerCase().includes('text/html')
          ? htmlToMarkdown(rawText)
          : rawText;
        const { content: cappedMarkdown } = truncateMarkdown(markdown, maxMarkdownChars);

        let finalResult = cappedMarkdown;
        const extracted = await runToollessExtraction(
          cappedMarkdown,
          input.prompt,
          context,
          options.modelTargetOverride,
        );
        if (extracted !== null) {
          finalResult = extracted;
        }

        const output: WebFetchToolOutput = {
          url: validation.url,
          finalUrl: currentUrl,
          statusCode: response.status,
          contentType,
          bytes: rawBytes.byteLength,
          result: finalResult,
          cached: false,
        };
        cache.set(cacheKey, output, nowMs);

        return {
          content: finalResult,
          data: output,
          metadata: {
            cached: false,
            statusCode: response.status,
            finalUrl: currentUrl,
            bytes: rawBytes.byteLength,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: `Failed to fetch "${currentUrl}": ${message}`,
          isError: true,
        };
      } finally {
        cleanup();
      }
    },
  };
}

export const webFetchTool = createWebFetchTool();

export { WEB_FETCH_TOOL_NAME, WEB_FETCH_TOOL_PROMPT, webFetchToolSchema };
export type { WebFetchToolInput };
export { WebFetchCache, WEB_FETCH_CACHE_TTL_MS } from './cache.js';
export {
  MAX_FETCH_MARKDOWN_CHARS,
  htmlToMarkdown,
  isBlockedHostname,
  isSameHostRedirect,
  normalizeAndValidateFetchUrl,
} from './htmlToMarkdown.js';
