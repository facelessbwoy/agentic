/**
 * OpenClaw-inspired DM Pairing & Allowlist Security Gate (`PairingStore`).
 *
 * Persists `dmPolicy` (`pairing` | `allowlist` | `open`), approved sender IDs,
 * and pending 6-character challenge codes in `stateEnv` (`gateway/pairing.json`).
 */

import { randomInt, randomUUID } from 'node:crypto';
import type { ExecutionEnvironment } from '../types/tools.js';
import type {
  AllowedGroupEntry,
  ChannelId,
  ChannelPairingSummary,
  DmPolicy,
  GroupActivation,
  GroupPolicy,
  ObservedGroupEntry,
  PairingRequest,
} from './types.js';

const PAIRING_STATE_PATH = 'gateway/pairing.json';
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LEN = 6;
const MAX_PENDING_PER_CHANNEL = 25;
const MAX_OBSERVED_GROUPS_PER_CHANNEL = 40;
const PAIRING_TTL_MS = 24 * 60 * 60 * 1000;

interface PersistedPairingState {
  policies: Record<string, DmPolicy>;
  allowFrom: Record<string, string[]>;
  pending: PairingRequest[];
  groupPolicies: Record<string, GroupPolicy>;
  groupActivations: Record<string, GroupActivation>;
  groupAllowFrom: Record<string, string[]>;
  allowedGroups: Record<string, AllowedGroupEntry[]>;
  observedGroups: Record<string, ObservedGroupEntry[]>;
}

export interface PairingAccessDecision {
  readonly allowed: boolean;
  readonly reason:
    | 'open'
    | 'allowlisted'
    | 'self_chat'
    | 'pairing_required'
    | 'not_allowlisted'
    | 'group_disabled'
    | 'group_not_allowlisted'
    | 'group_sender_not_allowlisted';
}

export function normalizeGroupKey(raw: string): string {
  return raw.trim().toLowerCase();
}

export function normalizeSenderKey(raw: string): string {
  const trimmed = raw.trim();
  // Strip WhatsApp JID suffix (`15551234567:2@s.whatsapp.net` -> `15551234567`)
  const jidBase = trimmed.split('@')[0]?.split(':')[0] ?? trimmed;
  if (/^\+?\d[\d\s\-()]{5,}$/.test(jidBase)) {
    const digits = jidBase.replace(/\D+/g, '');
    if (digits.length >= 6) return digits;
  }
  return trimmed.toLowerCase();
}

export function generatePairingCode(existingCodes: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    let code = '';
    for (let i = 0; i < PAIRING_CODE_LEN; i++) {
      code += PAIRING_ALPHABET[randomInt(0, PAIRING_ALPHABET.length)]!;
    }
    if (!existingCodes.has(code)) {
      return code;
    }
  }
  return randomUUID().replace(/-/g, '').slice(0, PAIRING_CODE_LEN).toUpperCase();
}

export function formatPairingChallengeReply(params: {
  readonly channelId: ChannelId;
  readonly senderId: string;
  readonly code: string;
}): string {
  return [
    `Pairing required to chat with this agent on ${params.channelId}.`,
    `Your verification code: ${params.code}`,
    `Sender ID: ${params.senderId}`,
    `Approve this code in the Web UI under Apps & Plugins -> Pending Pairing Requests.`,
  ].join('\n');
}

export class PairingStore {
  private readonly stateEnv: ExecutionEnvironment;
  private readonly now: () => number;
  private loaded = false;
  private loadPromise?: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();
  private state: PersistedPairingState = {
    policies: {},
    allowFrom: {},
    pending: [],
    groupPolicies: {},
    groupActivations: {},
    groupAllowFrom: {},
    allowedGroups: {},
    observedGroups: {},
  };

  public constructor(stateEnv: ExecutionEnvironment, options: { readonly now?: () => number } = {}) {
    this.stateEnv = stateEnv;
    this.now = options.now ?? (() => Date.now());
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) {
      await this.loadPromise;
      return;
    }
    this.loadPromise = (async () => {
      try {
        const raw = await this.stateEnv.readFile(PAIRING_STATE_PATH, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedPairingState>;
        this.state = {
          policies: parsed.policies && typeof parsed.policies === 'object' ? { ...parsed.policies } : {},
          allowFrom:
            parsed.allowFrom && typeof parsed.allowFrom === 'object'
              ? Object.fromEntries(
                  Object.entries(parsed.allowFrom).map(([k, v]) => [k, Array.isArray(v) ? [...v] : []]),
                )
              : {},
          pending: Array.isArray(parsed.pending) ? [...parsed.pending] : [],
          groupPolicies:
            parsed.groupPolicies && typeof parsed.groupPolicies === 'object'
              ? { ...parsed.groupPolicies }
              : {},
          groupActivations:
            parsed.groupActivations && typeof parsed.groupActivations === 'object'
              ? { ...parsed.groupActivations }
              : {},
          groupAllowFrom:
            parsed.groupAllowFrom && typeof parsed.groupAllowFrom === 'object'
              ? Object.fromEntries(
                  Object.entries(parsed.groupAllowFrom).map(([k, v]) => [
                    k,
                    Array.isArray(v) ? [...v] : [],
                  ]),
                )
              : {},
          allowedGroups:
            parsed.allowedGroups && typeof parsed.allowedGroups === 'object'
              ? Object.fromEntries(
                  Object.entries(parsed.allowedGroups).map(([k, v]) => [
                    k,
                    Array.isArray(v) ? [...v] : [],
                  ]),
                )
              : {},
          observedGroups:
            parsed.observedGroups && typeof parsed.observedGroups === 'object'
              ? Object.fromEntries(
                  Object.entries(parsed.observedGroups).map(([k, v]) => [
                    k,
                    Array.isArray(v) ? [...v] : [],
                  ]),
                )
              : {},
        };
      } catch {
        this.state = {
          policies: {},
          allowFrom: {},
          pending: [],
          groupPolicies: {},
          groupActivations: {},
          groupAllowFrom: {},
          allowedGroups: {},
          observedGroups: {},
        };
      }
      this.loaded = true;
    })();
    await this.loadPromise;
  }

  private async persist(): Promise<void> {
    const payload = JSON.stringify(this.state, null, 2);
    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(() => this.stateEnv.writeFile(PAIRING_STATE_PATH, payload));
    await this.writeQueue;
  }

  private pruneExpired(): boolean {
    const cutoff = this.now() - PAIRING_TTL_MS;
    const before = this.state.pending.length;
    this.state.pending = this.state.pending.filter((req) => req.createdAt >= cutoff);
    return this.state.pending.length !== before;
  }

  public async getDmPolicy(channelId: ChannelId): Promise<DmPolicy> {
    await this.ensureLoaded();
    return this.state.policies[channelId] ?? 'pairing';
  }

  public async setDmPolicy(channelId: ChannelId, policy: DmPolicy): Promise<void> {
    await this.ensureLoaded();
    this.state.policies[channelId] = policy;
    await this.persist();
  }

  public async listAllowFrom(channelId: ChannelId): Promise<string[]> {
    await this.ensureLoaded();
    return [...(this.state.allowFrom[channelId] ?? [])];
  }

  public async addToAllowlist(channelId: ChannelId, senderId: string): Promise<boolean> {
    await this.ensureLoaded();
    const normalized = normalizeSenderKey(senderId);
    if (!normalized) return false;
    const current = this.state.allowFrom[channelId] ?? [];
    if (current.some((entry) => normalizeSenderKey(entry) === normalized)) {
      return false;
    }
    this.state.allowFrom[channelId] = [...current, senderId.trim()];
    await this.persist();
    return true;
  }

  public async removeFromAllowlist(channelId: ChannelId, senderId: string): Promise<boolean> {
    await this.ensureLoaded();
    const normalized = normalizeSenderKey(senderId);
    const current = this.state.allowFrom[channelId] ?? [];
    const next = current.filter((entry) => normalizeSenderKey(entry) !== normalized);
    if (next.length === current.length) return false;
    this.state.allowFrom[channelId] = next;
    await this.persist();
    return true;
  }

  public async getGroupPolicy(channelId: ChannelId): Promise<GroupPolicy> {
    await this.ensureLoaded();
    return this.state.groupPolicies[channelId] ?? 'allowlist';
  }

  public async setGroupPolicy(channelId: ChannelId, policy: GroupPolicy): Promise<void> {
    await this.ensureLoaded();
    this.state.groupPolicies[channelId] = policy;
    await this.persist();
  }

  public async getGroupActivation(
    channelId: ChannelId,
    chatId?: string,
  ): Promise<GroupActivation> {
    await this.ensureLoaded();
    if (chatId) {
      const norm = normalizeGroupKey(chatId);
      const allowed = this.state.allowedGroups[channelId] ?? [];
      const exact = allowed.find((g) => normalizeGroupKey(g.chatId) === norm);
      if (exact?.activation) {
        return exact.activation;
      }
      const perGroupKey = `${channelId}::${norm}`;
      const override = this.state.groupActivations[perGroupKey];
      if (override) {
        return override;
      }
    }
    return this.state.groupActivations[channelId] ?? 'mention';
  }

  public async setGroupActivation(
    channelId: ChannelId,
    activation: GroupActivation | null,
    chatId?: string,
  ): Promise<void> {
    await this.ensureLoaded();
    if (chatId?.trim()) {
      const norm = normalizeGroupKey(chatId);
      const current = this.state.allowedGroups[channelId] ?? [];
      const idx = current.findIndex((g) => normalizeGroupKey(g.chatId) === norm);
      if (idx >= 0) {
        const nextEntry = { ...current[idx]! };
        if (activation === null) {
          delete nextEntry.activation;
        } else {
          nextEntry.activation = activation;
        }
        current[idx] = nextEntry;
        this.state.allowedGroups[channelId] = [...current];
      }
      const perGroupKey = `${channelId}::${norm}`;
      if (activation === null) {
        delete this.state.groupActivations[perGroupKey];
      } else {
        this.state.groupActivations[perGroupKey] = activation;
      }
    } else if (activation !== null) {
      this.state.groupActivations[channelId] = activation;
    }
    await this.persist();
  }

  public async listGroupAllowFrom(channelId: ChannelId): Promise<string[]> {
    await this.ensureLoaded();
    return [...(this.state.groupAllowFrom[channelId] ?? [])];
  }

  public async addToGroupAllowlist(channelId: ChannelId, senderId: string): Promise<boolean> {
    await this.ensureLoaded();
    const normalized = normalizeSenderKey(senderId);
    if (!normalized) return false;
    const current = this.state.groupAllowFrom[channelId] ?? [];
    if (current.some((entry) => normalizeSenderKey(entry) === normalized)) {
      return false;
    }
    this.state.groupAllowFrom[channelId] = [...current, senderId.trim()];
    await this.persist();
    return true;
  }

  public async removeFromGroupAllowlist(channelId: ChannelId, senderId: string): Promise<boolean> {
    await this.ensureLoaded();
    const normalized = normalizeSenderKey(senderId);
    const current = this.state.groupAllowFrom[channelId] ?? [];
    const next = current.filter((entry) => normalizeSenderKey(entry) !== normalized);
    if (next.length === current.length) return false;
    this.state.groupAllowFrom[channelId] = next;
    await this.persist();
    return true;
  }

  public async listAllowedGroups(channelId: ChannelId): Promise<AllowedGroupEntry[]> {
    await this.ensureLoaded();
    return [...(this.state.allowedGroups[channelId] ?? [])];
  }

  public async listObservedGroups(channelId: ChannelId): Promise<ObservedGroupEntry[]> {
    await this.ensureLoaded();
    return [...(this.state.observedGroups[channelId] ?? [])].sort(
      (a, b) => b.lastSeenAt - a.lastSeenAt,
    );
  }

  public async allowGroup(
    channelId: ChannelId,
    chatId: string,
    name?: string,
  ): Promise<boolean> {
    await this.ensureLoaded();
    let trimmed = chatId.trim();
    let norm = normalizeGroupKey(trimmed);
    if (!norm) return false;

    const observedList = this.state.observedGroups[channelId] ?? [];
    if (!trimmed.includes('@') && trimmed !== '*') {
      const byName = observedList.find((g) => g.name && normalizeGroupKey(g.name) === norm);
      if (byName) {
        trimmed = byName.chatId;
        norm = normalizeGroupKey(trimmed);
      }
    }

    const current = this.state.allowedGroups[channelId] ?? [];
    const existingIdx = current.findIndex((g) => normalizeGroupKey(g.chatId) === norm);
    const observedMatch = observedList.find((g) => normalizeGroupKey(g.chatId) === norm);
    const resolvedName = name?.trim() || observedMatch?.name;

    if (existingIdx >= 0) {
      const existing = current[existingIdx]!;
      if (resolvedName && resolvedName !== existing.name) {
        current[existingIdx] = { ...existing, name: resolvedName };
        this.state.allowedGroups[channelId] = [...current];
        await this.persist();
      }
      return false;
    }

    const entry: AllowedGroupEntry = {
      chatId: trimmed,
      ...(resolvedName ? { name: resolvedName } : {}),
      addedAt: this.now(),
    };
    this.state.allowedGroups[channelId] = [...current, entry];
    // Remove from observed list once explicitly allowlisted
    if (this.state.observedGroups[channelId]) {
      this.state.observedGroups[channelId] = this.state.observedGroups[channelId]!.filter(
        (g) => normalizeGroupKey(g.chatId) !== norm,
      );
    }
    await this.persist();
    return true;
  }

  public async removeAllowedGroup(channelId: ChannelId, chatId: string): Promise<boolean> {
    await this.ensureLoaded();
    const norm = normalizeGroupKey(chatId);
    const current = this.state.allowedGroups[channelId] ?? [];
    const next = current.filter((g) => normalizeGroupKey(g.chatId) !== norm);
    if (next.length === current.length) return false;
    this.state.allowedGroups[channelId] = next;
    await this.persist();
    return true;
  }

  public async recordObservedGroup(params: {
    readonly channelId: ChannelId;
    readonly chatId: string;
    readonly name?: string;
    readonly senderId?: string;
    readonly senderName?: string;
  }): Promise<void> {
    await this.ensureLoaded();
    const trimmed = params.chatId.trim();
    const norm = normalizeGroupKey(trimmed);
    if (!norm) return;

    const cleanName = params.name?.trim() || undefined;
    const allowed = this.state.allowedGroups[params.channelId] ?? [];
    const allowedIdx = allowed.findIndex((g) => normalizeGroupKey(g.chatId) === norm);
    if (allowedIdx >= 0) {
      const existing = allowed[allowedIdx]!;
      if (cleanName && cleanName !== existing.name) {
        allowed[allowedIdx] = { ...existing, name: cleanName };
        this.state.allowedGroups[params.channelId] = [...allowed];
        await this.persist();
      }
      return;
    }

    const observed = [...(this.state.observedGroups[params.channelId] ?? [])];
    const idx = observed.findIndex((g) => normalizeGroupKey(g.chatId) === norm);
    const entry: ObservedGroupEntry = {
      chatId: trimmed,
      name: cleanName ?? (idx >= 0 ? observed[idx]!.name : undefined),
      lastSenderId: params.senderId?.trim() || (idx >= 0 ? observed[idx]!.lastSenderId : undefined),
      lastSenderName:
        params.senderName?.trim() || (idx >= 0 ? observed[idx]!.lastSenderName : undefined),
      lastSeenAt: this.now(),
    };
    if (idx >= 0) {
      observed[idx] = entry;
    } else {
      observed.push(entry);
    }
    observed.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    this.state.observedGroups[params.channelId] = observed.slice(
      0,
      MAX_OBSERVED_GROUPS_PER_CHANNEL,
    );
    await this.persist();
  }

  public async checkAccess(params: {
    readonly channelId: ChannelId;
    readonly senderId: string;
    readonly senderAliases?: readonly string[];
    readonly isSelfChat?: boolean;
    readonly isGroup?: boolean;
    readonly chatId?: string;
    readonly fromMe?: boolean;
  }): Promise<PairingAccessDecision> {
    await this.ensureLoaded();

    if (params.isGroup) {
      const groupPolicy = this.state.groupPolicies[params.channelId] ?? 'allowlist';
      if (groupPolicy === 'disabled') {
        return { allowed: false, reason: 'group_disabled' };
      }
      if (groupPolicy === 'open') {
        return { allowed: true, reason: 'open' };
      }

      const normChat = params.chatId ? normalizeGroupKey(params.chatId) : '';
      const allowedGroups = this.state.allowedGroups[params.channelId] ?? [];
      const groupAllowed =
        Boolean(normChat) &&
        allowedGroups.some(
          (g) => g.chatId === '*' || normalizeGroupKey(g.chatId) === normChat,
        );
      if (!groupAllowed) {
        return { allowed: false, reason: 'group_not_allowlisted' };
      }

      // The linked account owner (`fromMe`) is always permitted inside allowlisted groups.
      if (params.fromMe) {
        return { allowed: true, reason: 'allowlisted' };
      }

      // OpenClaw-style strict separation: NEVER fall back to DM `allowFrom` or `dmPolicy: 'open'`.
      const candidateKeys = new Set<string>(
        [params.senderId, ...(params.senderAliases ?? [])]
          .map((id) => normalizeSenderKey(id))
          .filter(Boolean),
      );
      const groupAllowedSenders = this.state.groupAllowFrom[params.channelId] ?? [];
      const senderAllowed = groupAllowedSenders.some(
        (entry) => entry === '*' || candidateKeys.has(normalizeSenderKey(entry)),
      );
      if (senderAllowed) {
        return { allowed: true, reason: 'allowlisted' };
      }

      return { allowed: false, reason: 'group_sender_not_allowlisted' };
    }

    if (params.isSelfChat) {
      return { allowed: true, reason: 'self_chat' };
    }

    const policy = this.state.policies[params.channelId] ?? 'pairing';
    if (policy === 'open') {
      return { allowed: true, reason: 'open' };
    }

    const candidateKeys = new Set<string>(
      [params.senderId, ...(params.senderAliases ?? [])]
        .map((id) => normalizeSenderKey(id))
        .filter(Boolean),
    );
    const allowedList = this.state.allowFrom[params.channelId] ?? [];
    const isListed = allowedList.some(
      (entry) => entry === '*' || candidateKeys.has(normalizeSenderKey(entry)),
    );
    if (isListed) {
      return { allowed: true, reason: 'allowlisted' };
    }

    return {
      allowed: false,
      reason: policy === 'allowlist' ? 'not_allowlisted' : 'pairing_required',
    };
  }

  public async upsertPairingRequest(params: {
    readonly channelId: ChannelId;
    readonly senderId: string;
    readonly senderAliases?: readonly string[];
    readonly chatId: string;
    readonly senderName?: string;
  }): Promise<{ readonly request?: PairingRequest; readonly created: boolean; readonly refusedReason?: 'queue_full' }> {
    await this.ensureLoaded();
    this.pruneExpired();

    const candidateKeys = new Set<string>(
      [params.senderId, ...(params.senderAliases ?? [])]
        .map((id) => normalizeSenderKey(id))
        .filter(Boolean),
    );
    const nowTs = this.now();
    const existingIdx = this.state.pending.findIndex(
      (r) =>
        r.channelId === params.channelId && candidateKeys.has(normalizeSenderKey(r.senderId)),
    );

    if (existingIdx >= 0) {
      const existing = this.state.pending[existingIdx]!;
      const updated: PairingRequest = {
        ...existing,
        senderName: params.senderName ?? existing.senderName,
        chatId: params.chatId,
        lastSeenAt: nowTs,
      };
      this.state.pending[existingIdx] = updated;
      await this.persist();
      return { request: updated, created: false };
    }

    const channelPending = this.state.pending.filter((r) => r.channelId === params.channelId);
    if (channelPending.length >= MAX_PENDING_PER_CHANNEL) {
      await this.persist();
      return { created: false, refusedReason: 'queue_full' };
    }

    const existingCodes = new Set(this.state.pending.map((r) => r.code.toUpperCase()));
    const request: PairingRequest = {
      id: `pair_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      channelId: params.channelId,
      senderId: params.senderId.trim(),
      chatId: params.chatId.trim(),
      senderName: params.senderName?.trim() || undefined,
      code: generatePairingCode(existingCodes),
      createdAt: nowTs,
      lastSeenAt: nowTs,
    };
    this.state.pending.push(request);
    await this.persist();
    return { request, created: true };
  }

  public async approvePairing(
    channelId: ChannelId,
    codeOrSender: string,
  ): Promise<{ readonly approved: boolean; readonly request?: PairingRequest }> {
    await this.ensureLoaded();
    this.pruneExpired();
    const key = codeOrSender.trim().toUpperCase();
    const normSender = normalizeSenderKey(codeOrSender);

    const idx = this.state.pending.findIndex(
      (r) =>
        r.channelId === channelId &&
        (r.code.toUpperCase() === key || normalizeSenderKey(r.senderId) === normSender),
    );
    if (idx < 0) {
      return { approved: false };
    }

    const [match] = this.state.pending.splice(idx, 1);
    if (!match) return { approved: false };

    const currentAllow = this.state.allowFrom[channelId] ?? [];
    const targetNorm = normalizeSenderKey(match.senderId);
    if (!currentAllow.some((e) => normalizeSenderKey(e) === targetNorm)) {
      this.state.allowFrom[channelId] = [...currentAllow, match.senderId];
    }
    await this.persist();
    return { approved: true, request: match };
  }

  public async rejectPairing(channelId: ChannelId, codeOrSender: string): Promise<boolean> {
    await this.ensureLoaded();
    const key = codeOrSender.trim().toUpperCase();
    const normSender = normalizeSenderKey(codeOrSender);
    const before = this.state.pending.length;
    this.state.pending = this.state.pending.filter(
      (r) =>
        !(
          r.channelId === channelId &&
          (r.code.toUpperCase() === key ||
            normalizeSenderKey(r.senderId) === normSender ||
            r.id === codeOrSender.trim())
        ),
    );
    if (this.state.pending.length === before) return false;
    await this.persist();
    return true;
  }

  public async listPending(channelId?: ChannelId): Promise<PairingRequest[]> {
    await this.ensureLoaded();
    const pruned = this.pruneExpired();
    if (pruned) {
      await this.persist();
    }
    return this.state.pending
      .filter((r) => !channelId || r.channelId === channelId)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  public async getSummary(channelIds: readonly ChannelId[]): Promise<ChannelPairingSummary[]> {
    await this.ensureLoaded();
    this.pruneExpired();
    return channelIds.map((channelId) => {
      const allowedGroups = (this.state.allowedGroups[channelId] ?? []).map((g) => {
        const override = this.state.groupActivations[`${channelId}::${normalizeGroupKey(g.chatId)}`];
        const activation = g.activation ?? override;
        return activation ? { ...g, activation } : { ...g };
      });
      return {
        channelId,
        dmPolicy: this.state.policies[channelId] ?? 'pairing',
        allowFrom: [...(this.state.allowFrom[channelId] ?? [])],
        pendingCount: this.state.pending.filter((r) => r.channelId === channelId).length,
        groupPolicy: this.state.groupPolicies[channelId] ?? 'allowlist',
        groupActivation: this.state.groupActivations[channelId] ?? 'mention',
        groupAllowFrom: [...(this.state.groupAllowFrom[channelId] ?? [])],
        allowedGroups,
        observedGroups: [...(this.state.observedGroups[channelId] ?? [])].sort(
          (a, b) => b.lastSeenAt - a.lastSeenAt,
        ),
      };
    });
  }
}
