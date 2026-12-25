import * as path from 'node:path';
import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import {
  DEFAULT_GLOB_IGNORES,
  compileGlobPattern,
  shouldIgnorePath,
} from '../glob/index.js';
import { safeStatFile } from '../statePath.js';
import { GREP_TOOL_NAME, GREP_TOOL_PROMPT } from './prompt.js';
import {
  grepToolSchema,
  type GrepOutputMode,
  type GrepToolInput,
} from './schema.js';

export const DEFAULT_GREP_HEAD_LIMIT = 100;
/** Backwards-compatible alias for `DEFAULT_GREP_HEAD_LIMIT`. */
export const DEFAULT_GREP_MAX_MATCHES = DEFAULT_GREP_HEAD_LIMIT;

const FILE_TYPE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  ts: ['.ts', '.tsx', '.mts', '.cts'],
  tsx: ['.tsx'],
  js: ['.js', '.jsx', '.mjs', '.cjs'],
  jsx: ['.jsx'],
  py: ['.py', '.pyi'],
  json: ['.json', '.jsonc'],
  md: ['.md', '.mdx'],
  css: ['.css', '.scss', '.less'],
  html: ['.html', '.htm'],
  sh: ['.sh', '.bash', '.zsh'],
  yaml: ['.yaml', '.yml'],
  yml: ['.yaml', '.yml'],
  rs: ['.rs'],
  go: ['.go'],
  java: ['.java'],
  c: ['.c', '.h'],
  cpp: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.h'],
  txt: ['.txt'],
  toml: ['.toml'],
  sql: ['.sql'],
  xml: ['.xml'],
  svg: ['.svg'],
};

export interface GrepMatch {
  readonly file: string;
  readonly line: number;
  readonly content: string;
}

export interface GrepToolOutput {
  readonly mode: GrepOutputMode;
  readonly matches: readonly GrepMatch[];
  readonly files: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly truncated: boolean;
  readonly filesSearched: number;
}

function matchesFileType(filePath: string, fileType: string): boolean {
  const normalizedType = fileType.trim().toLowerCase().replace(/^\./, '');
  const ext = path.posix.extname(filePath).toLowerCase();
  const known = FILE_TYPE_EXTENSIONS[normalizedType];
  if (known) {
    return known.includes(ext);
  }
  return ext === `.${normalizedType}`;
}

function applyPagination<T>(
  items: readonly T[],
  offset: number,
  headLimit: number,
): { readonly page: readonly T[]; readonly truncated: boolean; readonly total: number } {
  const start = Math.max(0, offset);
  const sliced = items.slice(start);
  if (headLimit === 0) {
    return { page: sliced, truncated: false, total: items.length };
  }
  const truncated = sliced.length > headLimit;
  const page = truncated ? sliced.slice(0, headLimit) : sliced;
  return { page, truncated, total: items.length };
}

function buildContentLinesForFile(
  filePath: string,
  lines: readonly string[],
  matchIndices: readonly number[],
  beforeContext: number,
  afterContext: number,
  showLineNumbers: boolean,
): string[] {
  const matchSet = new Set<number>(matchIndices);
  const includedIndices = new Set<number>();

  for (const idx of matchIndices) {
    const start = Math.max(0, idx - beforeContext);
    const end = Math.min(lines.length - 1, idx + afterContext);
    for (let i = start; i <= end; i++) {
      includedIndices.add(i);
    }
  }

  const sorted = Array.from(includedIndices).sort((a, b) => a - b);
  const out: string[] = [];
  let prevIdx = -2;

  for (const idx of sorted) {
    if (prevIdx >= 0 && idx > prevIdx + 1 && (beforeContext > 0 || afterContext > 0)) {
      out.push('--');
    }
    const text = lines[idx] ?? '';
    const isMatch = matchSet.has(idx);
    const sep = isMatch ? ':' : '-';
    if (showLineNumbers) {
      out.push(`${filePath}${sep}${idx + 1}${sep}${text}`);
    } else {
      out.push(`${filePath}${sep}${text}`);
    }
    prevIdx = idx;
  }

  return out;
}

export const grepTool: AgentTool<GrepToolInput, GrepToolOutput> = {
  name: GREP_TOOL_NAME,
  description: GREP_TOOL_PROMPT,
  inputSchema: grepToolSchema,
  isReadOnly: true,
  isConcurrencySafe: () => true,

  async execute(input, context): Promise<ToolExecutionResult<GrepToolOutput>> {
    const caseInsensitive =
      input['-i'] ??
      input.case_insensitive ??
      (input.caseSensitive !== undefined ? !input.caseSensitive : false);

    let regex: RegExp;
    try {
      regex = new RegExp(input.pattern, caseInsensitive ? 'i' : '');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: `Invalid regular expression "${input.pattern}": ${msg}`,
        isError: true,
      };
    }

    const mode: GrepOutputMode = input.output_mode ?? 'files_with_matches';
    const rootDir = input.path ?? '.';
    const headLimit =
      input.head_limit ?? input.max_matches ?? input.maxMatches ?? DEFAULT_GREP_HEAD_LIMIT;
    const offset = input.offset ?? 0;

    const symmetricContext = input['-C'] ?? input.context ?? 0;
    const beforeContext = input['-B'] ?? input.before_context ?? symmetricContext;
    const afterContext = input['-A'] ?? input.after_context ?? symmetricContext;
    const showLineNumbers = input['-n'] ?? input.line_numbers ?? true;

    const ignoreSet = new Set<string>(DEFAULT_GLOB_IGNORES);
    const globMatcher = input.glob ? compileGlobPattern(input.glob) : undefined;

    const entries = await context.env.listFiles(rootDir, true);
    const matches: GrepMatch[] = [];
    const countsByFile: Record<string, number> = {};
    const contentRows: string[] = [];
    const matchedFileSet = new Set<string>();
    let filesSearched = 0;

    for (const entry of entries) {
      if (entry.isDirectory) continue;
      if (shouldIgnorePath(entry.path, ignoreSet)) continue;
      if (globMatcher && !globMatcher.test(entry.path)) continue;
      if (input.type && !matchesFileType(entry.path, input.type)) continue;

      filesSearched++;
      let fileContent: string;
      try {
        fileContent = await context.env.readFile(entry.path, 'utf8');
      } catch {
        continue;
      }

      const lines = fileContent.split(/\r?\n/);
      const fileMatchIndices: number[] = [];

      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i] ?? '';
        if (regex.test(lineText)) {
          fileMatchIndices.push(i);
          matches.push({
            file: entry.path,
            line: i + 1,
            content: lineText,
          });
        }
      }

      if (fileMatchIndices.length > 0) {
        matchedFileSet.add(entry.path);
        countsByFile[entry.path] = fileMatchIndices.length;
        if (mode === 'content') {
          contentRows.push(
            ...buildContentLinesForFile(
              entry.path,
              lines,
              fileMatchIndices,
              beforeContext,
              afterContext,
              showLineNumbers,
            ),
          );
        }
      }
    }

    const matchedFiles = Array.from(matchedFileSet);
    if (matchedFiles.length === 0) {
      return {
        content: `No matches found for pattern /${input.pattern}/ across ${filesSearched} file${filesSearched === 1 ? '' : 's'}.`,
        data: {
          mode,
          matches: [],
          files: [],
          counts: {},
          truncated: false,
          filesSearched,
        },
      };
    }

    // Sort matched files by mtime descending (newest first) for files_with_matches & count.
    const filesWithMtime = await Promise.all(
      matchedFiles.map(async (filePath) => {
        try {
          const stat = await safeStatFile(context.env, filePath);
          return { filePath, mtimeMs: stat?.exists ? stat.mtimeMs : -1 };
        } catch {
          return { filePath, mtimeMs: -1 };
        }
      }),
    );
    const hasAnyMtime = filesWithMtime.some((item) => item.mtimeMs >= 0);
    filesWithMtime.sort((a, b) => {
      if (hasAnyMtime && b.mtimeMs !== a.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
      }
      return a.filePath.localeCompare(b.filePath);
    });
    const sortedFiles = filesWithMtime.map((item) => item.filePath);

    if (mode === 'files_with_matches') {
      const { page, truncated, total } = applyPagination(sortedFiles, offset, headLimit);
      const footer = truncated
        ? `\n\n[Truncated: showing ${page.length} of ${total} matching files (offset ${offset})]`
        : '';
      return {
        content: `${page.join('\n')}${footer}`,
        data: {
          mode,
          matches,
          files: page,
          counts: countsByFile,
          truncated,
          filesSearched,
        },
      };
    }

    if (mode === 'count') {
      const rows = sortedFiles.map((file) => `${file}:${countsByFile[file] ?? 0}`);
      const { page, truncated, total } = applyPagination(rows, offset, headLimit);
      const totalMatches = Object.values(countsByFile).reduce((sum, n) => sum + n, 0);
      const footer = truncated
        ? `\n\n[Truncated: showing ${page.length} of ${total} files (${totalMatches} total matches)]`
        : '';
      return {
        content: `${page.join('\n')}${footer}`,
        data: {
          mode,
          matches,
          files: sortedFiles,
          counts: countsByFile,
          truncated,
          filesSearched,
        },
      };
    }

    // content mode
    const { page, truncated, total } = applyPagination(contentRows, offset, headLimit);
    const footer = truncated
      ? `\n\n[Truncated: showing ${page.length} of ${total} output lines across ${filesSearched} files searched]`
      : '';
    return {
      content: `${page.join('\n')}${footer}`,
      data: {
        mode,
        matches,
        files: sortedFiles,
        counts: countsByFile,
        truncated,
        filesSearched,
      },
    };
  },
};

export { GREP_TOOL_NAME, GREP_TOOL_PROMPT, grepToolSchema };
export type { GrepOutputMode, GrepToolInput };
