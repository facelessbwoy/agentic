/**
 * Blueprint-aligned attachment framing, `<system-reminder>` wrappers,
 * structured Jupyter notebook rendering, base64 API size validation, and
 * canonical attachment-to-`ContentBlock[]` normalization.
 *
 * Modeled directly on Claude Code's `normalizeAttachmentForAPI()` (`src/utils/messages.ts`),
 * `generateFileAttachment()` / `tryGetPDFReference()` (`src/utils/attachments.ts`),
 * `mapNotebookCellsToToolResult()` (`src/utils/notebook.ts`), and
 * `validateImagesForAPI()` (`src/utils/imageValidation.ts`).
 */

import type {
  ContentBlock,
  DocumentContentBlock,
  ImageContentBlock,
  ImageMediaType,
} from '../types/messages.js';

export const SYSTEM_REMINDER_OPEN = '<system-reminder>';
export const SYSTEM_REMINDER_CLOSE = '</system-reminder>';

/** API safety-net limit checked against base64 string length (not decoded bytes). */
export const API_IMAGE_MAX_BASE64_SIZE = 5 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES_PER_REQUEST = 10;
export const DEFAULT_MAX_DIR_ENTRIES = 1_000;

export const FILE_UNCHANGED_STUB =
  'File unchanged since last read. The content from the earlier read tool_result in this conversation is still current — refer to that instead of re-reading.';

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sanitizeUntrustedDisplayName(
  raw: string | null | undefined,
  fallback = 'attachment',
): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\0\r\n\t]+/g, ' ')
    .replace(/<\s*\/?\s*(?:file|system-reminder)\b[^>]*>/gi, '')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

export function escapeDelimiterTags(content: string): string {
  return content
    .replace(/<\s*\/\s*file\s*>/gi, '&lt;/file&gt;')
    .replace(/<\s*file\b/gi, '&lt;file')
    .replace(/<\s*\/\s*system-reminder\s*>/gi, '&lt;/system-reminder&gt;')
    .replace(/<\s*system-reminder\b/gi, '&lt;system-reminder');
}

/**
 * Mirrors OpenClaw's `renderFileContextBlock`: sanitizes untrusted filenames and
 * escapes `<file>` / `</file>` / `<system-reminder>` boundaries so external
 * attachments cannot spoof system delimiters.
 */
export function renderSafeFileContextBlock(params: {
  readonly filename?: string | null;
  readonly fallbackName?: string;
  readonly mimeType?: string | null;
  readonly content: string;
  readonly surroundContentWithNewlines?: boolean;
}): string {
  const safeName = sanitizeUntrustedDisplayName(
    params.filename,
    params.fallbackName?.trim() || 'attachment',
  );
  const safeContent = escapeDelimiterTags(params.content);
  const mime = typeof params.mimeType === 'string' ? params.mimeType.trim() : '';
  const attrs = [
    `name="${escapeXmlAttr(safeName)}"`,
    mime ? `mime="${escapeXmlAttr(mime)}"` : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  if (params.surroundContentWithNewlines === false) {
    return `<file ${attrs}>${safeContent}</file>`;
  }
  return `<file ${attrs}>\n${safeContent}\n</file>`;
}

export function isSystemReminderWrapped(text: string): boolean {
  return text.startsWith(SYSTEM_REMINDER_OPEN);
}

/** Idempotently wraps system-injected attachment context in `<system-reminder>`. */
export function wrapInSystemReminder(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  if (isSystemReminderWrapped(trimmed)) {
    return trimmed;
  }
  return `${SYSTEM_REMINDER_OPEN}\n${trimmed}\n${SYSTEM_REMINDER_CLOSE}`;
}

export function validateImageBase64Size(
  base64Data: string,
  maxBase64Bytes = API_IMAGE_MAX_BASE64_SIZE,
): { valid: true } | { valid: false; message: string } {
  if (base64Data.length <= maxBase64Bytes) {
    return { valid: true };
  }
  return {
    valid: false,
    message:
      `Image base64 size (${formatFileSize(base64Data.length)}) exceeds API limit (${formatFileSize(maxBase64Bytes)}). ` +
      `Please resize the image before sending.`,
  };
}

export function formatReadPdfSummary(params: {
  readonly path: string;
  readonly sizeBytes: number;
  readonly pageCount?: number;
}): string {
  const pagePart =
    params.pageCount !== undefined
      ? `${params.pageCount} page${params.pageCount === 1 ? '' : 's'}, `
      : '';
  return `PDF file read: ${params.path} (${pagePart}${formatFileSize(params.sizeBytes)})`;
}

export function formatReadPdfPagesSummary(params: {
  readonly path: string;
  readonly renderedCount: number;
  readonly startPage: number;
  readonly endPage: number;
  readonly totalPages: number;
  readonly sizeBytes: number;
  readonly isScanned?: boolean;
}): string {
  const label = params.isScanned ? 'scanned PDF' : 'PDF';
  return `PDF pages extracted: ${params.renderedCount} page(s) from ${label} ${params.path} (pages ${params.startPage}-${params.endPage} of ${params.totalPages}, ${formatFileSize(params.sizeBytes)})`;
}

export function formatPdfReferenceNotice(params: {
  readonly path: string;
  readonly pageCount: number;
  readonly sizeBytes: number;
  readonly maxPagesPerRead?: number;
  readonly initialEndPage?: number;
}): string {
  const maxPages = params.maxPagesPerRead ?? DEFAULT_MAX_PDF_PAGES_PER_REQUEST;
  const nextStart = (params.initialEndPage ?? 0) + 1;
  const nextEnd = Math.min(params.pageCount, nextStart + Math.min(4, maxPages - 1));
  const followUp =
    params.initialEndPage && params.initialEndPage < params.pageCount
      ? ` Pages 1-${params.initialEndPage} are provided below; read subsequent ranges such as pages: "${nextStart}-${nextEnd}" as needed.`
      : ' Start by reading the first few pages to understand the structure, then read more as needed.';
  return (
    `PDF file: ${params.path} (${params.pageCount} pages, ${formatFileSize(params.sizeBytes)}). ` +
    `This PDF is too large to read all at once. You MUST use the read tool with the pages parameter ` +
    `to read specific page ranges (e.g., pages: "1-5"). Do NOT call read without the pages parameter ` +
    `or it will fail.${followUp} ` +
    `Maximum ${maxPages} pages per request.`
  );
}

export function formatLargeScannedPdfReferenceNotice(params: {
  readonly path: string;
  readonly pageCount: number;
  readonly sizeBytes: number;
  readonly maxPagesPerRead?: number;
}): string {
  const maxPages = params.maxPagesPerRead ?? DEFAULT_MAX_PDF_PAGES_PER_REQUEST;
  const nextEnd = Math.min(params.pageCount, 1 + Math.min(5, maxPages));
  return (
    `Scanned PDF file: ${params.path} (${params.pageCount} pages, ${formatFileSize(params.sizeBytes)}). ` +
    `To speed up responses and reduce payload size, ONLY page 1 has been processed with local OCR below ` +
    `(no multi-page images attached, so text-only models work seamlessly too). ` +
    `You MUST use the read tool with the pages parameter (e.g., pages: "2-${nextEnd}") to run local OCR on the remaining pages as needed. ` +
    `Do NOT call read without the pages parameter. ` +
    `Maximum ${maxPages} pages per request.`
  );
}

export function formatTruncatedFileNotice(params: {
  readonly path: string;
  readonly shownLines?: number;
  readonly maxChars?: number;
}): string {
  const scope =
    params.shownLines !== undefined
      ? `the first ${params.shownLines} lines`
      : params.maxChars !== undefined
        ? `the first ${params.maxChars.toLocaleString()} characters`
        : 'a preview';
  return (
    `Note: The file ${params.path} was too large and has been truncated to ${scope}. ` +
    `Don't tell the user about this truncation. Use read to read more of the file if you need.`
  );
}

export function formatCompactFileReferenceNotice(path: string): string {
  return (
    `Note: ${path} was read before the last conversation was summarized, ` +
    `but the contents are too large to include. Use read tool if you need to access it.`
  );
}

export function formatEditedTextFileNotice(path: string, snippet: string): string {
  return (
    `Note: ${path} was modified, either by the user or by a linter. This change was intentional, ` +
    `so make sure to take it into account as you proceed (ie. don't revert it unless the user asks you to). ` +
    `Don't tell the user this, since they are already aware. Here are the relevant changes (shown with line numbers):\n${snippet}`
  );
}

export function formatEmptyFileWarning(path?: string): string {
  const prefix = path ? `(File is empty: ${path})\n` : '';
  return `${prefix}${wrapInSystemReminder('Warning: the file exists but the contents are empty.')}`;
}

export function formatOffsetBeyondEofWarning(params: {
  readonly path: string;
  readonly startLine: number;
  readonly totalLines: number;
}): string {
  return wrapInSystemReminder(
    `Warning: the file exists but is shorter than the provided offset (${params.startLine}). The file has ${params.totalLines} lines (${params.path}).`,
  );
}

export function formatImageUnsupportedModelReminder(label: string): string {
  return wrapInSystemReminder(
    `Image attachment "${label}" could not be included because the active model does not support vision input. ` +
      `Let the user know clearly and suggest switching to a vision-capable model (or describing/pasting any text from the image).`,
  );
}

export function formatImageUnavailableReminder(params: {
  readonly label: string;
  readonly path?: string;
  readonly errorMessage: string;
  readonly ocrText?: string;
}): string {
  const pathLine = params.path ? ` (saved at ${params.path})` : '';
  const ocrSection =
    params.ocrText && params.ocrText.trim().length > 0
      ? `\nAutomatic offline OCR extracted the following text from the image (layout, colors, charts, and non-text visuals are not captured):\n---\n${params.ocrText.trim().slice(0, 8_000)}\n---\nUse this extracted text to answer the user's request right away, while briefly noting that direct visual inspection was unavailable due to the provider error.`
      : '';
  return wrapInSystemReminder(
    `Image attachment "${params.label}"${pathLine} could not be processed by the model provider on this turn.\n` +
      `Provider error: ${params.errorMessage}${ocrSection}\n` +
      `Steering instructions: Do NOT retry sending the image blindly and do NOT launch a background task for this. ` +
      `Explain briefly to the user why the image could not be processed (mentioning the provider error clearly), ` +
      `suggest practical next steps (switching to a vision-capable provider such as Gemini, retrying shortly if rate-limited, or sharing text), ` +
      `and continue helping with the rest of their message.`,
  );
}

export function formatMediaUnavailableReminder(params: {
  readonly kind: 'document' | 'audio' | 'video';
  readonly label: string;
  readonly path?: string;
  readonly errorMessage: string;
}): string {
  const safeLabel = sanitizeUntrustedDisplayName(params.label, params.kind);
  const pathLine = params.path
    ? ` (saved at ${sanitizeUntrustedDisplayName(params.path, params.path)})`
    : '';
  const safeErr = escapeDelimiterTags(params.errorMessage);
  return wrapInSystemReminder(
    `${params.kind === 'document' ? 'Document' : params.kind === 'audio' ? 'Audio' : 'Video'} attachment "${safeLabel}"${pathLine} could not be processed by the model provider on this turn.\n` +
      `Provider error: ${safeErr}\n` +
      `Steering instructions: Do NOT retry attaching this file blindly and do NOT launch a background task. ` +
      `Tell the user clearly what went wrong on the provider side and suggest practical next steps ` +
      `(retrying shortly if rate-limited, switching to a provider that supports this media type such as Gemini, or sending text/smaller pages).`,
  );
}

export function formatViewOnceMediaReminder(params: {
  readonly kind: 'video' | 'audio';
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly ptt?: boolean;
}): string {
  const mediaLabel =
    params.kind === 'video' ? 'video' : params.ptt ? 'voice note' : 'audio message';
  const safeName = sanitizeUntrustedDisplayName(params.filename, `view-once-${params.kind}`);
  return wrapInSystemReminder(
    `View-once ${mediaLabel} received (${safeName}, ${escapeDelimiterTags(params.mimeType)}, ${formatFileSize(params.sizeBytes)}). ` +
      `Privacy notice: this media was kept strictly in memory and NOT saved to disk — never save it or echo it back. ` +
      `Direct ${params.kind} decoding is not currently supported in this turn, so let the user know honestly that you received the view-once ${mediaLabel} but cannot play or inspect its ${params.kind} contents directly right now.`,
  );
}

export function formatMediaUnsupportedModelReminder(params: {
  readonly mediaKind: 'audio' | 'video';
  readonly label?: string;
  readonly path?: string;
  readonly mimeType?: string;
  readonly ptt?: boolean;
  readonly ephemeral?: boolean;
}): string {
  const mediaLabel =
    params.mediaKind === 'video' ? 'video' : params.ptt ? 'voice note' : 'audio message';
  const safeLabel = sanitizeUntrustedDisplayName(params.label, mediaLabel);
  const location = params.ephemeral
    ? 'kept in memory only — NOT saved to disk'
    : params.path
      ? `saved at ${sanitizeUntrustedDisplayName(params.path, params.path)}`
      : 'no local path available';
  const mimePart = params.mimeType ? `, ${escapeDelimiterTags(params.mimeType)}` : '';
  return wrapInSystemReminder(
    `[${params.ephemeral ? 'View-once ' : ''}${mediaLabel} "${safeLabel}"${mimePart} (${location}). Active model does not support direct ${params.mediaKind} input in this request.]`,
  );
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : String(item))).join('');
  return '';
}

/**
 * Formats a Jupyter notebook (`.ipynb`) into structured cell text mirroring
 * Claude Code's `readNotebook` / `mapNotebookCellsToToolResult`, stripping
 * bulky base64/binary outputs cleanly.
 */
export function formatNotebookCellsPreview(rawJson: string): {
  readonly text: string;
  readonly cellCount: number;
  readonly strippedOutputs: number;
} {
  let strippedOutputs = 0;
  try {
    const parsed = JSON.parse(rawJson) as {
      metadata?: { language_info?: { name?: string } };
      cells?: Array<{
        id?: string;
        cell_type?: string;
        execution_count?: number | null;
        source?: string[] | string;
        outputs?: Array<{
          output_type?: string;
          name?: string;
          text?: string[] | string;
          ename?: string;
          evalue?: string;
          traceback?: string[];
          data?: Record<string, unknown>;
        }>;
      }>;
    };
    if (!Array.isArray(parsed.cells)) {
      return { text: rawJson, cellCount: 0, strippedOutputs: 0 };
    }

    const language = parsed.metadata?.language_info?.name ?? 'python';
    const blocks: string[] = [];

    for (let i = 0; i < parsed.cells.length; i++) {
      const cell = parsed.cells[i]!;
      const cellType = cell.cell_type ?? 'code';
      const cellId = cell.id ?? `cell-${i + 1}`;
      const execLabel =
        cellType === 'code' && typeof cell.execution_count === 'number'
          ? ` [${cell.execution_count}]`
          : '';
      const langLabel = cellType === 'code' ? ` (${language})` : '';
      const source = toText(cell.source).replace(/\r\n/g, '\n').trimEnd();

      const lines: string[] = [`<cell id="${cellId}" type="${cellType}">`];
      lines.push(`Cell ${i + 1}${execLabel}${langLabel}:`);
      lines.push(source || '(empty cell)');

      if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
        const outLines: string[] = [];
        for (const out of cell.outputs) {
          if (!out || typeof out !== 'object') continue;
          if (out.output_type === 'stream') {
            const text = toText(out.text).trimEnd();
            if (text) outLines.push(`[${out.name ?? 'stdout'}] ${text}`);
          } else if (out.output_type === 'error') {
            const header = [out.ename, out.evalue].filter(Boolean).join(': ');
            const tb = Array.isArray(out.traceback) ? `\n${out.traceback.join('\n')}` : '';
            outLines.push(`[error] ${header}${tb}`);
          } else if (out.data && typeof out.data === 'object') {
            for (const [mime, value] of Object.entries(out.data)) {
              const isBinaryMedia =
                mime.startsWith('image/') ||
                mime === 'application/pdf' ||
                mime === 'application/octet-stream';
              if (isBinaryMedia) {
                const rawLen = typeof value === 'string' ? value.length : JSON.stringify(value).length;
                strippedOutputs++;
                outLines.push(`[${mime} output omitted — base64 output stripped, ${rawLen} chars]`);
              } else if (mime === 'text/plain') {
                const text = toText(value).trimEnd();
                if (text) outLines.push(text);
              }
            }
          }
        }
        if (outLines.length > 0) {
          lines.push('Outputs:');
          lines.push(...outLines);
        }
      }

      lines.push('</cell>');
      blocks.push(lines.join('\n'));
    }

    return {
      text: blocks.join('\n\n'),
      cellCount: parsed.cells.length,
      strippedOutputs,
    };
  } catch {
    return { text: rawJson, cellCount: 0, strippedOutputs: 0 };
  }
}

export type HarnessAttachment =
  | {
      readonly type: 'file_text';
      readonly path: string;
      readonly displayName: string;
      readonly sizeBytes: number;
      readonly content?: string;
      readonly totalLines?: number;
      readonly truncated?: boolean;
      readonly shownLines?: number;
      readonly maxChars?: number;
      readonly isEmpty?: boolean;
    }
  | {
      readonly type: 'file_notebook';
      readonly path: string;
      readonly displayName: string;
      readonly sizeBytes: number;
      readonly formattedCells?: string;
      readonly cellCount: number;
      readonly strippedOutputs?: number;
      readonly truncated?: boolean;
      readonly maxChars?: number;
    }
  | {
      readonly type: 'file_image';
      readonly path: string;
      readonly displayName: string;
      readonly mimeType: ImageMediaType;
      readonly sizeBytes: number;
      readonly base64Data?: string;
      readonly viewOnce?: boolean;
      readonly ephemeral?: boolean;
      readonly width?: number;
      readonly height?: number;
      readonly originalWidth?: number;
      readonly originalHeight?: number;
      readonly originalBytes?: number;
      readonly resized?: boolean;
      readonly compressed?: boolean;
    }
  | {
      readonly type: 'file_pdf';
      readonly path: string;
      readonly displayName: string;
      readonly sizeBytes: number;
      readonly pageCount: number;
      readonly document?: DocumentContentBlock;
      readonly summary?: string;
    }
  | {
      readonly type: 'pdf_pages';
      readonly path: string;
      readonly displayName: string;
      readonly sizeBytes: number;
      readonly pageCount: number;
      readonly startPage: number;
      readonly endPage: number;
      readonly isScanned?: boolean;
      readonly images?: readonly ImageContentBlock[];
      readonly textFallback?: string;
      readonly notice?: string;
      readonly maxPagesPerRead?: number;
      readonly suppressReferenceNotice?: boolean;
    }
  | {
      readonly type: 'pdf_reference';
      readonly path: string;
      readonly displayName: string;
      readonly sizeBytes: number;
      readonly pageCount: number;
      readonly initialEndPage?: number;
      readonly maxPagesPerRead?: number;
    }
  | {
      readonly type: 'directory';
      readonly path: string;
      readonly archivePath?: string;
      readonly displayName: string;
      readonly sizeBytes?: number;
      readonly totalUncompressedBytes?: number;
      readonly extracted?: boolean;
      readonly entries: readonly string[];
      readonly maxEntries?: number;
      readonly hint?: string;
    }
  | {
      readonly type: 'compact_file_reference';
      readonly path: string;
    }
  | {
      readonly type: 'edited_text_file';
      readonly path: string;
      readonly snippet: string;
    }
  | {
      readonly type: 'already_read_file';
      readonly path: string;
    };

export interface NormalizeAttachmentOptions {
  readonly visionEnabled?: boolean;
  readonly pdfEnabled?: boolean;
}

/**
 * Normalizes a single blueprint-style `HarnessAttachment` into canonical
 * `ContentBlock[]`, wrapping all system-injected text inside `<system-reminder>`
 * and preserving multimodal `image` / `document` blocks cleanly.
 */
export function normalizeAttachmentToBlocks(
  attachment: HarnessAttachment,
  options: NormalizeAttachmentOptions = {},
): ContentBlock[] {
  const visionEnabled = options.visionEnabled !== false;
  const pdfEnabled = options.pdfEnabled !== false;

  switch (attachment.type) {
    case 'file_image': {
      const isEphemeral = Boolean(attachment.ephemeral || attachment.viewOnce);
      const dimPart =
        attachment.width && attachment.height
          ? attachment.resized && attachment.originalWidth && attachment.originalHeight
            ? `, ${attachment.width}x${attachment.height} (resized from ${attachment.originalWidth}x${attachment.originalHeight})`
            : `, ${attachment.width}x${attachment.height}`
          : '';
      const sizePart =
        attachment.compressed && attachment.originalBytes
          ? `${formatFileSize(attachment.sizeBytes)} (compressed from ${formatFileSize(attachment.originalBytes)})`
          : formatFileSize(attachment.sizeBytes);
      const locationPart = isEphemeral ? ', in-memory only — NOT saved to disk' : `, path: ${attachment.path}`;
      const viewOnceNotice = attachment.viewOnce
        ? ' This was sent as a VIEW-ONCE image: analyze/answer for this turn only; never save it, claim to keep it permanently, or re-send/echo it back.'
        : '';

      const safeDisplay = sanitizeUntrustedDisplayName(attachment.displayName, 'image');
      if (!visionEnabled || !attachment.base64Data) {
        const reason = !visionEnabled
          ? 'Active model does not support vision.'
          : 'Image data unavailable inline; inspect with read if accessible.';
        return [
          {
            type: 'text',
            text: wrapInSystemReminder(
              `${attachment.viewOnce ? 'View-once image' : 'Image file'} attached: ${safeDisplay} (${attachment.mimeType}${dimPart}, ${sizePart}${locationPart}).${viewOnceNotice} ${reason}`,
            ),
          },
        ];
      }
      const sizeCheck = validateImageBase64Size(attachment.base64Data);
      if (!sizeCheck.valid) {
        return [
          {
            type: 'text',
            text: wrapInSystemReminder(
              `${attachment.viewOnce ? 'View-once image' : 'Image file'} attached: ${safeDisplay}${locationPart}.${viewOnceNotice} ${sizeCheck.message}`,
            ),
          },
        ];
      }
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(
            `${attachment.viewOnce ? 'View-once image received' : 'Image file read'}: ${safeDisplay} (${attachment.mimeType}${dimPart}, ${sizePart}${locationPart}).${viewOnceNotice} The image contents follow visually.`,
          ),
        },
        {
          type: 'image',
          mimeType: attachment.mimeType,
          data: attachment.base64Data,
          label: attachment.viewOnce ? `${safeDisplay} (view-once)` : safeDisplay,
          ...(isEphemeral ? {} : { path: attachment.path }),
        },
      ];
    }

    case 'file_pdf': {
      const blocks: ContentBlock[] = [
        {
          type: 'text',
          text: wrapInSystemReminder(
            [
              formatReadPdfSummary({
                path: attachment.path,
                sizeBytes: attachment.sizeBytes,
                pageCount: attachment.pageCount,
              }),
              attachment.summary ?? '',
            ]
              .filter(Boolean)
              .join('\n'),
          ),
        },
      ];
      if (attachment.document && pdfEnabled) {
        blocks.push(attachment.document);
      }
      return blocks;
    }

    case 'pdf_pages': {
      const blocks: ContentBlock[] = [];
      const headerLines: string[] = [];
      if (
        !attachment.suppressReferenceNotice &&
        attachment.pageCount > attachment.endPage - attachment.startPage + 1
      ) {
        headerLines.push(
          formatPdfReferenceNotice({
            path: attachment.path,
            pageCount: attachment.pageCount,
            sizeBytes: attachment.sizeBytes,
            maxPagesPerRead: attachment.maxPagesPerRead,
            initialEndPage: attachment.endPage,
          }),
        );
      }
      if (attachment.images && attachment.images.length > 0 && visionEnabled) {
        headerLines.push(
          formatReadPdfPagesSummary({
            path: attachment.path,
            renderedCount: attachment.images.length,
            startPage: attachment.startPage,
            endPage: attachment.endPage,
            totalPages: attachment.pageCount,
            sizeBytes: attachment.sizeBytes,
            isScanned: attachment.isScanned,
          }),
        );
        blocks.push({ type: 'text', text: wrapInSystemReminder(headerLines.join('\n\n')) });
        blocks.push(...attachment.images);
        return blocks;
      }
      if (attachment.notice) headerLines.push(attachment.notice);
      if (attachment.textFallback) headerLines.push(attachment.textFallback);
      blocks.push({ type: 'text', text: wrapInSystemReminder(headerLines.join('\n\n')) });
      return blocks;
    }

    case 'pdf_reference':
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(
            formatPdfReferenceNotice({
              path: attachment.path,
              pageCount: attachment.pageCount,
              sizeBytes: attachment.sizeBytes,
              maxPagesPerRead: attachment.maxPagesPerRead,
              initialEndPage: attachment.initialEndPage,
            }),
          ),
        },
      ];

    case 'file_notebook': {
      const header = `Jupyter notebook read: ${attachment.path} (${attachment.cellCount} cell${attachment.cellCount === 1 ? '' : 's'}, ${formatFileSize(attachment.sizeBytes)}${attachment.strippedOutputs ? `, ${attachment.strippedOutputs} binary output(s) stripped` : ''})`;
      if (!attachment.formattedCells || attachment.truncated) {
        const note = formatTruncatedFileNotice({
          path: attachment.path,
          maxChars: attachment.maxChars,
        });
        return [
          {
            type: 'text',
            text: wrapInSystemReminder(`${header}\n\n${note}`),
          },
        ];
      }
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(`${header}\n\n${attachment.formattedCells}`),
        },
      ];
    }

    case 'file_text': {
      if (attachment.isEmpty) {
        return [
          {
            type: 'text',
            text: formatEmptyFileWarning(attachment.path),
          },
        ];
      }
      const safeDisplay = sanitizeUntrustedDisplayName(attachment.displayName, 'file');
      const header = `File attached: ${safeDisplay} (${formatFileSize(attachment.sizeBytes)}${attachment.totalLines !== undefined ? `, ${attachment.totalLines} lines` : ''}, path: ${escapeDelimiterTags(attachment.path)})`;
      if (attachment.truncated || attachment.content === undefined) {
        const note = formatTruncatedFileNotice({
          path: escapeDelimiterTags(attachment.path),
          shownLines: attachment.shownLines,
          maxChars: attachment.maxChars,
        });
        return [
          {
            type: 'text',
            text: wrapInSystemReminder(`${header}\n\n${note}`),
          },
        ];
      }
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(`${header}\n\n${escapeDelimiterTags(attachment.content)}`),
        },
      ];
    }

    case 'directory': {
      const maxEntries = attachment.maxEntries ?? DEFAULT_MAX_DIR_ENTRIES;
      const truncated = attachment.entries.length > maxEntries;
      const visible = attachment.entries.slice(0, maxEntries);
      const list =
        visible.length > 0
          ? [
              ...visible,
              ...(truncated ? [`… and ${attachment.entries.length - maxEntries} more entries`] : []),
            ].join('\n')
          : '(directory is empty)';
      const sizeParts = [
        attachment.sizeBytes !== undefined ? `${formatFileSize(attachment.sizeBytes)} archive` : undefined,
        attachment.totalUncompressedBytes !== undefined
          ? `${formatFileSize(attachment.totalUncompressedBytes)} uncompressed`
          : undefined,
      ].filter(Boolean);
      const sizeSummary = sizeParts.length > 0 ? ` (${sizeParts.join(', ')})` : '';
      const archiveAction =
        attachment.extracted === false
          ? `ZIP archive attached: ${attachment.displayName}${sizeSummary} (${attachment.entries.length} file${attachment.entries.length === 1 ? '' : 's'}, staged at ${attachment.archivePath ?? attachment.path})`
          : `Archive extracted: ${attachment.displayName}${sizeSummary} -> ${attachment.path} (${attachment.entries.length} file${attachment.entries.length === 1 ? '' : 's'}, staged at ${attachment.archivePath})`;
      const headerLines = [
        attachment.archivePath
          ? archiveAction
          : `Directory listing for ${attachment.path} (${attachment.entries.length} entries):`,
        '',
        list,
        '',
        attachment.hint ??
          (attachment.archivePath && attachment.extracted === false
            ? `Use read({ path: "${attachment.archivePath}", entry: "<entry>" }) to inspect individual files inside this archive.`
            : 'Use read, glob, or grep against these paths to inspect their contents.'),
      ];
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(headerLines.join('\n')),
        },
      ];
    }

    case 'compact_file_reference':
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(formatCompactFileReferenceNotice(attachment.path)),
        },
      ];

    case 'edited_text_file':
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(
            formatEditedTextFileNotice(attachment.path, attachment.snippet),
          ),
        },
      ];

    case 'already_read_file':
      return [
        {
          type: 'text',
          text: wrapInSystemReminder(`Note: ${attachment.path} — ${FILE_UNCHANGED_STUB}`),
        },
      ];
  }
}

export function normalizeAttachmentsToBlocks(
  attachments: readonly HarnessAttachment[],
  options: NormalizeAttachmentOptions = {},
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const att of attachments) {
    blocks.push(...normalizeAttachmentToBlocks(att, options));
  }
  return blocks;
}
