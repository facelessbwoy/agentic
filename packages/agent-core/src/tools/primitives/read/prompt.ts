export const READ_TOOL_NAME = 'read' as const;

export const READ_TOOL_PROMPT = [
  'Read a file from the execution environment (UTF-8 text, PDFs, Jupyter notebooks, images, and `.zip` archives).',
  '',
  'Usage guidelines:',
  '- Text files return 1-based `cat -n` output (`<lineNumber>\\t<content>`), defaulting to 2000 lines starting at `offset` 1; long lines are truncated at 2000 characters.',
  '- Use `offset` and `limit` to inspect large text files in slices.',
  '- PDF files (including scanned PDFs): for large PDFs (more than 5 pages), you MUST provide `pages` (e.g. `"1-5"`, `"3"`, `"10-15"`, max 10 pages per request). Small born-digital PDFs (`<= 5` pages and `<= 5 MB`) attach natively on Anthropic/Gemini; scanned PDFs, explicit ranges, and OpenAI-compatible vision models are automatically rasterized to PNG images via the built-in PDF.js + Canvas renderer, with automatic offline OCR (`tesseract.js`) text extraction on scanned pages.',
  '- ZIP archives (`.zip`): calling `read` with only `path` inspects the central directory safely and lists entries (plus the extracted directory path if already uploaded/unpacked); pass `entry` (e.g. `entry: "src/index.ts"`) to read a specific text, notebook, image, or PDF entry inside the archive without mutating disk.',
  '- Jupyter notebooks (`.ipynb`) are rendered as structured cells with outputs and stripped binary media.',
  '- Supported images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`) are presented visually as image blocks when the active model supports vision.',
  '- If a file exists but is empty, or `offset` exceeds total lines, you will receive a `<system-reminder>` warning in place of contents.',
  '- Rejects directories, unsafe/encrypted entries, and unsupported binary files. To list a directory, use `ls` via `bash`.',
  '- Read an existing file before modifying it with `edit` or overwriting it with `write`.',
].join('\n');
