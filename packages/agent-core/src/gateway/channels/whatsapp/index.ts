/**
 * OpenClaw-inspired WhatsApp Baileys Channel Adapter.
 *
 * Aligns directly with OpenClaw's WhatsApp session architecture:
 * - Uses `Browsers.ubuntu('Chrome')` (`CompanionWebClientType.CHROME`) so WhatsApp's
 *   `WASmaxMdCompanionHelloRPC` accepts `requestPairingCode` instead of returning `400 bad-request`
 * - Supports BOTH 8-char Phone Pairing Codes (`XXXX-XXXX`) and OpenClaw-style QR code
 *   scanning (`update.qr` -> `qrDataUrl` PNG data URL)
 * - Waits for Noise handshake readiness (`update.qr` / `open`) before `requestPairingCode`
 * - Serializes `creds.update` writes via `credsSaveQueue` and drains it before reopening
 *   sockets across `DisconnectReason.restartRequired` (515) post-pairing restarts
 * - Resets socket + error state cleanly if pairing fails (never stuck in `pairing`)
 * - Protects against self-chat / outbound echo infinite loops via `SentMessageLoopGuard`
 */

import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type AuthenticationState,
  type ConnectionState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import type { ExecutionEnvironment } from '../../../types/tools.js';
import type { PairingStore } from '../../pairing.js';
import type {
  ChannelAdapter,
  ChannelConnectionState,
  ChannelStatusSnapshot,
  DmPolicy,
  GatewayInboundSink,
  OutboundMessage,
} from '../../types.js';
import {
  normalizeJidDigits,
  SentMessageLoopGuard,
} from './loopGuard.js';
import {
  downloadWhatsappAttachments,
  extractWhatsappMessageParts,
  sendWhatsappOutbound,
} from './media.js';
import {
  clearWhatsappAuthDir,
  ensureWhatsappAuthDir,
  formatPairingCodeDisplay,
  hasLinkedWhatsappCreds,
  loadWhatsappMeta,
  sanitizeWhatsappPhoneNumber,
  saveWhatsappMeta,
} from './pairingAuth.js';

export const DEFAULT_WHATSAPP_BROWSER = Browsers.ubuntu('Chrome');

export interface WhatsappSocketLike {
  readonly ev: {
    on(event: 'creds.update', listener: () => void): void;
    on(event: 'connection.update', listener: (update: Partial<ConnectionState>) => void): void;
    on(
      event: 'messages.upsert',
      listener: (upsert: { messages: WAMessage[]; type?: string }) => void,
    ): void;
  };
  readonly user?: { readonly id?: string; readonly lid?: string };
  readonly ws?: { readonly isOpen?: boolean };
  requestPairingCode(phoneNumber: string): Promise<string>;
  sendMessage: WASocket['sendMessage'];
  end(error: Error | undefined): void;
}

export type WhatsappSocketFactory = (params: {
  readonly auth: AuthenticationState;
  readonly logger: pino.Logger<string>;
}) => Promise<WhatsappSocketLike>;

export interface WhatsAppAdapterOptions {
  readonly gateway: GatewayInboundSink;
  readonly stateEnv: ExecutionEnvironment;
  readonly pairing: PairingStore;
  readonly socketFactory?: WhatsappSocketFactory;
  readonly authStateLoader?: (dir: string) => Promise<{
    readonly state: AuthenticationState;
    readonly saveCreds: () => Promise<void>;
  }>;
  readonly downloadMedia?: (msg: WAMessage) => Promise<Buffer>;
  readonly qrRenderer?: (qr: string) => Promise<string>;
}

const MAX_RECONNECT_ATTEMPTS = 8;
const PAIRING_QR_WAIT_TIMEOUT_MS = 12_000;
const CONNECTING_FALLBACK_DELAY_MS = 900;

function formatWhatsappPairingError(rawErr: unknown): string {
  const msg = rawErr instanceof Error ? rawErr.message : String(rawErr);
  if (/bad-request/i.test(msg)) {
    return (
      'WhatsApp rejected the pairing code request (bad-request). Check that the phone number includes your country code without a local leading 0 (e.g. +256760997092), or switch to Scan QR Code.'
    );
  }
  if (/rate-overlimit|429/i.test(msg)) {
    return 'WhatsApp temporarily rate-limited pairing code requests. Please wait a minute or link via QR Code instead.';
  }
  return msg;
}

async function resolveBaileysVersionSafe(): Promise<[number, number, number]> {
  const fallback: [number, number, number] = [2, 3000, 1027934701];
  try {
    const versionInfo = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise<{ version: [number, number, number] }>((resolve) =>
        setTimeout(() => resolve({ version: fallback }), 4_000),
      ),
    ]);
    return versionInfo.version ?? fallback;
  } catch {
    return fallback;
  }
}

export class WhatsAppChannelAdapter implements ChannelAdapter {
  public readonly id = 'whatsapp' as const;
  public readonly name = 'WhatsApp';

  private readonly gateway: GatewayInboundSink;
  private readonly stateEnv: ExecutionEnvironment;
  private readonly pairing: PairingStore;
  private readonly loopGuard = new SentMessageLoopGuard();
  private readonly socketFactory: WhatsappSocketFactory;
  private readonly authStateLoader: NonNullable<WhatsAppAdapterOptions['authStateLoader']>;
  private readonly downloadMedia?: (msg: WAMessage) => Promise<Buffer>;
  private readonly qrRenderer: (qr: string) => Promise<string>;

  private sock: WhatsappSocketLike | null = null;
  private state: ChannelConnectionState = 'disconnected';
  private pairingCode?: string;
  private qrDataUrl?: string;
  private completingHandshake = false;
  private phoneNumber?: string;
  private linkedJid?: string;
  private linkedLid?: string;
  private connectedAt?: number;
  private lastError?: string;
  private dmPolicy: DmPolicy = 'pairing';
  private stoppedManually = false;
  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private credsSaveQueue: Promise<void> = Promise.resolve();
  private pairingGeneration = 0;
  private resolveWaitReady?: (reason: 'qr' | 'open' | 'connecting') => void;
  private rejectWaitReady?: (err: Error) => void;

  public constructor(options: WhatsAppAdapterOptions) {
    this.gateway = options.gateway;
    this.stateEnv = options.stateEnv;
    this.pairing = options.pairing;
    this.downloadMedia = options.downloadMedia;
    this.qrRenderer =
      options.qrRenderer ??
      ((qr: string) =>
        QRCode.toDataURL(qr, {
          margin: 2,
          scale: 6,
          color: { dark: '#0f172a', light: '#ffffff' },
        }));
    this.authStateLoader =
      options.authStateLoader ?? ((dir: string) => useMultiFileAuthState(dir));

    this.socketFactory =
      options.socketFactory ??
      (async ({ auth, logger }) => {
        const version = await resolveBaileysVersionSafe();
        type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>;
        const sockLogger = logger as unknown as BaileysLogger;
        const sock = makeWASocket({
          version,
          logger: sockLogger,
          printQRInTerminal: false,
          auth: {
            creds: auth.creds,
            keys: makeCacheableSignalKeyStore(auth.keys, sockLogger),
          },
          // Chrome browser descriptor prevents WhatsApp 400 bad-request on companion_hello.
          browser: DEFAULT_WHATSAPP_BROWSER,
          markOnlineOnConnect: false,
          syncFullHistory: false,
          connectTimeoutMs: 25_000,
          defaultQueryTimeoutMs: 25_000,
        });
        return sock as unknown as WhatsappSocketLike;
      });
  }

  public async restoreIfLinked(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    const meta = await loadWhatsappMeta(this.stateEnv);
    if (meta?.phoneNumber) this.phoneNumber = meta.phoneNumber;
    if (meta?.linkedJid) this.linkedJid = meta.linkedJid;
    if (meta?.linkedLid) this.linkedLid = meta.linkedLid;
    if (await hasLinkedWhatsappCreds(this.stateEnv)) {
      await this.start().catch((err) => {
        this.state = 'error';
        this.lastError = err instanceof Error ? err.message : String(err);
      });
    }
  }

  public async start(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    this.stoppedManually = false;
    this.completingHandshake = false;
    this.clearReconnectTimer();
    await this.openSocket();
  }

  private async initializePairingSession(policyOverride?: DmPolicy): Promise<{
    readonly generation: number;
    readonly readyPromise: Promise<'qr' | 'open' | 'connecting'>;
  }> {
    if (policyOverride) {
      await this.pairing.setDmPolicy(this.id, policyOverride);
      this.dmPolicy = policyOverride;
    } else {
      this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    }

    const generation = ++this.pairingGeneration;
    this.rejectWaitReady?.(new Error('Superseded by a newer WhatsApp pairing attempt.'));
    this.resolveWaitReady = undefined;
    this.rejectWaitReady = undefined;

    await this.closeCurrentSocket();
    await this.waitForCredsSaveQueue();
    await clearWhatsappAuthDir(this.stateEnv);

    this.stoppedManually = false;
    this.completingHandshake = false;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.pairingCode = undefined;
    this.qrDataUrl = undefined;
    this.linkedJid = undefined;
    this.linkedLid = undefined;
    this.lastError = undefined;
    this.state = 'pairing';

    let connectingTimer: ReturnType<typeof setTimeout> | undefined;
    const readyPromise = new Promise<'qr' | 'open' | 'connecting'>((resolve, reject) => {
      const hardTimeout = setTimeout(() => {
        if (connectingTimer) clearTimeout(connectingTimer);
        reject(new Error('Timed out waiting for WhatsApp Noise handshake.'));
      }, PAIRING_QR_WAIT_TIMEOUT_MS);

      this.resolveWaitReady = (reason) => {
        if (reason === 'qr' || reason === 'open') {
          clearTimeout(hardTimeout);
          if (connectingTimer) clearTimeout(connectingTimer);
          resolve(reason);
          return;
        }
        // `connecting` fires before Noise finishes; wait briefly for `update.qr` so real
        // sockets finish registration, while minimal mock sockets resolve cleanly.
        if (!connectingTimer) {
          connectingTimer = setTimeout(() => {
            clearTimeout(hardTimeout);
            resolve('connecting');
          }, CONNECTING_FALLBACK_DELAY_MS);
        }
      };
      this.rejectWaitReady = (err: Error) => {
        clearTimeout(hardTimeout);
        if (connectingTimer) clearTimeout(connectingTimer);
        reject(err);
      };
    });

    return { generation, readyPromise };
  }

  public async startPairing(
    rawPhoneNumber: string,
    policyOverride?: DmPolicy,
  ): Promise<{
    readonly pairingCode: string;
    readonly phoneNumber: string;
    readonly qrDataUrl?: string;
  }> {
    const cleanPhone = sanitizeWhatsappPhoneNumber(rawPhoneNumber);
    const { generation, readyPromise } = await this.initializePairingSession(policyOverride);
    this.phoneNumber = cleanPhone;
    await saveWhatsappMeta(this.stateEnv, { phoneNumber: cleanPhone });

    try {
      await this.openSocket();
      const readyReason = await readyPromise;

      if (generation !== this.pairingGeneration) {
        throw new Error('WhatsApp pairing attempt was superseded.');
      }
      if (!this.sock) {
        throw new Error('WhatsApp socket failed to initialize during pairing.');
      }
      if (readyReason === 'open' || this.state === 'connected') {
        return { pairingCode: '', phoneNumber: cleanPhone, qrDataUrl: undefined };
      }

      const rawCode = await this.sock.requestPairingCode(cleanPhone);
      if (generation !== this.pairingGeneration) {
        throw new Error('WhatsApp pairing attempt was superseded.');
      }
      const formatted = formatPairingCodeDisplay(rawCode);
      this.pairingCode = formatted;
      this.state = 'pairing';
      this.lastError = undefined;
      return {
        pairingCode: formatted,
        phoneNumber: cleanPhone,
        qrDataUrl: this.qrDataUrl,
      };
    } catch (err) {
      if (generation === this.pairingGeneration) {
        const message = formatWhatsappPairingError(err);
        this.pairingCode = undefined;
        this.qrDataUrl = undefined;
        this.completingHandshake = false;
        this.state = 'error';
        this.lastError = message;
        await this.closeCurrentSocket();
        throw new Error(message);
      }
      throw err;
    }
  }

  public async startQrLogin(
    policyOverride?: DmPolicy,
  ): Promise<{ readonly qrDataUrl?: string; readonly connected: boolean }> {
    this.phoneNumber = undefined;
    const { generation, readyPromise } = await this.initializePairingSession(policyOverride);

    try {
      await this.openSocket();
      const readyReason = await readyPromise;
      if (generation !== this.pairingGeneration) {
        throw new Error('WhatsApp QR login was superseded.');
      }
      if (readyReason === 'open' || this.state === 'connected') {
        return { qrDataUrl: undefined, connected: true };
      }
      if (!this.qrDataUrl) {
        throw new Error('WhatsApp did not emit a QR code before timeout. Please retry.');
      }
      return { qrDataUrl: this.qrDataUrl, connected: false };
    } catch (err) {
      if (generation === this.pairingGeneration) {
        const message = formatWhatsappPairingError(err);
        this.pairingCode = undefined;
        this.qrDataUrl = undefined;
        this.completingHandshake = false;
        this.state = 'error';
        this.lastError = message;
        await this.closeCurrentSocket();
        throw new Error(message);
      }
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.stoppedManually = true;
    this.pairingGeneration++;
    this.rejectWaitReady?.(new Error('WhatsApp adapter stopped.'));
    this.resolveWaitReady = undefined;
    this.rejectWaitReady = undefined;
    this.clearReconnectTimer();
    this.pairingCode = undefined;
    this.qrDataUrl = undefined;
    this.completingHandshake = false;
    await this.closeCurrentSocket();
    await this.waitForCredsSaveQueue();
    this.state = 'disconnected';
  }

  public async clearConfigAndStop(): Promise<void> {
    await this.stop();
    this.phoneNumber = undefined;
    this.linkedJid = undefined;
    this.linkedLid = undefined;
    this.connectedAt = undefined;
    this.lastError = undefined;
    await clearWhatsappAuthDir(this.stateEnv);
    if (typeof this.stateEnv.deleteFile === 'function') {
      await this.stateEnv.deleteFile('gateway/whatsapp-meta.json').catch(() => undefined);
    }
  }

  public async send(message: OutboundMessage): Promise<void> {
    if (!this.sock) {
      throw new Error('WhatsApp adapter is not connected.');
    }
    await sendWhatsappOutbound({
      sock: this.sock,
      message,
      loopGuard: this.loopGuard,
    });
  }

  public getStatus(): ChannelStatusSnapshot {
    const maskedPhone = this.phoneNumber
      ? `+${this.phoneNumber.slice(0, Math.min(3, this.phoneNumber.length))}***${this.phoneNumber.slice(-2)}`
      : undefined;
    return {
      channelId: this.id,
      name: this.name,
      status: this.state,
      detail:
        this.state === 'connected'
          ? 'Linked via WhatsApp Web multi-device'
          : this.state === 'pairing'
            ? this.completingHandshake
              ? 'Pairing accepted — completing WhatsApp handshake...'
              : this.pairingCode
                ? 'Enter pairing code on WhatsApp -> Linked Devices'
                : this.qrDataUrl
                  ? 'Scan QR code on WhatsApp -> Linked Devices'
                  : 'Initializing WhatsApp pairing session...'
            : this.lastError || 'Pair with phone number or QR code to connect',
      pairingCode: this.pairingCode,
      qrDataUrl: this.qrDataUrl,
      phoneNumber: maskedPhone,
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      dmPolicy: this.dmPolicy,
      configured: Boolean(this.phoneNumber || this.linkedJid),
    };
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private enqueueCredsSave(saveCreds: () => Promise<void>): void {
    this.credsSaveQueue = this.credsSaveQueue
      .catch(() => undefined)
      .then(() => saveCreds())
      .catch(() => undefined);
  }

  private async waitForCredsSaveQueue(): Promise<void> {
    await this.credsSaveQueue.catch(() => undefined);
  }

  private async closeCurrentSocket(): Promise<void> {
    const current = this.sock;
    this.sock = null;
    if (current) {
      try {
        current.end(undefined);
      } catch {
        // Best-effort close.
      }
    }
  }

  private async openSocket(): Promise<void> {
    await this.closeCurrentSocket();
    await this.waitForCredsSaveQueue();
    if (this.state !== 'pairing') {
      this.state = 'connecting';
    }

    const authDir = await ensureWhatsappAuthDir(this.stateEnv);
    const { state, saveCreds } = await this.authStateLoader(authDir);
    const logger = pino<string>({ level: 'silent' });
    const sock = await this.socketFactory({ auth: state, logger });
    this.sock = sock;

    sock.ev.on('creds.update', () => {
      this.enqueueCredsSave(saveCreds);
    });

    sock.ev.on('connection.update', (update) => {
      if (this.sock !== sock) return;

      if (update.qr) {
        void this.qrRenderer(update.qr)
          .then((dataUrl) => {
            if (this.sock === sock && this.state === 'pairing') {
              this.qrDataUrl = dataUrl;
            }
            this.resolveWaitReady?.('qr');
          })
          .catch(() => {
            this.resolveWaitReady?.('qr');
          });
      } else if (update.connection === 'open') {
        this.resolveWaitReady?.('open');
      } else if (update.connection === 'connecting') {
        this.resolveWaitReady?.('connecting');
      }

      if (update.connection === 'open') {
        this.reconnectAttempts = 0;
        this.completingHandshake = false;
        this.state = 'connected';
        this.pairingCode = undefined;
        this.qrDataUrl = undefined;
        this.lastError = undefined;
        this.connectedAt = Date.now();
        this.linkedJid = sock.user?.id;
        this.linkedLid = sock.user?.lid;
        const connectedDigits = sock.user?.id ? normalizeJidDigits(sock.user.id) : undefined;
        if (connectedDigits && !this.phoneNumber) {
          this.phoneNumber = connectedDigits;
        }
        void saveWhatsappMeta(this.stateEnv, {
          phoneNumber: this.phoneNumber,
          linkedJid: this.linkedJid,
          linkedLid: this.linkedLid,
          linkedAt: this.connectedAt,
        }).catch(() => undefined);
        return;
      }

      if (update.connection === 'close') {
        const statusCode = (
          update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          this.rejectWaitReady?.(new Error('WhatsApp logged out during connection.'));
          this.resolveWaitReady = undefined;
          this.rejectWaitReady = undefined;
          this.sock = null;
          this.pairingCode = undefined;
          this.qrDataUrl = undefined;
          this.completingHandshake = false;
          this.state = 'disconnected';
          this.lastError = 'WhatsApp session was logged out from your device. Please pair again.';
          void clearWhatsappAuthDir(this.stateEnv);
          return;
        }

        if (this.stoppedManually) {
          this.state = 'disconnected';
          return;
        }

        const isPostPairingRestart = statusCode === DisconnectReason.restartRequired;
        if (isPostPairingRestart) {
          // OpenClaw pattern: 515 right after QR/pairing code approval is normal and expected;
          // wait for creds.update to finish persisting, keep pairing UI active, and reopen immediately.
          this.completingHandshake = true;
          this.reconnectAttempts = 0;
        } else {
          if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
            this.rejectWaitReady?.(
              new Error(`WhatsApp disconnected (code ${statusCode ?? 'unknown'}).`),
            );
            this.state = 'error';
            this.completingHandshake = false;
            this.lastError = `WhatsApp disconnected after ${MAX_RECONNECT_ATTEMPTS} attempts (code ${statusCode ?? 'unknown'}).`;
            return;
          }
          this.reconnectAttempts++;
          if (this.state !== 'pairing') {
            this.state = 'connecting';
          }
        }

        const delayMs = isPostPairingRestart
          ? 250
          : Math.min(30_000, 1_000 * 2 ** (this.reconnectAttempts - 1));
        this.clearReconnectTimer();
        this.reconnectTimer = setTimeout(() => {
          if (!this.stoppedManually) {
            void this.openSocket().catch((err) => {
              this.state = 'error';
              this.completingHandshake = false;
              this.lastError = err instanceof Error ? err.message : String(err);
            });
          }
        }, delayMs);
        this.reconnectTimer.unref?.();
      }
    });

    sock.ev.on('messages.upsert', (upsert) => {
      if (this.sock !== sock) return;
      if (upsert.type && upsert.type !== 'notify' && upsert.type !== 'append') {
        return;
      }
      for (const msg of upsert.messages) {
        void this.handleUpsertMessage(msg).catch(() => undefined);
      }
    });
  }

  private async handleUpsertMessage(msg: WAMessage): Promise<void> {
    const remoteJid = msg.key?.remoteJid;
    const messageId = msg.key?.id ?? undefined;
    const ownerDigits =
      this.phoneNumber ?? (this.linkedJid ? normalizeJidDigits(this.linkedJid) : undefined);
    const lidDigits = this.linkedLid ? normalizeJidDigits(this.linkedLid) : undefined;

    const decision = this.loopGuard.shouldProcessUpsertMessage({
      messageId,
      remoteJid,
      fromMe: msg.key?.fromMe ?? undefined,
      linkedOwnerDigits: ownerDigits,
      linkedLidDigits: lidDigits,
    });

    if (!decision.accept || !remoteJid) {
      return;
    }

    const extracted = extractWhatsappMessageParts(msg);
    const attachments = await downloadWhatsappAttachments({
      msg,
      extracted,
      downloadMedia: this.downloadMedia,
    });

    if (!extracted.text && attachments.length === 0) {
      return;
    }

    const senderJid = msg.key?.participant || remoteJid;
    const senderId = normalizeJidDigits(senderJid) || senderJid;

    await this.gateway.handleInbound({
      channelId: this.id,
      chatId: remoteJid,
      senderId,
      senderName: msg.pushName || undefined,
      messageId,
      isGroup: remoteJid.endsWith('@g.us'),
      fromMe: Boolean(msg.key?.fromMe),
      isSelfChat: decision.isSelfChat,
      text: extracted.text,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp:
        typeof msg.messageTimestamp === 'number'
          ? msg.messageTimestamp * 1000
          : Date.now(),
      raw: msg,
    });
  }
}
