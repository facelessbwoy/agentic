export const WRITE_TOOL_NAME = 'write' as const;

export const WRITE_TOOL_PROMPT = [
  'Write UTF-8 text content to a file, creating parent directories if needed.',
  '',
  'Usage guidelines:',
  '- Creates a new file without needing a prior `read`.',
  '- Overwriting an existing file requires reading it first with `read` in the current session.',
  '- Prefer `edit` over `write` for modifying existing files.',
  '- Never create unsolicited documentation or markdown files unless explicitly asked.',
].join('\n');
