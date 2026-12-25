import * as path from 'node:path';
import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import { safeStatFile } from '../statePath.js';
import { GLOB_TOOL_NAME, GLOB_TOOL_PROMPT } from './prompt.js';
import { globToolSchema, type GlobToolInput } from './schema.js';

export const DEFAULT_GLOB_IGNORES = ['.git', 'node_modules'] as const;
export const DEFAULT_GLOB_LIMIT = 100;
/** Backwards-compatible alias for `DEFAULT_GLOB_LIMIT`. */
export const DEFAULT_GLOB_MAX_RESULTS = DEFAULT_GLOB_LIMIT;

export interface GlobToolOutput {
  readonly files: readonly string[];
  readonly totalMatches: number;
  readonly truncated: boolean;
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function expandBraces(pattern: string): string[] {
  const openIdx = pattern.indexOf('{');
  if (openIdx === -1) return [pattern];

  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }

  if (closeIdx === -1) return [pattern];

  const prefix = pattern.slice(0, openIdx);
  const body = pattern.slice(openIdx + 1, closeIdx);
  const suffix = pattern.slice(closeIdx + 1);

  const parts: string[] = [];
  let start = 0;
  depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));

  const expanded: string[] = [];
  for (const part of parts) {
    for (const sub of expandBraces(`${prefix}${part}${suffix}`)) {
      expanded.push(sub);
    }
  }
  return expanded;
}

function singleGlobToRegexSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const close = glob.indexOf(']', i + 1);
      if (close !== -1) {
        let content = glob.slice(i + 1, close);
        if (content.startsWith('!')) {
          content = `^${content.slice(1)}`;
        }
        out += `[${content}]`;
        i = close;
      } else {
        out += '\\[';
      }
    } else if ('.+^$(){}|\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function compileGlobPattern(pattern: string): RegExp {
  const normalized = normalizePosix(pattern);
  const branches = expandBraces(normalized).map(singleGlobToRegexSource);
  return new RegExp(`^(?:${branches.join('|')})$`);
}

export function shouldIgnorePath(
  relativePath: string,
  ignoreSegments: ReadonlySet<string>,
): boolean {
  const segments = normalizePosix(relativePath).split('/');
  return segments.some((seg) => ignoreSegments.has(seg));
}

export const globTool: AgentTool<GlobToolInput, GlobToolOutput> = {
  name: GLOB_TOOL_NAME,
  description: GLOB_TOOL_PROMPT,
  inputSchema: globToolSchema,
  isReadOnly: true,
  isConcurrencySafe: () => true,

  async execute(input, context): Promise<ToolExecutionResult<GlobToolOutput>> {
    const rootDir = input.path ?? '.';
    const normalizedRoot = normalizePosix(rootDir).replace(/\/+$/, '');
    const maxResults = input.max_results ?? DEFAULT_GLOB_LIMIT;
    const ignoreSet = new Set<string>([...DEFAULT_GLOB_IGNORES, ...(input.ignore ?? [])]);
    const matcher = compileGlobPattern(input.pattern);

    const entries = await context.env.listFiles(rootDir, true);
    const matched: string[] = [];

    for (const entry of entries) {
      if (entry.isDirectory) continue;
      const normalizedPath = normalizePosix(entry.path);
      if (shouldIgnorePath(normalizedPath, ignoreSet)) continue;

      let matchesPattern = matcher.test(normalizedPath);
      if (!matchesPattern && normalizedRoot !== '' && normalizedRoot !== '.') {
        const relToRoot = path.posix.relative(normalizedRoot, normalizedPath);
        if (!relToRoot.startsWith('..')) {
          matchesPattern = matcher.test(relToRoot);
        }
      }

      if (matchesPattern) {
        matched.push(normalizedPath);
      }
    }

    // Sort by modification time descending (newest first) when statFile is available.
    const withMtime = await Promise.all(
      matched.map(async (filePath) => {
        try {
          const stat = await safeStatFile(context.env, filePath);
          return { filePath, mtimeMs: stat?.exists ? stat.mtimeMs : -1 };
        } catch {
          return { filePath, mtimeMs: -1 };
        }
      }),
    );

    const hasAnyMtime = withMtime.some((item) => item.mtimeMs >= 0);
    withMtime.sort((a, b) => {
      if (hasAnyMtime && b.mtimeMs !== a.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
      }
      return a.filePath.localeCompare(b.filePath);
    });

    const sortedPaths = withMtime.map((item) => item.filePath);
    const truncated = sortedPaths.length > maxResults;
    const visible = truncated ? sortedPaths.slice(0, maxResults) : sortedPaths;

    if (visible.length === 0) {
      return {
        content: `No files matched pattern "${input.pattern}" under "${rootDir}".`,
        data: { files: [], totalMatches: 0, truncated: false },
      };
    }

    const footer = truncated
      ? `\n\n[Results truncated: showing ${visible.length} of ${sortedPaths.length} matching files. Consider using a more specific pattern or path.]`
      : '';

    return {
      content: `${visible.join('\n')}${footer}`,
      data: {
        files: visible,
        totalMatches: sortedPaths.length,
        truncated,
      },
    };
  },
};

export { GLOB_TOOL_NAME, GLOB_TOOL_PROMPT, globToolSchema };
export type { GlobToolInput };
