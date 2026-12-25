/**
 * Loads raw `.md` files dynamically from the API service (`/v1/docs/manifest`
 * & `/v1/docs/page/:slug`) and falls back gracefully to Vite bundled raw
 * `.md` assets so standalone static builds work cleanly offline.
 */

import {
  parseMarkdownDocument,
  type DocMeta,
  type ParsedDocPage,
} from './docsParser.ts';

export type DocsSourceMode = 'live-api' | 'static-bundle';

export interface LoadedDocsCollection {
  readonly source: DocsSourceMode;
  readonly pages: readonly ParsedDocPage[];
  readonly sections: readonly string[];
}

const rawBundledModules = import.meta.glob<string>('../../content/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export function loadStaticFallbackDocs(): LoadedDocsCollection {
  const pages: ParsedDocPage[] = [];

  for (const [filePath, rawContent] of Object.entries(rawBundledModules)) {
    const fileName = filePath.split('/').pop() ?? '';
    if (!fileName.endsWith('.md')) continue;
    const slug = fileName.slice(0, -3);
    pages.push(parseMarkdownDocument(slug, rawContent));
  }

  pages.sort((a, b) => a.meta.order - b.meta.order || a.slug.localeCompare(b.slug));
  const sections = Array.from(new Set(pages.map((p) => p.meta.section)));

  return {
    source: 'static-bundle',
    pages,
    sections,
  };
}

export async function loadDocumentation(apiKey?: string): Promise<LoadedDocsCollection> {
  const headers: Record<string, string> = {};
  if (apiKey && apiKey.trim().length > 0) {
    headers.authorization = `Bearer ${apiKey.trim()}`;
  }

  try {
    const manifestRes = await fetch('/v1/docs/manifest', { headers });
    if (!manifestRes.ok) {
      return loadStaticFallbackDocs();
    }
    const manifest = (await manifestRes.json()) as {
      readonly items?: readonly DocMeta[];
    };
    if (!Array.isArray(manifest.items) || manifest.items.length === 0) {
      return loadStaticFallbackDocs();
    }

    const fetchedPages = await Promise.all(
      manifest.items.map(async (item) => {
        const res = await fetch(`/v1/docs/page/${encodeURIComponent(item.slug)}`, {
          headers,
        });
        if (!res.ok) {
          throw new Error(`Failed loading ${item.slug}`);
        }
        const json = (await res.json()) as { readonly slug: string; readonly content: string };
        return parseMarkdownDocument(json.slug, json.content);
      }),
    );

    fetchedPages.sort((a, b) => a.meta.order - b.meta.order || a.slug.localeCompare(b.slug));
    const sections = Array.from(new Set(fetchedPages.map((p) => p.meta.section)));

    return {
      source: 'live-api',
      pages: fetchedPages,
      sections,
    };
  } catch {
    return loadStaticFallbackDocs();
  }
}
