/**
 * WhatsApp Baileys Media Extraction, Download, Chunked Delivery, and Outbound
 * Workspace File Upload.
 */

import { downloadMediaMessage, type WAMessage, type WASocket, type proto } from '@whiskeysockets/baileys';
import type { InboundAttachment, OutboundMessage } from '../../types.js';
import { chunkTextByLimit } from '../chunker.js';
import type { SentMessageLoopGuard } from './loopGuard.js';

export const WHATSAPP_MAX_TEXT_CHARS = 3_800;

export interface ExtractedWhatsappMessage {
  readonly text: string;
  readonly media?: {
    readonly kind: 'image' | 'document';
    readonly filename: string;
    readonly mimeType: string;
  };
}

function unwrapMessageContent(
  msg?: proto.IMessage | null,
): proto.IMessage | null | undefined {
  if (!msg) return msg;
  if (msg.ephemeralMessage?.message) {
    return unwrapMessageContent(msg.ephemeralMessage.message);
  }
  if (msg.viewOnceMessage?.message) {
    return unwrapMessageContent(msg.viewOnceMessage.message);
  }
  if (msg.viewOnceMessageV2?.message) {
    return unwrapMessageContent(msg.viewOnceMessageV2.message);
  }
  if (msg.documentWithCaptionMessage?.message) {
    return msg.documentWithCaptionMessage.message;
  }
  return msg;
}

export function extractWhatsappMessageParts(
  msg: Pick<WAMessage, 'message'>,
): ExtractedWhatsappMessage {
  const inner = unwrapMessageContent(msg.message);
  if (!inner) {
    return { text: '' };
  }

  if (inner.imageMessage) {
    const mime = inner.imageMessage.mimetype || 'image/jpeg';
    const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
    return {
      text: inner.imageMessage.caption?.trim() ?? '',
      media: {
        kind: 'image',
        filename: `whatsapp-image.${ext}`,
        mimeType: mime,
      },
    };
  }

  if (inner.documentMessage) {
    return {
      text: inner.documentMessage.caption?.trim() ?? '',
      media: {
        kind: 'document',
        filename: inner.documentMessage.fileName?.trim() || 'whatsapp-document',
        mimeType: inner.documentMessage.mimetype || 'application/octet-stream',
      },
    };
  }

  const text =
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.videoMessage?.caption ||
    '';

  return { text: text.trim() };
}

export async function downloadWhatsappAttachments(params: {
  readonly msg: WAMessage;
  readonly extracted: ExtractedWhatsappMessage;
  readonly downloadMedia?: (msg: WAMessage) => Promise<Buffer>;
}): Promise<InboundAttachment[]> {
  if (!params.extracted.media) return [];
  const downloader =
    params.downloadMedia ??
    (async (m: WAMessage) => {
      const buf = await downloadMediaMessage(m, 'buffer', {});
      return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    });

  try {
    const data = await downloader(params.msg);
    if (!data || data.byteLength === 0) return [];
    return [
      {
        filename: params.extracted.media.filename,
        mimeType: params.extracted.media.mimeType,
        data,
      },
    ];
  } catch {
    return [];
  }
}

export interface WhatsappSendSocket {
  sendMessage: WASocket['sendMessage'];
}

export async function sendWhatsappOutbound(params: {
  readonly sock: WhatsappSendSocket;
  readonly message: OutboundMessage;
  readonly loopGuard: SentMessageLoopGuard;
}): Promise<void> {
  const { sock, message, loopGuard } = params;
  const chunks = chunkTextByLimit(message.text, WHATSAPP_MAX_TEXT_CHARS);
  const attachments = message.attachments ?? [];

  if (attachments.length === 0) {
    const toSend = chunks.length > 0 ? chunks : ['(Empty reply)'];
    for (const chunk of toSend) {
      const sent = await sock.sendMessage(message.chatId, { text: chunk });
      loopGuard.recordOutboundId(sent?.key?.id);
    }
    return;
  }

  const [firstCaption, ...remainingText] = chunks;
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    const caption = i === 0 ? firstCaption : undefined;
    const sent = att.isImage
      ? await sock.sendMessage(message.chatId, {
          image: att.data,
          mimetype: att.mimeType,
          fileName: att.filename,
          caption,
        })
      : await sock.sendMessage(message.chatId, {
          document: att.data,
          mimetype: att.mimeType,
          fileName: att.filename,
          caption,
        });
    loopGuard.recordOutboundId(sent?.key?.id);
  }

  for (const extra of remainingText) {
    const sent = await sock.sendMessage(message.chatId, { text: extra });
    loopGuard.recordOutboundId(sent?.key?.id);
  }
}
