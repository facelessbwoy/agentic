/**
 * OpenClaw-inspired DM Pairing & Allowlist Security Gate (`PairingStore`).
 *
 * Persists `dmPolicy` (`pairing` | `allowlist` | `open`), approved sender IDs,
 * and pending 6-character challenge codes in `stateEnv` (`gateway/pairing.json`).
 */

import { randomInt, randomUUID } from 'node:crypto';
import type { ExecutionEnvironment } from '../types/tools.js';
import type {
  ChannelId,
  ChannelPairingSummary,
  DmPolicy,
  PairingRequest,
} from './types.js';

const PAIRING_STATE_PATH = 'gateway/pairing.json';
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LEN = 6;
const MAX_PENDING_PER_CHANNEL = 25;
const PAIRING_TTL_MS = 24 * 60 * 60 * 1000;

interface PersistedPairingState {
  policies: Record<string, DmPolicy>;
  allowFrom: Record<string, string[]>;
  pending: PairingRequest[];
}

export interface PairingAccessDecision {
  readonly allowed: boolean;
  readonly reason: 'open' | 'allowlisted' | 'self_chat' | 'pairing_required' | 'not_allowlisted';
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
  private state: PersistedPairingState = {
    policies: {},
    allowFrom: {},
    pending: [],
  };

  public constructor(stateEnv: ExecutionEnvironment, options: { readonly now?: () => number } = {}) {
    this.stateEnv = stateEnv;
    this.now = options.now ?? (() => Date.now());
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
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
      };
    } catch {
      this.state = { policies: {}, allowFrom: {}, pending: [] };
    }
  }

  private async persist(): Promise<void> {
    await this.stateEnv.writeFile(PAIRING_STATE_PATH, JSON.stringify(this.state, null, 2));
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

  public async checkAccess(params: {
    readonly channelId: ChannelId;
    readonly senderId: string;
    readonly isSelfChat?: boolean;
  }): Promise<PairingAccessDecision> {
    await this.ensureLoaded();
    if (params.isSelfChat) {
      return { allowed: true, reason: 'self_chat' };
    }

    const policy = this.state.policies[params.channelId] ?? 'pairing';
    if (policy === 'open') {
      return { allowed: true, reason: 'open' };
    }

    const normalized = normalizeSenderKey(params.senderId);
    const allowedList = this.state.allowFrom[params.channelId] ?? [];
    const isListed = allowedList.some(
      (entry) => entry === '*' || normalizeSenderKey(entry) === normalized,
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
    readonly chatId: string;
    readonly senderName?: string;
  }): Promise<{ readonly request?: PairingRequest; readonly created: boolean; readonly refusedReason?: 'queue_full' }> {
    await this.ensureLoaded();
    this.pruneExpired();

    const normalizedSender = normalizeSenderKey(params.senderId);
    const nowTs = this.now();
    const existingIdx = this.state.pending.findIndex(
      (r) =>
        r.channelId === params.channelId && normalizeSenderKey(r.senderId) === normalizedSender,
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
    return channelIds.map((channelId) => ({
      channelId,
      dmPolicy: this.state.policies[channelId] ?? 'pairing',
      allowFrom: [...(this.state.allowFrom[channelId] ?? [])],
      pendingCount: this.state.pending.filter((r) => r.channelId === channelId).length,
    }));
  }
}
