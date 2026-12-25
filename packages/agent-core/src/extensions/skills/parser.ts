/**
 * Zero-dependency YAML frontmatter & SKILL.md parser with argument interpolation.
 *
 * Supports:
 * - Scalar fields (`name`, `description`, `model`, `version`)
 * - List fields (`allowedTools`/`allowed-tools`, `tags`, `arguments`, `triggers`)
 *   formatted as inline YAML arrays (`[a, b]`), block lists (`- item`), or
 *   comma-separated strings
 * - `$ARGUMENTS` (full raw string), `$ARGUMENTS[0]` (0-based), positional
 *   `$1`, `$2`, ... (1-based), and named `$argName` placeholders declared in
 *   frontmatter `arguments`.
 */

import type { SkillDefinition, SkillFrontmatter } from '../../types/skills.js';

export interface ParsedSkillDocument {
  readonly frontmatter: SkillFrontmatter;
  readonly body: string;
}

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'");
  }
  return trimmed;
}

function splitInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      const cleaned = unquote(current);
      if (cleaned.length > 0) items.push(cleaned);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquote(current);
  if (tail.length > 0) items.push(tail);
  return items;
}

function toStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const cleaned = value
      .map((item) => String(item).trim())
      .filter((s) => s.length > 0);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const list = splitInlineArray(trimmed);
      return list.length > 0 ? list : undefined;
    }
    const list = trimmed
      .split(/[,\s]+/)
      .map((s) => unquote(s))
      .filter((s) => s.length > 0);
    return list.length > 0 ? list : undefined;
  }
  return undefined;
}

export function parseFrontmatterBlock(yamlBlock: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = yamlBlock.split(/\r?\n/);

  let activeListKey: string | null = null;
  let activeList: string[] = [];

  const flushList = (): void => {
    if (activeListKey !== null) {
      result[activeListKey] = activeList;
      activeListKey = null;
      activeList = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    if (activeListKey !== null && /^\s*-\s+/.test(rawLine)) {
      const itemText = rawLine.replace(/^\s*-\s+/, '');
      activeList.push(unquote(itemText));
      continue;
    }

    flushList();

    const colonIdx = rawLine.indexOf(':');
    if (colonIdx === -1) continue;

    const key = rawLine.slice(0, colonIdx).trim();
    const rawValue = rawLine.slice(colonIdx + 1).trim();
    if (key.length === 0) continue;

    if (rawValue.length === 0) {
      activeListKey = key;
      activeList = [];
      continue;
    }

    if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      result[key] = splitInlineArray(rawValue);
    } else {
      result[key] = unquote(rawValue);
    }
  }

  flushList();
  return result;
}

export function extractFrontmatter(markdown: string): {
  data: Record<string, unknown>;
  body: string;
} {
  const normalized = markdown.replace(/^\uFEFF/, '');
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) {
    return { data: {}, body: normalized.trim() };
  }

  const endMatch = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!endMatch) {
    return { data: {}, body: normalized.trim() };
  }

  const yamlText = endMatch[1] ?? '';
  const body = normalized.slice(endMatch[0].length).trim();
  return {
    data: parseFrontmatterBlock(yamlText),
    body,
  };
}

function slugify(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function parseSkillMarkdown(
  markdown: string,
  options: {
    readonly source?: string;
    readonly fallbackName?: string;
    readonly baseDir?: string;
  } = {},
): SkillDefinition {
  const { data, body } = extractFrontmatter(markdown);

  const rawName = typeof data.name === 'string' && data.name.trim().length > 0
    ? data.name.trim()
    : options.fallbackName ?? 'unnamed-skill';

  const rawDescription =
    typeof data.description === 'string' && data.description.trim().length > 0
      ? data.description.trim()
      : extractFirstSentence(body) || `Skill: ${rawName}`;

  const rawArgHint = data.argumentHint ?? data['argument-hint'];
  const argumentHint =
    typeof rawArgHint === 'string' && rawArgHint.trim().length > 0
      ? rawArgHint.trim()
      : undefined;

  const allowedTools = toStringList(data.allowedTools ?? data['allowed-tools']);
  const tags = toStringList(data.tags);
  const argumentNames = toStringList(data.arguments);
  const triggers = toStringList(data.triggers);

  const model = typeof data.model === 'string' ? data.model.trim() : undefined;
  const version = typeof data.version === 'string' ? data.version.trim() : undefined;

  const knownKeys = new Set([
    'name',
    'description',
    'argumentHint',
    'argument-hint',
    'allowedTools',
    'allowed-tools',
    'tags',
    'arguments',
    'triggers',
    'model',
    'version',
  ]);
  const extraMetadata: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!knownKeys.has(k)) {
      extraMetadata[k] = v;
    }
  }

  const trigger = slugify(rawName) || rawName;
  const frontmatter: SkillFrontmatter = {
    name: rawName,
    description: rawDescription,
    argumentHint,
    allowedTools,
    arguments: argumentNames,
    tags,
    triggers,
    model,
    version,
    metadata: Object.keys(extraMetadata).length > 0 ? extraMetadata : undefined,
  };

  return {
    id: trigger,
    trigger,
    frontmatter,
    promptTemplate: body,
    source: options.source,
    baseDir: options.baseDir,
  };
}

function extractFirstSentence(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    return trimmed.slice(0, 160);
  }
  return '';
}

/**
 * Tokenize an argument string while respecting single and double quotes.
 */
export function parseArgumentTokens(args: string | undefined): string[] {
  if (!args || args.trim().length === 0) return [];
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < args.length; i++) {
    const ch = args[i]!;
    if (quote) {
      if (ch === quote && args[i - 1] !== '\\') {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < args.length) {
        current += args[i + 1]!;
        i++;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Substitute `$ARGUMENTS`, `$ARGUMENTS[i]` (0-based), positional `$1`/`$2`
 * (1-based), and optional named `$argName` placeholders in a skill template.
 */
export function substituteSkillArguments(
  template: string,
  rawArguments?: string,
  argumentNames?: readonly string[],
): string {
  const fullArgs = rawArguments?.trim() ?? '';
  const tokens = parseArgumentTokens(fullArgs);

  let rendered = template.replace(
    /\$(?:ARGUMENTS\[(\d+)\]|ARGUMENTS\b|([1-9]\d*)\b)/g,
    (match, arrayIndex: string | undefined, positionalIndex: string | undefined) => {
      if (match === '$ARGUMENTS') {
        return fullArgs;
      }
      if (arrayIndex !== undefined) {
        const idx = Number.parseInt(arrayIndex, 10);
        return tokens[idx] ?? '';
      }
      if (positionalIndex !== undefined) {
        const idx = Number.parseInt(positionalIndex, 10) - 1;
        return tokens[idx] ?? '';
      }
      return match;
    },
  );

  if (argumentNames && argumentNames.length > 0) {
    for (let i = 0; i < argumentNames.length; i++) {
      const name = argumentNames[i];
      if (!name || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) continue;
      const replacement = tokens[i] ?? '';
      rendered = rendered.replace(new RegExp(`\\$${name}\\b`, 'g'), () => replacement);
    }
  }

  return rendered;
}
