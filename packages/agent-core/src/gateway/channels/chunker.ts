/**
 * Paragraph- and line-boundary-aware outbound message chunker for messaging
 * platforms with per-message character limits (WhatsApp ~4000, Telegram 4096,
 * Discord 2000).
 */

export function chunkTextByLimit(rawText: string, maxChars: number): string[] {
  const text = rawText.trim();
  if (!text) return [];
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const remaining = text.length - cursor;
    if (remaining <= maxChars) {
      chunks.push(text.slice(cursor).trimEnd());
      break;
    }

    const windowEnd = cursor + maxChars;
    const slice = text.slice(cursor, windowEnd);

    // Prefer splitting cleanly on double newline, single newline, or whitespace.
    let splitOffset = slice.lastIndexOf('\n\n');
    if (splitOffset < Math.floor(maxChars * 0.4)) {
      splitOffset = slice.lastIndexOf('\n');
    }
    if (splitOffset < Math.floor(maxChars * 0.4)) {
      splitOffset = slice.lastIndexOf(' ');
    }
    if (splitOffset <= 0) {
      splitOffset = maxChars;
    }

    const piece = text.slice(cursor, cursor + splitOffset).trimEnd();
    if (piece.length > 0) {
      chunks.push(piece);
    }
    cursor += splitOffset;
    while (cursor < text.length && /\s/.test(text[cursor]!) && text[cursor] === ' ') {
      cursor++;
    }
    if (text[cursor] === '\n') {
      cursor++;
    }
  }

  return chunks;
}
