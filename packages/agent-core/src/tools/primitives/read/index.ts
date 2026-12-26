import { detectMagicSignature } from '../../../api/service/fileMagic.js';
import {
  formatEmptyFileWarning,
  formatNotebookCellsPreview,
  formatOffsetBeyondEofWarning,
} from '../../../prompts/attachments.js';
import type { ImageMediaType } from '../../../types/messages.js';
import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import {
  formatImageProcessingSummary,
  MAX_INPUT_IMAGE_BYTES,
  processImageForModel,
} from '../../../utils/imageProcessor.js';
import { recordFileState, safeStatFile } from '../statePath.js';
import { isVisionModelEnabled, readPdfDocument } from './pdfReader.js';
import { READ_TOOL_NAME, READ_TOOL_PROMPT } from './prompt.js';
import { readToolSchema, type ReadToolInput } from './schema.js';
import { readZipArchiveDocument } from './zipReader.js';

export const DEFAULT_READ_LIMIT = 2_000;
export const MAX_LINE_LENGTH = 2_000;
const BINARY_SAMPLE_LENGTH = 8_192;

const IMAGE_EXT_TO_MIME: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface ReadToolOutput {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly text: string;
}

function getLowerExtension(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? filePath;
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot).toLowerCase();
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

    const ext = getLowerExtension(input.path);

    if (ext === '.pdf') {
      const pdfResult = await readPdfDocument(input.path, input.pages, context);
      recordFileState(context.readFileState, context.env, input.path, {
        mtimeMs: stat?.mtimeMs,
        isPartial: Boolean(input.pages),
      });
      return {
        content: pdfResult.content,
        isError: pdfResult.isError,
        images: pdfResult.images,
        documents: pdfResult.documents,
        metadata: pdfResult.metadata,
      };
    }

    const imageMime = IMAGE_EXT_TO_MIME[ext];
    if (imageMime) {
      const b64 = await context.env.readFile(input.path, 'base64');
      const rawBytes = Buffer.from(b64, 'base64');
      const byteSize = rawBytes.byteLength;
      if (byteSize > MAX_INPUT_IMAGE_BYTES) {
        return {
          content: `Cannot read image "${input.path}": file size (${(byteSize / (1024 * 1024)).toFixed(2)} MB) exceeds the ${(MAX_INPUT_IMAGE_BYTES / (1024 * 1024)).toFixed(0)} MB processing limit.`,
          isError: true,
        };
      }
      const detected = detectMagicSignature(rawBytes);
      if (detected.kind !== 'image' || detected.mimeType !== imageMime) {
        return {
          content: `Cannot read image "${input.path}": file contents do not match valid ${imageMime} magic bytes.`,
          isError: true,
        };
      }
      recordFileState(context.readFileState, context.env, input.path, {
        mtimeMs: stat?.mtimeMs,
        isPartial: false,
      });
      if (!isVisionModelEnabled(context)) {
        return {
          content: `Image "${input.path}" (${imageMime}, ${(byteSize / 1024).toFixed(1)} KB). Active model does not support vision.`,
          metadata: { path: input.path, kind: 'image', mimeType: imageMime, byteSize },
        };
      }
      const processed = await processImageForModel(rawBytes, { hintMimeType: imageMime });
      if (!processed.ok) {
        return {
          content: `Cannot read image "${input.path}": ${processed.message}`,
          isError: true,
        };
      }
      return {
        content: `Image loaded: "${input.path}" (${formatImageProcessingSummary(processed)}).`,
        images: [
          {
            type: 'image',
            mimeType: processed.mimeType,
            data: processed.base64,
            label: input.path,
            path: input.path,
          },
        ],
        metadata: {
          path: input.path,
          kind: 'image',
          mimeType: processed.mimeType,
          originalMimeType: processed.originalMimeType,
          byteSize: processed.processedBytes,
          originalBytes: processed.originalBytes,
          width: processed.width,
          height: processed.height,
          originalWidth: processed.originalWidth,
          originalHeight: processed.originalHeight,
          resized: processed.resized,
          compressed: processed.compressed,
        },
      };
    }

    if (ext === '.zip' || input.entry !== undefined) {
      const zipResult = await readZipArchiveDocument({
        filePath: input.path,
        entry: input.entry,
        offset: input.offset,
        limit: input.limit,
        pages: input.pages,
        context,
      });
      recordFileState(context.readFileState, context.env, input.path, {
        mtimeMs: stat?.mtimeMs,
        isPartial: Boolean(input.entry || input.offset || input.limit),
      });
      return {
        content: zipResult.content,
        isError: zipResult.isError,
        images: zipResult.images,
        documents: zipResult.documents,
        metadata: zipResult.metadata,
      };
    }

    const raw = await context.env.readFile(input.path, 'utf8');
    if (isLikelyBinaryContent(raw)) {
      try {
        const b64 = await context.env.readFile(input.path, 'base64');
        const detected = detectMagicSignature(Buffer.from(b64, 'base64'));
        if (detected.kind === 'zip') {
          const zipResult = await readZipArchiveDocument({
            filePath: input.path,
            entry: input.entry,
            offset: input.offset,
            limit: input.limit,
            pages: input.pages,
            context,
          });
          recordFileState(context.readFileState, context.env, input.path, {
            mtimeMs: stat?.mtimeMs,
            isPartial: Boolean(input.entry || input.offset || input.limit),
          });
          return {
            content: zipResult.content,
            isError: zipResult.isError,
            images: zipResult.images,
            documents: zipResult.documents,
            metadata: zipResult.metadata,
          };
        }
        if (detected.kind === 'disallowed') {
          return {
            content: `Cannot read binary or non-UTF-8 file "${input.path}" (detected ${detected.reason}: ${detected.label}).`,
            isError: true,
          };
        }
      } catch {
        // Fall through to generic binary rejection.
      }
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

    if (ext === '.ipynb') {
      const nb = formatNotebookCellsPreview(raw);
      return {
        content: `[${input.path} — ${nb.cellCount} cell${nb.cellCount === 1 ? '' : 's'}${nb.strippedOutputs ? `, ${nb.strippedOutputs} binary output(s) stripped` : ''}]\n\n${nb.text}`,
        data: {
          path: input.path,
          startLine: 1,
          endLine: nb.cellCount,
          totalLines: nb.cellCount,
          text: nb.text,
        },
        metadata: {
          path: input.path,
          kind: 'notebook',
          cellCount: nb.cellCount,
          strippedOutputs: nb.strippedOutputs,
        },
      };
    }

    const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = input.offset ?? 1;
    const startIndex = startLine - 1;

    if (totalLines === 0) {
      return {
        content: formatEmptyFileWarning(input.path),
        data: { path: input.path, startLine: 0, endLine: 0, totalLines: 0, text: '' },
      };
    }

    if (startIndex >= totalLines) {
      return {
        content: formatOffsetBeyondEofWarning({ path: input.path, startLine, totalLines }),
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

export * from './pdfReader.js';
export * from './zipReader.js';
export { READ_TOOL_NAME, READ_TOOL_PROMPT, readToolSchema };
export type { ReadToolInput };
