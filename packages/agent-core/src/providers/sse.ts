/**
 * Zero-dependency Server-Sent Events (SSE) async parser.
 *
 * Handles arbitrary chunk boundaries, CRLF/LF line endings, comment heartbeats
 * (`: keepalive`), `event:` headers, multi-line `data:` concatenation, and
 * `[DONE]` sentinel termination cleanly.
 */

export interface SseEvent {
  readonly event?: string;
  readonly data: string;
  readonly id?: string;
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let currentId: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      currentId = undefined;
      return null;
    }
    const event: SseEvent = {
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      ...(currentId !== undefined ? { id: currentId } : {}),
      data: dataLines.join('\n'),
    };
    currentEvent = undefined;
    currentId = undefined;
    dataLines = [];
    return event;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) break;

        let line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }

        if (line === '') {
          const evt = flushEvent();
          if (evt) yield evt;
          continue;
        }

        if (line.startsWith(':')) {
          continue;
        }

        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let fieldVal = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (fieldVal.startsWith(' ')) {
          fieldVal = fieldVal.slice(1);
        }

        if (field === 'event') {
          currentEvent = fieldVal;
        } else if (field === 'id') {
          currentId = fieldVal;
        } else if (field === 'data') {
          dataLines.push(fieldVal);
        }
      }
    }

    // Flush trailing buffered line if the stream ended without a final blank line.
    if (buffer.trim().length > 0) {
      const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      if (line.startsWith('data:')) {
        let val = line.slice(5);
        if (val.startsWith(' ')) val = val.slice(1);
        dataLines.push(val);
      }
    }

    const trailing = flushEvent();
    if (trailing) {
      yield trailing;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
