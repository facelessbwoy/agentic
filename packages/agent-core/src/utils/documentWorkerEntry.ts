/**
 * Dedicated Node.js `worker_threads` entry point for CPU-intensive PDF text
 * extraction, scanned-page rasterization, offline OCR, and Office XML parsing.
 *
 * Isolates heavy parsing/rendering off the main server event loop so WhatsApp
 * socket heartbeats, streaming replies, and HTTP requests never stall.
 */

import { parentPort } from 'node:worker_threads';
import { extractOfficeDocumentText } from './documentExtract.js';
import {
  extractPdfTextWithPdfJs,
  ocrImageBuffer,
  renderPdfPagesToPng,
  shutdownOcrWorker,
} from './pdfAndOcr.js';

export type DocumentWorkerRequest =
  | {
      readonly id: number;
      readonly op: 'extractPdfText';
      readonly buffer: Uint8Array;
      readonly maxPages?: number;
    }
  | {
      readonly id: number;
      readonly op: 'renderPdfPages';
      readonly buffer: Uint8Array;
      readonly startPage: number;
      readonly endPage: number;
      readonly scale?: number;
    }
  | {
      readonly id: number;
      readonly op: 'ocrImage';
      readonly buffer: Uint8Array;
      readonly timeoutMs?: number;
    }
  | {
      readonly id: number;
      readonly op: 'extractOfficeText';
      readonly buffer: Uint8Array;
      readonly extOrFilename: string;
    }
  | {
      readonly id: number;
      readonly op: 'shutdown';
    };

export type DocumentWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly reason: string };

if (parentPort) {
  const port = parentPort;
  port.on('message', async (req: DocumentWorkerRequest) => {
    try {
      if (req.op === 'shutdown') {
        await shutdownOcrWorker();
        port.postMessage({ id: req.id, ok: true, result: null } satisfies DocumentWorkerResponse);
        return;
      }
      if (req.op === 'extractPdfText') {
        const res = await extractPdfTextWithPdfJs(Buffer.from(req.buffer), {
          maxPages: req.maxPages,
        });
        port.postMessage({ id: req.id, ok: true, result: res } satisfies DocumentWorkerResponse);
        return;
      }
      if (req.op === 'renderPdfPages') {
        const res = await renderPdfPagesToPng(
          Buffer.from(req.buffer),
          req.startPage,
          req.endPage,
          { scale: req.scale },
        );
        port.postMessage({ id: req.id, ok: true, result: res } satisfies DocumentWorkerResponse);
        return;
      }
      if (req.op === 'ocrImage') {
        const res = await ocrImageBuffer(Buffer.from(req.buffer), {
          timeoutMs: req.timeoutMs,
        });
        port.postMessage({ id: req.id, ok: true, result: res } satisfies DocumentWorkerResponse);
        return;
      }
      if (req.op === 'extractOfficeText') {
        const res = extractOfficeDocumentText(Buffer.from(req.buffer), req.extOrFilename);
        port.postMessage({ id: req.id, ok: true, result: res } satisfies DocumentWorkerResponse);
        return;
      }
      port.postMessage({
        id: (req as { id: number }).id,
        ok: false,
        reason: 'Unknown document worker operation.',
      } satisfies DocumentWorkerResponse);
    } catch (err) {
      port.postMessage({
        id: req.id,
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      } satisfies DocumentWorkerResponse);
    }
  });
}
