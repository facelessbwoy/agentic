export const BASH_TOOL_NAME = 'bash' as const;

export const BASH_TOOL_PROMPT = [
  'Execute a shell command inside the configured execution environment.',
  '',
  'Usage guidelines:',
  '- Prefer dedicated tools (`read`, `edit`, `write`, `glob`, `grep`) over shell commands (`cat`, `sed`, `find`, `rg`).',
  '- Avoid interactive commands that wait for stdin.',
  '- Commands run with a default timeout of 120,000 ms (max 600,000 ms); pass `timeout_ms` to adjust.',
  '- Non-zero exit codes are returned with `isError: true` along with captured stdout and labeled stderr.',
  '- Output exceeding 30,000 characters is mid-truncated with head and tail preserved.',
  '- Quote paths containing spaces and avoid destructive commands unless explicitly requested.',
].join('\n');
