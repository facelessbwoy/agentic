/**
 * WhatsApp Baileys Media Extraction, Download, Chunked Delivery, and Outbound
 * Workspace File Upload.
 */

import { randomBytes } from 'node:crypto';
import {
  downloadMediaMessage,
  getContentType,
  normalizeMessageContent,
  type WAMessage,
  type WASocket,
  type proto,
} from '@whiskeysockets/baileys';
import type {
  InboundAttachment,
  InboundParticipantInfo,
  OutboundMessage,
} from '../../types.js';
import { chunkTextByLimit } from '../chunker.js';
import { formatMarkdownForWhatsapp } from './format.js';
import { normalizeJidDigits, type SentMessageLoopGuard } from './loopGuard.js';
import { extractOutboundPollsFromText, type WhatsappPollStore } from './polls.js';

export const WHATSAPP_MAX_TEXT_CHARS = 3_800;

export interface ExtractedPollCreation {
  readonly question: string;
  readonly options: readonly string[];
  readonly selectableCount: number;
  readonly messageSecret?: Uint8Array | null;
}

export interface ExtractedWhatsappMessage {
  readonly text: string;
  readonly mentionedJids?: readonly string[];
  readonly quotedParticipant?: string;
  readonly quotedStanzaId?: string;
  readonly pollCreation?: ExtractedPollCreation;
  readonly pollUpdate?: proto.Message.IPollUpdateMessage;
  readonly media?: {
    readonly kind: 'image' | 'video' | 'document' | 'audio';
    readonly filename: string;
    readonly mimeType: string;
    readonly viewOnce?: boolean;
    readonly ephemeral?: boolean;
    readonly ptt?: boolean;
  };
}

interface UnwrappedWhatsappEnvelope {
  readonly content: proto.IMessage | null | undefined;
  readonly isViewOnce: boolean;
  readonly isEphemeral: boolean;
}

/**
 * Inspects outer WhatsApp wrapper layers to capture `viewOnce` / `ephemeral`
 * flags BEFORE normalizing via Baileys' `normalizeMessageContent()`, because
 * Baileys strips `viewOnceMessage` / `viewOnceMessageV2` /
 * `viewOnceMessageV2Extension` wrappers without copying `viewOnce: true` onto
 * the inner message object.
 */
function unwrapWhatsappEnvelope(msg?: proto.IMessage | null): UnwrappedWhatsappEnvelope {
  if (!msg) {
    return { content: msg, isViewOnce: false, isEphemeral: false };
  }

  let isViewOnce = false;
  let isEphemeral = false;
  let cursor: proto.IMessage | null | undefined = msg;
  const maxDepth = 16;

  for (let i = 0; i < maxDepth && cursor; i++) {
    if (cursor.ephemeralMessage?.message) {
      isEphemeral = true;
      cursor = cursor.ephemeralMessage.message;
      continue;
    }
    if (cursor.viewOnceMessage?.message) {
      isViewOnce = true;
      cursor = cursor.viewOnceMessage.message;
      continue;
    }
    if (cursor.viewOnceMessageV2?.message) {
      isViewOnce = true;
      cursor = cursor.viewOnceMessageV2.message;
      continue;
    }
    if (cursor.viewOnceMessageV2Extension?.message) {
      isViewOnce = true;
      cursor = cursor.viewOnceMessageV2Extension.message;
      continue;
    }
    if (cursor.documentWithCaptionMessage?.message) {
      cursor = cursor.documentWithCaptionMessage.message;
      continue;
    }
    if (cursor.botInvokeMessage?.message) {
      cursor = cursor.botInvokeMessage.message;
      continue;
    }
    if (cursor.associatedChildMessage?.message) {
      cursor = cursor.associatedChildMessage.message;
      continue;
    }
    if (cursor.editedMessage?.message?.protocolMessage?.editedMessage) {
      cursor = cursor.editedMessage.message.protocolMessage.editedMessage;
      continue;
    }
    if (cursor.editedMessage?.message) {
      cursor = cursor.editedMessage.message;
      continue;
    }
    break;
  }

  const normalized = normalizeMessageContent(cursor ?? msg) ?? cursor;
  if (normalized) {
    const type = getContentType(normalized);
    if (type) {
      const node = (normalized as Record<string, { viewOnce?: boolean } | undefined>)[type];
      if (node?.viewOnce === true) {
        isViewOnce = true;
      }
    }
  }

  return { content: normalized, isViewOnce, isEphemeral };
}

function extractContextInfo(inner: proto.IMessage): proto.IContextInfo | null | undefined {
  return (
    inner.extendedTextMessage?.contextInfo ??
    inner.imageMessage?.contextInfo ??
    inner.documentMessage?.contextInfo ??
    inner.videoMessage?.contextInfo ??
    inner.audioMessage?.contextInfo ??
    inner.buttonsResponseMessage?.contextInfo ??
    inner.listResponseMessage?.contextInfo ??
    inner.templateButtonReplyMessage?.contextInfo
  );
}

export function extractWhatsappMessageParts(
  msg: Pick<WAMessage, 'message'>,
): ExtractedWhatsappMessage {
  const { content: inner, isViewOnce, isEphemeral } = unwrapWhatsappEnvelope(msg.message);
  if (!inner) {
    return { text: '' };
  }

  const contentType = getContentType(inner);
  const contextInfo = extractContextInfo(inner);
  const mentionedJids = (contextInfo?.mentionedJid ?? []).filter(
    (jid): jid is string => typeof jid === 'string' && jid.trim().length > 0,
  );
  const quotedParticipant = contextInfo?.participant?.trim() || undefined;
  const quotedStanzaId = contextInfo?.stanzaId?.trim() || undefined;
  const mentionMeta = {
    ...(mentionedJids.length > 0 ? { mentionedJids } : {}),
    ...(quotedParticipant ? { quotedParticipant } : {}),
    ...(quotedStanzaId ? { quotedStanzaId } : {}),
  };
  const privacyMeta = {
    ...(isViewOnce ? { viewOnce: true } : {}),
    ...(isEphemeral ? { ephemeral: true } : {}),
  };

  if (contentType === 'imageMessage' || inner.imageMessage) {
    const img = inner.imageMessage!;
    const mime = img.mimetype || 'image/jpeg';
    const ext = mime.includes('png')
      ? 'png'
      : mime.includes('webp')
        ? 'webp'
        : mime.includes('gif')
          ? 'gif'
          : 'jpg';
    return {
      text: img.caption?.trim() ?? '',
      ...mentionMeta,
      media: {
        kind: 'image',
        filename: isViewOnce ? `whatsapp-view-once.${ext}` : `whatsapp-image.${ext}`,
        mimeType: mime,
        ...privacyMeta,
        ...(img.viewOnce ? { viewOnce: true } : {}),
      },
    };
  }

  if (contentType === 'videoMessage' || inner.videoMessage) {
    const vid = inner.videoMessage!;
    const mime = vid.mimetype || 'video/mp4';
    const ext = mime.includes('webm') ? 'webm' : mime.includes('quicktime') ? 'mov' : 'mp4';
    return {
      text: vid.caption?.trim() ?? '',
      ...mentionMeta,
      media: {
        kind: 'video',
        filename: isViewOnce ? `whatsapp-view-once.${ext}` : `whatsapp-video.${ext}`,
        mimeType: mime,
        ...privacyMeta,
        ...(vid.viewOnce ? { viewOnce: true } : {}),
      },
    };
  }

  if (contentType === 'documentMessage' || inner.documentMessage) {
    const doc = inner.documentMessage!;
    return {
      text: doc.caption?.trim() ?? '',
      ...mentionMeta,
      media: {
        kind: 'document',
        filename: doc.fileName?.trim() || 'whatsapp-document',
        mimeType: doc.mimetype || 'application/octet-stream',
        ...privacyMeta,
      },
    };
  }

  if (contentType === 'audioMessage' || inner.audioMessage) {
    const aud = inner.audioMessage!;
    const mime = aud.mimetype || 'audio/ogg; codecs=opus';
    const ext = mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('mpeg') ? 'mp3' : 'ogg';
    return {
      text: '',
      ...mentionMeta,
      media: {
        kind: 'audio',
        filename: isViewOnce ? `whatsapp-view-once.${ext}` : `whatsapp-audio.${ext}`,
        mimeType: mime,
        ...(aud.ptt ? { ptt: true } : {}),
        ...privacyMeta,
        ...(aud.viewOnce ? { viewOnce: true } : {}),
      },
    };
  }

  const pollCreationRaw =
    inner.pollCreationMessage ??
    inner.pollCreationMessageV2 ??
    inner.pollCreationMessageV3 ??
    (inner as unknown as { pollCreationMessageV5?: proto.Message.IPollCreationMessage })
      .pollCreationMessageV5 ??
    (inner as unknown as { pollCreationMessageV6?: proto.Message.IPollCreationMessage })
      .pollCreationMessageV6;

  if (pollCreationRaw) {
    const question = pollCreationRaw.name?.trim() || 'Untitled Poll';
    const options = (pollCreationRaw.options ?? [])
      .map((o) => o.optionName?.trim() ?? '')
      .filter((o) => o.length > 0);
    const selectableCount = pollCreationRaw.selectableOptionsCount ?? 0;
    const messageSecret =
      msg.message?.messageContextInfo?.messageSecret ?? pollCreationRaw.encKey ?? undefined;
    const optionListText =
      options.length > 0
        ? options.map((opt, idx) => `${idx + 1}) ${opt}`).join(', ')
        : 'none';
    const pollSummaryText = `[WhatsApp Poll Created: "${question}" | Options: ${optionListText}${selectableCount === 1 ? ' (single choice)' : ' (multiple choice)'}]`;

    return {
      text: pollSummaryText,
      ...mentionMeta,
      pollCreation: {
        question,
        options,
        selectableCount,
        messageSecret,
      },
    };
  }

  if (inner.pollUpdateMessage) {
    return {
      text: '',
      ...mentionMeta,
      pollUpdate: inner.pollUpdateMessage,
    };
  }

  const text =
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.buttonsResponseMessage?.selectedDisplayText ||
    inner.listResponseMessage?.title ||
    inner.templateButtonReplyMessage?.selectedDisplayText ||
    '';

  return {
    text: text.trim(),
    ...mentionMeta,
  };
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractJidUserToken(jid: string): string {
  return jid.split('@')[0]?.split(':')[0] ?? jid;
}

export interface ResolveInboundMentionsOptions {
  readonly agentName?: string;
  readonly botIds?: readonly (string | undefined)[];
  readonly participants?: readonly InboundParticipantInfo[];
  readonly extraLabelByDigits?: Readonly<Record<string, string>>;
}

/**
 * Rewrites raw inbound WhatsApp `@<lid>` / `@<phone>` mention tokens (such as
 * `@180737374449833`) into readable `@Name` labels (e.g. `@Skye`, `@Trovily`)
 * so the LLM immediately recognizes who was mentioned instead of seeing raw LID
 * digits. Code blocks and inline code are left untouched.
 */
export function resolveInboundWhatsappMentions(
  inputText: string,
  options: ResolveInboundMentionsOptions,
): string {
  if (!inputText || !inputText.includes('@')) {
    return inputText;
  }

  const labelByDigits = new Map<string, string>();
  if (options.extraLabelByDigits) {
    for (const [rawKey, rawLabel] of Object.entries(options.extraLabelByDigits)) {
      const digits = normalizeJidDigits(rawKey);
      const label = rawLabel.trim();
      if (digits && label) {
        labelByDigits.set(digits, label);
      }
    }
  }
  if (options.participants) {
    for (const p of options.participants) {
      const label = p.name?.trim();
      if (!label) continue;
      const jidDigits = normalizeJidDigits(p.jid);
      const senderDigits = normalizeJidDigits(p.senderId);
      if (jidDigits) labelByDigits.set(jidDigits, label);
      if (senderDigits) labelByDigits.set(senderDigits, label);
    }
  }
  const cleanAgentName = options.agentName?.trim();
  if (cleanAgentName && options.botIds) {
    for (const rawId of options.botIds) {
      if (!rawId) continue;
      const digits = normalizeJidDigits(rawId);
      if (digits) {
        labelByDigits.set(digits, cleanAgentName);
      }
    }
  }

  if (labelByDigits.size === 0) {
    return inputText;
  }

  const placeholders: string[] = [];
  const stash = (raw: string): string => {
    const idx = placeholders.length;
    placeholders.push(raw);
    return `\u0000WA_IN_MENTION_CODE_${idx}\u0000`;
  };

  let text = inputText.replace(/```[\s\S]*?```/g, (m) => stash(m));
  text = text.replace(/`[^`\n]+`/g, (m) => stash(m));

  text = text.replace(
    /@[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]*(\d{6,16})\b/g,
    (full, digits: string) => {
      const label = labelByDigits.get(digits);
      return label ? `@${label}` : full;
    },
  );

  return text.replace(/\u0000WA_IN_MENTION_CODE_(\d+)\u0000/g, (_m, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });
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
    const m = params.extracted.media;
    return [
      {
        filename: m.filename,
        mimeType: m.mimeType,
        data,
        kind: m.kind,
        ...(m.viewOnce ? { viewOnce: true } : {}),
        ...(m.ephemeral ? { ephemeral: true } : {}),
        ...(m.ptt ? { ptt: true } : {}),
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
  const { sock, message, loopGuard, participants, pollStore, botJid, onBotMessageSent } = params;
  const formattedText = formatMarkdownForWhatsapp(message.text);
  const { cleanText, polls } = extractOutboundPollsFromText(formattedText);
  const chunks = cleanText ? chunkTextByLimit(cleanText, WHATSAPP_MAX_TEXT_CHARS) : [];
  const attachments = message.attachments ?? [];

  if (attachments.length === 0) {
    const toSend = chunks.length > 0 ? chunks : polls.length === 0 ? ['(Empty reply)'] : [];
    for (const chunk of toSend) {
      const resolved = resolveWhatsappOutboundMentions(chunk, participants);
      loopGuard.recordOutboundText(message.chatId, resolved.text);
      const sent = await sock.sendMessage(message.chatId, {
        text: resolved.text,
        ...(resolved.mentions.length > 0 ? { mentions: resolved.mentions } : {}),
      });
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
      const sent = att.isImage
        ? await sock.sendMessage(message.chatId, {
            image: att.data,
            mimetype: att.mimeType,
            caption: resolvedCap?.text,
            ...(resolvedCap && resolvedCap.mentions.length > 0
              ? { mentions: resolvedCap.mentions }
              : {}),
          })
        : await sock.sendMessage(message.chatId, {
            document: att.data,
            mimetype: att.mimeType,
            fileName: att.filename,
            caption: resolvedCap?.text,
            ...(resolvedCap && resolvedCap.mentions.length > 0
              ? { mentions: resolvedCap.mentions }
              : {}),
          });
      loopGuard.recordOutboundId(sent?.key?.id);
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
      const sent = await sock.sendMessage(message.chatId, {
        text: resolved.text,
        ...(resolved.mentions.length > 0 ? { mentions: resolved.mentions } : {}),
      });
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
    const sent = await sock.sendMessage(message.chatId, {
      poll: {
        name: poll.question,
        values: [...poll.options],
        selectableCount,
        messageSecret,
      },
    });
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
