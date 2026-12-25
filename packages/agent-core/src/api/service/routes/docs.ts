/**
 * Live Markdown Documentation routes:
 * - `GET /v1/docs/manifest` — Ordered navigation tree derived from `.md` YAML frontmatter
 * - `GET /v1/docs/page/:slug` — Serves raw `.md` content with strict path-traversal confinement
 */

import { readdir, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { ApiHttpError, sendJson } from '../middleware.js';
import type {
  AgentApiServiceContext,
  DocsManifestItem,
  DocsManifestResponse,
  DocsPageResponse,
} from '../types.js';

const SAFE_SLUG_PATTERN = /^[a-zA-Z0-9_-]+$/;

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseDocsFrontmatterMeta(slug: string, markdown: string): DocsManifestItem {
  const normalized = markdown.replace(/\r\n/g, '\n');
  let title = slug.replace(/^\d+-/, '').replace(/-/g, ' ');
  let section = 'Documentation';
  let order = 999;
  let description: string | undefined;

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const yamlBlock = normalized.slice(4, endIdx);
      for (const line of yamlBlock.split('\n')) {
        const colonIdx = line.indexOf(':');
        if (colonIdx <= 0) continue;
        const key = line.slice(0, colonIdx).trim();
        const val = unquoteYaml(line.slice(colonIdx + 1));
        if (key === 'title' && val) title = val;
        else if (key === 'section' && val) section = val;
        else if (key === 'description' && val) description = val;
        else if (key === 'order') {
          const num = Number(val);
          if (Number.isFinite(num)) order = num;
        }
      }
    }
  }

  return {
    slug,
    title,
    section,
    order,
    ...(description ? { description } : {}),
  };
}

export async function handleDocsManifestRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const baseDir = path.resolve(ctx.docsDir);
  let entries: string[] = [];
  try {
    entries = await readdir(baseDir);
  } catch {
    throw new ApiHttpError(404, 'Documentation directory is not available.', {
      code: 'docs_dir_not_found',
    });
  }

  const mdFiles = entries.filter((name) => name.endsWith('.md')).sort();
  const items: DocsManifestItem[] = [];

  for (const fileName of mdFiles) {
    const slug = fileName.slice(0, -3);
    if (!SAFE_SLUG_PATTERN.test(slug)) continue;
    const targetPath = path.resolve(baseDir, fileName);
    if (!targetPath.startsWith(baseDir + path.sep)) continue;
    const content = await readFile(targetPath, 'utf8');
    items.push(parseDocsFrontmatterMeta(slug, content));
  }

  items.sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
  const sections = Array.from(new Set(items.map((item) => item.section)));

  const payload: DocsManifestResponse = {
    items,
    sections,
  };
  sendJson(res, 200, payload, corsHeaders);
}

export async function handleDocsPageRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  rawSlug: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  let decodedSlug: string;
  try {
    decodedSlug = decodeURIComponent(rawSlug).trim();
  } catch {
    throw new ApiHttpError(400, 'Malformed documentation slug encoding.', {
      param: 'slug',
      code: 'invalid_docs_slug',
    });
  }

  if (!SAFE_SLUG_PATTERN.test(decodedSlug)) {
    throw new ApiHttpError(
      400,
      'Invalid documentation slug. Only alphanumeric characters, hyphens, and underscores are allowed.',
      { param: 'slug', code: 'invalid_docs_slug' },
    );
  }

  const baseDir = path.resolve(ctx.docsDir);
  const targetPath = path.resolve(baseDir, `${decodedSlug}.md`);
  if (!targetPath.startsWith(baseDir + path.sep)) {
    throw new ApiHttpError(403, 'Access denied outside documentation directory.', {
      param: 'slug',
      code: 'path_traversal_blocked',
    });
  }

  try {
    const content = await readFile(targetPath, 'utf8');
    const payload: DocsPageResponse = {
      slug: decodedSlug,
      content,
    };
    sendJson(res, 200, payload, corsHeaders);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new ApiHttpError(404, `Documentation page "${decodedSlug}" not found.`, {
        param: 'slug',
        code: 'docs_page_not_found',
      });
    }
    throw err;
  }
}
