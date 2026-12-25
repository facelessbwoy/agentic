/**
 * Discord REST + Gateway Attachment Downloader, 2000-Char Chunker, and
 * Multipart File Delivery.
 */

import { validateExtensionUrl } from '../../../api/service/middleware.js';
import type { InboundAttachment, OutboundMessage } from '../../types.js';
import { chunkTextByLimit } from '../chunker.js';

export const DISCORD_MAX_TEXT_CHARS = 2_000;
const DISCORD_API_BASE = 'https://discord.com/api/v10';
const MAX_DISCORD_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export interface DiscordAttachmentLike {
  readonly id?: string;
  readonly filename?: string;
  readonly content_type?: string;
  readonly size?: number;
  readonly url?: string;
}

export async function downloadDiscordAttachments(params: {
  readonly attachments?: readonly DiscordAttachmentLike[];
  readonly fetchImpl?: typeof fetch;
  readonly allowPrivateUrls?: boolean;
}): Promise<InboundAttachment[]> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const results: InboundAttachment[] = [];

  for (const att of params.attachments ?? []) {
    if (!att.url) continue;
    if ((att.size ?? 0) > MAX_DISCORD_ATTACHMENT_BYTES) continue;
    try {
      const safeUrl = validateExtensionUrl(att.url, params.allowPrivateUrls ?? false);
      const resp = await fetchImpl(safeUrl);
      if (!resp.ok) continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_DISCORD_ATTACHMENT_BYTES) continue;
      results.push({
        filename: att.filename?.trim() || 'discord-attachment',
        mimeType: att.content_type?.trim() || 'application/octet-stream',
        data: buf,
      });
    } catch {
      // Skip invalid or unreachable attachment URLs cleanly.
    }
  }

  return results;
}

export async function sendDiscordOutbound(params: {
  readonly botToken: string;
  readonly message: OutboundMessage;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
}): Promise<void> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const apiBase = (params.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, '');
  const endpoint = `${apiBase}/channels/${encodeURIComponent(params.message.chatId)}/messages`;
  const chunks = chunkTextByLimit(params.message.text, DISCORD_MAX_TEXT_CHARS);
  const attachments = params.message.attachments ?? [];

  if (attachments.length === 0) {
    const toSend = chunks.length > 0 ? chunks : ['(Empty reply)'];
    for (let i = 0; i < toSend.length; i++) {
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bot ${params.botToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          content: toSend[i]!,
          ...(i === 0 && params.message.replyToMessageId
            ? { message_reference: { message_id: params.message.replyToMessageId } }
            : {}),
        }),
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`Discord message send failed (HTTP ${resp.status}): ${errText}`);
      }
    }
    return;
  }

  const [firstText, ...remaining] = chunks;
  const form = new FormData();
  form.append(
    'payload_json',
    JSON.stringify({
      content: firstText ?? '',
      ...(params.message.replyToMessageId
        ? { message_reference: { message_id: params.message.replyToMessageId } }
        : {}),
    }),
  );

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    const bytes = new Uint8Array(att.data.buffer, att.data.byteOffset, att.data.byteLength);
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    form.append(`files[${i}]`, new Blob([copy], { type: att.mimeType }), att.filename);
  }

  const uploadResp = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { authorization: `Bot ${params.botToken}` },
    body: form,
  });
  if (!uploadResp.ok) {
    const errText = await uploadResp.text().catch(() => '');
    throw new Error(`Discord multipart send failed (HTTP ${uploadResp.status}): ${errText}`);
  }

  for (const extra of remaining) {
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bot ${params.botToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: extra }),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Discord follow-up chunk failed (HTTP ${resp.status}): ${errText}`);
    }
  }
}
