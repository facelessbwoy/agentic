/**
 * WhatsApp outbound delivery helpers: mention resolution, document filename
 * sanitization, quoted reply threading, chunked text, media, and polls.
 */

import { randomBytes } from 'node:crypto';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { InboundParticipantInfo, OutboundMessage } from '../../types.js';
import { chunkTextByLimit } from '../chunker.js';
import { formatMarkdownForWhatsapp } from './format.js';
import { normalizeJidDigits, type SentMessageLoopGuard } from './loopGuard.js';
import { extractOutboundPollsFromText, type WhatsappPollStore } from './polls.js';

export const WHATSAPP_MAX_TEXT_CHARS = 3_800;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractJidUserToken(jid: string): string {
  return jid.split('@')[0]?.split(':')[0] ?? jid;
}

/**
 * Resolves `@Name` or `@<digits>` references inside an outbound WhatsApp message
 * against known group participants, rewriting `@Name` to `@<jidUser>` and
 * returning deduplicated Baileys `mentions` JIDs. Code blocks are untouched.
 */
export function resolveWhatsappOutboundMentions(
  inputText: string,
  participants: readonly InboundParticipantInfo[] = [],
): { readonly text: string; readonly mentions: string[] } {
  if (!inputText || participants.length === 0) {
    return { text: inputText, mentions: [] };
  }

  const placeholders: string[] = [];
  const stash = (raw: string): string => {
    const idx = placeholders.length;
    placeholders.push(raw);
    return `\u0000WA_MENTION_CODE_${idx}\u0000`;
  };

  let text = inputText.replace(/```[\s\S]*?```/g, (m) => stash(m));
  text = text.replace(/`[^`\n]+`/g, (m) => stash(m));

  const byDigits = new Map<string, InboundParticipantInfo>();
  const firstWordCounts = new Map<string, number>();
  for (const p of participants) {
    const jidDigits = normalizeJidDigits(p.jid);
    const senderDigits = normalizeJidDigits(p.senderId);
    if (jidDigits) byDigits.set(jidDigits, p);
    if (senderDigits) byDigits.set(senderDigits, p);
    const firstWord = p.name?.trim().split(/\s+/)[0]?.toLowerCase();
    if (firstWord && firstWord.length >= 2) {
      firstWordCounts.set(firstWord, (firstWordCounts.get(firstWord) ?? 0) + 1);
    }
  }

  const nameAliases: Array<{ readonly alias: string; readonly participant: InboundParticipantInfo }> = [];
  for (const p of participants) {
    const fullName = p.name?.trim();
    if (!fullName || fullName.length < 2) continue;
    nameAliases.push({ alias: fullName, participant: p });
    const firstWord = fullName.split(/\s+/)[0];
    if (
      firstWord &&
      firstWord.length >= 2 &&
      firstWord.toLowerCase() !== fullName.toLowerCase() &&
      firstWordCounts.get(firstWord.toLowerCase()) === 1
    ) {
      nameAliases.push({ alias: firstWord, participant: p });
    }
  }
  nameAliases.sort((a, b) => b.alias.length - a.alias.length);

  const mentionJids = new Set<string>();

  // 1. Resolve explicit @<digits>
  text = text.replace(/@(\d{6,15})\b/g, (full, digits: string) => {
    const match = byDigits.get(digits);
    if (!match) return full;
    mentionJids.add(match.jid);
    return `@${extractJidUserToken(match.jid)}`;
  });

  // 2. Resolve explicit @<Name>
  for (const { alias, participant } of nameAliases) {
    const regex = new RegExp(
      `(^|[\\s,([{"'])@${escapeRegExp(alias)}(?=$|[\\s.,!?:;)\\]}'"/])`,
      'gi',
    );
    text = text.replace(regex, (_full, prefix: string) => {
      mentionJids.add(participant.jid);
      return `${prefix}@${extractJidUserToken(participant.jid)}`;
    });
  }

  text = text.replace(/\u0000WA_MENTION_CODE_(\d+)\u0000/g, (_m, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });

  return { text, mentions: Array.from(mentionJids) };
}

export interface WhatsappSendSocket {
  sendMessage: WASocket['sendMessage'];
}

const MIME_DEFAULT_EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/zip': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

export function sanitizeWhatsappDocumentFilename(rawFilename: string, mimeType?: string): string {
  const base = (rawFilename || '').split(/[\\/]/).pop() ?? '';
  let cleaned = base
    .replace(/[\0-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');

  const cleanMime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const defaultExt = MIME_DEFAULT_EXTENSIONS[cleanMime] ?? '';

  if (!cleaned) {
    return `document${defaultExt || '.bin'}`;
  }

  const lastDot = cleaned.lastIndexOf('.');
  let stem = lastDot > 0 ? cleaned.slice(0, lastDot) : cleaned;
  let ext = lastDot > 0 ? cleaned.slice(lastDot) : '';
  if (!ext && defaultExt) {
    ext = defaultExt;
  }
  if (ext.length > 16) {
    stem = `${stem}${ext}`;
    ext = defaultExt;
  }
  const maxStemLen = Math.max(8, 120 - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. ]+$/, '');
  }
  return `${stem || 'document'}${ext}`;
}

async function sendWithOptionalQuote(
  sock: WhatsappSendSocket,
  chatId: string,
  payload: Parameters<WASocket['sendMessage']>[1],
  quoted?: WAMessage,
): Promise<WAMessage | undefined> {
  if (quoted) {
    try {
      return await sock.sendMessage(chatId, payload, { quoted });
    } catch {
      // Retry without quote if WhatsApp rejects a stale or missing stanza.
    }
  }
  return await sock.sendMessage(chatId, payload);
}

export async function sendWhatsappOutbound(params: {
  readonly sock: WhatsappSendSocket;
  readonly message: OutboundMessage;
  readonly loopGuard: SentMessageLoopGuard;
  readonly quotedMessage?: WAMessage;
  readonly participants?: readonly InboundParticipantInfo[];
  readonly pollStore?: WhatsappPollStore;
  readonly botJid?: string;
  readonly onBotMessageSent?: (info: {
    readonly messageId?: string;
    readonly chatId: string;
    readonly text: string;
    readonly timestamp: number;
  }) => Promise<void> | void;
}): Promise<void> {
  const { sock, message, loopGuard, quotedMessage, participants, pollStore, botJid, onBotMessageSent } = params;
  const formattedText = formatMarkdownForWhatsapp(message.text);
  const { cleanText, polls } = extractOutboundPollsFromText(formattedText);
  const chunks = cleanText ? chunkTextByLimit(cleanText, WHATSAPP_MAX_TEXT_CHARS) : [];
  const attachments = message.attachments ?? [];
  const quoteForFirst = message.replyToMessageId && quotedMessage ? quotedMessage : undefined;
  let quoteUsed = false;

  const takeQuote = (): WAMessage | undefined => {
    if (!quoteForFirst || quoteUsed) return undefined;
    quoteUsed = true;
    return quoteForFirst;
  };

  if (attachments.length === 0) {
    const toSend = chunks.length > 0 ? chunks : polls.length === 0 ? ['(Empty reply)'] : [];
    for (const chunk of toSend) {
      const resolved = resolveWhatsappOutboundMentions(chunk, participants);
      loopGuard.recordOutboundText(message.chatId, resolved.text);
      const sent = await sendWithOptionalQuote(
        sock,
        message.chatId,
        {
          text: resolved.text,
          ...(resolved.mentions.length > 0 ? { mentions: resolved.mentions } : {}),
        },
        takeQuote(),
      );
      loopGuard.recordOutboundId(sent?.key?.id);
      if (onBotMessageSent) {
        await Promise.resolve(
          onBotMessageSent({
            messageId: sent?.key?.id ?? undefined,
            chatId: message.chatId,
            text: chunk,
            timestamp: Date.now(),
          }),
        ).catch(() => undefined);
      }
    }
  } else {
    const [firstCaption, ...remainingText] = chunks;
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i]!;
      const rawCaption = att.caption ?? (i === 0 ? firstCaption : undefined);
      const resolvedCap = rawCaption
        ? resolveWhatsappOutboundMentions(rawCaption, participants)
        : undefined;
      if (resolvedCap?.text) loopGuard.recordOutboundText(message.chatId, resolvedCap.text);
      const quote = takeQuote();
      const sent = att.isSticker
        ? await sendWithOptionalQuote(sock, message.chatId, { sticker: att.data }, quote)
        : att.isAudio
          ? await sendWithOptionalQuote(
              sock,
              message.chatId,
              {
                audio: att.data,
                mimetype: att.mimeType,
                ...(att.ptt ? { ptt: true } : {}),
              },
              quote,
            )
          : att.isVideo
            ? await sendWithOptionalQuote(
                sock,
                message.chatId,
                {
                  video: att.data,
                  mimetype: att.mimeType,
                  caption: resolvedCap?.text,
                  ...(resolvedCap && resolvedCap.mentions.length > 0
                    ? { mentions: resolvedCap.mentions }
                    : {}),
                },
                quote,
              )
            : att.isImage
              ? await sendWithOptionalQuote(
                  sock,
                  message.chatId,
                  {
                    image: att.data,
                    mimetype: att.mimeType,
                    caption: resolvedCap?.text,
                    ...(resolvedCap && resolvedCap.mentions.length > 0
                      ? { mentions: resolvedCap.mentions }
                      : {}),
                  },
                  quote,
                )
              : await sendWithOptionalQuote(
                  sock,
                  message.chatId,
                  {
                    document: att.data,
                    mimetype: att.mimeType,
                    fileName: sanitizeWhatsappDocumentFilename(att.filename, att.mimeType),
                    caption: resolvedCap?.text,
                    ...(resolvedCap && resolvedCap.mentions.length > 0
                      ? { mentions: resolvedCap.mentions }
                      : {}),
                  },
                  quote,
                );
      loopGuard.recordOutboundId(sent?.key?.id);
      if (att.isAudio && resolvedCap?.text) {
        const captionSent = await sendWithOptionalQuote(
          sock,
          message.chatId,
          {
            text: resolvedCap.text,
            ...(resolvedCap.mentions.length > 0 ? { mentions: resolvedCap.mentions } : {}),
          },
          undefined,
        );
        loopGuard.recordOutboundId(captionSent?.key?.id);
      }
      if (onBotMessageSent && rawCaption) {
        await Promise.resolve(
          onBotMessageSent({
            messageId: sent?.key?.id ?? undefined,
            chatId: message.chatId,
            text: rawCaption,
            timestamp: Date.now(),
          }),
        ).catch(() => undefined);
      }
    }

    for (const extra of remainingText) {
      const resolved = resolveWhatsappOutboundMentions(extra, participants);
      loopGuard.recordOutboundText(message.chatId, resolved.text);
      const sent = await sendWithOptionalQuote(
        sock,
        message.chatId,
        {
          text: resolved.text,
          ...(resolved.mentions.length > 0 ? { mentions: resolved.mentions } : {}),
        },
        undefined,
      );
      loopGuard.recordOutboundId(sent?.key?.id);
      if (onBotMessageSent) {
        await Promise.resolve(
          onBotMessageSent({
            messageId: sent?.key?.id ?? undefined,
            chatId: message.chatId,
            text: extra,
            timestamp: Date.now(),
          }),
        ).catch(() => undefined);
      }
    }
  }

  for (const poll of polls) {
    const messageSecret = randomBytes(32);
    const selectableCount = poll.multiple ? 0 : 1;
    const sent = await sendWithOptionalQuote(
      sock,
      message.chatId,
      {
        poll: {
          name: poll.question,
          values: [...poll.options],
          selectableCount,
          messageSecret,
        },
      },
      takeQuote(),
    );
    loopGuard.recordOutboundId(sent?.key?.id);
    if (sent?.key?.id && pollStore) {
      pollStore.recordPollCreation({
        pollId: sent.key.id,
        chatId: message.chatId,
        creatorJid: botJid || message.chatId,
        question: poll.question,
        options: poll.options,
        selectableCount,
        messageSecret,
      });
    }
  }
}

/**
 * Checks whether a raw WhatsApp message contains a view-once wrapper or flag
 * so forwarding NEVER leaks ephemeral view-once media.
 */
function hasViewOnceWrapper(message: WAMessage['message']): boolean {
  let cursor = message;
  for (let i = 0; i < 8 && cursor; i++) {
    if (
      cursor.viewOnceMessage ||
      cursor.viewOnceMessageV2 ||
      cursor.viewOnceMessageV2Extension ||
      cursor.imageMessage?.viewOnce ||
      cursor.videoMessage?.viewOnce ||
      cursor.audioMessage?.viewOnce
    ) {
      return true;
    }
    cursor =
      cursor.ephemeralMessage?.message ??
      cursor.documentWithCaptionMessage?.message ??
      cursor.editedMessage?.message ??
      undefined;
  }
  return false;
}

/**
 * Forwards an existing WhatsApp `WAMessage` using Baileys' native
 * `{ forward, force }` payload so WhatsApp renders the genuine "Forwarded"
 * header, increments `forwardingScore`, and preserves media/caption types.
 * Records the sent ID in `loopGuard` to prevent echo loops.
 */
export async function forwardWhatsappMessage(params: {
  readonly sock: WhatsappSendSocket;
  readonly targetChatId: string;
  readonly sourceMessage: WAMessage;
  readonly loopGuard: SentMessageLoopGuard;
  readonly force?: boolean;
}): Promise<{ readonly ok: boolean; readonly forwardedMessageId?: string; readonly error?: string }> {
  const { sock, targetChatId, sourceMessage, loopGuard, force = true } = params;
  if (!sourceMessage?.message) {
    return { ok: false, error: 'Source message has no forwardable content.' };
  }
  if (hasViewOnceWrapper(sourceMessage.message)) {
    return { ok: false, error: 'View-once messages cannot be forwarded for privacy.' };
  }
  const normalizedTarget = targetChatId.trim();
  if (!normalizedTarget) {
    return { ok: false, error: 'Missing target chat ID for forwarding.' };
  }
  try {
    const sent = await sock.sendMessage(normalizedTarget, {
      forward: sourceMessage,
      force,
    });
    const sentId = sent?.key?.id ?? undefined;
    loopGuard.recordOutboundId(sentId);
    return { ok: true, forwardedMessageId: sentId };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

