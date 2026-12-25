/**
 * Pure TypeScript Markdown frontmatter, heading TOC, link sanitizer, search
 * indexer, and syntax highlighter shared across the UI and unit tests.
 */

export interface DocMeta {
  readonly slug: string;
  readonly title: string;
  readonly section: string;
  readonly order: number;
  readonly description?: string;
}

export interface TocHeading {
  readonly id: string;
  readonly level: number;
  readonly text: string;
}

export interface ParsedDocPage {
  readonly slug: string;
  readonly meta: DocMeta;
  readonly body: string;
  readonly headings: readonly TocHeading[];
}

export interface DocSearchHit {
  readonly slug: string;
  readonly title: string;
  readonly section: string;
  readonly headingId?: string;
  readonly headingText?: string;
  readonly snippet: string;
  readonly score: number;
}

export type CodeTokenKind = 'kw' | 'str' | 'num' | 'com' | 'fn' | 'op' | 'plain';

export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly value: string;
}

function unquote(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

export function slugifyHeading(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[`*_~[\]()]/g, '')
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-') || 'section'
  );
}

export function parseFrontmatterAndBody(
  slug: string,
  rawMarkdown: string,
): { readonly meta: DocMeta; readonly body: string } {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  let title = slug.replace(/^\d+-/, '').replace(/-/g, ' ');
  let section = 'Documentation';
  let order = 999;
  let description: string | undefined;
  let body = normalized;

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const yaml = normalized.slice(4, endIdx);
      for (const line of yaml.split('\n')) {
        const colonIdx = line.indexOf(':');
        if (colonIdx <= 0) continue;
        const key = line.slice(0, colonIdx).trim();
        const val = unquote(line.slice(colonIdx + 1));
        if (key === 'title' && val) title = val;
        else if (key === 'section' && val) section = val;
        else if (key === 'description' && val) description = val;
        else if (key === 'order') {
          const n = Number(val);
          if (Number.isFinite(n)) order = n;
        }
      }
      body = normalized.slice(endIdx + 4).replace(/^\n+/, '');
    }
  }

  return {
    meta: { slug, title, section, order, description },
    body,
  };
}

export function extractHeadingsToc(body: string): TocHeading[] {
  const headings: TocHeading[] = [];
  const used = new Map<string, number>();
  let inFence = false;

  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const match = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const level = match[1]!.length;
    const rawText = match[2]!.replace(/\s+#*$/, '').trim();
    const cleanText = rawText.replace(/`([^`]+)`/g, '$1');
    const baseId = slugifyHeading(cleanText);
    const count = (used.get(baseId) ?? 0) + 1;
    used.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}-${count}`;

    if (level >= 2 && level <= 3) {
      headings.push({ id, level, text: cleanText });
    }
  }

  return headings;
}

export function parseMarkdownDocument(slug: string, rawMarkdown: string): ParsedDocPage {
  const { meta, body } = parseFrontmatterAndBody(slug, rawMarkdown);
  const headings = extractHeadingsToc(body);
  return { slug, meta, body, headings };
}

export function sanitizeLinkHref(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'mailto:'
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function stripMarkdownFormatting(text: string): string {
  return text
    .replace(/^:::\s*[a-z-]+.*$/gm, '')
    .replace(/^```.*$/gm, '')
    .replace(/^@http\s+/gm, '')
    .replace(/[#*`~>\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function searchDocs(
  pages: readonly ParsedDocPage[],
  rawQuery: string,
  limit = 12,
): DocSearchHit[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return pages.slice(0, limit).map((p) => ({
      slug: p.slug,
      title: p.meta.title,
      section: p.meta.section,
      snippet: p.meta.description ?? stripMarkdownFormatting(p.body).slice(0, 140),
      score: 1,
    }));
  }

  const hits: DocSearchHit[] = [];

  for (const page of pages) {
    let score = 0;
    let matchedHeading: TocHeading | undefined;

    if (page.meta.title.toLowerCase().includes(query)) score += 100;
    if (page.meta.section.toLowerCase().includes(query)) score += 40;
    if (page.meta.description?.toLowerCase().includes(query)) score += 50;

    for (const h of page.headings) {
      if (h.text.toLowerCase().includes(query)) {
        score += 60;
        if (!matchedHeading) matchedHeading = h;
      }
    }

    const plainBody = stripMarkdownFormatting(page.body);
    const idx = plainBody.toLowerCase().indexOf(query);
    if (idx >= 0) {
      score += 20;
    }

    if (score > 0) {
      let snippet = page.meta.description ?? plainBody.slice(0, 140);
      if (idx >= 0) {
        const start = Math.max(0, idx - 45);
        const end = Math.min(plainBody.length, idx + query.length + 95);
        snippet =
          (start > 0 ? '...' : '') +
          plainBody.slice(start, end).trim() +
          (end < plainBody.length ? '...' : '');
      }
      hits.push({
        slug: page.slug,
        title: page.meta.title,
        section: page.meta.section,
        headingId: matchedHeading?.id,
        headingText: matchedHeading?.text,
        snippet,
        score,
      });
    }
  }

  return hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, limit);
}

const KEYWORDS_COMMON = new Set([
  'import',
  'from',
  'export',
  'const',
  'let',
  'var',
  'function',
  'async',
  'await',
  'return',
  'if',
  'else',
  'for',
  'while',
  'true',
  'false',
  'null',
  'undefined',
  'new',
  'def',
  'in',
  'not',
  'and',
  'or',
  'print',
  'curl',
  'Authorization',
  'Bearer',
  'POST',
  'GET',
  'DELETE',
  'PUT',
]);

export function tokenizeCodeLine(line: string, lang = 'text'): CodeToken[] {
  const lowerLang = lang.toLowerCase();
  if (lowerLang === 'text' || lowerLang === 'plain') {
    return [{ kind: 'plain', value: line }];
  }

  const tokens: CodeToken[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;

    // Single-line comments (# or //)
    if (
      (ch === '/' && line[i + 1] === '/') ||
      (ch === '#' && (lowerLang === 'bash' || lowerLang === 'sh' || lowerLang === 'python' || lowerLang === 'yaml'))
    ) {
      tokens.push({ kind: 'com', value: line.slice(i) });
      break;
    }

    // Quoted string literals
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ kind: 'str', value: line.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1;
      while (j < line.length && /[0-9._eE]/.test(line[j]!)) j++;
      tokens.push({ kind: 'num', value: line.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers & keywords
    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[a-zA-Z0-9_$-]/.test(line[j]!)) j++;
      const word = line.slice(i, j);
      if (KEYWORDS_COMMON.has(word)) {
        tokens.push({ kind: 'kw', value: word });
      } else if (line[j] === '(') {
        tokens.push({ kind: 'fn', value: word });
      } else {
        tokens.push({ kind: 'plain', value: word });
      }
      i = j;
      continue;
    }

    // Punctuation / operators
    if (/[{}()[\].,:;+-=*<>!?/|&]/.test(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }

    // Whitespace / other
    let j = i + 1;
    while (j < line.length && /[\s]/.test(line[j]!)) j++;
    tokens.push({ kind: 'plain', value: line.slice(i, j) });
    i = j;
  }

  return tokens;
}
