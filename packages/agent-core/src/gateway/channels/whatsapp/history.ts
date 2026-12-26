/**
 * WhatsApp History Archive, LID <-> PN Contact Directory, and Shared Groups Index.
 *
 * Persists synced WhatsApp chat histories (from Baileys `messaging-history.set`,
 * on-demand `fetchMessageHistory`, and live `messages.upsert` including
 * unmentioned group chatter and owner `fromMe` messages) alongside group
 * participant memberships so the gateway can:
 * 1. Seed a chat's full prior WhatsApp history on its first authorized turn.
 * 2. Catch up on unmentioned group messages ("what did they discuss today?")
 *    and manual owner replies between agent turns.
 * 3. Surface shared WhatsApp groups in common with a 1-to-1 DM contact.
 */

import type { ExecutionEnvironment } from '../../../types/tools.js';
import type {
  InboundGroupTranscriptQuery,
  InboundGroupTranscriptResult,
  InboundGroupTranscriptStats,
  InboundHistoryMessage,
  InboundSharedGroupInfo,
} from '../../types.js';
import { normalizeJidDigits } from './loopGuard.js';

const HISTORY_DIR = 'gateway/whatsapp-history';
const DIRECTORY_PATH = `${HISTORY_DIR}/directory.json`;
const CHATS_SUBDIR = `${HISTORY_DIR}/chats`;
const MAX_MESSAGES_PER_CHAT = 2_000;
const MAX_DELIVERED_IDS_PER_CHAT = 500;
const DEFAULT_TRANSCRIPT_LIMIT = 80;
const MAX_TRANSCRIPT_LIMIT = 150;
const DAY_MS = 24 * 60 * 60 * 1000;

function toUtcDateString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function parseTranscriptDateBound(
  raw: string | undefined,
  bound: 'start' | 'end',
  nowMs = Date.now(),
): number | undefined {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned) return undefined;

  let ymd: string | undefined;
  if (cleaned === 'today') {
    ymd = toUtcDateString(nowMs);
  } else if (cleaned === 'yesterday') {
    ymd = toUtcDateString(nowMs - DAY_MS);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
    ymd = cleaned;
  }

  if (ymd) {
    const iso = bound === 'start' ? `${ymd}T00:00:00.000Z` : `${ymd}T23:59:59.999Z`;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  const parsed = Date.parse(raw!.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

export interface WhatsappStoredGroupParticipant {
  readonly jid: string;
  readonly pnDigits?: string;
  readonly lidDigits?: string;
  readonly name?: string;
}

export interface WhatsappStoredGroupRecord {
  readonly chatId: string;
  readonly subject: string;
  readonly updatedAt: number;
  readonly participants: readonly WhatsappStoredGroupParticipant[];
}

export interface WhatsappHistoryRecord extends InboundHistoryMessage {
  readonly id: string;
  readonly chatId: string;
}

const MAX_BOT_SENT_IDS = 5_000;

interface PersistedDirectoryState {
  lidToPn: Record<string, string>;
  contactNames: Record<string, string>;
  groups: Record<string, WhatsappStoredGroupRecord>;
  deliveredIds: Record<string, string[]>;
  botSentIds: string[];
  onDemandSyncedChats: string[];
}

function stripDeviceSuffix(jid: string): string {
  return jid.trim().replace(/:\d+(?=@)/, '');
}

function sanitizeChatFilename(chatId: string): string {
  const safe = chatId.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  return `${safe || 'unknown'}.json`;
}

export class WhatsappHistoryStore {
  private readonly stateEnv: ExecutionEnvironment;
  private loaded = false;
  private loadPromise?: Promise<void>;
  private directoryWriteQueue: Promise<void> = Promise.resolve();
  private readonly chatWriteQueues = new Map<string, Promise<void>>();
  private readonly chatCache = new Map<string, WhatsappHistoryRecord[]>();
  private readonly syncWaiters = new Map<string, Set<() => void>>();

  private directory: PersistedDirectoryState = {
    lidToPn: {},
    contactNames: {},
    groups: {},
    deliveredIds: {},
    botSentIds: [],
    onDemandSyncedChats: [],
  };

  public constructor(stateEnv: ExecutionEnvironment) {
    this.stateEnv = stateEnv;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) {
      await this.loadPromise;
      return;
    }
    this.loadPromise = (async () => {
      try {
        const raw = await this.stateEnv.readFile(DIRECTORY_PATH, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedDirectoryState>;
        this.directory = {
          lidToPn: parsed.lidToPn && typeof parsed.lidToPn === 'object' ? { ...parsed.lidToPn } : {},
          contactNames:
            parsed.contactNames && typeof parsed.contactNames === 'object'
              ? { ...parsed.contactNames }
              : {},
          groups: parsed.groups && typeof parsed.groups === 'object' ? { ...parsed.groups } : {},
          deliveredIds:
            parsed.deliveredIds && typeof parsed.deliveredIds === 'object'
              ? Object.fromEntries(
                  Object.entries(parsed.deliveredIds).map(([k, v]) => [
                    k,
                    Array.isArray(v) ? [...v] : [],
                  ]),
                )
              : {},
          botSentIds: Array.isArray(parsed.botSentIds) ? [...parsed.botSentIds] : [],
          onDemandSyncedChats: Array.isArray(parsed.onDemandSyncedChats)
            ? [...parsed.onDemandSyncedChats]
            : [],
        };
      } catch {
        this.directory = {
          lidToPn: {},
          contactNames: {},
          groups: {},
          deliveredIds: {},
          botSentIds: [],
          onDemandSyncedChats: [],
        };
      }
      this.loaded = true;
    })();
    await this.loadPromise;
  }

  private persistDirectory(): Promise<void> {
    const snapshot = JSON.stringify(this.directory, null, 2);
    this.directoryWriteQueue = this.directoryWriteQueue
      .catch(() => undefined)
      .then(() => this.stateEnv.writeFile(DIRECTORY_PATH, snapshot))
      .catch(() => undefined);
    return this.directoryWriteQueue;
  }

  private async loadChatMessages(chatId: string): Promise<WhatsappHistoryRecord[]> {
    const cached = this.chatCache.get(chatId);
    if (cached) return cached;
    const relPath = `${CHATS_SUBDIR}/${sanitizeChatFilename(chatId)}`;
    try {
      const raw = await this.stateEnv.readFile(relPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? (parsed as WhatsappHistoryRecord[]).filter(
            (m) => m && typeof m.id === 'string' && typeof m.text === 'string',
          )
        : [];
      list.sort((a, b) => a.timestamp - b.timestamp);
      this.chatCache.set(chatId, list);
      return list;
    } catch {
      const empty: WhatsappHistoryRecord[] = [];
      this.chatCache.set(chatId, empty);
      return empty;
    }
  }

  private persistChatMessages(chatId: string, messages: readonly WhatsappHistoryRecord[]): Promise<void> {
    const relPath = `${CHATS_SUBDIR}/${sanitizeChatFilename(chatId)}`;
    const snapshot = JSON.stringify(messages, null, 2);
    const prev = this.chatWriteQueues.get(chatId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.stateEnv.writeFile(relPath, snapshot))
      .catch(() => undefined);
    this.chatWriteQueues.set(chatId, next);
    return next;
  }

  public async recordLidPnMappings(
    mappings: ReadonlyArray<{ readonly lid?: string | null; readonly pn?: string | null }>,
  ): Promise<void> {
    await this.ensureLoaded();
    let changed = false;
    const toMerge: Array<{ fromChat: string; toChat: string }> = [];
    for (const m of mappings) {
      const lidDigits = m.lid ? normalizeJidDigits(m.lid) : '';
      const pnDigits = m.pn ? normalizeJidDigits(m.pn) : '';
      if (lidDigits && pnDigits && this.directory.lidToPn[lidDigits] !== pnDigits) {
        this.directory.lidToPn[lidDigits] = pnDigits;
        changed = true;
        toMerge.push({
          fromChat: `${lidDigits}@lid`,
          toChat: `${pnDigits}@s.whatsapp.net`,
        });
      }
    }
    if (changed) {
      await this.persistDirectory();
      for (const pair of toMerge) {
        await this.mergeChatAlias(pair.fromChat, pair.toChat);
      }
    }
  }

  public async recordContacts(
    contacts: ReadonlyArray<{
      readonly id?: string | null;
      readonly lid?: string | null;
      readonly phoneNumber?: string | null;
      readonly name?: string | null;
      readonly notify?: string | null;
      readonly verifiedName?: string | null;
    }>,
  ): Promise<void> {
    await this.ensureLoaded();
    let changed = false;
    const pendingMappings: Array<{ lid: string; pn: string }> = [];

    for (const c of contacts) {
      const id = c.id?.trim() || '';
      const pnSource =
        c.phoneNumber?.trim() ||
        (id.endsWith('@s.whatsapp.net') ? id : '');
      const lidSource = c.lid?.trim() || (id.endsWith('@lid') ? id : '');
      const pnDigits = pnSource ? normalizeJidDigits(pnSource) : '';
      const lidDigits = lidSource ? normalizeJidDigits(lidSource) : '';

      if (lidDigits && pnDigits) {
        pendingMappings.push({ lid: lidDigits, pn: pnDigits });
      }

      const displayName =
        c.name?.trim() || c.notify?.trim() || c.verifiedName?.trim() || '';
      if (displayName) {
        if (pnDigits && this.directory.contactNames[pnDigits] !== displayName) {
          this.directory.contactNames[pnDigits] = displayName;
          changed = true;
        }
        if (lidDigits && this.directory.contactNames[lidDigits] !== displayName) {
          this.directory.contactNames[lidDigits] = displayName;
          changed = true;
        }
      }
    }

    if (changed) {
      await this.persistDirectory();
    }
    if (pendingMappings.length > 0) {
      await this.recordLidPnMappings(pendingMappings);
    }
  }

  public async getPnForLid(lidJidOrDigits: string): Promise<string | undefined> {
    await this.ensureLoaded();
    const digits = normalizeJidDigits(lidJidOrDigits);
    return digits ? this.directory.lidToPn[digits] : undefined;
  }

  public async getContactName(jidOrDigits: string): Promise<string | undefined> {
    await this.ensureLoaded();
    const digits = normalizeJidDigits(jidOrDigits);
    if (!digits) return undefined;
    const mappedPn = this.directory.lidToPn[digits];
    return this.directory.contactNames[digits] || (mappedPn ? this.directory.contactNames[mappedPn] : undefined);
  }

  public async getContactDirectory(): Promise<Readonly<Record<string, string>>> {
    await this.ensureLoaded();
    const merged: Record<string, string> = { ...this.directory.contactNames };
    for (const [lid, pn] of Object.entries(this.directory.lidToPn)) {
      const pnName = this.directory.contactNames[pn];
      if (pnName && !merged[lid]) {
        merged[lid] = pnName;
      }
    }
    return merged;
  }

  public async resolveCanonicalChatId(rawChatId: string, altJid?: string): Promise<string> {
    await this.ensureLoaded();
    const trimmed = stripDeviceSuffix(rawChatId);
    if (!trimmed || trimmed.endsWith('@g.us')) {
      return trimmed;
    }
    if (altJid) {
      const altDigits = normalizeJidDigits(altJid);
      if (altJid.endsWith('@s.whatsapp.net') && altDigits) {
        if (trimmed.endsWith('@lid')) {
          const lidDigits = normalizeJidDigits(trimmed);
          if (lidDigits && this.directory.lidToPn[lidDigits] !== altDigits) {
            this.directory.lidToPn[lidDigits] = altDigits;
            void this.persistDirectory();
          }
        }
        return `${altDigits}@s.whatsapp.net`;
      }
    }
    if (trimmed.endsWith('@lid')) {
      const lidDigits = normalizeJidDigits(trimmed);
      const pnDigits = lidDigits ? this.directory.lidToPn[lidDigits] : undefined;
      if (pnDigits) {
        return `${pnDigits}@s.whatsapp.net`;
      }
      return trimmed;
    }
    const digits = normalizeJidDigits(trimmed);
    return digits ? `${digits}@s.whatsapp.net` : trimmed;
  }

  public async recordGroups(
    groups: ReadonlyArray<{
      readonly id?: string | null;
      readonly subject?: string | null;
      readonly participants?: ReadonlyArray<{
        readonly id?: string | null;
        readonly lid?: string | null;
        readonly phoneNumber?: string | null;
        readonly name?: string | null;
        readonly notify?: string | null;
        readonly verifiedName?: string | null;
      }>;
    }>,
    now = Date.now(),
  ): Promise<void> {
    await this.ensureLoaded();
    let changed = false;
    const mappings: Array<{ lid: string; pn: string }> = [];

    for (const g of groups) {
      const chatId = g.id?.trim();
      if (!chatId || !chatId.endsWith('@g.us')) continue;
      const existing = this.directory.groups[chatId];
      const subject = g.subject?.trim() || existing?.subject || 'WhatsApp Group';

      let participants: WhatsappStoredGroupParticipant[] = existing
        ? [...existing.participants]
        : [];
      if (Array.isArray(g.participants) && g.participants.length > 0) {
        const merged = new Map<string, WhatsappStoredGroupParticipant>();
        for (const prev of participants) {
          const k = prev.pnDigits || prev.lidDigits || stripDeviceSuffix(prev.jid).toLowerCase();
          merged.set(k, prev);
        }
        for (const p of g.participants) {
          const jid = p.id?.trim();
          if (!jid) continue;
          const cleanJid = stripDeviceSuffix(jid);
          const pnDigits =
            (p.phoneNumber ? normalizeJidDigits(p.phoneNumber) : '') ||
            (cleanJid.endsWith('@s.whatsapp.net') ? normalizeJidDigits(cleanJid) : '');
          const lidDigits =
            (p.lid ? normalizeJidDigits(p.lid) : '') ||
            (cleanJid.endsWith('@lid') ? normalizeJidDigits(cleanJid) : '');

          if (pnDigits && lidDigits) {
            mappings.push({ lid: lidDigits, pn: pnDigits });
          }

          const displayName =
            p.name?.trim() ||
            p.notify?.trim() ||
            p.verifiedName?.trim() ||
            (pnDigits ? this.directory.contactNames[pnDigits] : undefined) ||
            (lidDigits ? this.directory.contactNames[lidDigits] : undefined);

          if (displayName) {
            if (pnDigits) this.directory.contactNames[pnDigits] = displayName;
            if (lidDigits) this.directory.contactNames[lidDigits] = displayName;
          }

          const key = pnDigits || lidDigits || cleanJid.toLowerCase();
          const prev = merged.get(key);
          merged.set(key, {
            jid: cleanJid,
            ...(pnDigits || prev?.pnDigits ? { pnDigits: pnDigits || prev?.pnDigits } : {}),
            ...(lidDigits || prev?.lidDigits ? { lidDigits: lidDigits || prev?.lidDigits } : {}),
            ...(displayName || prev?.name ? { name: displayName || prev?.name } : {}),
          });
        }
        participants = Array.from(merged.values());
      }

      this.directory.groups[chatId] = {
        chatId,
        subject,
        updatedAt: now,
        participants,
      };
      changed = true;
    }

    if (changed) {
      await this.persistDirectory();
    }
    if (mappings.length > 0) {
      await this.recordLidPnMappings(mappings);
    }
  }

  public async findSharedGroups(
    contactKeys: ReadonlyArray<string | undefined>,
  ): Promise<InboundSharedGroupInfo[]> {
    await this.ensureLoaded();
    const targetDigits = new Set<string>();
    const targetJids = new Set<string>();

    for (const raw of contactKeys) {
      if (!raw) continue;
      const trimmed = stripDeviceSuffix(raw).toLowerCase();
      if (trimmed) targetJids.add(trimmed);
      const digits = normalizeJidDigits(trimmed);
      if (digits) {
        targetDigits.add(digits);
        const mappedPn = this.directory.lidToPn[digits];
        if (mappedPn) targetDigits.add(mappedPn);
      }
    }
    // Reverse lookup: any LID pointing to our contact's PN
    for (const [lid, pn] of Object.entries(this.directory.lidToPn)) {
      if (targetDigits.has(pn)) {
        targetDigits.add(lid);
      }
    }

    if (targetDigits.size === 0 && targetJids.size === 0) return [];

    const matches: InboundSharedGroupInfo[] = [];
    for (const grp of Object.values(this.directory.groups)) {
      const hit = grp.participants.some((p) => {
        if (p.pnDigits && targetDigits.has(p.pnDigits)) return true;
        if (p.lidDigits && targetDigits.has(p.lidDigits)) return true;
        const jidDigits = normalizeJidDigits(p.jid);
        if (jidDigits && targetDigits.has(jidDigits)) return true;
        return targetJids.has(stripDeviceSuffix(p.jid).toLowerCase());
      });
      if (hit) {
        matches.push({ chatId: grp.chatId, name: grp.subject });
      }
    }
    matches.sort((a, b) => a.name.localeCompare(b.name));
    return matches;
  }

  public async listRecordedGroups(): Promise<InboundSharedGroupInfo[]> {
    await this.ensureLoaded();
    const groups = Object.values(this.directory.groups).map((g) => ({
      chatId: g.chatId,
      name: g.subject,
    }));
    groups.sort((a, b) => a.name.localeCompare(b.name));
    return groups;
  }

  public async getChatTranscriptStats(
    chatId: string,
    nowMs = Date.now(),
  ): Promise<InboundGroupTranscriptStats> {
    await this.ensureLoaded();
    const list = await this.loadChatMessages(chatId);
    if (list.length === 0) {
      return { messageCount: 0, todayCount: 0 };
    }
    const todayStart = parseTranscriptDateBound('today', 'start', nowMs)!;
    const todayEnd = parseTranscriptDateBound('today', 'end', nowMs)!;
    let todayCount = 0;
    for (const m of list) {
      if (m.timestamp >= todayStart && m.timestamp <= todayEnd) {
        todayCount++;
      }
    }
    return {
      messageCount: list.length,
      todayCount,
      earliestTimestamp: list[0]!.timestamp,
      latestTimestamp: list[list.length - 1]!.timestamp,
    };
  }

  public async queryGroupTranscript(
    params: InboundGroupTranscriptQuery & { readonly nowMs?: number },
  ): Promise<InboundGroupTranscriptResult> {
    await this.ensureLoaded();
    const nowMs = params.nowMs ?? Date.now();
    const all = await this.loadChatMessages(params.chatId);
    const earliestTimestamp = all.length > 0 ? all[0]!.timestamp : undefined;
    const latestTimestamp = all.length > 0 ? all[all.length - 1]!.timestamp : undefined;

    let startMs: number | undefined;
    let endMs: number | undefined;
    let effectiveRangeLabel = 'all archived messages';

    if (params.date?.trim()) {
      const dateToken = params.date.trim();
      startMs = parseTranscriptDateBound(dateToken, 'start', nowMs);
      endMs = parseTranscriptDateBound(dateToken, 'end', nowMs);
      effectiveRangeLabel =
        dateToken.toLowerCase() === 'today'
          ? `today (${toUtcDateString(nowMs)})`
          : dateToken.toLowerCase() === 'yesterday'
            ? `yesterday (${toUtcDateString(nowMs - DAY_MS)})`
            : dateToken;
    } else if (params.from?.trim() || params.to?.trim()) {
      startMs = parseTranscriptDateBound(params.from, 'start', nowMs);
      endMs = parseTranscriptDateBound(params.to, 'end', nowMs);
      if (params.from?.trim() && params.to?.trim()) {
        effectiveRangeLabel = `${params.from.trim()} to ${params.to.trim()}`;
      } else if (params.from?.trim()) {
        effectiveRangeLabel = `from ${params.from.trim()}`;
      } else if (params.to?.trim()) {
        effectiveRangeLabel = `up to ${params.to.trim()}`;
      }
    }

    const queryLower = params.query?.trim().toLowerCase() || '';
    const senderLower = params.sender?.trim().toLowerCase() || '';
    const senderDigits = params.sender ? normalizeJidDigits(params.sender) : '';

    const matched = all.filter((m) => {
      if (startMs !== undefined && m.timestamp < startMs) return false;
      if (endMs !== undefined && m.timestamp > endMs) return false;
      if (queryLower) {
        const hay = `${m.senderName ?? ''} ${m.senderId} ${m.text}`.toLowerCase();
        if (!hay.includes(queryLower)) return false;
      }
      if (senderLower) {
        const nameLower = (m.senderName ?? '').toLowerCase();
        const idLower = m.senderId.toLowerCase();
        const idDigits = normalizeJidDigits(m.senderId);
        const matchesName = nameLower.includes(senderLower);
        const matchesId = idLower.includes(senderLower);
        const matchesDigits = Boolean(senderDigits && idDigits && idDigits.includes(senderDigits));
        if (!matchesName && !matchesId && !matchesDigits) return false;
      }
      return true;
    });

    const requestedLimit =
      typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.floor(params.limit)
        : DEFAULT_TRANSCRIPT_LIMIT;
    const limit = Math.max(1, Math.min(MAX_TRANSCRIPT_LIMIT, requestedLimit));
    const truncated = matched.length > limit;
    const sliced = truncated ? matched.slice(matched.length - limit) : matched;

    return {
      messages: sliced,
      totalMatched: matched.length,
      truncated,
      earliestTimestamp,
      latestTimestamp,
      effectiveRangeLabel,
    };
  }

  public async mergeChatAlias(fromChatId: string, toChatId: string): Promise<void> {
    if (!fromChatId || !toChatId || fromChatId === toChatId) return;
    await this.ensureLoaded();
    const fromMsgs = await this.loadChatMessages(fromChatId);
    if (fromMsgs.length === 0) return;

    const toMsgs = await this.loadChatMessages(toChatId);
    const byId = new Map<string, WhatsappHistoryRecord>();
    for (const m of [...toMsgs, ...fromMsgs]) {
      byId.set(m.id, { ...m, chatId: toChatId });
    }
    const merged = Array.from(byId.values())
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-MAX_MESSAGES_PER_CHAT);
    this.chatCache.set(toChatId, merged);
    this.chatCache.set(fromChatId, []);
    await this.persistChatMessages(toChatId, merged);
    if (typeof this.stateEnv.deleteFile === 'function') {
      await this.stateEnv
        .deleteFile(`${CHATS_SUBDIR}/${sanitizeChatFilename(fromChatId)}`)
        .catch(() => undefined);
    }

    const fromDelivered = this.directory.deliveredIds[fromChatId] ?? [];
    if (fromDelivered.length > 0) {
      const mergedDelivered = Array.from(
        new Set([...(this.directory.deliveredIds[toChatId] ?? []), ...fromDelivered]),
      ).slice(-MAX_DELIVERED_IDS_PER_CHAT);
      this.directory.deliveredIds[toChatId] = mergedDelivered;
      delete this.directory.deliveredIds[fromChatId];
      await this.persistDirectory();
    }
  }

  public async recordMessages(records: readonly WhatsappHistoryRecord[]): Promise<void> {
    if (records.length === 0) return;
    await this.ensureLoaded();

    const byChat = new Map<string, WhatsappHistoryRecord[]>();
    for (const r of records) {
      if (!r.id || !r.chatId || !r.text.trim()) continue;
      const list = byChat.get(r.chatId) ?? [];
      list.push(r);
      byChat.set(r.chatId, list);
    }

    let botIdsChanged = false;
    const botSet = new Set(this.directory.botSentIds);
    for (const r of records) {
      if (r.sentByBot === true && r.id && !botSet.has(r.id)) {
        botSet.add(r.id);
        botIdsChanged = true;
      }
    }
    if (botIdsChanged) {
      this.directory.botSentIds = Array.from(botSet).slice(-MAX_BOT_SENT_IDS);
      await this.persistDirectory();
    }

    for (const [chatId, batch] of byChat.entries()) {
      const existing = await this.loadChatMessages(chatId);
      const byId = new Map<string, WhatsappHistoryRecord>();
      for (const m of existing) {
        byId.set(m.id, m);
      }
      let added = false;
      for (const rec of batch) {
        const prev = byId.get(rec.id);
        if (
          !prev ||
          (!prev.senderName && rec.senderName) ||
          (prev.sentByBot !== true && rec.sentByBot === true)
        ) {
          byId.set(rec.id, prev ? { ...prev, ...rec, senderName: rec.senderName || prev.senderName } : rec);
          added = true;
        }
      }
      if (!added) continue;

      const sorted = Array.from(byId.values())
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-MAX_MESSAGES_PER_CHAT);
      this.chatCache.set(chatId, sorted);
      await this.persistChatMessages(chatId, sorted);
      this.notifySyncWaiters(chatId);
    }
  }

  public async getMessages(
    chatId: string,
    options: { readonly excludeId?: string } = {},
  ): Promise<WhatsappHistoryRecord[]> {
    await this.ensureLoaded();
    const list = await this.loadChatMessages(chatId);
    return options.excludeId ? list.filter((m) => m.id !== options.excludeId) : [...list];
  }

  public async getUndeliveredMessages(
    chatId: string,
    options: { readonly excludeId?: string } = {},
  ): Promise<WhatsappHistoryRecord[]> {
    await this.ensureLoaded();
    const list = await this.loadChatMessages(chatId);
    const delivered = new Set(this.directory.deliveredIds[chatId] ?? []);
    return list.filter(
      (m) => m.id !== options.excludeId && !delivered.has(m.id),
    );
  }

  public async markDelivered(chatId: string, messageIds: ReadonlyArray<string | undefined>): Promise<void> {
    await this.ensureLoaded();
    const existing = this.directory.deliveredIds[chatId] ?? [];
    const set = new Set(existing);
    let changed = false;
    for (const raw of messageIds) {
      const id = raw?.trim();
      if (id && !set.has(id)) {
        set.add(id);
        changed = true;
      }
    }
    if (changed) {
      this.directory.deliveredIds[chatId] = Array.from(set).slice(-MAX_DELIVERED_IDS_PER_CHAT);
      await this.persistDirectory();
    }
  }

  public async wasSentByBot(messageId?: string | null): Promise<boolean> {
    const id = messageId?.trim();
    if (!id) return false;
    await this.ensureLoaded();
    return this.directory.botSentIds.includes(id);
  }

  public async wasDelivered(chatId: string, messageId?: string | null): Promise<boolean> {
    const id = messageId?.trim();
    if (!id || !chatId) return false;
    await this.ensureLoaded();
    const delivered = this.directory.deliveredIds[chatId];
    return Array.isArray(delivered) ? delivered.includes(id) : false;
  }

  public async needsOnDemandSync(chatId: string): Promise<boolean> {
    await this.ensureLoaded();
    if (this.directory.onDemandSyncedChats.includes(chatId)) {
      return false;
    }
    const existing = await this.loadChatMessages(chatId);
    return existing.length < 15;
  }

  public async markOnDemandSynced(chatId: string): Promise<void> {
    await this.ensureLoaded();
    if (!this.directory.onDemandSyncedChats.includes(chatId)) {
      this.directory.onDemandSyncedChats.push(chatId);
      if (this.directory.onDemandSyncedChats.length > 500) {
        this.directory.onDemandSyncedChats.shift();
      }
      await this.persistDirectory();
    }
  }

  public waitForChatSync(chatId: string, timeoutMs = 1_200): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.syncWaiters.get(chatId);
        set?.delete(done);
        if (set && set.size === 0) {
          this.syncWaiters.delete(chatId);
        }
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      const waiters = this.syncWaiters.get(chatId) ?? new Set<() => void>();
      waiters.add(done);
      this.syncWaiters.set(chatId, waiters);
    });
  }

  private notifySyncWaiters(chatId: string): void {
    const waiters = this.syncWaiters.get(chatId);
    if (!waiters) return;
    for (const fn of Array.from(waiters)) {
      fn();
    }
  }

  public async clearAll(): Promise<void> {
    this.loaded = true;
    this.chatCache.clear();
    this.directory = {
      lidToPn: {},
      contactNames: {},
      groups: {},
      deliveredIds: {},
      botSentIds: [],
      onDemandSyncedChats: [],
    };
    if (typeof this.stateEnv.listFiles === 'function' && typeof this.stateEnv.deleteFile === 'function') {
      const files = await this.stateEnv.listFiles(HISTORY_DIR, true).catch(() => []);
      for (const entry of files) {
        if (!entry.isDirectory) {
          await this.stateEnv.deleteFile(entry.path).catch(() => undefined);
        }
      }
    }
  }
}
