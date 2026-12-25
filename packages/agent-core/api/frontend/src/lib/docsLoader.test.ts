import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractHeadingsToc,
  parseFrontmatterAndBody,
  parseMarkdownDocument,
  sanitizeLinkHref,
  searchDocs,
  tokenizeCodeLine,
} from './docsParser.ts';

test('parseFrontmatterAndBody extracts metadata cleanly and strips raw YAML block', () => {
  const md = [
    '---',
    'title: "Chat Completions"',
    'section: Core API',
    'order: 3',
    'description: Run autonomous tool loops over HTTP.',
    '---',
    '',
    '# Chat Completions',
    '',
    'Hello API.',
  ].join('\n');

  const parsed = parseFrontmatterAndBody('03-chat-completions', md);
  assert.equal(parsed.meta.title, 'Chat Completions');
  assert.equal(parsed.meta.section, 'Core API');
  assert.equal(parsed.meta.order, 3);
  assert.equal(parsed.meta.description, 'Run autonomous tool loops over HTTP.');
  assert.equal(parsed.body.startsWith('# Chat Completions'), true);
  assert.equal(parsed.body.includes('order: 3'), false);
});

test('extractHeadingsToc ignores fenced code headings and deduplicates duplicate anchors', () => {
  const body = [
    '# Title',
    '## Overview',
    '```bash',
    '# comment inside bash should not appear in TOC',
    '```',
    '## Overview',
    '### Request Shape',
  ].join('\n');

  const toc = extractHeadingsToc(body);
  assert.deepEqual(
    toc.map((h) => ({ id: h.id, level: h.level, text: h.text })),
    [
      { id: 'overview', level: 2, text: 'Overview' },
      { id: 'overview-2', level: 2, text: 'Overview' },
      { id: 'request-shape', level: 3, text: 'Request Shape' },
    ],
  );
});

test('sanitizeLinkHref allows safe http/https/relative/hash URLs and rejects javascript/data schemes', () => {
  assert.equal(sanitizeLinkHref('https://example.com/docs'), 'https://example.com/docs');
  assert.equal(sanitizeLinkHref('/v1/models'), '/v1/models');
  assert.equal(sanitizeLinkHref('#streaming'), '#streaming');
  assert.equal(sanitizeLinkHref('javascript:alert(1)'), null);
  assert.equal(sanitizeLinkHref('data:text/html,<script>alert(1)</script>'), null);
});

test('searchDocs ranks title, headings, and body snippets accurately', () => {
  const pages = [
    parseMarkdownDocument(
      '01-quickstart',
      '---\ntitle: Quickstart\nsection: Start\norder: 1\n---\n# Quickstart\nBoot server.',
    ),
    parseMarkdownDocument(
      '08-heartbeat',
      '---\ntitle: Heartbeat & Memory\nsection: Ops\norder: 8\n---\n# Heartbeat\nRuns gated autoDream consolidation.',
    ),
  ];

  const hits = searchDocs(pages, 'heartbeat');
  assert.equal(hits[0]?.slug, '08-heartbeat');
  assert.ok((hits[0]?.score ?? 0) > 50);

  const tokens = tokenizeCodeLine('const x = "ok"; // hi', 'typescript');
  assert.equal(tokens.some((t) => t.kind === 'kw' && t.value === 'const'), true);
  assert.equal(tokens.some((t) => t.kind === 'str' && t.value === '"ok"'), true);
  assert.equal(tokens.some((t) => t.kind === 'com'), true);
});
