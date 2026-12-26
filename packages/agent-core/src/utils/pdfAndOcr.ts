/**
 * Built-in, zero-system-dependency PDF text extraction, scanned-page rasterization,
 * and offline OCR engine for `@harness/agent-core`.
 *
 * Uses:
 * - `pdfjs-dist` (`legacy/build/pdf.mjs`) for accurate page counts, modern text
 *   extraction (CID/ToUnicode/Flate/object streams), and page drawing
 * - `@napi-rs/canvas` for native-speed offscreen PNG rendering (no `poppler-utils` needed)
 * - `tesseract.js` + `@tesseract.js-data/eng` for offline WASM OCR (no `tesseract` binary needed)
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { detectMagicSignature } from '../api/service/fileMagic.js';
import type { ImageMediaType } from '../types/messages.js';
import { processImageForModel } from './imageProcessor.js';

const require = createRequire(import.meta.url);

export interface PdfJsTextResult {
  readonly ok: true;
  readonly pageCount: number;
  readonly pageTexts: readonly string[];
  readonly extractedText: string;
}

export interface PdfRenderedPage {
  readonly pageNumber: number;
  readonly data: Buffer;
  readonly base64: string;
  readonly mimeType: ImageMediaType;
  readonly width?: number;
  readonly height?: number;
}

export interface PdfRenderResult {
  readonly ok: true;
  readonly pageCount: number;
  readonly pages: readonly PdfRenderedPage[];
}

export interface OcrResult {
  readonly ok: true;
  readonly text: string;
  readonly confidence: number;
}

export interface UtilityFailure {
  readonly ok: false;
  readonly reason: string;
}

type CanvasModule = typeof import('@napi-rs/canvas');
type PdfJsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let cachedPdfJs: PdfJsModule | null | undefined;
let cachedCanvas: CanvasModule | null | undefined;
let cachedStandardFontDataUrl: string | undefined;

async function loadPdfJs(): Promise<PdfJsModule | null> {
  if (cachedPdfJs !== undefined) return cachedPdfJs;
  try {
    // Ensure Node globals required by pdfjs-dist rendering are present via @napi-rs/canvas.
    await ensureCanvasGlobals();
    const mod = await import('pdfjs-dist/legacy/build/pdf.mjs');
    cachedPdfJs = mod;
    return cachedPdfJs;
  } catch {
    cachedPdfJs = null;
    return null;
  }
}

async function loadCanvas(): Promise<CanvasModule | null> {
  if (cachedCanvas !== undefined) return cachedCanvas;
  try {
    const mod = await import('@napi-rs/canvas');
    cachedCanvas = mod;
    return cachedCanvas;
  } catch {
    cachedCanvas = null;
    return null;
  }
}

async function ensureCanvasGlobals(): Promise<void> {
  const canvas = await loadCanvas();
  if (!canvas) return;
  const g = globalThis as Record<string, unknown>;
  if (g.DOMMatrix === undefined && canvas.DOMMatrix) {
    g.DOMMatrix = canvas.DOMMatrix;
  }
  if (g.Path2D === undefined && canvas.Path2D) {
    g.Path2D = canvas.Path2D;
  }
  if (g.ImageData === undefined && canvas.ImageData) {
    g.ImageData = canvas.ImageData;
  }
}

function getStandardFontDataUrl(): string | undefined {
  if (cachedStandardFontDataUrl !== undefined) {
    return cachedStandardFontDataUrl || undefined;
  }
  try {
    const pkgPath = require.resolve('pdfjs-dist/package.json');
    const dir = path.join(path.dirname(pkgPath), 'standard_fonts');
    cachedStandardFontDataUrl = fs.existsSync(dir) ? `${dir}${path.sep}` : '';
  } catch {
    cachedStandardFontDataUrl = '';
  }
  return cachedStandardFontDataUrl || undefined;
}

function createNodeCanvasFactory(canvas: CanvasModule) {
  type RasterCanvas = import('@napi-rs/canvas').Canvas;
  type NodeCanvasEntry = {
    canvas: RasterCanvas | null;
    context: unknown;
  };
  return {
    create(width: number, height: number): {
      canvas: RasterCanvas;
      context: ReturnType<RasterCanvas['getContext']>;
    } {
      const safeW = Math.max(1, Math.ceil(width));
      const safeH = Math.max(1, Math.ceil(height));
      const c = canvas.createCanvas(safeW, safeH) as RasterCanvas;
      const context = c.getContext('2d');
      return { canvas: c, context };
    },
    reset(canvasAndContext: NodeCanvasEntry, width: number, height: number) {
      if (!canvasAndContext.canvas) return;
      canvasAndContext.canvas.width = Math.max(1, Math.ceil(width));
      canvasAndContext.canvas.height = Math.max(1, Math.ceil(height));
    },
    destroy(canvasAndContext: NodeCanvasEntry) {
      if (canvasAndContext.canvas) {
        canvasAndContext.canvas.width = 0;
        canvasAndContext.canvas.height = 0;
      }
      canvasAndContext.canvas = null;
      canvasAndContext.context = null;
    },
  };
}

export const MAX_PDF_EXTRACT_PAGES = 100;

/**
 * Checks whether a PDF trailer/header declares an `/Encrypt` dictionary
 * (password-protected or DRM-locked PDF).
 */
export function isEncryptedPdfBuffer(buffer: Uint8Array): boolean {
  if (buffer.byteLength === 0) return false;
  const text = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString('latin1');
  return /\/Encrypt\s+\d+\s+\d+\s+R\b/.test(text) || /\/Encrypt\s*<</.test(text);
}

/**
 * Extracts exact page count and per-page embedded text using Mozilla `pdfjs-dist`.
 */
export async function extractPdfTextWithPdfJs(
  buffer: Buffer,
  options: { readonly maxPages?: number } = {},
): Promise<PdfJsTextResult | UtilityFailure> {
  if (isEncryptedPdfBuffer(buffer)) {
    return { ok: false, reason: 'PDF is password-protected or encrypted and cannot be read automatically.' };
  }
  const pdfjs = await loadPdfJs();
  if (!pdfjs) {
    return { ok: false, reason: 'pdfjs-dist is unavailable.' };
  }

  let loadingTask: ReturnType<PdfJsModule['getDocument']> | undefined;
  try {
    const standardFontDataUrl = getStandardFontDataUrl();
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice(),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
      ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    });
    const doc = await loadingTask.promise;
    const pageCount = Math.max(1, doc.numPages);
    const maxPages = Math.min(pageCount, options.maxPages ?? MAX_PDF_EXTRACT_PAGES);
    const pageTexts: string[] = [];

    for (let p = 1; p <= maxPages; p++) {
      const page = await doc.getPage(p);
      const textContent = await page.getTextContent();
      const lines: string[] = [];
      let currentLine = '';
      for (const item of textContent.items) {
        if (!('str' in item)) continue;
        const str = item.str;
        if (str) {
          currentLine += currentLine && !currentLine.endsWith(' ') && !str.startsWith(' ')
            ? ` ${str}`
            : str;
        }
        if (item.hasEOL) {
          if (currentLine.trim()) lines.push(currentLine.trim());
          currentLine = '';
        }
      }
      if (currentLine.trim()) lines.push(currentLine.trim());
      pageTexts.push(lines.join('\n').trim());
      page.cleanup();
    }

    const extractedText = pageTexts.filter(Boolean).join('\n\n').trim();
    return {
      ok: true,
      pageCount,
      pageTexts,
      extractedText,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await loadingTask?.destroy().catch(() => undefined);
  }
}

/**
 * Renders the requested 1-indexed PDF page slice (`startPage..endPage`) straight
 * to PNG buffers using `pdfjs-dist` + `@napi-rs/canvas`, then normalizes each
 * page through `processImageForModel()` so every image satisfies vision limits.
 */
export async function renderPdfPagesToPng(
  buffer: Buffer,
  startPage: number,
  endPage: number,
  options: { readonly scale?: number } = {},
): Promise<PdfRenderResult | UtilityFailure> {
  const [pdfjs, canvas] = await Promise.all([loadPdfJs(), loadCanvas()]);
  if (!pdfjs) return { ok: false, reason: 'pdfjs-dist is unavailable.' };
  if (!canvas) return { ok: false, reason: '@napi-rs/canvas is unavailable.' };

  const scale = options.scale ?? 1.75;
  const canvasFactory = createNodeCanvasFactory(canvas);
  let loadingTask: ReturnType<PdfJsModule['getDocument']> | undefined;

  try {
    const standardFontDataUrl = getStandardFontDataUrl();
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice(),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
      canvasFactory,
      ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    } as Parameters<typeof pdfjs.getDocument>[0]);

    const doc = await loadingTask.promise;
    const pageCount = Math.max(1, doc.numPages);
    const safeStart = Math.max(1, Math.min(startPage, pageCount));
    const safeEnd = Math.max(safeStart, Math.min(endPage, pageCount));
    const pages: PdfRenderedPage[] = [];

    for (let pageNumber = safeStart; pageNumber <= safeEnd; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const viewport = page.getViewport({ scale });
      const target = canvasFactory.create(viewport.width, viewport.height);
      const ctx = target.context;

      // Paint crisp white background so scanned/transparent pages OCR and display cleanly.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, target.canvas.width, target.canvas.height);

      const renderParams = {
        canvas: target.canvas,
        canvasContext: ctx,
        viewport,
      } as unknown as Parameters<typeof page.render>[0];
      await page.render(renderParams).promise;

      const rawPng = target.canvas.toBuffer('image/png');
      page.cleanup();
      canvasFactory.destroy(target);

      const processed = await processImageForModel(rawPng, { hintMimeType: 'image/png' });
      if (processed.ok) {
        pages.push({
          pageNumber,
          data: processed.data,
          base64: processed.base64,
          mimeType: processed.mimeType,
          width: processed.width,
          height: processed.height,
        });
      } else {
        pages.push({
          pageNumber,
          data: rawPng,
          base64: rawPng.toString('base64'),
          mimeType: 'image/png',
          width: Math.ceil(viewport.width),
          height: Math.ceil(viewport.height),
        });
      }
    }

    return { ok: true, pageCount, pages };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await loadingTask?.destroy().catch(() => undefined);
  }
}

// ── Offline Tesseract.js OCR Singleton Worker ──

let ocrWorkerPromise: Promise<import('tesseract.js').Worker> | null = null;
let ocrQueue: Promise<unknown> = Promise.resolve();

async function getOcrWorker(): Promise<import('tesseract.js').Worker> {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      const tesseract = await import('tesseract.js');
      let langPath: string | undefined;
      try {
        const engMod = require('@tesseract.js-data/eng') as {
          default?: { langPath?: string };
          langPath?: string;
        };
        langPath = engMod.langPath ?? engMod.default?.langPath;
      } catch {
        langPath = undefined;
      }

      const worker = await tesseract.createWorker('eng', 1, {
        ...(langPath ? { langPath, gzip: true, cacheMethod: 'none' } : {}),
        logger: () => undefined,
      });
      return worker;
    })().catch((err) => {
      ocrWorkerPromise = null;
      throw err;
    });
  }
  return ocrWorkerPromise;
}

/**
 * Runs offline OCR on an image buffer using `tesseract.js` + bundled
 * `@tesseract.js-data/eng`. Safely validates magic bytes first so fake/corrupt
 * buffers fail immediately without spinning up the WASM worker.
 */
export async function ocrImageBuffer(
  buffer: Buffer,
  options: { readonly timeoutMs?: number } = {},
): Promise<OcrResult | UtilityFailure> {
  if (!buffer || buffer.byteLength === 0) {
    return { ok: false, reason: 'Empty image buffer.' };
  }
  const magic = detectMagicSignature(buffer);
  if (magic.kind !== 'image') {
    return { ok: false, reason: 'Buffer is not a valid image format.' };
  }

  // Normalize oversized or rotated images before OCR for speed and accuracy.
  const prepared = await processImageForModel(buffer, {
    hintMimeType: magic.mimeType,
    maxWidth: 2_000,
    maxHeight: 2_000,
  });
  const ocrInput = prepared.ok ? prepared.data : buffer;
  const timeoutMs = options.timeoutMs ?? 25_000;

  const task = ocrQueue.then(async (): Promise<OcrResult | UtilityFailure> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = (async () => {
        const worker = await getOcrWorker();
        const res = await worker.recognize(ocrInput);
        return {
          ok: true as const,
          text: (res.data.text ?? '').trim(),
          confidence: Number.isFinite(res.data.confidence) ? res.data.confidence : 0,
        };
      })();
      const timeout = new Promise<UtilityFailure>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, reason: `OCR timed out after ${timeoutMs}ms.` }),
          timeoutMs,
        );
      });
      return await Promise.race([work, timeout]);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  ocrQueue = task.catch(() => undefined);
  return task;
}

/**
 * Terminates the cached Tesseract OCR worker cleanly (for graceful shutdown or tests).
 */
export async function shutdownOcrWorker(): Promise<void> {
  if (!ocrWorkerPromise) return;
  const pending = ocrWorkerPromise;
  ocrWorkerPromise = null;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    // Ignore shutdown errors.
  }
}
