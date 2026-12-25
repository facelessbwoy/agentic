export const GLOB_TOOL_NAME = 'glob' as const;

export const GLOB_TOOL_PROMPT = [
  'Discover files matching a glob pattern relative to the working directory (or optional `path`).',
  '',
  'Usage guidelines:',
  '- Supports `*`, `**`, `?`, `[abc]`, and `{a,b}` patterns (e.g., `src/**/*.ts`).',
  '- Automatically ignores `.git` and `node_modules` directories by default.',
  '- Returns matching file paths sorted by modification time descending (newest first).',
  '- Caps output at 100 files by default with an explicit truncation notice when exceeded.',
].join('\n');
