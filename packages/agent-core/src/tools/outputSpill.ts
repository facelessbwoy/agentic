/**
 * Oversized tool output interception and spilling to `ExecutionEnvironment`.
 *
 * When a tool result exceeds the configured character threshold, the full
 * output is written to `<spillDir>/<safeToolCallId>.txt` via
 * `env.writeFile(...)`, and a compact head/tail preview with metadata and the
 * saved file path is returned so the model can inspect slices using `read`.
 */

import type { ExecutionEnvironment } from '../types/tools.js';

export const DEFAULT_MAX_OUTPUT_CHARS = 30_000;
export const DEFAULT_PREVIEW_EDGE_CHARS = 1_500;
export const DEFAULT_SPILL_DIR = '.agent-tmp/tool-results';

export interface OutputSpillOptions {
  readonly maxOutputChars?: number;
  readonly previewEdgeChars?: number;
  readonly spillDir?: string;
}

export interface OutputSpillResult {
  readonly content: string;
  readonly spilled: boolean;
  readonly spilledPath?: string;
  readonly originalLength: number;
  readonly originalLineCount: number;
}

function sanitizeToolCallId(toolCallId: string): string {
  const cleaned = toolCallId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'tool_call';
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

export async function spillOversizedOutput(
  toolCallId: string,
  content: string,
  env: ExecutionEnvironment,
  options: OutputSpillOptions = {},
): Promise<OutputSpillResult> {
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const previewEdgeChars = options.previewEdgeChars ?? DEFAULT_PREVIEW_EDGE_CHARS;
  const spillDir = (options.spillDir ?? DEFAULT_SPILL_DIR).replace(/\/+$/, '');
  const originalLength = content.length;
  const originalLineCount = countLines(content);

  if (originalLength <= maxOutputChars) {
    return {
      content,
      spilled: false,
      originalLength,
      originalLineCount,
    };
  }

  const safeId = sanitizeToolCallId(toolCallId);
  const spilledPath = `${spillDir}/${safeId}.txt`;
  const edge = Math.max(1, Math.min(previewEdgeChars, Math.floor(maxOutputChars / 2)));
  const head = content.slice(0, edge);
  const tail = content.slice(originalLength - edge);
  const omittedChars = Math.max(0, originalLength - edge * 2);

  try {
    await env.writeFile(spilledPath, content);
    const preview = [
      `[OUTPUT_TRUNCATED] Output exceeded ${maxOutputChars.toLocaleString('en-US')} characters.`,
      `Total size: ${originalLength.toLocaleString('en-US')} chars, ${originalLineCount.toLocaleString('en-US')} lines.`,
      `Full output saved to: ${spilledPath}`,
      `Inspect specific slices with the "read" tool using offset/limit.`,
      '',
      `--- First ${edge.toLocaleString('en-US')} chars ---`,
      head,
      '',
      `--- ... (${omittedChars.toLocaleString('en-US')} chars omitted) ... ---`,
      '',
      `--- Last ${edge.toLocaleString('en-US')} chars ---`,
      tail,
    ].join('\n');

    return {
      content: preview,
      spilled: true,
      spilledPath,
      originalLength,
      originalLineCount,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const fallbackPreview = [
      `[OUTPUT_TRUNCATED] Output exceeded ${maxOutputChars.toLocaleString('en-US')} characters.`,
      `Total size: ${originalLength.toLocaleString('en-US')} chars, ${originalLineCount.toLocaleString('en-US')} lines.`,
      `Note: failed to save full output to ${spilledPath}: ${errMsg}`,
      '',
      `--- First ${edge.toLocaleString('en-US')} chars ---`,
      head,
      '',
      `--- ... (${omittedChars.toLocaleString('en-US')} chars omitted) ... ---`,
      '',
      `--- Last ${edge.toLocaleString('en-US')} chars ---`,
      tail,
    ].join('\n');

    return {
      content: fallbackPreview,
      spilled: false,
      originalLength,
      originalLineCount,
    };
  }
}
