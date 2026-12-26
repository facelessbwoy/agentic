import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, parseJsonResponse, uploadFile } from './api.ts';

describe('web api client JSON & upload resilience', () => {
  it('throws a clear ApiError instead of SyntaxError when HTML is returned with 200 OK', async () => {
    const htmlRes = new Response('<!doctype html><html><body>SPA</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });

    await assert.rejects(
      () => parseJsonResponse(htmlRes, '/v1/files'),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.match(err.message, /HTML page instead of JSON/i);
        assert.doesNotMatch(err.message, /Unexpected token/i);
        return true;
      },
    );
  });

  it('automatically falls back to JSON base64 upload when multipart receives HTML', async () => {
    const originalFetch = globalThis.fetch;
    let callCount = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      callCount++;
      if (callCount === 1) {
        assert.ok(init?.body instanceof FormData);
        return new Response('<!doctype html><html><body>Proxy blocked multipart</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      assert.equal(typeof init?.body, 'string');
      const payload = JSON.parse(init!.body as string) as {
        filename: string;
        mimeType: string;
        dataBase64: string;
      };
      assert.equal(payload.filename, 'Wakisha Physics 2026.pdf');
      assert.equal(payload.mimeType, 'application/pdf');
      assert.equal(Buffer.from(payload.dataBase64, 'base64').toString('utf8'), '%PDF-1.4\n%%EOF\n');

      return new Response(
        JSON.stringify({
          file: {
            id: 'file_test123',
            filename: 'Wakisha_Physics_2026.pdf',
            originalName: 'Wakisha Physics 2026.pdf',
            path: 'uploads/Wakisha_Physics_2026.pdf',
            mimeType: 'application/pdf',
            category: 'pdf',
            formatLabel: 'SCANNED PDF',
            sizeBytes: 15,
            uploadedAt: Date.now(),
            pageCount: 1,
            isScanned: true,
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const file = new File(['%PDF-1.4\n%%EOF\n'], 'Wakisha Physics 2026.pdf', {
        type: 'application/pdf',
      });
      const uploaded = await uploadFile(file);
      assert.equal(callCount, 2);
      assert.equal(uploaded.originalName, 'Wakisha Physics 2026.pdf');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects oversized uploads client-side before sending', async () => {
    const oversized = {
      name: 'Huge.pdf',
      type: 'application/pdf',
      size: 21 * 1024 * 1024,
    } as File;

    await assert.rejects(
      () => uploadFile(oversized),
      (err: unknown) => err instanceof ApiError && err.status === 413 && /20 MB/i.test(err.message),
    );
  });
});
