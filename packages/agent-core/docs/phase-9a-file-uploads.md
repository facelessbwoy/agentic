# Phase 9A: Blueprint-Aligned Multimodal File Uploads, PDF/Scanned-Page Rasterizer & Context Builder

## Overview

Phase 9A introduces an end-to-end multimodal file ingestion, PDF/scanned-document reading, and context-building pipeline across `@harness/agent-core` and `packages/platform/web/`.

## Blueprint Inspection Findings (`yasasbanukaofficial/claude-code`)

Before implementation, we inspected a temporary sparse checkout of `yasasbanukaofficial/claude-code` (subsequently deleted):

- **`src/constants/apiLimits.ts`**
  - `API_IMAGE_MAX_BASE64_SIZE = 5 * 1024 * 1024` (5 MB base64; raw target ~3.75 MB)
  - `IMAGE_MAX_WIDTH = 2000`, `IMAGE_MAX_HEIGHT = 2000`
  - `PDF_TARGET_RAW_SIZE = 20 * 1024 * 1024` (20 MB raw PDF)
  - `PDF_EXTRACT_SIZE_THRESHOLD = 3 * 1024 * 1024` (Phase 9A tightens Pathway A to `<= 5` pages & `<= 5 MB`)
  - `PDF_MAX_EXTRACT_SIZE = 100 * 1024 * 1024`
  - `PDF_MAX_PAGES_PER_READ = 20` (Phase 9A sets `MAX_PDF_PAGES_PER_READ = 10` for predictable context budgets)
  - `PDF_AT_MENTION_INLINE_THRESHOLD = 10`
  - `API_MAX_MEDIA_PER_REQUEST = 100`
- **`src/utils/pdf.ts` & `src/utils/pdfUtils.ts`**
  - Strict `%PDF-` header magic-byte validation to reject corrupt or mislabeled files before polluting session history.
  - `pdfinfo` page-count check (`/^Pages:\s+(\d+)/m`) with `pdftoppm -v` availability probing.
  - `parsePDFPageRange()` parses 1-indexed `"5"`, `"1-5"`, `"10-15"`, and `"3-"`, rejecting zero, inverted, and non-numeric values.
  - Distinct error categories (`empty`, `too_large`, `corrupted`, `unavailable`).
  - Phase 9A rasterizes via `pdftoppm -png -r 150 -f <start> -l <end>` into `.agent-tmp/pdf-pages/<hash>/page-*.png` inside `stateEnv`.
- **Host Environment Note**
  - `pdftoppm` and `pdfinfo` are not pre-installed in this container runtime. Pathway C (pure-TypeScript PDF page counting + FlateDecode/BT-ET text-layer extraction with an actionable `poppler-utils` installation notice) ensures PDFs remain readable without crashing.

## Key Implementation Changes

### 1. Canonical Multimodal Blocks, Propagation & Token Estimation
- **`src/types/messages.ts`**: Added `ImageMediaType`, `ImageContentBlock`, `DocumentContentBlock`, and optional `images` / `documents` on `ToolResultBlock` and `ToolResult`.
- **`src/types/tools.ts`**, **`environments/local.ts`**, **`environments/memory.ts`**: Added optional lossless `writeBinaryFile` and `deleteFile` hooks on `ExecutionEnvironment`; added `images` / `documents` on `ToolExecutionResult`.
- **`src/tools/formatter.ts`** & **`src/tools/orchestrator.ts`**: Forwarded `images` and `documents` through `post_tool_use` hooks, output spilling, and `createToolMessage`.
- **`src/memory/tokenEstimator.ts`**: Counts each `ImageContentBlock` (top-level or inside `tool_result.images`) as `IMAGE_PLACEHOLDER_TOKENS = 2_000` and counts `DocumentContentBlock` via lightweight metadata/page allowances instead of raw base64 characters.
- **`src/loop/engine.ts`**: Extended `AgentResumeParams` with `overrideContent?: readonly ContentBlock[]` so resumed multi-turn sessions carry multimodal attachment turns.

### 2. Provider Translation & Non-Vision Degradation
- **Anthropic (`providers/anthropic/`)**: Maps `ImageContentBlock` -> `{ type: 'image', source: { type: 'base64', media_type, data } }`, `DocumentContentBlock` -> `{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }`, and supports multimodal arrays inside `tool_result.content`.
- **Gemini (`providers/gemini/`)**: Maps `ImageContentBlock` & `DocumentContentBlock` -> `{ inlineData: { mimeType, data } }` and emits `inlineData` parts alongside `functionResponse` for multimodal tool results.
- **OpenAI-Compatible (`providers/openai-compat/`)**: Maps `ImageContentBlock` -> `{ type: 'image_url', image_url: { url: 'data:<mime>;base64,<data>' } }`, converts `DocumentContentBlock` to structured text notices (never raw `application/pdf` `image_url`), and follows `role: "tool"` with a `role: "user"` message containing rendered `image_url` parts.
- **Non-Vision Fallback (`capabilities.vision === false`)**: All three adapters degrade images cleanly to structured text metadata notices.

### 3. Three-Pathway `read` Tool (`src/tools/primitives/read/`)
- Added `pages?: string` to `schema.ts` and updated `prompt.ts` (`MAX_PDF_PAGES_PER_READ = 10`).
- Added `pdfReader.ts`:
  - **Pathway A**: Small born-digital PDF (`<= 5` pages & `<= 5 MB`) on native-PDF providers (`anthropic`, `gemini`) -> `DocumentContentBlock`.
  - **Pathway B**: Scanned PDFs, explicit `pages` requests, large PDFs, or vision-only providers -> `pdftoppm -png -r 150 -f <start> -l <end>` rasterized PNG `ImageContentBlock[]`.
  - **Pathway C**: Pure-TS per-page text-layer fallback + actionable `pdftoppm is not installed...` notice.
- Added direct image reading (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, 5 MB limit) inside `read`.

### 4. File Upload Pipeline & HTTP Endpoints (`src/api/service/`)
- **`files.ts`**:
  - Images (`<= 5 MB`, magic-byte validated PNG/JPEG/WEBP/GIF).
  - PDFs (`<= 20 MB`, `%PDF-` magic-byte check, page count & scanned density detection, auto-runs initial pages `1–5` context builder with `read({ path, pages: "6-10" })` hint).
  - Text/code/data/notebooks (`<= 16,000` chars inline `cat -n` preview with 2,000-char line truncation; workspace pointer above 16k; `.ipynb` strips heavy base64 cell outputs).
  - ZIP archives (pure-TS `node:zlib` central directory extractor into `uploads/extracted/<slug>/`, strict Zip-Slip, symlink, duplicate-entry, and multi-disk/ZIP64 rejection on upload, upload-only `MAX_ARCHIVE_FILES = 1,000`, `MAX_EXTRACTED_BYTES = 25 MB`, manifest-only context).
  - Disallowed rejection (`415 Unsupported Media Type`): Audio (`audio/*`, `.mp3`, `.wav`, `.ogg`, `.m4a`, `.aac`, `.flac`), Video (`video/*`, `.mp4`, `.mov`, `.avi`, `.webm`, `.mkv`), and Executables/binaries (`.exe`, `.dll`, `.so`, `.dylib`, `.bin`, `.dmg`).
- **`routes/files.ts`**: `POST /v1/files` (`multipart/form-data` & JSON base64), `GET /v1/files`, `DELETE /v1/files/:filename`.
- **`routes/chat.ts`**: Accepts `attachments?: UploadedFileRef[]` and injects multimodal blocks via `buildAttachmentContext()`.
- **`openaiMapper.ts`**: Emits lightweight `media` summary (`imageCount`, `documentCount`, `pageCount`, `renderedPages`, `pathway`, `isScanned`) on `agent.tool_result` SSE events without streaming base64 blobs.

### 5. Web UI Attachments (`packages/platform/web/src/`)
- Added `components/AttachmentChip.tsx` (flat chip, format pill `IMG` / `PDF` / `SCANNED PDF` / `CSV` / `ZIP` / `CODE` / `NB` / `TEXT`, thumbnail for images, page/file counts, size, remove `×`).
- Added `components/FileDropzone.tsx` (drag-and-drop overlay across `<main>`).
- Integrated paperclip picker, pending chip strip, inline `415`/error banner, user-message chips, and PDF page badges on `read` tool calls across `Composer.tsx`, `Thread.tsx`, `ToolCall.tsx`, `App.tsx`, `lib/api.ts`, `lib/types.ts`, `lib/reducer.ts`, `lib/useChat.ts`, and zero-gradient styles in `styles/app.css`.

## Verification
- Automated unit tests (`packages/agent-core/src/tools/pdf-and-files.test.ts`) cover Pathways A/B/C, page-range caps, image/CSV/`.ipynb`/`.zip` + Zip-Slip rejection, `415` rejections, all 3 provider mappers, non-vision degradation, and `IMAGE_PLACEHOLDER_TOKENS = 2_000`.
- Live HTTP smoke check verifies `/v1/files` upload/list/delete and `415` rejection against the running dev server.

## Blueprint Attachment Prompt & Context Upgrade

After re-reading the full attachment and context-building pipeline in `yasasbanukaofficial/claude-code` (`src/utils/messages.ts`, `src/utils/attachments.ts`, `src/tools/FileReadTool/`, `src/utils/notebook.ts`, `src/utils/imageValidation.ts`), we upgraded our attachment framing and normalization layer:

- **`src/prompts/attachments.ts` (New Central Module):**
  - Idempotent `<system-reminder>...</system-reminder>` wrapping (`wrapInSystemReminder`, `isSystemReminderWrapped`) matching `wrapInSystemReminder()` so system-injected attachment context stays cleanly separated from raw user prompt text.
  - Exact blueprint-aligned wording helpers: `formatReadPdfSummary`, `formatReadPdfPagesSummary`, `formatPdfReferenceNotice` (adapted to `read` and `MAX_PDF_PAGES_PER_READ = 10`, with follow-up range hint when initial pages 1–5 are auto-attached), `formatTruncatedFileNotice`, `formatCompactFileReferenceNotice`, `formatEditedTextFileNotice`, `FILE_UNCHANGED_STUB`, `formatEmptyFileWarning` (preserves `(File is empty: <path>)` prefix for backward compatibility), and `formatOffsetBeyondEofWarning`.
  - Structured Jupyter notebook formatting (`formatNotebookCellsPreview`) mirroring `readNotebook` / `mapNotebookCellsToToolResult`, emitting `<cell id="..." type="...">` blocks with execution counts, language, stream/error outputs, and stripped base64 media placeholders instead of raw JSON.
  - Base64 API size validation (`validateImageBase64Size` checking **base64 string length** `<= API_IMAGE_MAX_BASE64_SIZE = 5 * 1024 * 1024`, mirroring `validateImagesForAPI()`).
  - Canonical `HarnessAttachment` discriminated union (`file_text`, `file_notebook`, `file_image`, `file_pdf`, `pdf_pages`, `pdf_reference`, `directory`, `compact_file_reference`, `edited_text_file`, `already_read_file`) and `normalizeAttachmentToBlocks()` / `normalizeAttachmentsToBlocks()`, including directory entry capping with `… and N more entries`.
- **Integration Points:**
  - `src/tools/primitives/read/pdfReader.ts`, `prompt.ts`, and `index.ts` now reuse the shared notice formatters and structured `.ipynb` / empty / EOF warnings.
  - `src/api/service/files.ts` builds `HarnessAttachment` objects and normalizes them via `normalizeAttachmentToBlocks()`.
  - `src/api/service/routes/chat.ts` places `<system-reminder>` attachment blocks **before** the user's real prompt text inside the `user` turn so attachment context precedes the request while guaranteeing `contents[0].role === 'user'` across Gemini, Anthropic, and OpenAI endpoints.
- **Additional Tests:** `src/prompts/attachments.test.ts` covers idempotent `<system-reminder>` wrapping, PDF/truncation/compact/edited/unchanged/empty/EOF wording, base64 image size validation, structured `.ipynb` formatting, directory listing caps, and `buildAttachmentContext()` output wrapping.

## ZIP Archive Context & Agent Reading Alignment

After inspecting the blueprint's archive and directory handling (`src/utils/dxt/zip.ts`, `src/utils/attachments.ts`, `src/utils/messages.ts`, and `src/tools/FileReadTool/FileReadTool.ts`) alongside our harness's `read` and `files` pipeline:

- **Shared ZIP Central-Directory Inspector (`src/tools/primitives/read/zipReader.ts`):**
  - Centralizes EOCD/CD parsing (`inspectZipArchive`), `sanitizeZipEntryPath`, and `readZipEntryBuffer` (strict encryption, symlink/special-file, compression-ratio, and bounds guards), reused by both `extractZipSafely()` in `src/api/service/files.ts` and the `read` tool.
- **Blueprint Directory/Archive Context (`src/prompts/attachments.ts` & `src/api/service/files.ts`):**
  - Raised `DEFAULT_MAX_DIR_ENTRIES` from `100` to `1_000` (matching the blueprint's `MAX_DIR_ENTRIES = 1000` with `… and N more entries` truncation inside `<system-reminder>`).
  - Upgraded `buildAttachmentContext()` for `category === 'zip'` to inspect live extracted workspace entries via `env.listFiles(extractedDir, true)` (computing live uncompressed byte totals) and to fall back cleanly to `ref.extractedFiles` or `inspectZipArchive()` on the staged `.zip` archive when `extractedFiles` or `extractedDir` is unavailable.
- **Read-Only ZIP Inspection & Entry Reading in `read` (`src/tools/primitives/read/`):**
  - Added optional `entry?: string` to `readToolSchema` (`schema.ts` + `prompt.ts`) and routed `.zip` files (plus files with detected `PK` magic bytes) to `readZipArchiveDocument()`.
  - `read({ path })` returns the central-directory manifest (sizes, compression method, pagination via `offset`/`limit`, security warnings, and `extractedDir` lookup via `uploads-meta.json`) without mutating disk; `read({ path, entry })` decompresses and validates a single entry (supporting UTF-8 text with `offset`/`limit`, `.ipynb` notebooks, magic-byte-checked images, and PDFs via `readPdfFromBuffer()`, while rejecting executables, nested ZIPs, encrypted entries, and Zip-Slip paths).
