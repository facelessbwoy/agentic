/**
 * WhatsApp Self-Chat & Infinite Bot Echo Loop Guard.
 *
 * Tracks outbound message IDs sent by the harness so Baileys `messages.upsert`
 * echoes (`fromMe: true`) never trigger recursive replies, while genuine messages
 * authored by the owner in their private "Message Yourself" chat are still
 * admitted.
 */

const DEFAULT_MAX_TRACKED_IDS = 5_000;

export function normalizeJidDigits(jidOrPhone: string): string {
  const base = jidOrPhone.split('@')[0]?.split(':')[0] ?? jidOrPhone;
  return base.replace(/\D+/g, '');
}

export function isGroupJid(remoteJid: string): boolean {
  return remoteJid.endsWith('@g.us');
}

export function isBroadcastJid(remoteJid: string): boolean {
  return (
    remoteJid === 'status@broadcast' ||
    remoteJid.endsWith('@status') ||
    remoteJid.endsWith('@broadcast') ||
    remoteJid.endsWith('@newsletter')
  );
}

export function isSelfChatJid(params: {
  readonly remoteJid: string;
  readonly remoteAltDigits?: string;
  readonly linkedOwnerDigits?: string;
  readonly linkedLidDigits?: string;
}): boolean {
  const candidates = [
    normalizeJidDigits(params.remoteJid),
    params.remoteAltDigits ? normalizeJidDigits(params.remoteAltDigits) : '',
  ].filter(Boolean);
  if (candidates.length === 0) return false;
  const owner = params.linkedOwnerDigits ? normalizeJidDigits(params.linkedOwnerDigits) : '';
  const lid = params.linkedLidDigits ? normalizeJidDigits(params.linkedLidDigits) : '';
  return candidates.some((c) => (owner && c === owner) || (lid && c === lid));
}

const OUTBOUND_TEXT_ECHO_TTL_MS = 20 * 60_000;

function normalizeEchoText(raw?: string | null): string {
  return raw ? raw.replace(/\s+/g, ' ').trim() : '';
}

export class SentMessageLoopGuard {
  private readonly sentIds = new Set<string>();
  private readonly order: string[] = [];
  private readonly recentOutboundTexts = new Map<string, number>();
  private readonly maxSize: number;

  public constructor(maxSize = DEFAULT_MAX_TRACKED_IDS) {
    this.maxSize = Math.max(100, maxSize);
  }

  public recordOutboundId(messageId?: string | null): void {
    const id = messageId?.trim();
    if (!id || this.sentIds.has(id)) return;
    this.sentIds.add(id);
    this.order.push(id);
    while (this.order.length > this.maxSize) {
      const oldest = this.order.shift();
      if (oldest) this.sentIds.delete(oldest);
    }
  }

  public recordOutboundText(chatId: string, text: string, now = Date.now()): void {
    const trimmed = normalizeEchoText(text);
    if (!trimmed) return;
    const key = `${chatId}::${trimmed}`;
    this.recentOutboundTexts.set(key, now);
    if (this.recentOutboundTexts.size > 400) {
      for (const [k, ts] of this.recentOutboundTexts.entries()) {
        if (now - ts > OUTBOUND_TEXT_ECHO_TTL_MS) {
          this.recentOutboundTexts.delete(k);
        }
      }
    }
  }

  public wasSentByAgent(messageId?: string | null): boolean {
    const id = messageId?.trim();
    if (!id) return false;
    return this.sentIds.has(id);
  }

  public wasRecentOutboundText(chatId: string, text?: string | null, now = Date.now()): boolean {
    const trimmed = normalizeEchoText(text);
    if (!trimmed) return false;
    const key = `${chatId}::${trimmed}`;
    const ts = this.recentOutboundTexts.get(key);
    if (ts === undefined) return false;
    if (now - ts > OUTBOUND_TEXT_ECHO_TTL_MS) {
      this.recentOutboundTexts.delete(key);
      return false;
    }
    return true;
  }

  public shouldProcessUpsertMessage(params: {
    readonly messageId?: string | null;
    readonly remoteJid?: string | null;
    readonly remoteAltDigits?: string;
    readonly fromMe?: boolean;
    readonly linkedOwnerDigits?: string;
    readonly linkedLidDigits?: string;
    readonly text?: string | null;
  }): { readonly accept: boolean; readonly isSelfChat: boolean; readonly reason?: string } {
    const remoteJid = params.remoteJid?.trim();
    if (!remoteJid) {
      return { accept: false, isSelfChat: false, reason: 'missing_remote_jid' };
    }
    if (isBroadcastJid(remoteJid)) {
      return { accept: false, isSelfChat: false, reason: 'broadcast_ignored' };
    }
    if (this.wasSentByAgent(params.messageId)) {
      return { accept: false, isSelfChat: false, reason: 'agent_echo_suppressed' };
    }

    const fromMe = Boolean(params.fromMe);
    if (fromMe) {
      if (this.wasRecentOutboundText(remoteJid, params.text)) {
        return { accept: false, isSelfChat: false, reason: 'agent_echo_text_suppressed' };
      }
      if (isGroupJid(remoteJid)) {
        return { accept: true, isSelfChat: false };
      }
      const selfChat = isSelfChatJid({
        remoteJid,
        remoteAltDigits: params.remoteAltDigits,
        linkedOwnerDigits: params.linkedOwnerDigits,
        linkedLidDigits: params.linkedLidDigits,
      });
      if (!selfChat) {
        return { accept: false, isSelfChat: false, reason: 'outbound_other_chat_ignored' };
      }
      return { accept: true, isSelfChat: true };
    }

    return { accept: true, isSelfChat: false };
  }
}
