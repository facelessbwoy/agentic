/**
 * Telegram Channel Adapter (`Bot Token` + zero-dependency `fetch` Bot API).
 *
 * Supports `getMe` credential validation, `getUpdates` long-polling loop,
 * webhook ingestion (`/v1/gateway/webhooks/telegram`), Phase 9A media staging,
 * 4096-char chunked replies, and persistent config in `stateEnv`.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { ExecutionEnvironment } from '../../../types/tools.js';
import { maskSecretToken } from '../../connectors.js';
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
  extractTelegramAttachments,
  sendTelegramOutbound,
  type TelegramMessageLike,
} from './media.js';

const TELEGRAM_STATE_PATH = 'gateway/telegram.json';
const TELEGRAM_API_BASE = 'https://api.telegram.org';

export interface TelegramUpdateLike {
  readonly update_id: number;
  readonly message?: TelegramMessageLike;
}

export interface TelegramConfig {
  readonly botToken: string;
  readonly mode?: 'polling' | 'webhook';
  readonly webhookSecret?: string;
}

export interface TelegramAdapterOptions {
  readonly gateway: GatewayInboundSink;
  readonly stateEnv: ExecutionEnvironment;
  readonly pairing: PairingStore;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
  readonly pollTimeoutSec?: number;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

export class TelegramChannelAdapter implements ChannelAdapter {
  public readonly id = 'telegram' as const;
  public readonly name = 'Telegram';

  private readonly gateway: GatewayInboundSink;
  private readonly stateEnv: ExecutionEnvironment;
  private readonly pairing: PairingStore;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly pollTimeoutSec: number;

  private config: TelegramConfig | null = null;
  private state: ChannelConnectionState = 'disconnected';
  private botUsername?: string;
  private connectedAt?: number;
  private lastError?: string;
  private dmPolicy: DmPolicy = 'pairing';
  private pollingAbort: AbortController | null = null;
  private pollingPromise: Promise<void> | null = null;
  private updateOffset = 0;

  public constructor(options: TelegramAdapterOptions) {
    this.gateway = options.gateway;
    this.stateEnv = options.stateEnv;
    this.pairing = options.pairing;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = (options.apiBase ?? TELEGRAM_API_BASE).replace(/\/+$/, '');
    this.pollTimeoutSec = options.pollTimeoutSec ?? 25;
  }

  public async restoreIfConfigured(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    try {
      const raw = await this.stateEnv.readFile(TELEGRAM_STATE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<TelegramConfig>;
      if (parsed.botToken?.trim()) {
        this.config = {
          botToken: parsed.botToken.trim(),
          mode: parsed.mode === 'webhook' ? 'webhook' : 'polling',
          webhookSecret: parsed.webhookSecret?.trim() || undefined,
        };
        await this.start().catch((err) => {
          this.state = 'error';
          this.lastError = err instanceof Error ? err.message : String(err);
        });
      }
    } catch {
      // No saved Telegram config yet.
    }
  }

  public async configureAndStart(params: {
    readonly botToken: string;
    readonly mode?: 'polling' | 'webhook';
    readonly webhookSecret?: string;
    readonly dmPolicy?: DmPolicy;
  }): Promise<ChannelStatusSnapshot> {
    const token = params.botToken.trim();
    if (!token) {
      throw new Error('Telegram Bot Token is required.');
    }
    if (params.dmPolicy) {
      await this.pairing.setDmPolicy(this.id, params.dmPolicy);
      this.dmPolicy = params.dmPolicy;
    }
    this.config = {
      botToken: token,
      mode: params.mode === 'webhook' ? 'webhook' : 'polling',
      webhookSecret: params.webhookSecret?.trim() || undefined,
    };
    await this.stop();
    await this.start();
    await this.stateEnv.writeFile(TELEGRAM_STATE_PATH, JSON.stringify(this.config, null, 2));
    return this.getStatus();
  }

  public async start(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    if (!this.config?.botToken) {
      throw new Error('Telegram Bot Token is not configured.');
    }

    this.state = 'connecting';
    this.lastError = undefined;
    const token = this.config.botToken;

    const meResp = await this.fetchImpl(`${this.apiBase}/bot${token}/getMe`);
    if (!meResp.ok) {
      this.state = 'error';
      this.lastError = `Telegram authentication failed (HTTP ${meResp.status}).`;
      throw new Error(this.lastError);
    }
    const meJson = (await meResp.json()) as {
      ok?: boolean;
      result?: { username?: string; id?: number };
    };
    if (!meJson.ok || !meJson.result) {
      this.state = 'error';
      this.lastError = 'Telegram getMe returned an invalid response.';
      throw new Error(this.lastError);
    }

    this.botUsername = meJson.result.username;
    this.connectedAt = Date.now();
    this.state = 'connected';

    if ((this.config.mode ?? 'polling') === 'polling') {
      this.startPollingLoop(token);
    }
  }

  public async stop(): Promise<void> {
    if (this.pollingAbort) {
      this.pollingAbort.abort();
      this.pollingAbort = null;
    }
    if (this.pollingPromise) {
      await this.pollingPromise.catch(() => undefined);
      this.pollingPromise = null;
    }
    this.state = 'disconnected';
  }

  public async clearConfigAndStop(): Promise<void> {
    await this.stop();
    this.config = null;
    this.botUsername = undefined;
    this.lastError = undefined;
    if (typeof this.stateEnv.deleteFile === 'function') {
      await this.stateEnv.deleteFile(TELEGRAM_STATE_PATH).catch(() => undefined);
    }
  }

  public async send(message: OutboundMessage): Promise<void> {
    if (!this.config?.botToken) {
      throw new Error('Telegram adapter is not configured.');
    }
    await sendTelegramOutbound({
      botToken: this.config.botToken,
      message,
      fetchImpl: this.fetchImpl,
      apiBase: this.apiBase,
    });
  }

  public getStatus(): ChannelStatusSnapshot {
    return {
      channelId: this.id,
      name: this.name,
      status: this.state,
      detail:
        this.state === 'connected'
          ? `Connected as @${this.botUsername ?? 'telegram_bot'} (${this.config?.mode ?? 'polling'})`
          : this.lastError || 'Connect with BotFather token',
      botUsername: this.botUsername ? `@${this.botUsername}` : undefined,
      webhookPath: '/v1/gateway/webhooks/telegram',
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      dmPolicy: this.dmPolicy,
      configured: Boolean(this.config?.botToken),
      maskedConfig: this.config
        ? {
            botToken: maskSecretToken(this.config.botToken),
            mode: this.config.mode ?? 'polling',
          }
        : undefined,
    };
  }

  public async handleWebhookUpdate(
    update: TelegramUpdateLike,
    secretTokenHeader?: string,
  ): Promise<void> {
    if (!this.config?.botToken) {
      throw new Error('Telegram adapter is not configured.');
    }
    if (this.config.webhookSecret) {
      const provided = secretTokenHeader?.trim() ?? '';
      if (!provided || !constantTimeEquals(provided, this.config.webhookSecret)) {
        throw new Error('Invalid Telegram webhook secret token.');
      }
    }
    await this.processUpdate(update);
  }

  private startPollingLoop(token: string): void {
    const abort = new AbortController();
    this.pollingAbort = abort;

    this.pollingPromise = (async () => {
      while (!abort.signal.aborted) {
        try {
          const url = `${this.apiBase}/bot${token}/getUpdates?timeout=${this.pollTimeoutSec}&offset=${this.updateOffset}`;
          const resp = await this.fetchImpl(url, { signal: abort.signal });
          if (!resp.ok) {
            await new Promise((r) => setTimeout(r, 2_000));
            continue;
          }
          const json = (await resp.json()) as {
            ok?: boolean;
            result?: readonly TelegramUpdateLike[];
          };
          if (json.ok && Array.isArray(json.result)) {
            for (const update of json.result) {
              if (update.update_id >= this.updateOffset) {
                this.updateOffset = update.update_id + 1;
              }
              await this.processUpdate(update);
            }
          }
        } catch {
          if (abort.signal.aborted) break;
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    })();
  }

  private async processUpdate(update: TelegramUpdateLike): Promise<void> {
    const msg = update.message;
    if (!msg || !msg.chat?.id) return;
    if (msg.from?.is_bot) return;

    const chatId = String(msg.chat.id);
    const senderId = String(msg.from?.id ?? msg.chat.id);
    const senderName = msg.from?.username || msg.from?.first_name;
    const text = (msg.text || msg.caption || '').trim();
    const attachments = this.config?.botToken
      ? await extractTelegramAttachments({
          botToken: this.config.botToken,
          message: msg,
          fetchImpl: this.fetchImpl,
          apiBase: this.apiBase,
        })
      : [];

    if (!text && attachments.length === 0) return;

    await this.gateway.handleInbound({
      channelId: this.id,
      chatId,
      senderId,
      senderName,
      messageId: msg.message_id ? String(msg.message_id) : undefined,
      isGroup: msg.chat.type === 'group' || msg.chat.type === 'supergroup',
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: msg.date ? msg.date * 1000 : Date.now(),
      raw: update,
    });
  }
}
