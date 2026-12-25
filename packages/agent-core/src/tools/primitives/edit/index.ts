import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import {
  IDENTICAL_EDIT_ERROR,
  checkReadFileGuard,
  recordFileState,
  safeStatFile,
} from '../statePath.js';
import { EDIT_TOOL_NAME, EDIT_TOOL_PROMPT } from './prompt.js';
import { editToolSchema, type EditToolInput } from './schema.js';

export interface EditToolOutput {
  readonly path: string;
  readonly replacements: number;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) break;
    count++;
    offset = idx + needle.length;
  }
  return count;
}

function detectDominantLineEnding(content: string): '\r\n' | '\n' {
  let crlf = 0;
  let lfOnly = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      if (i > 0 && content[i - 1] === '\r') {
        crlf++;
      } else {
        lfOnly++;
      }
    }
  }
  return crlf > 0 && crlf >= lfOnly ? '\r\n' : '\n';
}

function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

function applyLineEnding(content: string, lineEnding: '\r\n' | '\n'): string {
  if (lineEnding === '\n') return content;
  return content.replace(/\r?\n/g, '\r\n');
}

export const editTool: AgentTool<EditToolInput, EditToolOutput> = {
  name: EDIT_TOOL_NAME,
  description: EDIT_TOOL_PROMPT,
  inputSchema: editToolSchema,
  isReadOnly: false,
  isConcurrencySafe: () => false,

  async execute(input, context): Promise<ToolExecutionResult<EditToolOutput>> {
    if (input.old_string === input.new_string) {
      return {
        content: IDENTICAL_EDIT_ERROR,
        isError: true,
      };
    }

    const stat = await safeStatFile(context.env, input.path);
    if (stat?.isDirectory) {
      return {
        content: `Cannot edit "${input.path}": path is a directory.`,
        isError: true,
      };
    }

    // Creating a brand-new file with old_string === "" does not require prior read.
    if (stat && !stat.exists) {
      if (input.old_string === '') {
        await context.env.writeFile(input.path, input.new_string);
        const afterStat = await safeStatFile(context.env, input.path);
        recordFileState(context.readFileState, context.env, input.path, {
          mtimeMs: afterStat?.mtimeMs,
          isPartial: false,
        });
        return {
          content: `Created "${input.path}".`,
          data: { path: input.path, replacements: 1 },
        };
      }
      return {
        content: `File does not exist: "${input.path}".`,
        isError: true,
      };
    }

    // Existing file (or statFile unsupported): enforce read-before-edit and mtime freshness.
    const guardError = checkReadFileGuard(
      context.readFileState,
      context.env,
      input.path,
      stat,
    );
    if (guardError) {
      return {
        content: guardError,
        isError: true,
      };
    }

    const rawOriginal = await context.env.readFile(input.path, 'utf8');
    const lineEnding = detectDominantLineEnding(rawOriginal);
    const normalizedOriginal = normalizeLineEndings(rawOriginal);
    const normalizedOld = normalizeLineEndings(input.old_string);
    const normalizedNew = normalizeLineEndings(input.new_string);

    if (normalizedOld === '') {
      if (normalizedOriginal !== '') {
        return {
          content: `Cannot use empty "old_string" on non-empty file "${input.path}". Provide exact text to replace.`,
          isError: true,
        };
      }
      const updated = applyLineEnding(normalizedNew, lineEnding);
      await context.env.writeFile(input.path, updated);
      const afterStat = await safeStatFile(context.env, input.path);
      recordFileState(context.readFileState, context.env, input.path, {
        mtimeMs: afterStat?.mtimeMs,
        isPartial: false,
      });
      return {
        content: `Replaced 1 occurrence in "${input.path}".`,
        data: { path: input.path, replacements: 1 },
      };
    }

    const occurrences = countOccurrences(normalizedOriginal, normalizedOld);

    if (occurrences === 0) {
      return {
        content: `Exact match not found in "${input.path}". Ensure whitespace and line breaks match verbatim.`,
        isError: true,
      };
    }

    const replaceAll = input.replace_all === true;
    if (!replaceAll && occurrences > 1) {
      return {
        content: `Ambiguous edit in "${input.path}": "old_string" matched ${occurrences} locations. Provide more surrounding context to make it unique or set "replace_all": true.`,
        isError: true,
      };
    }

    const updatedNormalized = replaceAll
      ? normalizedOriginal.split(normalizedOld).join(normalizedNew)
      : normalizedOriginal.replace(normalizedOld, () => normalizedNew);
    const updated = applyLineEnding(updatedNormalized, lineEnding);

    await context.env.writeFile(input.path, updated);
    const afterStat = await safeStatFile(context.env, input.path);
    recordFileState(context.readFileState, context.env, input.path, {
      mtimeMs: afterStat?.mtimeMs,
      isPartial: false,
    });

    const replacements = replaceAll ? occurrences : 1;
    return {
      content: `Replaced ${replacements} occurrence${replacements === 1 ? '' : 's'} in "${input.path}".`,
      data: {
        path: input.path,
        replacements,
      },
    };
  },
};

export { EDIT_TOOL_NAME, EDIT_TOOL_PROMPT, editToolSchema };
export type { EditToolInput };
