/**
 * Managed `worker_threads` client for offloading PDF extraction, page
 * rendering, offline OCR, and Office XML parsing off the main event loop.
 *
 * - Enforces strict per-job timeout (`DEFAULT_DOCUMENT_WORKER_TIMEOUT_MS`).
 * - Terminates hung/crashed workers cleanly and rejects only pending jobs.
 * - Supports both `tsx` (`.ts` dev/tests) and compiled Node (`dist/*.js`).
 * - Falls back safely in-process ONLY if worker thread spawning itself is
 *   unavailable in a restricted runtime environment.
 */

import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  extractOfficeDocumentText,
  type OfficeExtractResult,
} from './documentExtract.js';
import type {
  DocumentWorkerRequest,
  DocumentWorkerResponse,
} from './documentWorkerEntry.js';
import {
  extractPdfTextWithPdfJs,
  ocrImageBuffer,
  renderPdfPagesToPng,
  type OcrResult,
  type PdfJsTextResult,
  type PdfRenderResult,
  type UtilityFailure,
} from './pdfAndOcr.js';

export const DEFAULT_DOCUMENT_WORKER_TIMEOUT_MS = 30_000;
export const DEFAULT_DOCUMENT_WORKER_IDLE_MS = 1_500;

interface PendingJob {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

let workerInstance: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleShutdown(): void {
  clearIdleTimer();
  if (pendingJobs.size > 0 || !workerInstance) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pendingJobs.size > 0 || !workerInstance) return;
    const current = workerInstance;
    workerInstance = null;
    void current.terminate().catch(() => undefined);
  }, DEFAULT_DOCUMENT_WORKER_IDLE_MS);
  idleTimer.unref?.();
}

function resolveWorkerEntry(): { readonly url: URL; readonly isTs: boolean } | null {
  try {
    const jsUrl = new URL('./documentWorkerEntry.js', import.meta.url);
    if (fs.existsSync(fileURLToPath(jsUrl))) {
      return { url: jsUrl, isTs: false };
    }
    const tsUrl = new URL('./documentWorkerEntry.ts', import.meta.url);
    if (fs.existsSync(fileURLToPath(tsUrl))) {
      return { url: tsUrl, isTs: true };
    }
    return null;
  } catch {
    return null;
  }
}

function failAllPending(reason: string): void {
  for (const [, job] of pendingJobs) {
    clearTimeout(job.timer);
    job.reject(new Error(reason));
  }
  pendingJobs.clear();
}

function getOrCreateWorker(): Worker | null {
  if (workerInstance) return workerInstance;
  const entry = resolveWorkerEntry();
  if (!entry) return null;

  try {
    const worker = new Worker(entry.url, {
      execArgv: entry.isTs ? ['--import', 'tsx'] : [],
    });
    worker.unref();
    worker.on('message', (msg: DocumentWorkerResponse) => {
      const pending = pendingJobs.get(msg.id);
      if (!pending) return;
      pendingJobs.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.reason));
      }
      if (pendingJobs.size === 0) {
        scheduleIdleShutdown();
      }
    });
    worker.on('error', (err) => {
      if (workerInstance === worker) {
        workerInstance = null;
        clearIdleTimer();
      }
      failAllPending(`Document worker error: ${err instanceof Error ? err.message : String(err)}`);
    });
    worker.on('exit', (code) => {
      if (workerInstance === worker) {
        workerInstance = null;
        clearIdleTimer();
      }
      if (pendingJobs.size > 0) {
        failAllPending(`Document worker exited unexpectedly (code ${code}).`);
      }
    });
    workerInstance = worker;
    return worker;
  } catch {
    return null;
  }
}

async function runInWorker<T>(
  buildRequest: (id: number) => DocumentWorkerRequest,
  timeoutMs: number,
  fallback: () => Promise<T> | T,
): Promise<T> {
  const worker = getOrCreateWorker();
  if (!worker) {
    return await fallback();
  }

  clearIdleTimer();
  const id = nextJobId++;
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingJobs.has(id)) {
        pendingJobs.delete(id);
        // Terminate hung worker so it cannot starve subsequent document jobs.
        const current = workerInstance;
        if (current === worker) {
          workerInstance = null;
        }
        void worker.terminate().catch(() => undefined);
        failAllPending(`Document worker timed out after ${timeoutMs}ms.`);
        reject(new Error(`Document processing timed out after ${timeoutMs}ms.`));
      }
    }, timeoutMs);
    timer.unref?.();

    pendingJobs.set(id, {
      resolve: (val) => resolve(val as T),
      reject,
      timer,
    });
    worker.postMessage(buildRequest(id));
  });
}

export async function extractPdfTextInWorker(
  buffer: Buffer,
  options: { readonly timeoutMs?: number; readonly maxPages?: number } = {},
): Promise<PdfJsTextResult | UtilityFailure> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOCUMENT_WORKER_TIMEOUT_MS;
  try {
    const copy = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();
    return await runInWorker<PdfJsTextResult | UtilityFailure>(
      (id) => ({ id, op: 'extractPdfText', buffer: copy, maxPages: options.maxPages }),
      timeoutMs,
      () => extractPdfTextWithPdfJs(buffer, { maxPages: options.maxPages }),
    );
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function renderPdfPagesInWorker(
  buffer: Buffer,
  startPage: number,
  endPage: number,
  options: { readonly scale?: number; readonly timeoutMs?: number } = {},
): Promise<PdfRenderResult | UtilityFailure> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOCUMENT_WORKER_TIMEOUT_MS;
  try {
    const copy = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();
    return await runInWorker<PdfRenderResult | UtilityFailure>(
      (id) => ({ id, op: 'renderPdfPages', buffer: copy, startPage, endPage, scale: options.scale }),
      timeoutMs,
      () => renderPdfPagesToPng(buffer, startPage, endPage, { scale: options.scale }),
    );
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function ocrImageInWorker(
  buffer: Buffer,
  options: { readonly timeoutMs?: number } = {},
): Promise<OcrResult | UtilityFailure> {
  const timeoutMs = options.timeoutMs ?? 25_000;
  try {
    const copy = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();
    return await runInWorker<OcrResult | UtilityFailure>(
      (id) => ({ id, op: 'ocrImage', buffer: copy, timeoutMs }),
      timeoutMs + 5_000,
      () => ocrImageBuffer(buffer, { timeoutMs }),
    );
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function extractOfficeTextInWorker(
  buffer: Buffer,
  extOrFilename: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<OfficeExtractResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  try {
    const copy = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();
    return await runInWorker<OfficeExtractResult>(
      (id) => ({ id, op: 'extractOfficeText', buffer: copy, extOrFilename }),
      timeoutMs,
      () => extractOfficeDocumentText(buffer, extOrFilename),
    );
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function shutdownDocumentWorker(): Promise<void> {
  clearIdleTimer();
  const current = workerInstance;
  workerInstance = null;
  if (!current) return;
  failAllPending('Document worker shut down.');
  await current.terminate().catch(() => undefined);
}
