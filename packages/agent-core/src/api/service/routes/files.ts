/**
 * File upload endpoints:
 * - `POST   /v1/files`           (multipart/form-data or JSON base64)
 * - `GET    /v1/files`           (list staged uploads)
 * - `DELETE /v1/files/:filename` (delete staged upload & extracted dir)
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MAX_UPLOAD_REQUEST_BYTES,
  deleteUploadedFile,
  loadUploadsMeta,
  processAndStageUpload,
} from '../files.js';
import { ApiHttpError, sendJson } from '../middleware.js';
import type { AgentApiServiceContext } from '../types.js';

interface ParsedMultipartFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Buffer;
}

function extractBoundary(contentType: string): string | null {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

function extractMultipartFilename(headerText: string): string | null {
  const extMatch = headerText.match(
    /content-disposition:[^\r\n]*filename\*\s*=\s*(?:utf-8''|UTF-8'')([^;\r\n]+)/i,
  );
  if (extMatch && extMatch[1]) {
    try {
      const decoded = decodeURIComponent(extMatch[1].trim().replace(/^"|"$/g, ''));
      if (decoded.length > 0) return decoded;
    } catch {
      // Fall back to standard filename attribute.
    }
  }

  const quotedMatch = headerText.match(
    /content-disposition:[^\r\n]*\bfilename="((?:\\.|[^"\\])*)"/i,
  );
  if (quotedMatch) {
    return quotedMatch[1]!.replace(/\\(.)/g, '$1');
  }

  const unquotedMatch = headerText.match(
    /content-disposition:[^\r\n]*\bfilename=([^;\r\n]+)/i,
  );
  if (unquotedMatch && unquotedMatch[1]) {
    const val = unquotedMatch[1].trim();
    return val.length > 0 ? val : null;
  }

  return null;
}

function parseMultipartFormData(raw: Buffer, boundary: string): ParsedMultipartFile[] {
  const marker = Buffer.from(`--${boundary}`);
  const crlfSep = Buffer.from('\r\n\r\n');
  const lfSep = Buffer.from('\n\n');
  const files: ParsedMultipartFile[] = [];

  let start = raw.indexOf(marker);
  while (start !== -1) {
    let partStart = start + marker.length;
    if (raw[partStart] === 0x2d && raw[partStart + 1] === 0x2d) {
      // Closing `--boundary--`
      break;
    }
    if (raw[partStart] === 0x0d && raw[partStart + 1] === 0x0a) {
      partStart += 2;
    } else if (raw[partStart] === 0x0a) {
      partStart += 1;
    }
    const nextBoundary = raw.indexOf(marker, partStart);
    if (nextBoundary === -1) break;

    let partEnd = nextBoundary;
    if (raw[partEnd - 2] === 0x0d && raw[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (raw[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    let sepLen = 4;
    let headerEnd = raw.indexOf(crlfSep, partStart);
    const lfHeaderEnd = raw.indexOf(lfSep, partStart);
    if (lfHeaderEnd !== -1 && (headerEnd === -1 || lfHeaderEnd < headerEnd)) {
      headerEnd = lfHeaderEnd;
      sepLen = 2;
    }

    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerText = raw.subarray(partStart, headerEnd).toString('utf8');
      const bodySlice = raw.subarray(headerEnd + sepLen, partEnd);
      const filename = extractMultipartFilename(headerText);
      if (filename !== null && filename.length > 0) {
        if (filename.includes('\0')) {
          throw new ApiHttpError(400, 'Uploaded filename contains invalid null byte.', {
            code: 'invalid_filename',
            param: 'file',
          });
        }
        const mimeMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);
        files.push({
          filename,
          mimeType: mimeMatch ? mimeMatch[1]!.trim() : 'application/octet-stream',
          data: Buffer.from(bodySlice),
        });
      }
    }

    start = nextBoundary;
  }

  return files;
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        req.pause();
        throw new ApiHttpError(
          413,
          `Upload request exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
          { code: 'payload_too_large' },
        );
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    throw new ApiHttpError(400, `Upload stream failed: ${err instanceof Error ? err.message : String(err)}`, {
      code: 'request_read_error',
    });
  }
  return Buffer.concat(chunks);
}

export async function handleUploadFileRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const contentType = String(req.headers['content-type'] ?? '');
  const raw = await readRawBody(req, Math.max(ctx.maxBodyBytes, MAX_UPLOAD_REQUEST_BYTES));

  const env = ctx.engine.env;
  const stateEnv = ctx.engine.stateEnv;

  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const boundary = extractBoundary(contentType);
    if (!boundary) {
      throw new ApiHttpError(400, 'Missing multipart/form-data boundary header.', {
        code: 'invalid_multipart',
      });
    }
    const parsedFiles = parseMultipartFormData(raw, boundary);
    if (parsedFiles.length === 0) {
      throw new ApiHttpError(400, 'No file field found in multipart/form-data request.', {
        code: 'missing_file',
        param: 'file',
      });
    }

    const uploaded = [];
    for (const file of parsedFiles) {
      const ref = await processAndStageUpload({
        filename: file.filename,
        mimeType: file.mimeType,
        data: file.data,
        env,
        stateEnv,
      });
      uploaded.push(ref);
    }

    sendJson(
      res,
      201,
      uploaded.length === 1 ? { file: uploaded[0], files: uploaded } : { files: uploaded },
      corsHeaders,
    );
    return;
  }

  if (contentType.toLowerCase().includes('application/json')) {
    let payload: { filename?: string; mimeType?: string; dataBase64?: string };
    try {
      payload = JSON.parse(raw.toString('utf8')) as typeof payload;
    } catch {
      throw new ApiHttpError(400, 'Malformed JSON body.', { code: 'invalid_json' });
    }
    if (!payload.filename || typeof payload.dataBase64 !== 'string') {
      throw new ApiHttpError(400, 'JSON upload requires "filename" and "dataBase64".', {
        code: 'invalid_upload',
      });
    }
    const cleanB64 = payload.dataBase64.replace(/\s+/g, '');
    if (cleanB64.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64) || cleanB64.length % 4 === 1) {
      throw new ApiHttpError(400, 'Invalid base64 encoding in "dataBase64".', {
        code: 'invalid_base64',
        param: 'dataBase64',
      });
    }
    const data = Buffer.from(cleanB64, 'base64');
    const ref = await processAndStageUpload({
      filename: payload.filename,
      mimeType: payload.mimeType ?? 'application/octet-stream',
      data,
      env,
      stateEnv,
    });
    sendJson(res, 201, { file: ref, files: [ref] }, corsHeaders);
    return;
  }

  throw new ApiHttpError(
    415,
    'Unsupported Content-Type for /v1/files. Use multipart/form-data or application/json.',
    { code: 'unsupported_content_type' },
  );
}

export async function handleListFilesRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const files = await loadUploadsMeta(ctx.engine.stateEnv);
  sendJson(res, 200, { object: 'list', data: files }, corsHeaders);
}

export async function handleDeleteFileRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  filename: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const deleted = await deleteUploadedFile(filename, ctx.engine.env, ctx.engine.stateEnv);
  if (!deleted) {
    throw new ApiHttpError(404, `Uploaded file "${filename}" not found.`, {
      code: 'file_not_found',
      param: 'filename',
    });
  }
  sendJson(res, 200, { deleted: true, filename }, corsHeaders);
}
