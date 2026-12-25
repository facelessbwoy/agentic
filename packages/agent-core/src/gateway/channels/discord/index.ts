/**
 * Discord Channel Adapter (Bot Token REST + Discord Gateway v10 WebSocket).
 *
 * Uses Node.js built-in WebSocket to listen for `MESSAGE_CREATE`, skips bot
 * messages (zero infinite bot loops), downloads attachments, stages through
 * Phase 9A, and sends 2000-char split text + multipart files back to Discord.
 */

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
  downloadDiscordAttachments,
  sendDiscordOutbound,
  type DiscordAttachmentLike,
} from './media.js';

const DISCORD_STATE_PATH = 'gateway/discord.json';
const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';

// GUILDS (1) | GUILD_MESSAGES (512) | DIRECT_MESSAGES (4096) | MESSAGE_CONTENT (32768)
const DEFAULT_DISCORD_INTENTS = 1 | 512 | 4096 | 32768;

export interface DiscordWebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string | Buffer }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface DiscordConfig {
  readonly botToken: string;
}

export interface DiscordAdapterOptions {
  readonly gateway: GatewayInboundSink;
  readonly stateEnv: ExecutionEnvironment;
  readonly pairing: PairingStore;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
  readonly gatewayUrl?: string;
  readonly wsFactory?: (url: string) => DiscordWebSocketLike;
  readonly allowPrivateUrls?: boolean;
}

interface DiscordGatewayPayload {
  readonly op: number;
  readonly d?: unknown;
  readonly s?: number | null;
  readonly t?: string | null;
}

export class DiscordChannelAdapter implements ChannelAdapter {
  public readonly id = 'discord' as const;
  public readonly name = 'Discord';

  private readonly gateway: GatewayInboundSink;
  private readonly stateEnv: ExecutionEnvironment;
  private readonly pairing: PairingStore;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly gatewayUrl: string;
  private readonly wsFactory: (url: string) => DiscordWebSocketLike;
  private readonly allowPrivateUrls: boolean;

  private config: DiscordConfig | null = null;
  private state: ChannelConnectionState = 'disconnected';
  private botUserId?: string;
  private botUsername?: string;
  private connectedAt?: number;
  private lastError?: string;
  private dmPolicy: DmPolicy = 'pairing';
  private ws: DiscordWebSocketLike | null = null;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private lastSeq: number | null = null;
  private stoppedManually = false;

  public constructor(options: DiscordAdapterOptions) {
    this.gateway = options.gateway;
    this.stateEnv = options.stateEnv;
    this.pairing = options.pairing;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = (options.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, '');
    this.gatewayUrl = options.gatewayUrl ?? DISCORD_GATEWAY_URL;
    this.allowPrivateUrls = options.allowPrivateUrls ?? false;
    this.wsFactory =
      options.wsFactory ??
      ((url: string) => new WebSocket(url) as unknown as DiscordWebSocketLike);
  }

  public async restoreIfConfigured(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    try {
      const raw = await this.stateEnv.readFile(DISCORD_STATE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DiscordConfig>;
      if (parsed.botToken?.trim()) {
        this.config = { botToken: parsed.botToken.trim() };
        await this.start().catch((err) => {
          this.state = 'error';
          this.lastError = err instanceof Error ? err.message : String(err);
        });
      }
    } catch {
      // Not configured yet.
    }
  }

  public async configureAndStart(params: {
    readonly botToken: string;
    readonly dmPolicy?: DmPolicy;
  }): Promise<ChannelStatusSnapshot> {
    const token = params.botToken.trim();
    if (!token) {
      throw new Error('Discord Bot Token is required.');
    }
    if (params.dmPolicy) {
      await this.pairing.setDmPolicy(this.id, params.dmPolicy);
      this.dmPolicy = params.dmPolicy;
    }
    this.config = { botToken: token };
    await this.stop();
    await this.start();
    await this.stateEnv.writeFile(DISCORD_STATE_PATH, JSON.stringify(this.config, null, 2));
    return this.getStatus();
  }

  public async start(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    if (!this.config?.botToken) {
      throw new Error('Discord Bot Token is not configured.');
    }
    this.stoppedManually = false;
    this.state = 'connecting';
    this.lastError = undefined;

    const token = this.config.botToken;
    const meResp = await this.fetchImpl(`${this.apiBase}/users/@me`, {
      headers: { authorization: `Bot ${token}` },
    });
    if (!meResp.ok) {
      this.state = 'error';
      this.lastError = `Discord authentication failed (HTTP ${meResp.status}).`;
      throw new Error(this.lastError);
    }

    const me = (await meResp.json()) as { id?: string; username?: string };
    this.botUserId = me.id;
    this.botUsername = me.username;
    this.connectedAt = Date.now();
    this.openGatewaySocket(token);
  }

  public async stop(): Promise<void> {
    this.stoppedManually = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
    this.state = 'disconnected';
  }

  public async clearConfigAndStop(): Promise<void> {
    await this.stop();
    this.config = null;
    this.botUserId = undefined;
    this.botUsername = undefined;
    this.lastError = undefined;
    if (typeof this.stateEnv.deleteFile === 'function') {
      await this.stateEnv.deleteFile(DISCORD_STATE_PATH).catch(() => undefined);
    }
  }

  public async send(message: OutboundMessage): Promise<void> {
    if (!this.config?.botToken) {
      throw new Error('Discord adapter is not configured.');
    }
    await sendDiscordOutbound({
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
          ? `Connected as ${this.botUsername ?? 'Discord Bot'}`
          : this.lastError || 'Connect with Discord Bot Token',
      botUsername: this.botUsername,
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      dmPolicy: this.dmPolicy,
      configured: Boolean(this.config?.botToken),
      maskedConfig: this.config
        ? { botToken: maskSecretToken(this.config.botToken) }
        : undefined,
    };
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private openGatewaySocket(token: string): void {
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore.
      }
    }

    const ws = this.wsFactory(this.gatewayUrl);
    this.ws = ws;
    this.state = 'connected';

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      try {
        const raw = typeof ev.data === 'string' ? ev.data : ev.data.toString('utf8');
        const payload = JSON.parse(raw) as DiscordGatewayPayload;
        if (typeof payload.s === 'number') {
          this.lastSeq = payload.s;
        }
        if (payload.op === 10) {
          const interval = (payload.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval ?? 41_250;
          if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = setInterval(() => {
            try {
              ws.send(JSON.stringify({ op: 1, d: this.lastSeq }));
            } catch {
              // Ignore closed socket send errors.
            }
          }, Math.max(5_000, interval));
          this.heartbeatTimer.unref?.();

          ws.send(
            JSON.stringify({
              op: 2,
              d: {
                token,
                intents: DEFAULT_DISCORD_INTENTS,
                properties: { os: 'linux', browser: 'agent-core', device: 'agent-core' },
              },
            }),
          );
          return;
        }

        if (payload.op === 0 && payload.t === 'READY') {
          this.state = 'connected';
          this.connectedAt = Date.now();
          return;
        }

        if (payload.op === 0 && payload.t === 'MESSAGE_CREATE') {
          void this.handleMessageCreate(payload.d).catch(() => undefined);
        }
      } catch {
        // Ignore malformed gateway frames.
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.lastError = 'Discord Gateway WebSocket encountered an error.';
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearTimers();
      this.ws = null;
      if (this.stoppedManually) {
        this.state = 'disconnected';
        return;
      }
      this.state = 'connecting';
      this.reconnectTimer = setTimeout(() => {
        if (!this.stoppedManually && this.config?.botToken) {
          this.openGatewaySocket(this.config.botToken);
        }
      }, 3_000);
      this.reconnectTimer.unref?.();
    };
  }

  public async handleMessageCreate(rawData: unknown): Promise<void> {
    const msg = rawData as {
      id?: string;
      channel_id?: string;
      guild_id?: string;
      content?: string;
      author?: { id?: string; username?: string; bot?: boolean };
      attachments?: DiscordAttachmentLike[];
    } | null;

    if (!msg || !msg.channel_id) return;
    if (msg.author?.bot) return;
    if (this.botUserId && msg.author?.id === this.botUserId) return;

    const text = (msg.content ?? '').trim();
    const attachments = await downloadDiscordAttachments({
      attachments: msg.attachments,
      fetchImpl: this.fetchImpl,
      allowPrivateUrls: this.allowPrivateUrls,
    });

    if (!text && attachments.length === 0) return;

    await this.gateway.handleInbound({
      channelId: this.id,
      chatId: msg.channel_id,
      senderId: msg.author?.id ?? msg.channel_id,
      senderName: msg.author?.username,
      messageId: msg.id,
      isGroup: Boolean(msg.guild_id),
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: Date.now(),
      raw: msg,
    });
  }
}
