/**
 * Telegram Bot API Media Download, 4096-Character Chunker, and Multipart File Upload.
 */

import type { InboundAttachment, OutboundMessage } from '../../types.js';
import { chunkTextByLimit } from '../chunker.js';

export const TELEGRAM_MAX_TEXT_CHARS = 4_096;
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const MAX_INBOUND_FILE_BYTES = 25 * 1024 * 1024;

export interface TelegramMessageLike {
  readonly message_id?: number;
  readonly from?: {
    readonly id?: number;
    readonly is_bot?: boolean;
    readonly username?: string;
    readonly first_name?: string;
  };
  readonly chat?: {
    readonly id?: number;
    readonly type?: string;
  };
  readonly text?: string;
  readonly caption?: string;
  readonly photo?: readonly {
    readonly file_id: string;
    readonly file_size?: number;
  }[];
  readonly document?: {
    readonly file_id: string;
    readonly file_name?: string;
    readonly mime_type?: string;
    readonly file_size?: number;
  };
  readonly date?: number;
}

export async function downloadTelegramFileById(params: {
  readonly botToken: string;
  readonly fileId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
}): Promise<InboundAttachment | null> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const apiBase = (params.apiBase ?? TELEGRAM_API_BASE).replace(/\/+$/, '');
  try {
    const metaResp = await fetchImpl(
      `${apiBase}/bot${params.botToken}/getFile?file_id=${encodeURIComponent(params.fileId)}`,
    );
    if (!metaResp.ok) return null;
    const metaJson = (await metaResp.json()) as {
      ok?: boolean;
      result?: { file_path?: string; file_size?: number };
    };
    const filePath = metaJson.result?.file_path;
    if (!metaJson.ok || !filePath) return null;
    if ((metaJson.result?.file_size ?? 0) > MAX_INBOUND_FILE_BYTES) return null;

    const fileResp = await fetchImpl(`${apiBase}/file/bot${params.botToken}/${filePath}`);
    if (!fileResp.ok) return null;
    const arrayBuf = await fileResp.arrayBuffer();
    const data = Buffer.from(arrayBuf);
    if (data.byteLength === 0 || data.byteLength > MAX_INBOUND_FILE_BYTES) return null;

    const extFromPath = filePath.split('.').pop();
    const finalName =
      params.filename || (extFromPath ? `telegram-file.${extFromPath}` : 'telegram-file');

    return {
      filename: finalName,
      mimeType: params.mimeType,
      data,
    };
  } catch {
    return null;
  }
}

export async function extractTelegramAttachments(params: {
  readonly botToken: string;
  readonly message: TelegramMessageLike;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
}): Promise<InboundAttachment[]> {
  const attachments: InboundAttachment[] = [];
  if (params.message.photo && params.message.photo.length > 0) {
    const largest = params.message.photo[params.message.photo.length - 1]!;
    const att = await downloadTelegramFileById({
      botToken: params.botToken,
      fileId: largest.file_id,
      filename: `telegram-photo-${largest.file_id.slice(-8)}.jpg`,
      mimeType: 'image/jpeg',
      fetchImpl: params.fetchImpl,
      apiBase: params.apiBase,
    });
    if (att) attachments.push(att);
  }
  if (params.message.document) {
    const doc = params.message.document;
    const att = await downloadTelegramFileById({
      botToken: params.botToken,
      fileId: doc.file_id,
      filename: doc.file_name || `telegram-doc-${doc.file_id.slice(-8)}`,
      mimeType: doc.mime_type || 'application/octet-stream',
      fetchImpl: params.fetchImpl,
      apiBase: params.apiBase,
    });
    if (att) attachments.push(att);
  }
  return attachments;
}

export async function sendTelegramOutbound(params: {
  readonly botToken: string;
  readonly message: OutboundMessage;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
}): Promise<void> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const apiBase = (params.apiBase ?? TELEGRAM_API_BASE).replace(/\/+$/, '');
  const chunks = chunkTextByLimit(params.message.text, TELEGRAM_MAX_TEXT_CHARS);
  const attachments = params.message.attachments ?? [];

  for (const chunk of chunks.length > 0 ? chunks : ['(Empty reply)']) {
    const resp = await fetchImpl(`${apiBase}/bot${params.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: params.message.chatId,
        text: chunk,
        ...(params.message.replyToMessageId
          ? { reply_to_message_id: Number(params.message.replyToMessageId) || undefined }
          : {}),
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Telegram sendMessage failed (HTTP ${resp.status}): ${errText}`);
    }
  }

  for (const att of attachments) {
    const form = new FormData();
    form.append('chat_id', params.message.chatId);
    const bytes = new Uint8Array(att.data.buffer, att.data.byteOffset, att.data.byteLength);
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const blob = new Blob([copy], { type: att.mimeType });
    const endpoint = att.isImage ? 'sendPhoto' : 'sendDocument';
    form.append(att.isImage ? 'photo' : 'document', blob, att.filename);
    const resp = await fetchImpl(`${apiBase}/bot${params.botToken}/${endpoint}`, {
      method: 'POST',
      body: form,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Telegram ${endpoint} failed (HTTP ${resp.status}): ${errText}`);
    }
  }
}
