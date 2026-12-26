/**
 * WhatsApp Phone Number Sanitization, Pairing Code Formatting, and Auth State
 * Persistence inside `stateEnv` (`gateway/whatsapp-auth/default/`).
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExecutionEnvironment } from '../../../types/tools.js';
import type { StatusReactionMode } from '../../types.js';

const WHATSAPP_AUTH_SUBPATH = path.join('gateway', 'whatsapp-auth', 'default');
const WHATSAPP_META_PATH = 'gateway/whatsapp-meta.json';
export const DEFAULT_WHATSAPP_AGENT_NAME = 'Skye';
export const DEFAULT_WHATSAPP_STATUS_REACTIONS: StatusReactionMode = 'status';
export const DEFAULT_WHATSAPP_PROGRESS_DRAFTS = true;

export interface WhatsappPersistedMeta {
  readonly phoneNumber?: string;
  readonly linkedJid?: string;
  readonly linkedLid?: string;
  readonly linkedAt?: number;
  readonly agentName?: string;
  readonly statusReactions?: StatusReactionMode;
  readonly progressDrafts?: boolean;
  readonly modelTarget?: string;
}

export function sanitizeWhatsappModelTarget(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().slice(0, 180);
  return cleaned || undefined;
}

export function sanitizeStatusReactionMode(raw?: unknown): StatusReactionMode {
  if (raw === 'off' || raw === 'ack' || raw === 'status') {
    return raw;
  }
  return DEFAULT_WHATSAPP_STATUS_REACTIONS;
}

export function sanitizeWhatsappAgentName(raw?: string): string {
  const cleaned = (raw ?? '')
    .replace(/^@+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  return cleaned || DEFAULT_WHATSAPP_AGENT_NAME;
}

/**
 * Normalizes user input such as `+1 (415) 555-0199` into Baileys international
 * digits-only format `14155550199`.
 */
export function sanitizeWhatsappPhoneNumber(raw: string): string {
  const digits = raw.replace(/\D+/g, '');
  if (digits.length < 7 || digits.length > 15) {
    throw new Error(
      'Enter a valid international phone number including country code (e.g. +14155550199).',
    );
  }
  return digits;
}

export function formatPairingCodeDisplay(code: string): string {
  const cleaned = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (cleaned.length === 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

export function resolveWhatsappAuthDir(stateEnv: ExecutionEnvironment): string {
  return path.join(stateEnv.cwd, WHATSAPP_AUTH_SUBPATH);
}

export async function ensureWhatsappAuthDir(stateEnv: ExecutionEnvironment): Promise<string> {
  const dir = resolveWhatsappAuthDir(stateEnv);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function hasLinkedWhatsappCreds(stateEnv: ExecutionEnvironment): Promise<boolean> {
  try {
    const credsPath = path.join(resolveWhatsappAuthDir(stateEnv), 'creds.json');
    const raw = await fs.readFile(credsPath, 'utf8');
    const parsed = JSON.parse(raw) as { registered?: boolean; me?: { id?: string } };
    return Boolean(parsed.registered || parsed.me?.id);
  } catch {
    return false;
  }
}

export async function clearWhatsappAuthDir(stateEnv: ExecutionEnvironment): Promise<void> {
  const dir = resolveWhatsappAuthDir(stateEnv);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export async function loadWhatsappMeta(
  stateEnv: ExecutionEnvironment,
): Promise<WhatsappPersistedMeta | null> {
  try {
    const raw = await stateEnv.readFile(WHATSAPP_META_PATH, 'utf8');
    return JSON.parse(raw) as WhatsappPersistedMeta;
  } catch {
    return null;
  }
}

const metaWriteQueues = new WeakMap<ExecutionEnvironment, Promise<void>>();

function enqueueMetaOp<T>(
  stateEnv: ExecutionEnvironment,
  op: () => Promise<T>,
): Promise<T> {
  const prev = metaWriteQueues.get(stateEnv) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(op);
  metaWriteQueues.set(
    stateEnv,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export async function saveWhatsappMeta(
  stateEnv: ExecutionEnvironment,
  meta: WhatsappPersistedMeta,
): Promise<void> {
  return enqueueMetaOp(stateEnv, async () => {
    await stateEnv.writeFile(WHATSAPP_META_PATH, JSON.stringify(meta, null, 2));
  });
}

export async function updateWhatsappMeta(
  stateEnv: ExecutionEnvironment,
  patch: Partial<WhatsappPersistedMeta>,
): Promise<WhatsappPersistedMeta> {
  return enqueueMetaOp(stateEnv, async () => {
    const existing = (await loadWhatsappMeta(stateEnv)) ?? {};
    const merged: WhatsappPersistedMeta = {
      ...existing,
      ...patch,
    };
    await stateEnv.writeFile(WHATSAPP_META_PATH, JSON.stringify(merged, null, 2));
    return merged;
  });
}
