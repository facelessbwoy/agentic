/**
 * WhatsApp Self-Chat & Infinite Bot Echo Loop Guard.
 *
 * Tracks outbound message IDs sent by the harness so Baileys `messages.upsert`
 * echoes (`fromMe: true`) never trigger recursive replies, while genuine messages
 * authored by the owner in their private "Message Yourself" chat are still
 * admitted.
 */

const DEFAULT_MAX_TRACKED_IDS = 2_000;

export function normalizeJidDigits(jidOrPhone: string): string {
  const base = jidOrPhone.split('@')[0]?.split(':')[0] ?? jidOrPhone;
  return base.replace(/\D+/g, '');
}

export function isGroupJid(remoteJid: string): boolean {
  return remoteJid.endsWith('@g.us');
}

export function isBroadcastJid(remoteJid: string): boolean {
  return remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast');
}

export function isSelfChatJid(params: {
  readonly remoteJid: string;
  readonly linkedOwnerDigits?: string;
  readonly linkedLidDigits?: string;
}): boolean {
  const remoteDigits = normalizeJidDigits(params.remoteJid);
  if (!remoteDigits) return false;
  if (params.linkedOwnerDigits && remoteDigits === normalizeJidDigits(params.linkedOwnerDigits)) {
    return true;
  }
  if (params.linkedLidDigits && remoteDigits === normalizeJidDigits(params.linkedLidDigits)) {
    return true;
  }
  return false;
}

export class SentMessageLoopGuard {
  private readonly sentIds = new Set<string>();
  private readonly order: string[] = [];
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

  public wasSentByAgent(messageId?: string | null): boolean {
    const id = messageId?.trim();
    if (!id) return false;
    return this.sentIds.has(id);
  }

  public shouldProcessUpsertMessage(params: {
    readonly messageId?: string | null;
    readonly remoteJid?: string | null;
    readonly fromMe?: boolean;
    readonly linkedOwnerDigits?: string;
    readonly linkedLidDigits?: string;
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
      const selfChat = isSelfChatJid({
        remoteJid,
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
