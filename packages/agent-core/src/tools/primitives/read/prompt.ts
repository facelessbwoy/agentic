export const READ_TOOL_NAME = 'read' as const;

export const READ_TOOL_PROMPT = [
  'Read a UTF-8 text file from the execution environment with 1-based `cat -n` line numbers.',
  '',
  'Usage guidelines:',
  '- Output lines are formatted as `<lineNumber>\\t<content>`.',
  '- Defaults to reading up to 2000 lines starting at `offset` 1; long lines are truncated at 2000 characters.',
  '- Use `offset` (1-based start line) and `limit` (maximum line count) to inspect large files in slices.',
  '- Rejects directories and binary / non-UTF-8 files.',
  '- Read an existing file before modifying it with `edit` or overwriting it with `write`.',
].join('\n');
