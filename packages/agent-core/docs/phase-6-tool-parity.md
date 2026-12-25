# Phase 6: Tool Behavior Parity Specification (`read`, `write`, `edit`, `glob`, `grep`, `bash`)

Exact behavioral findings extracted from `https://github.com/yasasbanukaofficial/claude-code` (`src/tools/FileReadTool/`, `FileWriteTool/`, `FileEditTool/`, `GlobTool/`, `GrepTool/`, `BashTool/`) and clean-room multi-provider implementation plan for `packages/agent-core/src/tools/`.

*(Temporary sparse clone `/tmp/ref-study-parity` was deleted immediately after inspection.)*

---

## 1. Cross-Cutting Mechanics: Session `readFileState` Guard

From `FileReadTool.ts`, `FileWriteTool.ts`, and `FileEditTool.ts`:
- Each session/sub-agent maintains an isolated `readFileState` map (`path -> { readAt, mtimeMs?, isPartial }`) — never global singletons, keeping parallel sub-agents and concurrent API requests isolated.
- **Exact error messages:**
  - Unread file on `edit` or overwriting an existing file with `write`:
    `File has not been read yet. Read it first before writing to it.`
  - Stale `mtimeMs` detected (file modified externally after last `read`/`write`/`edit`):
    `File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.`
- **`read`** updates `readFileState` with `{ readAt, mtimeMs, isPartial: offset !== undefined || limit !== undefined }`.
- **`write`** allows brand-new files (`exists === false`) without a prior `read`, rejects directory targets, and updates `readFileState` after writing so chained `write -> edit` calls succeed seamlessly.
- **`edit`** enforces the `readFileState` check whenever the target file exists, allows `old_string === ""` for creating a new file (or populating an empty file), and updates `readFileState` after editing so chained `edit -> edit` calls succeed seamlessly.
- **Clean-room adaptation:** `ExecutionEnvironment` adds optional `statFile?(filePath): Promise<{ exists, mtimeMs, size, isDirectory }>` (implemented natively in `LocalExecutionEnvironment` and `InMemoryExecutionEnvironment`, with safe fallbacks for custom environments).

---

## 2. Per-Tool Behavioral Specifications

### 2.1 `read` (`FileReadTool/`)
- Default line limit: `2000` lines (`DEFAULT_READ_LIMIT = 2000`).
- Per-line character cap: `2000` chars (`MAX_LINE_LENGTH = 2000`), appending an explicit truncation notice on oversized lines (e.g. minified bundles).
- Line numbering: exact `cat -n` tab format (`<paddedLineNumber>\t<lineContent>`) starting at 1-based `offset` (default `1`).
- Binary / non-UTF8 detection: inspect bytes/characters for null bytes (`\0`) or high ratio of control/replacement characters and return `isError: true` instead of dumping garbled text.
- Empty files: return an explicit empty-file notice (`(File is empty: <path>)`) instead of blank output.
- Zero `<system-reminder>` XML tags emitted.

### 2.2 `write` (`FileWriteTool/`)
- Requires prior `read` + fresh `mtimeMs` when overwriting an existing file (`exists === true`).
- Allows creating new files (`exists === false`) without prior `read`.
- Rejects directory targets with a clear `isError: true` error.
- Updates `readFileState` after writing so chained `write -> edit` works without a redundant `read`.
- Prompt guidance: prefer `edit` over `write` for existing files; never create unsolicited documentation files.

### 2.3 `edit` (`FileEditTool/`)
- Requires prior `read` + fresh `mtimeMs` when editing an existing file.
- Rejects identical edits: `No changes to make: old_string and new_string are identical.`
- Supports `old_string === ""` when creating a new file (or replacing contents of an empty file).
- CRLF normalization: normalizes `\r\n` to `\n` for matching while preserving the original file's dominant line ending (`\r\n` vs `\n`) when writing back.
- Multi-match guard: when `matches > 1 && !replace_all`, fails with exact match count and instructs the model to provide more surrounding context or pass `replace_all: true`.
- Updates `readFileState` after editing so consecutive `edit -> edit` calls succeed cleanly.

### 2.4 `glob` (`GlobTool/`)
- Sorts matched files by **modification time descending (newest first)** using `env.statFile()` (falling back to original order when `statFile` is unavailable).
- Caps results at `100` files (`DEFAULT_GLOB_LIMIT = 100`) and appends an explicit truncation notice indicating total matches when capped.
- Supports optional `path` parameter (defaulting to `cwd`).

### 2.5 `grep` (`GrepTool/`)
- Default `output_mode`: `'files_with_matches'` (matching reference default), plus `'content'` and `'count'`.
- Parameters:
  - `pattern`, optional `path`, optional `glob` filter, optional `type` filter (`ts`, `js`, `py`, `json`, `md`, etc.).
  - `output_mode`: `'files_with_matches' | 'content' | 'count'`.
  - Context lines (in `'content'` mode): `after_context` / `'-A'`, `before_context` / `'-B'`, `context` / `'-C'`.
  - `line_numbers` / `'-n'` (default `true` in `'content'` mode).
  - `case_insensitive` / `'-i'` (default `false`).
  - Pagination: `head_limit` (default `100` here / `0` for unlimited escape hatch) and `offset` (default `0`).
- Sorts matched files by modification time descending in `'files_with_matches'` mode.
- Preserves existing backward-compatible `maxMatches` / `caseSensitive` callers gracefully if passed.

### 2.6 `bash` (`BashTool/`)
- Timeout bounds: default `120_000ms` (`DEFAULT_BASH_TIMEOUT_MS`), capped at `600_000ms` (`MAX_BASH_TIMEOUT_MS`).
- Output formatting:
  - Returns `"(No output)"` when both stdout and stderr are empty (and exit code `0`).
  - Labels stderr clearly (`stderr:\n...`) when present.
  - Non-zero exit codes return `isError: true`.
- Mid-output truncation: caps inline formatted output at `30_000` characters (`MAX_BASH_OUTPUT_CHARS`), keeping head + tail with exact omitted character and line counts.
- Prompt guidance: prefer dedicated `read`/`edit`/`glob`/`grep` tools over `cat`/`sed`/`find`/`rg`; avoid interactive commands.
