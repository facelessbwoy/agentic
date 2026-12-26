/**
 * WhatsApp Baileys Media Extraction, Download, Chunked Delivery, and Outbound
 * Workspace File Upload.
 */

import {
  downloadMediaMessage,
  extractMessageContent,
  getContentType,
  normalizeMessageContent,
  type WAMessage,
  type WASocket,
  type proto,
} from '@whiskeysockets/baileys';
import type { InboundAttachment, InboundParticipantInfo } from '../../types.js';
import { normalizeJidDigits } from './loopGuard.js';

export {
  WHATSAPP_MAX_TEXT_CHARS,
  forwardWhatsappMessage,
  resolveWhatsappOutboundMentions,
  sanitizeWhatsappDocumentFilename,
  sendWhatsappOutbound,
  type WhatsappSendSocket,
} from './outbound.js';

export interface ExtractedPollCreation {
  readonly question: string;
  readonly options: readonly string[];
  readonly selectableCount: number;
  readonly messageSecret?: Uint8Array | null;
}

export interface ExtractedWhatsappMedia {
  readonly kind: 'image' | 'video' | 'document' | 'audio' | 'sticker';
  readonly filename: string;
  readonly mimeType: string;
  readonly viewOnce?: boolean;
  readonly ephemeral?: boolean;
  readonly ptt?: boolean;
  readonly ptv?: boolean;
  readonly animated?: boolean;
  readonly fromQuoted?: boolean;
}

export interface ExtractedQuotedWhatsappMessage {
  readonly stanzaId?: string;
  readonly participant?: string;
  readonly remoteJid?: string;
  readonly text?: string;
  readonly media?: ExtractedWhatsappMedia;
  readonly rawQuotedMessage?: proto.IMessage;
}

export interface ExtractedForwardInfo {
  readonly isForwarded: boolean;
  readonly forwardingScore?: number;
  readonly isFrequentlyForwarded?: boolean;
  readonly newsletterName?: string;
  readonly newsletterJid?: string;
}

export interface ExtractedWhatsappMessage {
  readonly text: string;
  readonly mentionedJids?: readonly string[];
  readonly quotedParticipant?: string;
  readonly quotedStanzaId?: string;
  readonly quoted?: ExtractedQuotedWhatsappMessage;
  readonly forwarded?: ExtractedForwardInfo;
  readonly pollCreation?: ExtractedPollCreation;
  readonly pollUpdate?: proto.Message.IPollUpdateMessage;
  readonly media?: ExtractedWhatsappMedia;
  readonly isViewOnce?: boolean;
  readonly isEphemeral?: boolean;
}

const NON_MEDIA_URL_HOSTS = new Set(['a.whatsapp.net', 'web.whatsapp.net']);
export const DEFAULT_WHATSAPP_MEDIA_MAX_MB = 50;
export const DEFAULT_WHATSAPP_DOWNLOAD_TIMEOUT_MS = 45_000;

export interface BaileysNoopLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
  child(bindings?: unknown): BaileysNoopLogger;
}

const BAILEYS_NOOP_LOGGER: BaileysNoopLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  fatal() {},
  child() {
    return BAILEYS_NOOP_LOGGER;
  },
};

/**
 * Builds the Baileys `downloadMediaMessage` context object.
 * Baileys calls `ctx.logger.info(...)` before invoking `ctx.reuploadRequest(msg)`
 * on HTTP 404/410 media responses, so omitting `logger` causes a TypeError crash.
 */
export function createBaileysDownloadContext(
  reuploadRequest?: (message: WAMessage) => Promise<WAMessage>,
): { readonly reuploadRequest: (message: WAMessage) => Promise<WAMessage>; readonly logger: BaileysNoopLogger } | undefined {
  if (!reuploadRequest) return undefined;
  return {
    reuploadRequest,
    logger: BAILEYS_NOOP_LOGGER,
  };
}

interface UnwrappedWhatsappEnvelope {
  readonly content: proto.IMessage | null | undefined;
  readonly isViewOnce: boolean;
  readonly isEphemeral: boolean;
}

/**
 * Inspects outer WhatsApp wrapper layers to capture `viewOnce` / `ephemeral`
 * flags BEFORE normalizing via Baileys' `normalizeMessageContent()` and
 * `extractMessageContent()`, because Baileys strips wrappers without copying
 * `viewOnce: true` onto the inner message object.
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
    const rec = cursor as Record<string, { message?: proto.IMessage | null; editedMessage?: proto.IMessage | null; type?: number; protocolMessage?: { editedMessage?: proto.IMessage | null } | null } | undefined>;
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
    if (rec.groupStatusMessage?.message) {
      cursor = rec.groupStatusMessage.message;
      continue;
    }
    if (rec.groupStatusMessageV2?.message) {
      cursor = rec.groupStatusMessageV2.message;
      continue;
    }
    if (rec.pollCreationOptionImageMessage?.message) {
      cursor = rec.pollCreationOptionImageMessage.message;
      continue;
    }
    if (rec.audioStickerMessage?.message) {
      cursor = rec.audioStickerMessage.message;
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
    if (cursor.protocolMessage?.editedMessage && (cursor.protocolMessage.type === 14 || cursor.protocolMessage.type === undefined)) {
      cursor = cursor.protocolMessage.editedMessage;
      continue;
    }
    break;
  }

  let normalized = normalizeMessageContent(cursor ?? msg) ?? cursor;
  if (normalized) {
    const outerType = getContentType(normalized);
    if (outerType) {
      const outerNode = (normalized as Record<string, { viewOnce?: boolean } | undefined>)[outerType];
      if (outerNode?.viewOnce === true) {
        isViewOnce = true;
      }
    }
    const extracted = extractMessageContent(normalized);
    if (extracted && extracted !== normalized) {
      const exType = getContentType(extracted);
      if (exType) {
        const exNode = (extracted as Record<string, { viewOnce?: boolean } | undefined>)[exType];
        if (exNode?.viewOnce === true) {
          isViewOnce = true;
        }
      }
      // Prefer extracted only when it preserves media/body content (e.g. interactiveMessage.header).
      const hasInteractiveHeaderMedia = Boolean(
        normalized.interactiveMessage?.header?.imageMessage ||
          normalized.interactiveMessage?.header?.videoMessage ||
          normalized.interactiveMessage?.header?.documentMessage,
      );
      if (!hasInteractiveHeaderMedia) {
        normalized = extracted;
      }
    }
  }

  return { content: normalized, isViewOnce, isEphemeral };
}

function extractContextInfo(
  rawMsg: proto.IMessage | null | undefined,
  inner: proto.IMessage,
): proto.IContextInfo | null | undefined {
  const candidates: Array<proto.IMessage | null | undefined> = [inner, rawMsg];
  for (const msg of candidates) {
    if (!msg) continue;
    const direct =
      msg.extendedTextMessage?.contextInfo ??
      msg.imageMessage?.contextInfo ??
      msg.documentMessage?.contextInfo ??
      msg.videoMessage?.contextInfo ??
      msg.ptvMessage?.contextInfo ??
      msg.audioMessage?.contextInfo ??
      msg.stickerMessage?.contextInfo ??
      msg.buttonsResponseMessage?.contextInfo ??
      msg.listResponseMessage?.contextInfo ??
      msg.templateButtonReplyMessage?.contextInfo ??
      msg.interactiveResponseMessage?.contextInfo ??
      msg.interactiveMessage?.contextInfo ??
      msg.buttonsMessage?.contextInfo ??
      msg.listMessage?.contextInfo ??
      msg.locationMessage?.contextInfo ??
      msg.liveLocationMessage?.contextInfo ??
      msg.contactMessage?.contextInfo ??
      msg.contactsArrayMessage?.contextInfo;
    if (direct) return direct;

    for (const val of Object.values(msg)) {
      if (!val || typeof val !== 'object') continue;
      if ('contextInfo' in val && (val as { contextInfo?: proto.IContextInfo }).contextInfo) {
        return (val as { contextInfo?: proto.IContextInfo }).contextInfo;
      }
    }
  }
  return undefined;
}

function formatContactSummary(inner: proto.IMessage): string | undefined {
  if (inner.contactMessage) {
    const name = inner.contactMessage.displayName?.trim();
    const vcardName = inner.contactMessage.vcard?.match(/^FN:(.+)$/im)?.[1]?.trim();
    const phone = inner.contactMessage.vcard?.match(/^TEL[^:]*:(.+)$/im)?.[1]?.trim();
    const label = name || vcardName || 'Contact';
    return `[Shared contact: ${label}${phone ? ` (${phone})` : ''}]`;
  }
  if (inner.contactsArrayMessage?.contacts?.length) {
    const count = inner.contactsArrayMessage.contacts.length;
    const names = inner.contactsArrayMessage.contacts
      .map((c) => c.displayName?.trim())
      .filter((n): n is string => Boolean(n))
      .slice(0, 5);
    return `[Shared ${count} contact${count === 1 ? '' : 's'}${names.length > 0 ? `: ${names.join(', ')}` : ''}]`;
  }
  return undefined;
}

function formatLocationSummary(inner: proto.IMessage): string | undefined {
  const loc = inner.liveLocationMessage ?? inner.locationMessage;
  if (!loc) return undefined;
  const lat = loc.degreesLatitude;
  const lng = loc.degreesLongitude;
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return undefined;
  }
  const name = 'name' in loc ? loc.name?.trim() : undefined;
  const address = 'address' in loc ? loc.address?.trim() : undefined;
  const caption = 'caption' in loc ? loc.caption?.trim() : undefined;
  const prefix = inner.liveLocationMessage ? 'Live location' : 'Location';
  const details = [name, address, `${lat}, ${lng}`, caption].filter(Boolean).join(' — ');
  return `[${prefix}: ${details}]`;
}

function extractNativeFlowText(
  response: proto.Message.IInteractiveResponseMessage | null | undefined,
): string | undefined {
  const paramsJson = response?.nativeFlowResponseMessage?.paramsJson;
  if (!paramsJson) return undefined;
  try {
    const parsed = JSON.parse(paramsJson) as Record<string, unknown>;
    if (typeof parsed.title === 'string' && parsed.title.trim()) return parsed.title.trim();
    if (typeof parsed.id === 'string' && parsed.id.trim()) return parsed.id.trim();
  } catch {
    // Ignore malformed JSON.
  }
  return undefined;
}

function extractMediaAndTextFromInner(
  inner: proto.IMessage,
  isViewOnce: boolean,
  isEphemeral: boolean,
): { readonly text: string; readonly media?: ExtractedWhatsappMedia } {
  const contentType = getContentType(inner);
  const privacyMeta = {
    ...(isViewOnce ? { viewOnce: true } : {}),
    ...(isEphemeral ? { ephemeral: true } : {}),
  };

  // Interactive/template/buttons header media
  const interactiveHeader = inner.interactiveMessage?.header;
  const interactiveBodyText = [
    interactiveHeader?.title?.trim(),
    inner.interactiveMessage?.body?.text?.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  const imageNode =
    contentType === 'imageMessage' || inner.imageMessage
      ? inner.imageMessage
      : interactiveHeader?.imageMessage ?? inner.buttonsMessage?.imageMessage ?? inner.templateMessage?.hydratedTemplate?.imageMessage;
  if (imageNode) {
    const mime = imageNode.mimetype || 'image/jpeg';
    const ext = mime.includes('png')
      ? 'png'
      : mime.includes('webp')
        ? 'webp'
        : mime.includes('gif')
          ? 'gif'
          : 'jpg';
    const vo = isViewOnce || Boolean(imageNode.viewOnce);
    return {
      text: imageNode.caption?.trim() || interactiveBodyText || inner.buttonsMessage?.contentText?.trim() || '',
      media: {
        kind: 'image',
        filename: vo ? `whatsapp-view-once.${ext}` : `whatsapp-image.${ext}`,
        mimeType: mime,
        ...privacyMeta,
        ...(vo ? { viewOnce: true } : {}),
      },
    };
  }

  const ptvNode = contentType === 'ptvMessage' || inner.ptvMessage ? inner.ptvMessage : undefined;
  const videoNode =
    ptvNode ??
    (contentType === 'videoMessage' || inner.videoMessage
      ? inner.videoMessage
      : interactiveHeader?.videoMessage ?? inner.buttonsMessage?.videoMessage ?? inner.templateMessage?.hydratedTemplate?.videoMessage);
  if (videoNode) {
    const mime = videoNode.mimetype || 'video/mp4';
    const ext = mime.includes('webm') ? 'webm' : mime.includes('quicktime') ? 'mov' : 'mp4';
    const vo = isViewOnce || Boolean(videoNode.viewOnce);
    return {
      text: videoNode.caption?.trim() || interactiveBodyText || inner.buttonsMessage?.contentText?.trim() || '',
      media: {
        kind: 'video',
        filename: vo ? `whatsapp-view-once.${ext}` : `whatsapp-video.${ext}`,
        mimeType: mime,
        ...privacyMeta,
        ...(ptvNode ? { ptv: true } : {}),
        ...(vo ? { viewOnce: true } : {}),
      },
    };
  }

  const docNode =
    contentType === 'documentMessage' || inner.documentMessage
      ? inner.documentMessage
      : interactiveHeader?.documentMessage ?? inner.buttonsMessage?.documentMessage ?? inner.templateMessage?.hydratedTemplate?.documentMessage;
  if (docNode) {
    const rawFile = docNode.fileName?.trim() || 'whatsapp-document';
    return {
      text: docNode.caption?.trim() || interactiveBodyText || inner.buttonsMessage?.contentText?.trim() || '',
      media: {
        kind: 'document',
        filename: isViewOnce ? `whatsapp-view-once-${rawFile}` : rawFile,
        mimeType: docNode.mimetype || 'application/octet-stream',
        ...privacyMeta,
      },
    };
  }

  if (contentType === 'audioMessage' || inner.audioMessage) {
    const aud = inner.audioMessage!;
    const mime = aud.mimetype || 'audio/ogg; codecs=opus';
    const ext = mime.includes('mp4') || mime.includes('m4a')
      ? 'm4a'
      : mime.includes('mpeg')
        ? 'mp3'
        : mime.includes('wav')
          ? 'wav'
          : 'ogg';
    const vo = isViewOnce || Boolean(aud.viewOnce);
    return {
      text: '',
      media: {
        kind: 'audio',
        filename: vo ? `whatsapp-view-once.${ext}` : `whatsapp-audio.${ext}`,
        mimeType: mime,
        ...(aud.ptt ? { ptt: true } : {}),
        ...privacyMeta,
        ...(vo ? { viewOnce: true } : {}),
      },
    };
  }

  if (contentType === 'stickerMessage' || inner.stickerMessage) {
    const stk = inner.stickerMessage!;
    const mime = stk.mimetype || 'image/webp';
    return {
      text: '',
      media: {
        kind: 'sticker',
        filename: isViewOnce ? 'whatsapp-view-once.webp' : 'whatsapp-sticker.webp',
        mimeType: mime,
        ...(stk.isAnimated ? { animated: true } : {}),
        ...privacyMeta,
      },
    };
  }

  const text =
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    interactiveBodyText ||
    inner.buttonsResponseMessage?.selectedDisplayText ||
    inner.buttonsResponseMessage?.selectedButtonId ||
    inner.listResponseMessage?.title ||
    inner.listResponseMessage?.singleSelectReply?.selectedRowId ||
    inner.templateButtonReplyMessage?.selectedDisplayText ||
    inner.templateButtonReplyMessage?.selectedId ||
    inner.interactiveResponseMessage?.body?.text ||
    extractNativeFlowText(inner.interactiveResponseMessage) ||
    formatContactSummary(inner) ||
    formatLocationSummary(inner) ||
    '';

  return { text: text.trim() };
}

export function extractWhatsappMessageParts(
  msg: Pick<WAMessage, 'message'>,
): ExtractedWhatsappMessage {
  const { content: inner, isViewOnce, isEphemeral } = unwrapWhatsappEnvelope(msg.message);
  if (!inner) {
    return { text: '' };
  }

  const contextInfo = extractContextInfo(msg.message, inner);
  const mentionedJids = (contextInfo?.mentionedJid ?? []).filter(
    (jid): jid is string => typeof jid === 'string' && jid.trim().length > 0,
  );
  const quotedParticipant = contextInfo?.participant?.trim() || undefined;
  const quotedStanzaId = contextInfo?.stanzaId?.trim() || undefined;
  const quotedRemoteJid = contextInfo?.remoteJid?.trim() || undefined;

  let quoted: ExtractedQuotedWhatsappMessage | undefined;
  if (contextInfo?.quotedMessage) {
    const qUnwrapped = unwrapWhatsappEnvelope(contextInfo.quotedMessage);
    const qParts = qUnwrapped.content
      ? extractMediaAndTextFromInner(
          qUnwrapped.content,
          qUnwrapped.isViewOnce,
          qUnwrapped.isEphemeral,
        )
      : { text: '' };
    quoted = {
      ...(quotedStanzaId ? { stanzaId: quotedStanzaId } : {}),
      ...(quotedParticipant ? { participant: quotedParticipant } : {}),
      ...(quotedRemoteJid ? { remoteJid: quotedRemoteJid } : {}),
      ...(qParts.text ? { text: qParts.text } : {}),
      ...(qParts.media ? { media: { ...qParts.media, fromQuoted: true } } : {}),
      rawQuotedMessage: contextInfo.quotedMessage,
    };
  } else if (quotedStanzaId || quotedParticipant) {
    quoted = {
      ...(quotedStanzaId ? { stanzaId: quotedStanzaId } : {}),
      ...(quotedParticipant ? { participant: quotedParticipant } : {}),
      ...(quotedRemoteJid ? { remoteJid: quotedRemoteJid } : {}),
    };
  }

  const newsletterInfo = (
    contextInfo as
      | (proto.IContextInfo & {
          forwardedNewsletterMessageInfo?: {
            newsletterJid?: string | null;
            newsletterName?: string | null;
          } | null;
        })
      | null
      | undefined
  )?.forwardedNewsletterMessageInfo;
  const rawScore = typeof contextInfo?.forwardingScore === 'number' ? contextInfo.forwardingScore : 0;
  const hasForwardedFlag =
    Boolean(contextInfo?.isForwarded) ||
    rawScore > 0 ||
    Boolean(newsletterInfo?.newsletterJid || newsletterInfo?.newsletterName);
  const forwarded: ExtractedForwardInfo | undefined = hasForwardedFlag
    ? {
        isForwarded: true,
        ...(rawScore > 0 ? { forwardingScore: rawScore } : {}),
        ...(rawScore >= 5 ? { isFrequentlyForwarded: true } : {}),
        ...(newsletterInfo?.newsletterName?.trim()
          ? { newsletterName: newsletterInfo.newsletterName.trim() }
          : {}),
        ...(newsletterInfo?.newsletterJid?.trim()
          ? { newsletterJid: newsletterInfo.newsletterJid.trim() }
          : {}),
      }
    : undefined;

  const mentionMeta = {
    ...(mentionedJids.length > 0 ? { mentionedJids } : {}),
    ...(quotedParticipant ? { quotedParticipant } : {}),
    ...(quotedStanzaId ? { quotedStanzaId } : {}),
    ...(quoted ? { quoted } : {}),
    ...(forwarded ? { forwarded } : {}),
    ...(isViewOnce ? { isViewOnce: true } : {}),
    ...(isEphemeral ? { isEphemeral: true } : {}),
  };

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

  const extracted = extractMediaAndTextFromInner(inner, isViewOnce, isEphemeral);
  return {
    text: extracted.text,
    ...mentionMeta,
    ...(extracted.media ? { media: extracted.media } : {}),
  };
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
    /@[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]*\+?(\d{6,16})(?::\d+)?(?=$|\D)/g,
    (full, digits: string) => {
      const label = labelByDigits.get(digits);
      return label ? `@${label}` : full;
    },
  );

  return text.replace(/\u0000WA_IN_MENTION_CODE_(\d+)\u0000/g, (_m, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });
}

export interface DownloadWhatsappAttachmentsResult {
  readonly attachments: InboundAttachment[];
  readonly unavailableNotice?: string;
}

export interface DownloadWhatsappAttachmentsParams {
  readonly msg: WAMessage;
  readonly extracted: ExtractedWhatsappMessage;
  readonly downloadMedia?: (msg: WAMessage) => Promise<Buffer>;
  readonly reuploadRequest?: WASocket['updateMediaMessage'];
  readonly mediaMaxMb?: number;
  readonly timeoutMs?: number;
  readonly mediaHost?: string;
}

function getMediaUrlHost(msg: proto.IMessage | null | undefined): string | undefined {
  if (!msg) return undefined;
  const unwrapped = unwrapWhatsappEnvelope(msg).content;
  const media =
    unwrapped?.imageMessage ??
    unwrapped?.videoMessage ??
    unwrapped?.ptvMessage ??
    unwrapped?.documentMessage ??
    unwrapped?.audioMessage ??
    unwrapped?.stickerMessage;
  const rawUrl = media?.url;
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return undefined;
  }
}

async function runBoundedMediaDownload(params: {
  readonly target: WAMessage;
  readonly downloader: (m: WAMessage) => Promise<Buffer>;
  readonly maxBytes: number;
  readonly timeoutMs: number;
}): Promise<{ readonly ok: true; readonly data: Buffer } | { readonly ok: false; readonly reason: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const data = await Promise.race([
      params.downloader(params.target),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${params.timeoutMs}ms`)),
          params.timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
    if (!data || data.byteLength === 0) {
      return { ok: false, reason: 'empty media response' };
    }
    if (data.byteLength > params.maxBytes) {
      return {
        ok: false,
        reason: `exceeds ${Math.round(params.maxBytes / (1024 * 1024))} MB limit`,
      };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function downloadWhatsappAttachmentsDetailed(
  params: DownloadWhatsappAttachmentsParams,
): Promise<DownloadWhatsappAttachmentsResult> {
  const directMedia = params.extracted.media;
  const quoted = params.extracted.quoted;
  const targetMedia = directMedia ?? quoted?.media;
  if (!targetMedia) {
    return { attachments: [] };
  }

  const maxMb =
    typeof params.mediaMaxMb === 'number' &&
    Number.isFinite(params.mediaMaxMb) &&
    params.mediaMaxMb > 0
      ? params.mediaMaxMb
      : DEFAULT_WHATSAPP_MEDIA_MAX_MB;
  const maxBytes = Math.floor(maxMb * 1024 * 1024);
  const timeoutMs =
    typeof params.timeoutMs === 'number' &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? params.timeoutMs
      : DEFAULT_WHATSAPP_DOWNLOAD_TIMEOUT_MS;

  const isQuoted = !directMedia && Boolean(quoted?.media && quoted.rawQuotedMessage);
  const targetMessage: WAMessage = isQuoted
    ? ({
        key: {
          id: quoted?.stanzaId,
          remoteJid: quoted?.remoteJid ?? params.msg.key?.remoteJid,
          participant: quoted?.participant,
          fromMe: false,
        },
        message: quoted!.rawQuotedMessage,
        messageTimestamp: params.msg.messageTimestamp,
      } as WAMessage)
    : params.msg;

  const downloader =
    params.downloadMedia ??
    (async (m: WAMessage) => {
      const host = getMediaUrlHost(m.message);
      const options =
        host && NON_MEDIA_URL_HOSTS.has(host) && params.mediaHost
          ? { host: params.mediaHost }
          : {};
      const ctx = createBaileysDownloadContext(params.reuploadRequest);
      const buf = await downloadMediaMessage(m, 'buffer', options as never, ctx as never);
      return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    });

  const outcome = await runBoundedMediaDownload({
    target: targetMessage,
    downloader,
    maxBytes,
    timeoutMs,
  });

  if (!outcome.ok) {
    const label = isQuoted ? 'whatsapp quoted attachment unavailable' : 'whatsapp attachment unavailable';
    return {
      attachments: [],
      unavailableNotice: `[${label}: ${targetMedia.kind} (${outcome.reason})]`,
    };
  }

  return {
    attachments: [
      {
        filename: targetMedia.filename,
        mimeType: targetMedia.mimeType,
        data: outcome.data,
        kind: targetMedia.kind,
        ...(targetMedia.viewOnce ? { viewOnce: true } : {}),
        ...(targetMedia.ephemeral ? { ephemeral: true } : {}),
        ...(targetMedia.ptt ? { ptt: true } : {}),
        ...(targetMedia.ptv ? { ptv: true } : {}),
        ...(targetMedia.animated ? { animated: true } : {}),
        ...(isQuoted || targetMedia.fromQuoted ? { fromQuoted: true } : {}),
      },
    ],
  };
}

export async function downloadWhatsappAttachments(
  params: DownloadWhatsappAttachmentsParams,
): Promise<InboundAttachment[]> {
  const res = await downloadWhatsappAttachmentsDetailed(params);
  return res.attachments;
}
