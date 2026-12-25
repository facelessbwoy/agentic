/**
 * Multi-marketplace skill discovery and installation engine supporting:
 * - `product`: Built-in `@harness/agent-core` skills + optional `PRODUCT_SKILLS_MARKETPLACE_URL` feed
 * - `claude`: Anthropic/Claude skills GitHub repository (`anthropics/skills`, branch `main`)
 * - `openai`: OpenAI Codex/ChatGPT skills GitHub repository (`openai/skills`, branch `main`)
 *
 * Includes 15-minute TTL tree caching, SSRF guards for external feeds, path
 * traversal protection, file count/size caps, and live hot-registration into
 * `ExtensionRegistry`.
 */

import type { SkillDefinition } from '../../types/skills.js';
import type { ExecutionEnvironment } from '../../types/tools.js';
import { DEFAULT_SKILLS_DIR } from './loader.js';
import { parseSkillMarkdown } from './parser.js';
import {
  BUILT_IN_PRODUCT_SKILLS,
  getBuiltInProductSkill,
} from './productSkills.js';

export type SkillMarketplaceSourceId = 'product' | 'claude' | 'openai';

export const MARKETPLACE_SOURCE_IDS: readonly SkillMarketplaceSourceId[] = [
  'product',
  'claude',
  'openai',
] as const;

export const DEFAULT_TREE_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_MAX_PACKAGE_FILES = 25;
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024; // 256 KB
export const DEFAULT_MAX_PACKAGE_BYTES = 1024 * 1024; // 1 MB

export interface MarketplaceSkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: SkillMarketplaceSourceId;
  readonly argumentHint?: string;
  readonly tags?: readonly string[];
  readonly version?: string;
  readonly repository?: string;
  readonly path?: string;
  readonly installed?: boolean;
}

export interface MarketplaceSkillPackage {
  readonly id: string;
  readonly name: string;
  readonly source: SkillMarketplaceSourceId;
  readonly skillMarkdown: string;
  readonly files: Readonly<Record<string, string>>;
  readonly origin?: string;
}

export interface MarketplaceSearchOptions {
  readonly query?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface SkillMarketplaceSource {
  readonly id: SkillMarketplaceSourceId;
  readonly displayName: string;
  search(options?: MarketplaceSearchOptions): Promise<MarketplaceSkillSummary[]>;
  fetchPackage(skillId: string, signal?: AbortSignal): Promise<MarketplaceSkillPackage>;
}

export interface InstalledMarketplaceSkillResult {
  readonly skill: SkillDefinition;
  readonly source: SkillMarketplaceSourceId;
  readonly installDir: string;
  readonly filesWritten: readonly string[];
}

export interface SkillRegistryTarget {
  registerSkill(skill: SkillDefinition): unknown;
  getSkill?(nameOrTrigger: string): SkillDefinition | undefined;
}

export function sanitizeSkillFolderName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid skill name "${raw}".`);
  }
  return cleaned;
}

function assertSafeRelativeFilePath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').trim();
  if (!normalized) {
    throw new Error('Empty relative file path in skill package.');
  }
  if (normalized.includes('\0')) {
    throw new Error(`Invalid null byte in skill file path "${relPath}".`);
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Absolute file path "${relPath}" is not permitted in skill package.`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe path segment in skill file path "${relPath}".`);
    }
  }
  return normalized;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true;
  }

  return false;
}

function validateMarketplaceFeedUrl(rawUrl: string, allowPrivate = false): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported marketplace URL scheme "${parsed.protocol}".`);
  }
  if (!allowPrivate && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(`Private or loopback marketplace host "${parsed.hostname}" is blocked.`);
  }
  return parsed.toString();
}

function matchesQuery(summary: MarketplaceSkillSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    summary.id,
    summary.name,
    summary.description,
    ...(summary.tags ?? []),
  ]
    .join(' ')
    .toLowerCase();
  return q.split(/\s+/).every((token) => haystack.includes(token));
}

function scoreMatch(summary: MarketplaceSkillSummary, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  let score = 0;
  if (summary.id.toLowerCase() === q || summary.name.toLowerCase() === q) score += 100;
  if (summary.id.toLowerCase().includes(q) || summary.name.toLowerCase().includes(q)) score += 30;
  if (summary.description.toLowerCase().includes(q)) score += 10;
  if (summary.tags?.some((t) => t.toLowerCase().includes(q))) score += 15;
  return score;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (nextIdx < items.length) {
        const current = nextIdx++;
        results[current] = await fn(items[current]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export interface HttpMarketplaceFeedEntry {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly argumentHint?: string;
  readonly tags?: readonly string[];
  readonly version?: string;
  readonly markdown?: string;
  readonly url?: string;
  readonly files?: Readonly<Record<string, string>>;
}

export interface HttpMarketplaceSourceOptions {
  readonly feedUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly allowPrivateUrls?: boolean;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

export class HttpMarketplaceSource implements SkillMarketplaceSource {
  public readonly id: SkillMarketplaceSourceId = 'product';
  public readonly displayName = 'Product HTTP Marketplace Feed';
  private readonly feedUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly allowPrivateUrls: boolean;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private cachedEntries: HttpMarketplaceFeedEntry[] | null = null;
  private cacheExpiresAt = 0;

  public constructor(options: HttpMarketplaceSourceOptions) {
    this.allowPrivateUrls = options.allowPrivateUrls ?? false;
    this.feedUrl = validateMarketplaceFeedUrl(options.feedUrl, this.allowPrivateUrls);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_TREE_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private async loadFeed(signal?: AbortSignal): Promise<HttpMarketplaceFeedEntry[]> {
    if (this.cachedEntries && this.now() < this.cacheExpiresAt) {
      return this.cachedEntries;
    }
    const res = await this.fetchImpl(this.feedUrl, {
      headers: { accept: 'application/json' },
      signal,
    });
    if (!res.ok) {
      throw new Error(`Product marketplace feed returned HTTP ${res.status}.`);
    }
    const payload = (await res.json()) as unknown;
    const rawList = Array.isArray(payload)
      ? payload
      : typeof payload === 'object' && payload !== null && Array.isArray((payload as { skills?: unknown }).skills)
        ? (payload as { skills: unknown[] }).skills
        : [];

    const entries: HttpMarketplaceFeedEntry[] = [];
    for (const item of rawList) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
      entries.push({
        id: rec.id.trim(),
        name: typeof rec.name === 'string' ? rec.name.trim() : undefined,
        description: typeof rec.description === 'string' ? rec.description.trim() : undefined,
        argumentHint: typeof rec.argumentHint === 'string' ? rec.argumentHint.trim() : undefined,
        tags: Array.isArray(rec.tags)
          ? rec.tags.filter((t): t is string => typeof t === 'string')
          : undefined,
        version: typeof rec.version === 'string' ? rec.version.trim() : undefined,
        markdown: typeof rec.markdown === 'string' ? rec.markdown : undefined,
        url: typeof rec.url === 'string' ? rec.url.trim() : undefined,
        files:
          typeof rec.files === 'object' && rec.files !== null && !Array.isArray(rec.files)
            ? (rec.files as Record<string, string>)
            : undefined,
      });
    }

    this.cachedEntries = entries;
    this.cacheExpiresAt = this.now() + this.cacheTtlMs;
    return entries;
  }

  public async search(options: MarketplaceSearchOptions = {}): Promise<MarketplaceSkillSummary[]> {
    const entries = await this.loadFeed(options.signal);
    const query = options.query ?? '';
    const summaries: MarketplaceSkillSummary[] = entries
      .map((entry) => ({
        id: entry.id,
        name: entry.name ?? entry.id,
        description: entry.description ?? `Skill from product marketplace feed: ${entry.id}`,
        source: 'product' as const,
        argumentHint: entry.argumentHint,
        tags: entry.tags,
        version: entry.version,
        repository: this.feedUrl,
      }))
      .filter((s) => matchesQuery(s, query))
      .sort((a, b) => scoreMatch(b, query) - scoreMatch(a, query) || a.name.localeCompare(b.name));

    return options.limit && options.limit > 0 ? summaries.slice(0, options.limit) : summaries;
  }

  public async fetchPackage(
    skillId: string,
    signal?: AbortSignal,
  ): Promise<MarketplaceSkillPackage> {
    const entries = await this.loadFeed(signal);
    const key = skillId.trim().toLowerCase();
    const entry = entries.find(
      (e) => e.id.toLowerCase() === key || (e.name?.toLowerCase() ?? '') === key,
    );
    if (!entry) {
      throw new Error(`Skill "${skillId}" not found in product marketplace feed.`);
    }

    let skillMarkdown = entry.markdown;
    if (!skillMarkdown && entry.url) {
      const safeUrl = validateMarketplaceFeedUrl(entry.url, this.allowPrivateUrls);
      const res = await this.fetchImpl(safeUrl, { signal });
      if (!res.ok) {
        throw new Error(`Failed to fetch skill "${skillId}" from ${safeUrl} (HTTP ${res.status}).`);
      }
      skillMarkdown = await res.text();
    }
    if (!skillMarkdown) {
      throw new Error(`Skill "${skillId}" in product marketplace feed has no markdown or url.`);
    }

    const files: Record<string, string> = {};
    if (entry.files) {
      for (const [rawPath, content] of Object.entries(entry.files)) {
        const safePath = assertSafeRelativeFilePath(rawPath);
        if (typeof content === 'string') {
          files[safePath] = content;
        }
      }
    }

    return {
      id: entry.id,
      name: entry.name ?? entry.id,
      source: 'product',
      skillMarkdown,
      files,
      origin: this.feedUrl,
    };
  }
}

export interface BuiltInProductMarketplaceOptions {
  readonly feedUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly allowPrivateUrls?: boolean;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

export class BuiltInProductMarketplaceSource implements SkillMarketplaceSource {
  public readonly id: SkillMarketplaceSourceId = 'product';
  public readonly displayName = 'Product Marketplace';
  private readonly extraFeed?: HttpMarketplaceSource;

  public constructor(options: BuiltInProductMarketplaceOptions = {}) {
    if (options.feedUrl && options.feedUrl.trim().length > 0) {
      this.extraFeed = new HttpMarketplaceSource({
        feedUrl: options.feedUrl.trim(),
        fetchImpl: options.fetchImpl,
        allowPrivateUrls: options.allowPrivateUrls,
        cacheTtlMs: options.cacheTtlMs,
        now: options.now,
      });
    }
  }

  public async search(options: MarketplaceSearchOptions = {}): Promise<MarketplaceSkillSummary[]> {
    const query = options.query ?? '';
    const builtIn: MarketplaceSkillSummary[] = BUILT_IN_PRODUCT_SKILLS.map((entry) => ({
      id: entry.id,
      name: entry.definition.frontmatter.name,
      description: entry.definition.frontmatter.description,
      source: 'product' as const,
      argumentHint: entry.definition.frontmatter.argumentHint,
      tags: entry.definition.frontmatter.tags,
      version: entry.definition.frontmatter.version,
      repository: 'built-in',
      path: `product://${entry.id}`,
    }));

    const combined = [...builtIn];
    if (this.extraFeed) {
      try {
        const feedResults = await this.extraFeed.search({ query, signal: options.signal });
        const seen = new Set(combined.map((s) => s.id.toLowerCase()));
        for (const item of feedResults) {
          if (!seen.has(item.id.toLowerCase())) {
            combined.push(item);
            seen.add(item.id.toLowerCase());
          }
        }
      } catch {
        // Keep built-in skills available even if optional external feed is unreachable.
      }
    }

    const filtered = combined
      .filter((s) => matchesQuery(s, query))
      .sort((a, b) => scoreMatch(b, query) - scoreMatch(a, query) || a.name.localeCompare(b.name));

    return options.limit && options.limit > 0 ? filtered.slice(0, options.limit) : filtered;
  }

  public async fetchPackage(
    skillId: string,
    signal?: AbortSignal,
  ): Promise<MarketplaceSkillPackage> {
    const builtIn = getBuiltInProductSkill(skillId);
    if (builtIn) {
      return {
        id: builtIn.id,
        name: builtIn.definition.frontmatter.name,
        source: 'product',
        skillMarkdown: builtIn.markdown,
        files: { ...(builtIn.files ?? {}) },
        origin: `product://${builtIn.id}`,
      };
    }
    if (this.extraFeed) {
      return this.extraFeed.fetchPackage(skillId, signal);
    }
    throw new Error(`Product skill "${skillId}" not found.`);
  }
}

interface GitHubTreeEntry {
  readonly path: string;
  readonly type: string;
  readonly size?: number;
}

interface DiscoveredGitHubSkill {
  readonly id: string;
  readonly dirPath: string;
  readonly skillMdPath: string;
  readonly files: readonly GitHubTreeEntry[];
}

export interface GitHubSkillsMarketplaceOptions {
  readonly id: Exclude<SkillMarketplaceSourceId, 'product'>;
  readonly displayName: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch?: string;
  readonly fetchImpl?: typeof fetch;
  readonly token?: string;
  readonly cacheTtlMs?: number;
  readonly maxPackageFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxPackageBytes?: number;
  readonly now?: () => number;
}

export class GitHubSkillsMarketplaceSource implements SkillMarketplaceSource {
  public readonly id: Exclude<SkillMarketplaceSourceId, 'product'>;
  public readonly displayName: string;
  public readonly owner: string;
  public readonly repo: string;
  public readonly branch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly token?: string;
  private readonly cacheTtlMs: number;
  private readonly maxPackageFiles: number;
  private readonly maxFileBytes: number;
  private readonly maxPackageBytes: number;
  private readonly now: () => number;

  private cachedSkills: DiscoveredGitHubSkill[] | null = null;
  private cacheExpiresAt = 0;
  private readonly summaryCache = new Map<string, MarketplaceSkillSummary>();

  public constructor(options: GitHubSkillsMarketplaceOptions) {
    this.id = options.id;
    this.displayName = options.displayName;
    this.owner = options.owner;
    this.repo = options.repo;
    this.branch = options.branch ?? 'main';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.token = options.token?.trim() || undefined;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_TREE_CACHE_TTL_MS;
    this.maxPackageFiles = options.maxPackageFiles ?? DEFAULT_MAX_PACKAGE_FILES;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxPackageBytes = options.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  private buildGitHubHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'agent-core-skills-marketplace/1.0',
    };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private encodeRepoPath(repoPath: string): string {
    return repoPath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
  }

  private buildRawUrl(repoPath: string): string {
    return `https://raw.githubusercontent.com/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/${encodeURIComponent(this.branch)}/${this.encodeRepoPath(repoPath)}`;
  }

  private async fetchTree(signal?: AbortSignal): Promise<DiscoveredGitHubSkill[]> {
    if (this.cachedSkills && this.now() < this.cacheExpiresAt) {
      return this.cachedSkills;
    }

    const treeUrl = `https://api.github.com/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/git/trees/${encodeURIComponent(this.branch)}?recursive=1`;
    const res = await this.fetchImpl(treeUrl, {
      headers: this.buildGitHubHeaders(),
      signal,
    });
    if (!res.ok) {
      throw new Error(
        `GitHub marketplace "${this.owner}/${this.repo}" returned HTTP ${res.status}.`,
      );
    }

    const json = (await res.json()) as { tree?: unknown };
    const entries: GitHubTreeEntry[] = Array.isArray(json.tree)
      ? json.tree
          .filter(
            (e): e is Record<string, unknown> =>
              typeof e === 'object' && e !== null && typeof (e as { path?: unknown }).path === 'string',
          )
          .map((e) => ({
            path: String(e.path),
            type: String(e.type ?? 'blob'),
            size: typeof e.size === 'number' ? e.size : undefined,
          }))
      : [];

    const blobs = entries.filter((e) => e.type === 'blob');
    const skillMdEntries = blobs.filter((e) => /(?:^|\/)SKILL\.md$/i.test(e.path));

    const discovered: DiscoveredGitHubSkill[] = [];
    const seenIds = new Set<string>();

    for (const entry of skillMdEntries) {
      const normalized = entry.path.replace(/\\/g, '/');
      const slashIdx = normalized.lastIndexOf('/');
      const dirPath = slashIdx > 0 ? normalized.slice(0, slashIdx) : '';
      const dirName = dirPath.split('/').filter(Boolean).pop();
      if (!dirName) continue;

      let skillId: string;
      try {
        skillId = sanitizeSkillFolderName(dirName);
      } catch {
        continue;
      }
      if (seenIds.has(skillId)) continue;
      seenIds.add(skillId);

      const prefix = dirPath ? `${dirPath}/` : '';
      const dirFiles = blobs.filter(
        (b) => b.path.startsWith(prefix) && b.path.toLowerCase() !== normalized.toLowerCase(),
      );

      discovered.push({
        id: skillId,
        dirPath,
        skillMdPath: normalized,
        files: dirFiles,
      });
    }

    discovered.sort((a, b) => a.id.localeCompare(b.id));
    this.cachedSkills = discovered;
    this.cacheExpiresAt = this.now() + this.cacheTtlMs;
    this.summaryCache.clear();
    return discovered;
  }

  private async fetchRawText(repoPath: string, signal?: AbortSignal): Promise<string> {
    const res = await this.fetchImpl(this.buildRawUrl(repoPath), {
      headers: { 'user-agent': 'agent-core-skills-marketplace/1.0' },
      signal,
    });
    if (!res.ok) {
      throw new Error(
        `Failed to fetch "${repoPath}" from ${this.owner}/${this.repo} (HTTP ${res.status}).`,
      );
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > this.maxFileBytes) {
      throw new Error(`File "${repoPath}" exceeded max allowed size (${this.maxFileBytes} bytes).`);
    }
    return text;
  }

  private async getSummary(
    entry: DiscoveredGitHubSkill,
    signal?: AbortSignal,
  ): Promise<MarketplaceSkillSummary> {
    const cached = this.summaryCache.get(entry.id);
    if (cached) return cached;

    try {
      const markdown = await this.fetchRawText(entry.skillMdPath, signal);
      const parsed = parseSkillMarkdown(markdown, {
        source: this.id,
        fallbackName: entry.id,
      });
      const summary: MarketplaceSkillSummary = {
        id: entry.id,
        name: parsed.frontmatter.name,
        description: parsed.frontmatter.description,
        source: this.id,
        argumentHint: parsed.frontmatter.argumentHint,
        tags: parsed.frontmatter.tags,
        version: parsed.frontmatter.version,
        repository: `${this.owner}/${this.repo}`,
        path: entry.skillMdPath,
      };
      this.summaryCache.set(entry.id, summary);
      return summary;
    } catch {
      const fallback: MarketplaceSkillSummary = {
        id: entry.id,
        name: entry.id,
        description: `Skill from ${this.owner}/${this.repo} (${entry.dirPath}).`,
        source: this.id,
        repository: `${this.owner}/${this.repo}`,
        path: entry.skillMdPath,
      };
      return fallback;
    }
  }

  public async search(options: MarketplaceSearchOptions = {}): Promise<MarketplaceSkillSummary[]> {
    const all = await this.fetchTree(options.signal);
    const query = (options.query ?? '').trim().toLowerCase();
    const tokens = query ? query.split(/\s+/) : [];
    const limit = options.limit && options.limit > 0 ? options.limit : 12;

    // Prioritize entries whose id/path matches the query directly so we fetch
    // minimal raw SKILL.md files when browsing large repos.
    const candidates =
      tokens.length === 0
        ? all.slice(0, limit)
        : all
            .filter((entry) => {
              const target = `${entry.id} ${entry.dirPath}`.toLowerCase();
              return tokens.every((t) => target.includes(t));
            })
            .slice(0, limit);

    const summaries = await mapWithConcurrency(candidates, 6, (entry) =>
      this.getSummary(entry, options.signal),
    );

    return summaries.sort(
      (a, b) => scoreMatch(b, query) - scoreMatch(a, query) || a.name.localeCompare(b.name),
    );
  }

  public async fetchPackage(
    skillId: string,
    signal?: AbortSignal,
  ): Promise<MarketplaceSkillPackage> {
    const all = await this.fetchTree(signal);
    const normalizedId = sanitizeSkillFolderName(skillId);
    const entry = all.find((e) => e.id === normalizedId);
    if (!entry) {
      throw new Error(
        `Skill "${skillId}" not found in ${this.id} marketplace (${this.owner}/${this.repo}).`,
      );
    }

    const skillMarkdown = await this.fetchRawText(entry.skillMdPath, signal);
    let totalBytes = Buffer.byteLength(skillMarkdown, 'utf8');
    if (totalBytes > this.maxPackageBytes) {
      throw new Error(
        `Skill "${skillId}" SKILL.md exceeds package size limit (${this.maxPackageBytes} bytes).`,
      );
    }

    const prefix = entry.dirPath ? `${entry.dirPath}/` : '';
    const siblingFiles = entry.files.slice(0, this.maxPackageFiles);
    const files: Record<string, string> = {};

    for (const fileEntry of siblingFiles) {
      if (fileEntry.size && fileEntry.size > this.maxFileBytes) {
        continue;
      }
      const relativeRaw = fileEntry.path.startsWith(prefix)
        ? fileEntry.path.slice(prefix.length)
        : fileEntry.path;
      const safeRel = assertSafeRelativeFilePath(relativeRaw);
      const content = await this.fetchRawText(fileEntry.path, signal);
      const size = Buffer.byteLength(content, 'utf8');
      if (totalBytes + size > this.maxPackageBytes) {
        break;
      }
      totalBytes += size;
      files[safeRel] = content;
    }

    const parsed = parseSkillMarkdown(skillMarkdown, {
      source: this.id,
      fallbackName: entry.id,
    });

    return {
      id: entry.id,
      name: parsed.frontmatter.name,
      source: this.id,
      skillMarkdown,
      files,
      origin: `${this.owner}/${this.repo}/${entry.skillMdPath}`,
    };
  }
}

export interface InstallSkillFromMarketplaceParams {
  readonly marketplace: SkillMarketplaceRegistry;
  readonly skillId: string;
  readonly source: SkillMarketplaceSourceId;
  readonly env: ExecutionEnvironment;
  readonly extensions: SkillRegistryTarget;
  readonly skillsDir?: string;
  readonly signal?: AbortSignal;
}

export async function installSkillFromMarketplace(
  params: InstallSkillFromMarketplaceParams,
): Promise<InstalledMarketplaceSkillResult> {
  const pkg = await params.marketplace.fetchPackage(params.source, params.skillId, params.signal);
  const folderName = sanitizeSkillFolderName(pkg.id || pkg.name);
  const baseSkillsDir = (params.skillsDir ?? DEFAULT_SKILLS_DIR).replace(/\/+$/, '');
  const installDir = `${baseSkillsDir}/${folderName}`;
  const skillMdPath = `${installDir}/SKILL.md`;

  const filesWritten: string[] = [];
  await params.env.writeFile(skillMdPath, pkg.skillMarkdown);
  filesWritten.push(skillMdPath);

  for (const [rawRelPath, content] of Object.entries(pkg.files)) {
    const safeRel = assertSafeRelativeFilePath(rawRelPath);
    const fullPath = `${installDir}/${safeRel}`;
    await params.env.writeFile(fullPath, content);
    filesWritten.push(fullPath);
  }

  const skill = parseSkillMarkdown(pkg.skillMarkdown, {
    source: params.source,
    baseDir: installDir,
    fallbackName: folderName,
  });

  params.extensions.registerSkill(skill);

  return {
    skill,
    source: params.source,
    installDir,
    filesWritten,
  };
}

export interface SkillMarketplaceRegistryOptions {
  readonly fetchImpl?: typeof fetch;
  readonly productFeedUrl?: string;
  readonly allowPrivateFeedUrls?: boolean;
  readonly githubToken?: string;
  readonly claudeRepo?: { readonly owner: string; readonly repo: string; readonly branch?: string };
  readonly openaiRepo?: { readonly owner: string; readonly repo: string; readonly branch?: string };
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

export class SkillMarketplaceRegistry {
  private readonly sources = new Map<SkillMarketplaceSourceId, SkillMarketplaceSource>();

  public constructor(sources: readonly SkillMarketplaceSource[] = []) {
    for (const source of sources) {
      this.registerSource(source);
    }
  }

  public static createDefault(options: SkillMarketplaceRegistryOptions = {}): SkillMarketplaceRegistry {
    const productFeedUrl =
      options.productFeedUrl ?? process.env.PRODUCT_SKILLS_MARKETPLACE_URL;
    const githubToken = options.githubToken ?? process.env.GITHUB_TOKEN;

    const claudeRepo = options.claudeRepo ?? {
      owner: 'anthropics',
      repo: 'skills',
      branch: 'main',
    };
    const openaiRepo = options.openaiRepo ?? {
      owner: 'openai',
      repo: 'skills',
      branch: 'main',
    };

    return new SkillMarketplaceRegistry([
      new BuiltInProductMarketplaceSource({
        feedUrl: productFeedUrl,
        fetchImpl: options.fetchImpl,
        allowPrivateUrls: options.allowPrivateFeedUrls,
        cacheTtlMs: options.cacheTtlMs,
        now: options.now,
      }),
      new GitHubSkillsMarketplaceSource({
        id: 'claude',
        displayName: 'Claude Skills Marketplace (anthropics/skills)',
        owner: claudeRepo.owner,
        repo: claudeRepo.repo,
        branch: claudeRepo.branch,
        fetchImpl: options.fetchImpl,
        token: githubToken,
        cacheTtlMs: options.cacheTtlMs,
        now: options.now,
      }),
      new GitHubSkillsMarketplaceSource({
        id: 'openai',
        displayName: 'OpenAI Skills Marketplace (openai/skills)',
        owner: openaiRepo.owner,
        repo: openaiRepo.repo,
        branch: openaiRepo.branch,
        fetchImpl: options.fetchImpl,
        token: githubToken,
        cacheTtlMs: options.cacheTtlMs,
        now: options.now,
      }),
    ]);
  }

  public registerSource(source: SkillMarketplaceSource): this {
    this.sources.set(source.id, source);
    return this;
  }

  public getSource(id: SkillMarketplaceSourceId): SkillMarketplaceSource | undefined {
    return this.sources.get(id);
  }

  public listSources(): SkillMarketplaceSource[] {
    return Array.from(this.sources.values());
  }

  public async search(params: {
    readonly query?: string;
    readonly source?: SkillMarketplaceSourceId | 'all';
    readonly limit?: number;
    readonly installedNames?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
  } = {}): Promise<{
    readonly skills: MarketplaceSkillSummary[];
    readonly errors: readonly { readonly source: SkillMarketplaceSourceId; readonly error: string }[];
  }> {
    const sourceFilter = params.source ?? 'all';
    const limit = params.limit && params.limit > 0 ? params.limit : 12;
    const targets =
      sourceFilter === 'all'
        ? this.listSources()
        : this.sources.has(sourceFilter)
          ? [this.sources.get(sourceFilter)!]
          : [];

    const skills: MarketplaceSkillSummary[] = [];
    const errors: { source: SkillMarketplaceSourceId; error: string }[] = [];

    await Promise.all(
      targets.map(async (src) => {
        try {
          const found = await src.search({
            query: params.query,
            limit,
            signal: params.signal,
          });
          for (const item of found) {
            const isInstalled =
              params.installedNames?.has(item.id.toLowerCase()) ||
              params.installedNames?.has(item.name.toLowerCase()) ||
              false;
            skills.push({
              ...item,
              installed: isInstalled,
            });
          }
        } catch (err) {
          errors.push({
            source: src.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    const query = params.query ?? '';
    skills.sort(
      (a, b) => scoreMatch(b, query) - scoreMatch(a, query) || a.name.localeCompare(b.name),
    );

    return {
      skills: skills.slice(0, limit * (sourceFilter === 'all' ? Math.max(1, targets.length) : 1)),
      errors,
    };
  }

  public async fetchPackage(
    sourceId: SkillMarketplaceSourceId,
    skillId: string,
    signal?: AbortSignal,
  ): Promise<MarketplaceSkillPackage> {
    const source = this.sources.get(sourceId);
    if (!source) {
      throw new Error(`Unknown skill marketplace source "${sourceId}".`);
    }
    return source.fetchPackage(skillId, signal);
  }
}
