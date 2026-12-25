/**
 * Zero-dependency SSRF/protocol guard and HTML-to-Markdown converter.
 */

export const MAX_FETCH_MARKDOWN_CHARS = 100_000;

export type UrlValidationResult =
  | { readonly ok: true; readonly url: string; readonly upgradedFromHttp: boolean }
  | { readonly ok: false; readonly reason: string };

function isPrivateOrBlockedIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    octets.push(n);
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

function isPrivateOrBlockedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host.includes(':')) return false;

  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }

  // IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:169.254.169.254
  const mappedPrefix = '::ffff:';
  if (host.startsWith(mappedPrefix)) {
    const rest = host.slice(mappedPrefix.length);
    if (isPrivateOrBlockedIpv4(rest)) {
      return true;
    }
    // Hex form ::ffff:7f00:1 etc.
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isPrivateOrBlockedIpv4(ipv4)) return true;
    }
  }

  // Unique local addresses (fc00::/7) and link-local (fe80::/10)
  if (/^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }

  return false;
}

export function isBlockedHostname(rawHostname: string): string | null {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return 'URL hostname is empty.';
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return `Access to loopback host "${rawHostname}" is blocked.`;
  }
  if (host.endsWith('.local')) {
    return `Access to local mDNS host "${rawHostname}" is blocked.`;
  }
  if (isPrivateOrBlockedIpv4(host)) {
    return `Access to private/loopback/metadata IPv4 address "${rawHostname}" is blocked.`;
  }
  if (isPrivateOrBlockedIpv6(host)) {
    return `Access to private/loopback IPv6 address "${rawHostname}" is blocked.`;
  }
  return null;
}

/**
 * Validate a target URL against SSRF rules and automatically upgrade `http://` to `https://`.
 */
export function normalizeAndValidateFetchUrl(rawUrl: string): UrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: `Invalid URL: "${rawUrl}".` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// are allowed.`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: 'URLs containing embedded credentials are not allowed.',
    };
  }

  const hostError = isBlockedHostname(parsed.hostname);
  if (hostError) {
    return { ok: false, reason: hostError };
  }

  let upgradedFromHttp = false;
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'https:';
    upgradedFromHttp = true;
  }

  return {
    ok: true,
    url: parsed.toString(),
    upgradedFromHttp,
  };
}

/**
 * Check whether a redirect target remains strictly on the exact same host,
 * scheme (`https:`), and port with no embedded credentials.
 */
export function isSameHostRedirect(originalUrl: string, redirectUrl: string): boolean {
  try {
    const orig = new URL(originalUrl);
    const next = new URL(redirectUrl);
    if (next.protocol !== 'https:' && next.protocol !== 'http:') return false;
    if (next.username || next.password) return false;
    if (next.protocol !== orig.protocol) return false;
    if (next.port !== orig.port) return false;
    return orig.hostname.toLowerCase() === next.hostname.toLowerCase();
  } catch {
    return false;
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '—',
  hellip: '...',
  copy: '©',
  reg: '®',
  trade: '™',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

/**
 * Convert HTML markup to clean, compact Markdown without external DOM dependencies.
 */
export function htmlToMarkdown(html: string): string {
  let out = html;

  // Drop HTML comments and non-content / chrome tags
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/<(script|style|svg|noscript|iframe|template|head|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  // Preserve fenced code blocks before stripping inline markup
  const codeBlocks: string[] = [];
  out = out.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const codeMatch = inner.match(/<code\b[^>]*class=["'][^"']*language-([a-z0-9_-]+)[^"']*["'][^>]*>([\s\S]*?)<\/code>/i);
    const lang = codeMatch?.[1] ?? '';
    const rawCode = codeMatch?.[2] ?? inner.replace(/<\/?code\b[^>]*>/gi, '');
    const decoded = decodeHtmlEntities(stripTags(rawCode)).replace(/^\n+|\n+$/g, '');
    const token = `__CODE_BLOCK_${codeBlocks.length}__`;
    codeBlocks.push(`\n\n\`\`\`${lang}\n${decoded}\n\`\`\`\n\n`);
    return token;
  });

  // Inline code
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(stripTags(inner)).trim();
    return text ? `\`${text}\`` : '';
  });

  // Headings h1-h6
  out = out.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
    const hashes = '#'.repeat(Number(level));
    const text = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    return text ? `\n\n${hashes} ${text}\n\n` : '';
  });

  // Images
  out = out.replace(/<img\b[^>]*alt=["']([^"']*)["'][^>]*>/gi, (_m, alt: string) => {
    const cleaned = decodeHtmlEntities(alt).trim();
    return cleaned ? `[Image: ${cleaned}]` : '';
  });

  // Links
  out = out.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const text = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    const cleanHref = decodeHtmlEntities(href).trim();
    if (!text) return cleanHref;
    if (/^(javascript|data|vbscript):/i.test(cleanHref)) return text;
    return `[${text}](${cleanHref})`;
  });

  // Emphasis & bold
  out = out.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
    const text = inner.trim();
    return text ? `**${text}**` : '';
  });
  out = out.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
    const text = inner.trim();
    return text ? `*${text}*` : '';
  });

  // Blockquotes
  out = out.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    return text ? `\n\n> ${text}\n\n` : '';
  });

  // List items & structural line breaks
  out = out.replace(/<li\b[^>]*>/gi, '\n- ');
  out = out.replace(/<\/li>/gi, '');
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<hr\s*\/?>/gi, '\n\n---\n\n');
  out = out.replace(/<\/(p|div|section|article|main|tr|table|ul|ol|header)>/gi, '\n\n');
  out = out.replace(/<(th|td)\b[^>]*>/gi, ' | ');

  // Strip remaining HTML tags and decode entities
  out = stripTags(out);
  out = decodeHtmlEntities(out);

  // Restore preserved code blocks
  out = out.replace(/__CODE_BLOCK_(\d+)__/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? '');

  // Clean whitespace and collapse excessive blank lines
  return out
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function truncateMarkdown(markdown: string, maxChars = MAX_FETCH_MARKDOWN_CHARS): {
  readonly content: string;
  readonly truncated: boolean;
} {
  if (markdown.length <= maxChars) {
    return { content: markdown, truncated: false };
  }
  return {
    content: `${markdown.slice(0, maxChars)}\n\n[Content truncated due to length...]`,
    truncated: true,
  };
}
