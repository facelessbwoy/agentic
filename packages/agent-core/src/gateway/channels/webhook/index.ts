/**
 * Generic Inbound/Outbound HMAC Webhook Channel Adapter.
 *
 * Authenticates inbound `POST /v1/gateway/webhooks/webhook` payloads with
 * constant-time HMAC-SHA256 (`X-Webhook-Signature`), feeds them through
 * `AgentGateway` (respecting pairing + per-session FIFO serialization), and
 * optionally POSTs replies to an SSRF-validated outbound `callbackUrl`.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { validateExtensionUrl } from '../../../api/service/middleware.js';
import type { ExecutionEnvironment } from '../../../types/tools.js';
import { maskSecretToken } from '../../connectors.js';
import type { PairingStore } from '../../pairing.js';
import type {
  ChannelAdapter,
  ChannelConnectionState,
  ChannelStatusSnapshot,
  DmPolicy,
  GatewayInboundSink,
  InboundAttachment,
  OutboundMessage,
} from '../../types.js';

const WEBHOOK_STATE_PATH = 'gateway/webhook.json';

export interface GenericWebhookConfig {
  readonly secret: string;
  readonly callbackUrl?: string;
  readonly allowPrivateUrls?: boolean;
}

export interface GenericWebhookPayload {
  readonly chatId?: string;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly messageId?: string;
  readonly text?: string;
  readonly attachments?: readonly {
    readonly filename: string;
    readonly mimeType?: string;
    readonly base64Data: string;
  }[];
}

export function verifyHmacSha256Signature(params: {
  readonly rawBody: Buffer | string;
  readonly secret: string;
  readonly signatureHeader?: string;
}): boolean {
  const header = params.signatureHeader?.trim();
  if (!header) return false;
  const cleanedHex = header.replace(/^sha256=/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanedHex)) return false;

  const expectedHex = createHmac('sha256', params.secret)
    .update(params.rawBody)
    .digest('hex')
    .toLowerCase();

  return timingSafeEqual(
    Buffer.from(cleanedHex, 'hex'),
    Buffer.from(expectedHex, 'hex'),
  );
}

export class GenericWebhookChannelAdapter implements ChannelAdapter {
  public readonly id = 'webhook' as const;
  public readonly name = 'Generic Webhook';

  private readonly gateway: GatewayInboundSink;
  private readonly stateEnv: ExecutionEnvironment;
  private readonly pairing: PairingStore;
  private readonly fetchImpl: typeof fetch;
  private readonly allowPrivateUrlsDefault: boolean;

  private config: GenericWebhookConfig | null = null;
  private state: ChannelConnectionState = 'disconnected';
  private connectedAt?: number;
  private dmPolicy: DmPolicy = 'open';
  private lastError?: string;

  public constructor(options: {
    readonly gateway: GatewayInboundSink;
    readonly stateEnv: ExecutionEnvironment;
    readonly pairing: PairingStore;
    readonly fetchImpl?: typeof fetch;
    readonly allowPrivateUrls?: boolean;
  }) {
    this.gateway = options.gateway;
    this.stateEnv = options.stateEnv;
    this.pairing = options.pairing;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.allowPrivateUrlsDefault = options.allowPrivateUrls ?? false;
  }

  public async restoreIfConfigured(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    try {
      const raw = await this.stateEnv.readFile(WEBHOOK_STATE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<GenericWebhookConfig>;
      if (parsed.secret?.trim()) {
        this.config = {
          secret: parsed.secret.trim(),
          callbackUrl: parsed.callbackUrl?.trim() || undefined,
          allowPrivateUrls: parsed.allowPrivateUrls,
        };
        await this.start();
      }
    } catch {
      // Not configured yet.
    }
  }

  public async configureAndStart(params: {
    readonly secret: string;
    readonly callbackUrl?: string;
    readonly dmPolicy?: DmPolicy;
    readonly allowPrivateUrls?: boolean;
  }): Promise<ChannelStatusSnapshot> {
    const secret = params.secret.trim();
    if (!secret || secret.length < 8) {
      throw new Error('Webhook signing secret must be at least 8 characters.');
    }
    const allowPrivate = params.allowPrivateUrls ?? this.allowPrivateUrlsDefault;
    const callbackUrl = params.callbackUrl?.trim()
      ? validateExtensionUrl(params.callbackUrl.trim(), allowPrivate)
      : undefined;

    if (params.dmPolicy) {
      await this.pairing.setDmPolicy(this.id, params.dmPolicy);
      this.dmPolicy = params.dmPolicy;
    }

    this.config = { secret, callbackUrl, allowPrivateUrls: allowPrivate };
    await this.start();
    await this.stateEnv.writeFile(WEBHOOK_STATE_PATH, JSON.stringify(this.config, null, 2));
    return this.getStatus();
  }

  public async start(): Promise<void> {
    this.dmPolicy = await this.pairing.getDmPolicy(this.id);
    if (!this.config?.secret) {
      throw new Error('Webhook secret is not configured.');
    }
    this.state = 'connected';
    this.connectedAt = Date.now();
    this.lastError = undefined;
  }

  public async stop(): Promise<void> {
    this.state = 'disconnected';
  }

  public async clearConfigAndStop(): Promise<void> {
    await this.stop();
    this.config = null;
    this.lastError = undefined;
    if (typeof this.stateEnv.deleteFile === 'function') {
      await this.stateEnv.deleteFile(WEBHOOK_STATE_PATH).catch(() => undefined);
    }
  }

  public async send(message: OutboundMessage): Promise<void> {
    if (!this.config?.callbackUrl) {
      return;
    }
    const safeUrl = validateExtensionUrl(
      this.config.callbackUrl,
      this.config.allowPrivateUrls ?? this.allowPrivateUrlsDefault,
    );
    const body = JSON.stringify({
      channelId: message.channelId,
      chatId: message.chatId,
      text: message.text,
      attachments: (message.attachments ?? []).map((a) => ({
        filename: a.filename,
        mimeType: a.mimeType,
        base64Data: a.data.toString('base64'),
      })),
    });
    const sig = createHmac('sha256', this.config.secret).update(body).digest('hex');
    await this.fetchImpl(safeUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-signature': `sha256=${sig}`,
      },
      body,
    });
  }

  public async handleInboundWebhook(params: {
    readonly rawBody: Buffer | string;
    readonly signatureHeader?: string;
    readonly payload: GenericWebhookPayload;
  }): Promise<OutboundMessage | null> {
    if (!this.config?.secret || this.state !== 'connected') {
      throw new Error('Generic webhook channel is not active.');
    }
    if (
      !verifyHmacSha256Signature({
        rawBody: params.rawBody,
        secret: this.config.secret,
        signatureHeader: params.signatureHeader,
      })
    ) {
      throw new Error('Invalid X-Webhook-Signature HMAC digest.');
    }

    const chatId = params.payload.chatId?.trim() || 'default';
    const senderId = params.payload.senderId?.trim() || chatId;
    const text = (params.payload.text ?? '').trim();

    const attachments: InboundAttachment[] = (params.payload.attachments ?? [])
      .filter((a) => a.filename && a.base64Data)
      .map((a) => ({
        filename: a.filename,
        mimeType: a.mimeType || 'application/octet-stream',
        data: Buffer.from(a.base64Data, 'base64'),
      }));

    if (!text && attachments.length === 0) {
      throw new Error('Webhook payload requires "text" or non-empty "attachments".');
    }

    let capturedReply: OutboundMessage | null = null;
    await this.gateway.handleInbound({
      channelId: this.id,
      chatId,
      senderId,
      senderName: params.payload.senderName,
      messageId: params.payload.messageId,
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      reply: async (outbound) => {
        capturedReply = outbound;
        if (this.config?.callbackUrl) {
          await this.send(outbound).catch(() => undefined);
        }
      },
    });

    return capturedReply;
  }

  public getStatus(): ChannelStatusSnapshot {
    return {
      channelId: this.id,
      name: this.name,
      status: this.state,
      detail:
        this.state === 'connected'
          ? 'Receiving signed HMAC-SHA256 webhooks'
          : 'Configure HMAC secret to enable webhook endpoint',
      webhookPath: '/v1/gateway/webhooks/webhook',
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      dmPolicy: this.dmPolicy,
      configured: Boolean(this.config?.secret),
      maskedConfig: this.config
        ? {
            secret: maskSecretToken(this.config.secret),
            ...(this.config.callbackUrl ? { callbackUrl: this.config.callbackUrl } : {}),
          }
        : undefined,
    };
  }
}
