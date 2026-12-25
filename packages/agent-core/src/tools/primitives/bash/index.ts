import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import { BASH_TOOL_NAME, BASH_TOOL_PROMPT } from './prompt.js';
import { bashToolSchema, type BashToolInput } from './schema.js';

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
export const MAX_BASH_TIMEOUT_MS = 600_000;
export const MAX_BASH_OUTPUT_CHARS = 30_000;

export interface BashToolOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

function truncateMiddle(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }

  const markerReserve = 120;
  const keepTotal = Math.max(0, maxChars - markerReserve);
  const headChars = Math.ceil(keepTotal / 2);
  const tailChars = Math.floor(keepTotal / 2);

  const head = text.slice(0, headChars);
  const tail = text.slice(text.length - tailChars);
  const omitted = text.slice(headChars, text.length - tailChars);
  const omittedLines = omitted.length === 0 ? 0 : omitted.split(/\r?\n/).length;

  const marker = `\n\n... [${omitted.length} chars / ${omittedLines} lines omitted from middle of output] ...\n\n`;
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
  };
}

export const bashTool: AgentTool<BashToolInput, BashToolOutput> = {
  name: BASH_TOOL_NAME,
  description: BASH_TOOL_PROMPT,
  inputSchema: bashToolSchema,
  isReadOnly: false,
  isConcurrencySafe: () => false,

  async execute(input, context): Promise<ToolExecutionResult<BashToolOutput>> {
    const requestedTimeout = input.timeout_ms ?? DEFAULT_BASH_TIMEOUT_MS;
    const timeoutMs = Math.min(Math.max(1, requestedTimeout), MAX_BASH_TIMEOUT_MS);

    const res = await context.env.execCommand(input.command, {
      cwd: input.cwd,
      timeoutMs,
      signal: context.signal,
    });

    const timedOut = res.timedOut === true;
    const isError = res.exitCode !== 0 || timedOut;
    const parts: string[] = [];

    if (timedOut) {
      parts.push(`Command timed out after ${timeoutMs} ms (exit code ${res.exitCode}).`);
    } else if (res.exitCode !== 0) {
      parts.push(`Exit code: ${res.exitCode}`);
    }

    if (res.stdout.length > 0) {
      parts.push(res.stdout);
    }
    if (res.stderr.length > 0) {
      parts.push(`stderr:\n${res.stderr}`);
    }

    let formatted: string;
    if (parts.length === 0) {
      formatted = '(No output)';
    } else {
      formatted = parts.join('\n\n');
    }

    const truncation = truncateMiddle(formatted, MAX_BASH_OUTPUT_CHARS);

    return {
      content: truncation.text,
      isError,
      data: {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        timedOut,
        truncated: truncation.truncated,
      },
      metadata: {
        exitCode: res.exitCode,
        timedOut,
        ...(truncation.truncated ? { truncated: true } : {}),
      },
    };
  },
};

export { BASH_TOOL_NAME, BASH_TOOL_PROMPT, bashToolSchema };
export type { BashToolInput };
