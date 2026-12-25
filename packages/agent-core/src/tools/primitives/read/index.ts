import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import { recordFileState, safeStatFile } from '../statePath.js';
import { READ_TOOL_NAME, READ_TOOL_PROMPT } from './prompt.js';
import { readToolSchema, type ReadToolInput } from './schema.js';

export const DEFAULT_READ_LIMIT = 2_000;
export const MAX_LINE_LENGTH = 2_000;
const BINARY_SAMPLE_LENGTH = 8_192;

export interface ReadToolOutput {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly text: string;
}

function isLikelyBinaryContent(content: string): boolean {
  if (content.length === 0) return false;
  const sampleLen = Math.min(content.length, BINARY_SAMPLE_LENGTH);
  let suspicious = 0;

  for (let i = 0; i < sampleLen; i++) {
    const code = content.charCodeAt(i);
    if (code === 0) {
      return true;
    }
    if (code === 0xfffd || (code < 32 && code !== 9 && code !== 10 && code !== 13)) {
      suspicious++;
    }
  }

  return suspicious / sampleLen > 0.1;
}

function truncateLine(line: string): string {
  if (line.length <= MAX_LINE_LENGTH) {
    return line;
  }
  const omitted = line.length - MAX_LINE_LENGTH;
  return `${line.slice(0, MAX_LINE_LENGTH)}... [truncated, ${omitted} more chars]`;
}

export const readTool: AgentTool<ReadToolInput, ReadToolOutput> = {
  name: READ_TOOL_NAME,
  description: READ_TOOL_PROMPT,
  inputSchema: readToolSchema,
  isReadOnly: true,
  isConcurrencySafe: () => true,

  async execute(input, context): Promise<ToolExecutionResult<ReadToolOutput>> {
    const stat = await safeStatFile(context.env, input.path);
    if (stat?.isDirectory) {
      return {
        content: `Cannot read "${input.path}": path is a directory.`,
        isError: true,
      };
    }

    const raw = await context.env.readFile(input.path, 'utf8');
    if (isLikelyBinaryContent(raw)) {
      return {
        content: `Cannot read binary or non-UTF-8 file "${input.path}".`,
        isError: true,
      };
    }

    const isPartial = input.offset !== undefined || input.limit !== undefined;
    recordFileState(context.readFileState, context.env, input.path, {
      mtimeMs: stat?.mtimeMs,
      isPartial,
    });

    const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = input.offset ?? 1;
    const startIndex = startLine - 1;

    if (totalLines === 0) {
      return {
        content: `(File is empty: ${input.path})`,
        data: { path: input.path, startLine: 0, endLine: 0, totalLines: 0, text: '' },
      };
    }

    if (startIndex >= totalLines) {
      return {
        content: `Requested offset ${startLine} exceeds file length (${totalLines} lines) in "${input.path}".`,
        isError: true,
      };
    }

    const limit = input.limit ?? DEFAULT_READ_LIMIT;
    const endIndex = Math.min(totalLines, startIndex + limit);

    const slice = lines.slice(startIndex, endIndex);
    const width = String(endIndex).length;
    const formatted = slice
      .map((line, idx) => `${String(startLine + idx).padStart(width, ' ')}\t${truncateLine(line)}`)
      .join('\n');

    const header =
      startIndex > 0 || endIndex < totalLines
        ? `[${input.path} — lines ${startLine}-${endIndex} of ${totalLines}]\n`
        : '';

    const footer =
      endIndex < totalLines && input.limit === undefined
        ? `\n\n[Showing first ${DEFAULT_READ_LIMIT} lines of ${totalLines}. Use offset/limit to read more.]`
        : '';

    return {
      content: `${header}${formatted}${footer}`,
      data: {
        path: input.path,
        startLine,
        endLine: endIndex,
        totalLines,
        text: slice.join('\n'),
      },
    };
  },
};

export { READ_TOOL_NAME, READ_TOOL_PROMPT, readToolSchema };
export type { ReadToolInput };
