/**
 * Pure-TypeScript, bounded Office OpenXML / OpenDocument text extraction
 * (`.docx`, `.pptx`, `.xlsx`, `.odt`, `.ods`, `.odp`).
 *
 * Reuses the repository's safe ZIP central-directory inspector and bounded
 * entry reader (no external Python/LibreOffice binaries, no Zip-Slip risk).
 */

import {
  inspectZipArchive,
  readZipEntryBuffer,
  type ZipCentralEntry,
} from '../tools/primitives/read/zipReader.js';

export const MAX_OFFICE_ENTRY_BYTES = 8 * 1024 * 1024;
export const MAX_OFFICE_EXTRACTED_CHARS = 120_000;
const MAX_OFFICE_SLIDES_OR_SHEETS = 100;

export type OfficeExtractResult =
  | {
      readonly ok: true;
      readonly format: string;
      readonly text: string;
      readonly truncated: boolean;
      readonly sectionCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&');
}

function readEntryUtf8(
  zipBuf: Buffer,
  entry: ZipCentralEntry,
): string | null {
  if (entry.isEncrypted || entry.isSpecialFile || entry.isDirectory) return null;
  if (entry.uncompressedSize > MAX_OFFICE_ENTRY_BYTES) return null;
  const decoded = readZipEntryBuffer(zipBuf, entry, MAX_OFFICE_ENTRY_BYTES);
  if (!decoded.ok) return null;
  return decoded.data.toString('utf8');
}

function extractXmlParagraphText(xml: string, paragraphCloseRe: RegExp, tabRe: RegExp, breakRe: RegExp): string {
  const normalized = xml
    .replace(tabRe, '\t')
    .replace(breakRe, '\n')
    .replace(paragraphCloseRe, '\n');
  const withoutTags = normalized.replace(/<[^>]+>/g, '');
  return decodeXmlEntities(withoutTags)
    .split('\n')
    .map((line) => line.replace(/[ \f\r\v]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

function extractDocxText(zipBuf: Buffer, entries: readonly ZipCentralEntry[]): OfficeExtractResult {
  const docEntry = entries.find((e) => (e.relPath ?? '').toLowerCase() === 'word/document.xml');
  if (!docEntry) {
    return { ok: false, reason: 'DOCX archive is missing word/document.xml.' };
  }
  const xml = readEntryUtf8(zipBuf, docEntry);
  if (!xml) {
    return { ok: false, reason: 'Unable to read word/document.xml (corrupted, encrypted, or oversized).' };
  }
  const text = extractXmlParagraphText(xml, /<\/w:p>/gi, /<w:tab\b[^>]*\/?>/gi, /<w:br\b[^>]*\/?>/gi);
  const truncated = text.length > MAX_OFFICE_EXTRACTED_CHARS;
  return {
    ok: true,
    format: 'DOCX',
    text: truncated ? text.slice(0, MAX_OFFICE_EXTRACTED_CHARS) : text,
    truncated,
    sectionCount: 1,
  };
}

function extractPptxText(zipBuf: Buffer, entries: readonly ZipCentralEntry[]): OfficeExtractResult {
  const slides = entries
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.relPath ?? ''))
    .sort((a, b) => (a.relPath ?? '').localeCompare(b.relPath ?? '', undefined, { numeric: true }))
    .slice(0, MAX_OFFICE_SLIDES_OR_SHEETS);

  if (slides.length === 0) {
    return { ok: false, reason: 'PPTX archive contains no readable slide XML entries.' };
  }

  const parts: string[] = [];
  for (let i = 0; i < slides.length; i++) {
    const xml = readEntryUtf8(zipBuf, slides[i]!);
    if (!xml) continue;
    const text = extractXmlParagraphText(xml, /<\/a:p>/gi, /<a:tab\b[^>]*\/?>/gi, /<a:br\b[^>]*\/?>/gi);
    if (text) {
      parts.push(`--- Slide ${i + 1} ---\n${text}`);
    }
  }
  const combined = parts.join('\n\n').trim();
  const truncated = combined.length > MAX_OFFICE_EXTRACTED_CHARS;
  return {
    ok: true,
    format: 'PPTX',
    text: truncated ? combined.slice(0, MAX_OFFICE_EXTRACTED_CHARS) : combined,
    truncated,
    sectionCount: slides.length,
  };
}

function parseSharedStrings(xml: string): string[] {
  const result: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let match: RegExpExecArray | null;
  while ((match = siRe.exec(xml)) !== null) {
    const inner = match[1] ?? '';
    const tMatches = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/gi) ?? [];
    const combined = tMatches
      .map((tag) => decodeXmlEntities(tag.replace(/<[^>]+>/g, '')))
      .join('');
    result.push(combined);
  }
  return result;
}

function extractXlsxText(zipBuf: Buffer, entries: readonly ZipCentralEntry[]): OfficeExtractResult {
  const sharedEntry = entries.find((e) => (e.relPath ?? '').toLowerCase() === 'xl/sharedstrings.xml');
  const sharedStrings = sharedEntry
    ? (() => {
        const xml = readEntryUtf8(zipBuf, sharedEntry);
        return xml ? parseSharedStrings(xml) : [];
      })()
    : [];

  const sheets = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.relPath ?? ''))
    .sort((a, b) => (a.relPath ?? '').localeCompare(b.relPath ?? '', undefined, { numeric: true }))
    .slice(0, MAX_OFFICE_SLIDES_OR_SHEETS);

  if (sheets.length === 0) {
    return { ok: false, reason: 'XLSX archive contains no readable worksheet XML entries.' };
  }

  const sheetBlocks: string[] = [];
  for (let i = 0; i < sheets.length; i++) {
    const xml = readEntryUtf8(zipBuf, sheets[i]!);
    if (!xml) continue;
    const rows: string[] = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null) {
      const rowInner = rm[1] ?? '';
      const cells: string[] = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rowInner)) !== null) {
        const attrs = cm[1] ?? '';
        const body = cm[2] ?? '';
        const isShared = /\bt=["']s["']/.test(attrs);
        const isInline = /\bt=["']inlineStr["']/.test(attrs);
        if (isInline) {
          const tMatch = body.match(/<t\b[^>]*>([\s\S]*?)<\/t>/i);
          cells.push(decodeXmlEntities((tMatch?.[1] ?? '').replace(/<[^>]+>/g, '')).trim());
        } else {
          const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          const rawVal = decodeXmlEntities(vMatch?.[1] ?? '').trim();
          if (isShared) {
            const idx = Number.parseInt(rawVal, 10);
            cells.push(Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : rawVal);
          } else {
            cells.push(rawVal);
          }
        }
      }
      if (cells.some((c) => c.length > 0)) {
        rows.push(cells.join('\t'));
      }
    }
    if (rows.length > 0) {
      sheetBlocks.push(`--- Sheet ${i + 1} ---\n${rows.join('\n')}`);
    }
  }

  const combined = sheetBlocks.join('\n\n').trim();
  const truncated = combined.length > MAX_OFFICE_EXTRACTED_CHARS;
  return {
    ok: true,
    format: 'XLSX',
    text: truncated ? combined.slice(0, MAX_OFFICE_EXTRACTED_CHARS) : combined,
    truncated,
    sectionCount: sheets.length,
  };
}

function extractOdfText(zipBuf: Buffer, entries: readonly ZipCentralEntry[], formatLabel: string): OfficeExtractResult {
  const contentEntry = entries.find((e) => (e.relPath ?? '').toLowerCase() === 'content.xml');
  if (!contentEntry) {
    return { ok: false, reason: `${formatLabel} archive is missing content.xml.` };
  }
  const xml = readEntryUtf8(zipBuf, contentEntry);
  if (!xml) {
    return { ok: false, reason: `Unable to read content.xml from ${formatLabel}.` };
  }
  const text = extractXmlParagraphText(
    xml,
    /<\/text:(?:p|h)>/gi,
    /<text:tab\b[^>]*\/?>/gi,
    /<text:line-break\b[^>]*\/?>/gi,
  );
  const truncated = text.length > MAX_OFFICE_EXTRACTED_CHARS;
  return {
    ok: true,
    format: formatLabel,
    text: truncated ? text.slice(0, MAX_OFFICE_EXTRACTED_CHARS) : text,
    truncated,
    sectionCount: 1,
  };
}

/**
 * Extracts readable text from Office OpenXML (`.docx`, `.pptx`, `.xlsx`) or
 * OpenDocument (`.odt`, `.ods`, `.odp`) buffers safely inside bounded limits.
 */
export function extractOfficeDocumentText(
  buffer: Buffer,
  extOrFilename: string,
): OfficeExtractResult {
  if (!buffer || buffer.byteLength === 0) {
    return { ok: false, reason: 'Empty document buffer.' };
  }
  const lower = extOrFilename.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot !== -1 ? lower.slice(dot) : lower;

  const inspection = inspectZipArchive(buffer);
  if (!inspection.valid) {
    return { ok: false, reason: `Invalid document archive: ${inspection.error}` };
  }

  if (ext === '.docx') return extractDocxText(buffer, inspection.fileEntries);
  if (ext === '.pptx') return extractPptxText(buffer, inspection.fileEntries);
  if (ext === '.xlsx') return extractXlsxText(buffer, inspection.fileEntries);
  if (ext === '.odt' || ext === '.ods' || ext === '.odp') {
    return extractOdfText(buffer, inspection.fileEntries, ext.slice(1).toUpperCase());
  }
  return { ok: false, reason: `Unsupported Office format "${ext || 'unknown'}".` };
}
