/**
 * Three-pathway PDF & scanned-document reader aligned with Claude Code's
 * `FileReadTool` / `pdf.ts` / `pdfUtils.ts` blueprint.
 *
 * - Pathway A: Small born-digital PDF (`<= 5` pages & `<= 5 MB`) on a native-PDF
 *   provider (`anthropic`, `gemini`) -> emits canonical `DocumentContentBlock`.
 * - Pathway B: Scanned PDF, explicit `pages` slice, large PDF, or vision-only
 *   provider (OpenAI / NVIDIA Nemotron VL) -> rasterizes requested pages via
 *   `pdftoppm -png -r 150 -f <start> -l <end>` into `.agent-tmp/pdf-pages/<hash>/`
 *   and returns `ImageContentBlock[]`.
 * - Pathway C: Graceful fallback when `pdftoppm` is unavailable -> returns pure-TS
 *   extracted text layer per page plus an actionable poppler-utils notice.
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { inflateSync } from 'node:zlib';
import type {
  DocumentContentBlock,
  ImageContentBlock,
} from '../../../types/messages.js';
import type { ExecutionEnvironment, ToolContext } from '../../../types/tools.js';
import {
  formatFileSize,
  formatLargeScannedPdfReferenceNotice,
  formatPdfReferenceNotice,
  formatReadPdfPagesSummary,
  formatReadPdfSummary,
} from '../../../prompts/attachments.js';
import { isEncryptedPdfBuffer } from '../../../utils/pdfAndOcr.js';
import {
  extractPdfTextInWorker,
  ocrImageInWorker,
  renderPdfPagesInWorker,
} from '../../../utils/documentWorker.js';

export const MAX_PDF_PAGES_PER_READ = 10;
export const SMALL_PDF_MAX_PAGES = 5;
export const LARGE_SCANNED_PDF_MIN_PAGES = 5;
export const SMALL_PDF_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_PDF_INITIAL_PAGES = 5;
export const SCANNED_TEXT_CHARS_PER_PAGE_THRESHOLD = 40;

export interface ParsedPageRange {
  readonly firstPage: number;
  readonly lastPage?: number;
}

export interface PdfInspection {
  readonly pageCount: number;
  readonly byteSize: number;
  readonly isScanned: boolean;
  readonly avgCharsPerPage: number;
  readonly extractedText: string;
  readonly pageTexts: readonly string[];
}

export interface ReadPdfResult {
  readonly content: string;
  readonly isError?: boolean;
  readonly images?: readonly ImageContentBlock[];
  readonly documents?: readonly DocumentContentBlock[];
  readonly metadata: Readonly<Record<string, unknown>>;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function hasPdfMagicHeader(buf: Uint8Array): boolean {
  if (buf.byteLength < 5) return false;
  return (
    buf[0] === 0x25 && // %
    buf[1] === 0x50 && // P
    buf[2] === 0x44 && // D
    buf[3] === 0x46 && // F
    buf[4] === 0x2d // -
  );
}

/**
 * Parses a 1-indexed PDF page range string (blueprint `parsePDFPageRange`).
 * Accepted forms: `"3"`, `"1-5"`, `"10-15"`, `"3-"`.
 */
export function parsePDFPageRange(range: string): ParsedPageRange | null {
  const trimmed = range.trim();
  const match = trimmed.match(/^(\d+)(?:-(\d*))?$/);
  if (!match) return null;

  const firstPage = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(firstPage) || firstPage < 1) return null;

  if (match[2] === undefined) {
    return { firstPage, lastPage: firstPage };
  }
  if (match[2] === '') {
    return { firstPage };
  }
  const lastPage = Number.parseInt(match[2], 10);
  if (!Number.isFinite(lastPage) || lastPage < firstPage) return null;
  return { firstPage, lastPage };
}

export function resolvePageSlice(
  totalPages: number,
  rangeStr?: string,
): { startPage: number; endPage: number } | { error: string } {
  const safeTotal = Math.max(1, totalPages);
  if (!rangeStr || rangeStr.trim().length === 0) {
    return {
      startPage: 1,
      endPage: Math.min(safeTotal, DEFAULT_PDF_INITIAL_PAGES),
    };
  }

  const parsed = parsePDFPageRange(rangeStr);
  if (!parsed) {
    return {
      error: `Invalid "pages" value "${rangeStr}". Expected formats like "1-5", "3", or "10-15".`,
    };
  }

  const startPage = parsed.firstPage;
  if (startPage > safeTotal) {
    return {
      error: `Requested start page ${startPage} exceeds document length (${safeTotal} page${safeTotal === 1 ? '' : 's'}).`,
    };
  }

  const rawEnd = parsed.lastPage ?? Math.min(safeTotal, startPage + MAX_PDF_PAGES_PER_READ - 1);
  const endPage = Math.min(rawEnd, safeTotal);
  const count = endPage - startPage + 1;
  if (count > MAX_PDF_PAGES_PER_READ) {
    return {
      error: `Requested ${count} pages ("${rangeStr}"), which exceeds the maximum of ${MAX_PDF_PAGES_PER_READ} pages per read. Read in smaller ranges such as "${startPage}-${startPage + MAX_PDF_PAGES_PER_READ - 1}".`,
    };
  }

  return { startPage, endPage };
}

function decodePdfLiteralString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[++i]!;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === 'f') out += '\f';
      else if (/[0-7]/.test(next)) {
        let octal = next;
        for (let j = 0; j < 2 && i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!); j++) {
          octal += raw[++i]!;
        }
        out += String.fromCharCode(Number.parseInt(octal, 8));
      } else {
        out += next;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function extractTextFromPdfStream(streamText: string): string {
  const parts: string[] = [];
  const btEtBlocks = streamText.match(/BT[\s\S]*?ET/g) ?? [streamText];

  for (const block of btEtBlocks) {
    // `(text) Tj`
    const tjRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
    let m: RegExpExecArray | null;
    while ((m = tjRe.exec(block)) !== null) {
      const decoded = decodePdfLiteralString(m[1]!);
      if (decoded) parts.push(decoded);
    }

    // `[(a) -10 (b)] TJ`
    const tjArrRe = /\[([\s\S]*?)\]\s*TJ/g;
    while ((m = tjArrRe.exec(block)) !== null) {
      const inner = m[1]!;
      const litRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
      let lm: RegExpExecArray | null;
      const run: string[] = [];
      while ((lm = litRe.exec(inner)) !== null) {
        run.push(decodePdfLiteralString(lm[1]!));
      }
      if (run.length > 0) parts.push(run.join(''));
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function countPdfPagesFromBuffer(buf: Buffer): number {
  const latin = buf.toString('latin1');
  const matches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  if (matches && matches.length > 0) {
    return matches.length;
  }
  const countMatches = Array.from(latin.matchAll(/\/Count\s+(\d+)/g)).map((m) =>
    Number.parseInt(m[1]!, 10),
  );
  if (countMatches.length > 0) {
    return countMatches.reduce((max, n) => (n > max ? n : max), 1);
  }
  return 1;
}

const MAX_TEXT_STREAM_BYTES = 256 * 1024;

function extractStreamTextsFromBuffer(buf: Buffer): string[] {
  const raw = buf.toString('latin1');
  const streamChunks: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;

  while ((match = streamRe.exec(raw)) !== null) {
    const rawStream = match[1]!;
    if (rawStream.length === 0 || rawStream.length > MAX_TEXT_STREAM_BYTES) {
      continue;
    }
    const startOffset = match.index;
    const headerWindow = raw.slice(Math.max(0, startOffset - 220), startOffset);
    if (/\/Subtype\s*\/Image\b/i.test(headerWindow)) {
      continue;
    }
    const payload = Buffer.from(rawStream, 'latin1');

    let decoded = '';
    if (/\/FlateDecode/.test(headerWindow)) {
      try {
        decoded = inflateSync(payload, { maxOutputLength: MAX_TEXT_STREAM_BYTES * 8 }).toString('latin1');
      } catch {
        continue;
      }
    } else if (/BT[\s\S]*ET/.test(rawStream)) {
      decoded = rawStream;
    } else {
      continue;
    }

    const text = extractTextFromPdfStream(decoded);
    if (text.length > 0) {
      streamChunks.push(text);
    }
  }

  return streamChunks;
}

export function inspectPdfBuffer(buf: Buffer): PdfInspection {
  const pageCount = countPdfPagesFromBuffer(buf);
  const streamTexts = extractStreamTextsFromBuffer(buf);
  const combined = streamTexts.join('\n\n').trim();

  // Map extracted content streams across pages proportionally when exact page
  // object mapping is unavailable in pure TS.
  const pageTexts: string[] = [];
  if (streamTexts.length === pageCount) {
    pageTexts.push(...streamTexts);
  } else if (streamTexts.length > 0 && pageCount === 1) {
    pageTexts.push(combined);
  } else if (streamTexts.length > 0) {
    for (let i = 0; i < pageCount; i++) {
      pageTexts.push(streamTexts[i] ?? '');
    }
    if (streamTexts.length > pageCount) {
      pageTexts[pageCount - 1] = [pageTexts[pageCount - 1], ...streamTexts.slice(pageCount)]
        .filter(Boolean)
        .join('\n\n');
    }
  } else {
    for (let i = 0; i < pageCount; i++) {
      pageTexts.push('');
    }
  }

  const nonWhitespaceChars = combined.replace(/\s+/g, '').length;
  const avgCharsPerPage = pageCount > 0 ? nonWhitespaceChars / pageCount : 0;
  const isScanned = avgCharsPerPage < SCANNED_TEXT_CHARS_PER_PAGE_THRESHOLD;

  return {
    pageCount,
    byteSize: buf.byteLength,
    isScanned,
    avgCharsPerPage,
    extractedText: combined,
    pageTexts,
  };
}

export function isNativePdfProvider(modelTarget?: string): boolean {
  if (!modelTarget) return false;
  const slash = modelTarget.indexOf('/');
  const provider = (slash === -1 ? modelTarget : modelTarget.slice(0, slash)).toLowerCase();
  return provider === 'anthropic' || provider === 'gemini';
}

export function isVisionModelEnabled(context: Pick<ToolContext, 'activeModelTarget' | 'providerRegistry'>): boolean {
  const target = context.activeModelTarget;
  if (!target || !context.providerRegistry) return true;
  const slash = target.indexOf('/');
  if (slash === -1) return true;
  const providerId = target.slice(0, slash);
  const modelId = target.slice(slash + 1);
  try {
    const info = context.providerRegistry.catalog.getModel(providerId as never, modelId);
    return info?.capabilities.vision !== false;
  } catch {
    return true;
  }
}

async function detectPdfInfoPageCount(
  env: ExecutionEnvironment,
  filePath: string,
): Promise<number | null> {
  try {
    const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(env.cwd, filePath);
    const res = await env.execCommand(`pdfinfo ${shellQuote(absPath)}`, { timeoutMs: 8_000 });
    if (res.exitCode !== 0) return null;
    const m = res.stdout.match(/^Pages:\s+(\d+)/m);
    if (!m) return null;
    const count = Number.parseInt(m[1]!, 10);
    return Number.isFinite(count) && count > 0 ? count : null;
  } catch {
    return null;
  }
}

async function isPdftoppmAvailable(env: ExecutionEnvironment): Promise<boolean> {
  try {
    const res = await env.execCommand('pdftoppm -v', { timeoutMs: 5_000 });
    return res.exitCode === 0 || res.stderr.toLowerCase().includes('pdftoppm');
  } catch {
    return false;
  }
}

function formatTextLayerSlice(
  inspection: PdfInspection,
  startPage: number,
  endPage: number,
): string {
  const blocks: string[] = [];
  for (let p = startPage; p <= endPage; p++) {
    const text = inspection.pageTexts[p - 1] ?? '';
    blocks.push(`--- Page ${p} of ${inspection.pageCount} ---\n${text || '(No extractable text layer on this page)'}`);
  }
  return blocks.join('\n\n');
}

function nextRangeHint(filePath: string, endPage: number, totalPages: number): string {
  if (endPage >= totalPages) return '';
  const nextStart = endPage + 1;
  const nextEnd = Math.min(totalPages, nextStart + Math.min(4, MAX_PDF_PAGES_PER_READ - 1));
  return `\n\nTo read more pages, call read({ path: "${filePath}", pages: "${nextStart}-${nextEnd}" }).`;
}

export async function readPdfFromBuffer(params: {
  readonly buffer: Buffer;
  readonly filePath: string;
  readonly filename?: string;
  readonly pages?: string;
  readonly env: ExecutionEnvironment;
  readonly stateEnv?: ExecutionEnvironment;
  readonly activeModelTarget?: string;
  readonly visionEnabled?: boolean;
}): Promise<ReadPdfResult> {
  const {
    buffer,
    filePath,
    pages,
    env,
    activeModelTarget,
  } = params;
  const stateEnv = params.stateEnv ?? env;
  const filename = params.filename ?? path.posix.basename(filePath.replace(/\\/g, '/'));
  const visionEnabled = params.visionEnabled !== false;

  if (buffer.byteLength === 0) {
    return {
      content: `Cannot read PDF "${filePath}": file is empty.`,
      isError: true,
      metadata: { path: filePath, kind: 'pdf', reason: 'empty' },
    };
  }

  if (!hasPdfMagicHeader(buffer)) {
    return {
      content: `Cannot read "${filePath}": invalid PDF header (missing %PDF- signature).`,
      isError: true,
      metadata: { path: filePath, kind: 'pdf', reason: 'corrupted' },
    };
  }

  if (isEncryptedPdfBuffer(buffer)) {
    return {
      content: `Cannot read PDF "${filePath}": this PDF is password-protected or encrypted. Ask the user for an unlocked copy or the relevant text.`,
      isError: true,
      metadata: { path: filePath, kind: 'pdf', reason: 'encrypted' },
    };
  }

  const baseInspection = inspectPdfBuffer(buffer);
  const pdfJsText = await extractPdfTextInWorker(buffer);
  const pdfInfoCount = await detectPdfInfoPageCount(env, filePath);
  const pageCount = pdfInfoCount ?? (pdfJsText.ok ? pdfJsText.pageCount : baseInspection.pageCount);
  const combinedText =
    pdfJsText.ok && pdfJsText.extractedText.length >= baseInspection.extractedText.length
      ? pdfJsText.extractedText
      : baseInspection.extractedText;
  const pageTexts =
    pdfJsText.ok && pdfJsText.extractedText.length >= baseInspection.extractedText.length
      ? pdfJsText.pageTexts
      : baseInspection.pageTexts;
  const avgCharsPerPage =
    pageCount > 0 ? combinedText.replace(/\s+/g, '').length / pageCount : 0;
  const inspection: PdfInspection = {
    pageCount,
    byteSize: buffer.byteLength,
    isScanned: avgCharsPerPage < SCANNED_TEXT_CHARS_PER_PAGE_THRESHOLD,
    avgCharsPerPage,
    extractedText: combinedText,
    pageTexts,
  };

  const requestedExplicitSlice = Boolean(pages && pages.trim().length > 0);
  const isLargeScannedPdf =
    inspection.isScanned && pageCount >= LARGE_SCANNED_PDF_MIN_PAGES;
  const effectivePages =
    isLargeScannedPdf && !requestedExplicitSlice ? '1' : pages;

  const slice = resolvePageSlice(pageCount, effectivePages);
  if ('error' in slice) {
    return {
      content: slice.error,
      isError: true,
      metadata: { path: filePath, kind: 'pdf', pageCount, isScanned: inspection.isScanned },
    };
  }

  const { startPage, endPage } = slice;
  const nativePdf = isNativePdfProvider(activeModelTarget);
  const isSmallBornDigital =
    !inspection.isScanned &&
    pageCount <= SMALL_PDF_MAX_PAGES &&
    buffer.byteLength <= SMALL_PDF_MAX_BYTES;

  // Pathway A: Small born-digital PDF on native-PDF provider (Anthropic / Gemini)
  if (isSmallBornDigital && nativePdf && !requestedExplicitSlice) {
    const document: DocumentContentBlock = {
      type: 'document',
      mimeType: 'application/pdf',
      data: buffer.toString('base64'),
      filename,
      pageCount,
      path: filePath,
    };
    return {
      content: formatReadPdfSummary({
        path: filePath,
        sizeBytes: buffer.byteLength,
        pageCount,
      }),
      documents: [document],
      metadata: {
        path: filePath,
        kind: 'pdf',
        pathway: 'native_document',
        pageCount,
        startPage: 1,
        endPage: pageCount,
        isScanned: false,
      },
    };
  }

  // Pathway B: Rasterize via pdftoppm for small scanned PDFs, explicit ranges, large digital PDFs, or vision-only providers.
  // Bypass for large scanned PDFs (5+ pages) so we run local OCR text-only instead of attaching bulky page PNGs.
  const hasPdftoppm = visionEnabled && !isLargeScannedPdf && (await isPdftoppmAvailable(env));
  if (hasPdftoppm) {
    const hash = createHash('sha256')
      .update(`${filePath}:${buffer.byteLength}:${startPage}-${endPage}`)
      .digest('hex')
      .slice(0, 12);
    const relativeOutDir = `.agent-tmp/pdf-pages/${hash}`;
    const absInput = path.isAbsolute(filePath) ? filePath : path.resolve(env.cwd, filePath);
    const absOutDir = path.isAbsolute(relativeOutDir)
      ? relativeOutDir
      : path.resolve(stateEnv.cwd, relativeOutDir);
    const absPrefix = path.join(absOutDir, 'page');

    try {
      const renderRes = await env.execCommand(
        `mkdir -p ${shellQuote(absOutDir)} && pdftoppm -png -r 150 -f ${startPage} -l ${endPage} ${shellQuote(absInput)} ${shellQuote(absPrefix)}`,
        { timeoutMs: 30_000 },
      );
      if (renderRes.exitCode === 0) {
        const entries = await stateEnv.listFiles(relativeOutDir, false);
        const pngs = entries
          .filter((e) => !e.isDirectory && /^page-\d+\.png$/i.test(e.name))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

        if (pngs.length > 0) {
          const images: ImageContentBlock[] = [];
          for (let i = 0; i < pngs.length; i++) {
            const entry = pngs[i]!;
            const data = await stateEnv.readFile(entry.path, 'base64');
            const pageNum = startPage + i;
            images.push({
              type: 'image',
              mimeType: 'image/png',
              data,
              label: `${filename} page ${pageNum}/${pageCount}`,
              path: entry.path,
            });
          }

          const hint = nextRangeHint(filePath, endPage, pageCount);
          const summary = formatReadPdfPagesSummary({
            path: filePath,
            renderedCount: images.length,
            startPage,
            endPage,
            totalPages: pageCount,
            sizeBytes: buffer.byteLength,
            isScanned: inspection.isScanned,
          });
          return {
            content: `${summary}${hint}`,
            images,
            metadata: {
              path: filePath,
              kind: 'pdf',
              pathway: 'rasterized_images',
              pageCount,
              startPage,
              endPage,
              renderedPages: images.length,
              isScanned: inspection.isScanned,
              outputDir: relativeOutDir,
            },
          };
        }
      }
    } catch {
      // Fall through gracefully to Pathway C.
    }
  }

  // Pathway B2: Built-in zero-dependency rendering (pdfjs-dist + @napi-rs/canvas)
  // + automatic offline OCR (tesseract.js) for scanned PDFs!
  const needsVisualOrOcr = inspection.isScanned || requestedExplicitSlice || !nativePdf || pageCount > SMALL_PDF_MAX_PAGES;
  if (needsVisualOrOcr) {
    const rendered = await renderPdfPagesInWorker(buffer, startPage, endPage);
    if (rendered.ok && rendered.pages.length > 0) {
      const ocrSections: string[] = [];
      let ocrUsed = false;

      if (inspection.isScanned || !visionEnabled) {
        for (const p of rendered.pages) {
          const ocr = await ocrImageInWorker(Buffer.from(p.data), { timeoutMs: 25_000 });
          if (ocr.ok && ocr.text.length > 0) {
            ocrUsed = true;
            ocrSections.push(`--- Page ${p.pageNumber} of ${pageCount} (OCR) ---\n${ocr.text}`);
          } else {
            const fallbackPageText = inspection.pageTexts[p.pageNumber - 1] ?? '';
            ocrSections.push(
              `--- Page ${p.pageNumber} of ${pageCount} ---\n${fallbackPageText || '(No text detected on this page)'}`,
            );
          }
        }
      }

      const hint = nextRangeHint(filePath, endPage, pageCount);
      const summary = formatReadPdfPagesSummary({
        path: filePath,
        renderedCount: rendered.pages.length,
        startPage,
        endPage,
        totalPages: pageCount,
        sizeBytes: buffer.byteLength,
        isScanned: inspection.isScanned,
      });

      if (visionEnabled && !isLargeScannedPdf) {
        const images: ImageContentBlock[] = rendered.pages.map((p) => ({
          type: 'image',
          mimeType: p.mimeType,
          data: p.base64,
          label: `${filename} page ${p.pageNumber}/${pageCount}`,
        }));
        const ocrBlock =
          ocrSections.length > 0
            ? `\n\n${ocrUsed ? 'Automatic OCR text extracted from scanned page(s):' : 'Page text:'}\n\n${ocrSections.join('\n\n')}`
            : '';
        return {
          content: `${summary}${ocrBlock}${hint}`,
          images,
          metadata: {
            path: filePath,
            kind: 'pdf',
            pathway: ocrUsed ? 'rasterized_images_with_ocr' : 'rasterized_images',
            renderer: 'pdfjs-canvas',
            ocrUsed,
            pageCount,
            startPage,
            endPage,
            renderedPages: images.length,
            isScanned: inspection.isScanned,
          },
        };
      }

      if (isLargeScannedPdf) {
        const header = !requestedExplicitSlice
          ? formatLargeScannedPdfReferenceNotice({
              path: filePath,
              pageCount,
              sizeBytes: buffer.byteLength,
              maxPagesPerRead: MAX_PDF_PAGES_PER_READ,
            })
          : `Scanned PDF file: ${filePath} (local OCR pages ${startPage}-${endPage} of ${pageCount}, ${formatFileSize(buffer.byteLength)}).`;
        return {
          content: [header, '', ocrSections.join('\n\n') + hint].join('\n'),
          metadata: {
            path: filePath,
            kind: 'pdf',
            pathway: 'ocr_text',
            renderer: 'pdfjs-canvas',
            ocrUsed,
            pageCount,
            startPage,
            endPage,
            isScanned: true,
            largeScannedOcr: true,
          },
        };
      }

      if (ocrUsed) {
        return {
          content: [
            `PDF file: ${filePath} (pages ${startPage}-${endPage} of ${pageCount}, ${formatFileSize(buffer.byteLength)}).`,
            'Active model does not support vision; returning automatic offline OCR text extracted from rendered pages.',
            '',
            ocrSections.join('\n\n') + hint,
          ].join('\n'),
          metadata: {
            path: filePath,
            kind: 'pdf',
            pathway: 'ocr_text',
            renderer: 'pdfjs-canvas',
            ocrUsed: true,
            pageCount,
            startPage,
            endPage,
            isScanned: inspection.isScanned,
          },
        };
      }
    }
  }

  // Pathway C: Graceful pure-TS text-layer fallback when visual rendering fails (or vision disabled)
  const hint = nextRangeHint(filePath, endPage, pageCount);
  const textSlice = formatTextLayerSlice(inspection, startPage, endPage);
  const notice = !visionEnabled
    ? 'Active model does not support vision; returning extracted text layer only.'
    : 'Visual page rendering was unavailable for this PDF; returning extracted text layer only.';
  const largePdfRef = isLargeScannedPdf && !requestedExplicitSlice
    ? formatLargeScannedPdfReferenceNotice({
        path: filePath,
        pageCount,
        sizeBytes: buffer.byteLength,
        maxPagesPerRead: MAX_PDF_PAGES_PER_READ,
      })
    : pageCount > SMALL_PDF_MAX_PAGES
      ? formatPdfReferenceNotice({
          path: filePath,
          pageCount,
          sizeBytes: buffer.byteLength,
          maxPagesPerRead: MAX_PDF_PAGES_PER_READ,
          initialEndPage: endPage,
        })
      : '';
  const scanWarning = inspection.isScanned
    ? 'Note: This PDF appears to be scanned (very low text density).'
    : '';

  return {
    content: [
      `PDF file: ${filePath} (pages ${startPage}-${endPage} of ${pageCount}, ${formatFileSize(buffer.byteLength)}).`,
      notice,
      scanWarning,
      largePdfRef,
      '',
      textSlice + hint,
    ]
      .filter((line, idx) => line.length > 0 || idx === 4)
      .join('\n'),
    metadata: {
      path: filePath,
      kind: 'pdf',
      pathway: 'text_fallback',
      pageCount,
      startPage,
      endPage,
      isScanned: inspection.isScanned,
      ...(isLargeScannedPdf ? { largeScannedOcr: true } : {}),
      pdftoppmAvailable: false,
    },
  };
}

export async function readPdfDocument(
  filePath: string,
  pages: string | undefined,
  context: Pick<ToolContext, 'env' | 'stateEnv' | 'activeModelTarget' | 'providerRegistry'>,
): Promise<ReadPdfResult> {
  const b64 = await context.env.readFile(filePath, 'base64');
  const buffer = Buffer.from(b64, 'base64');
  return readPdfFromBuffer({
    buffer,
    filePath,
    pages,
    env: context.env,
    stateEnv: context.stateEnv,
    activeModelTarget: context.activeModelTarget,
    visionEnabled: isVisionModelEnabled(context),
  });
}
