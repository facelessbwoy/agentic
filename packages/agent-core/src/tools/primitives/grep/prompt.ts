export const GREP_TOOL_NAME = 'grep' as const;

export const GREP_TOOL_PROMPT = [
  'Search UTF-8 file contents using a regular expression.',
  '',
  'Usage guidelines:',
  '- Defaults to `output_mode: "files_with_matches"` (file paths sorted newest first).',
  '- Pass `output_mode: "content"` for matching lines with optional `-A`/`-B`/`-C` context and `-n` line numbers (default true).',
  '- Pass `output_mode: "count"` for per-file match counts.',
  '- Filter scope with `path`, `glob`, or `type` (e.g., `ts`, `js`, `py`, `json`, `md`).',
  '- Supports `-i` / `case_insensitive`, `head_limit` (default: 100; 0 = unlimited), and `offset`.',
  '- Automatically skips `.git` and `node_modules` directories.',
].join('\n');
