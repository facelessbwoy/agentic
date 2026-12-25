import * as fs from 'node:fs';
import * as path from 'node:path';

const PLACEHOLDER_VALUES = new Set(['https://searxng.example.com']);

function parseAndApplyEnvFile(filePath: string): void {
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let val = cleaned.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    val = val.trim();
    if (!val || /^MY_[A-Z0-9_]+$/.test(val) || PLACEHOLDER_VALUES.has(val)) continue;
    if (!process.env[key]?.trim()) {
      process.env[key] = val;
    }
  }
}

/**
 * Lightweight zero-dependency `.env` loader for CLI test/benchmark entry points.
 * Walks upward from `startDir` looking for `.env` (and falls back to `.env.example`
 * if real non-placeholder keys are placed there) without modifying files or
 * overwriting non-empty variables already present in `process.env`.
 */
export function loadLocalEnv(startDir = process.cwd()): string[] {
  const loadedFrom: string[] = [];
  let dir = path.resolve(startDir);
  while (true) {
    let foundInDir = false;
    for (const filename of ['.env', '.env.example']) {
      const candidate = path.join(dir, filename);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        parseAndApplyEnvFile(candidate);
        loadedFrom.push(candidate);
        foundInDir = true;
      }
    }
    if (foundInDir) {
      return loadedFrom;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return loadedFrom;
}
