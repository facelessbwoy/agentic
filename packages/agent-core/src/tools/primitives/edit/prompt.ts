export const EDIT_TOOL_NAME = 'edit' as const;

export const EDIT_TOOL_PROMPT = [
  'Perform an exact string replacement inside a UTF-8 file (or create a new file with `old_string: ""`).',
  '',
  'Usage guidelines:',
  '- You must read an existing file with `read` in the current session before editing it.',
  '- Provide the exact `old_string` (including indentation) and the desired `new_string`; identical strings are rejected.',
  '- Preserves the file\'s original line endings (CRLF vs LF).',
  '- Fails if `old_string` is not found or matches multiple locations unless `replace_all: true`.',
].join('\n');
