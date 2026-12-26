/**
 * Phase 9B: OpenClaw-Inspired Agent Gateway, Multi-Channel Adapters & Connectors.
 */

export * from './types.js';
export * from './logger.js';
export * from './atomicWrite.js';
export * from './coordinatorPrompts.js';
export * from './lanes.js';
export * from './backgroundTasks.js';
export * from './pairing.js';
export * from './sendFile.js';
export * from './router.js';
export * from './connectors.js';
export * from './channels/chunker.js';
export * from './channels/inboundDebouncer.js';
export * from './channels/whatsapp/loopGuard.js';
export * from './channels/whatsapp/pairingAuth.js';
export * from './channels/whatsapp/history.js';
export * from './channels/whatsapp/tools.js';
export * from './channels/whatsapp/format.js';
export * from './channels/whatsapp/prompts.js';
export * from './channels/whatsapp/polls.js';
export * from './channels/whatsapp/media.js';
export * from './channels/whatsapp/outbound.js';
export * from './channels/whatsapp/thinkingAnimations.js';
export * from './channels/whatsapp/status.js';
export * from './channels/whatsapp/index.js';
export * from './channels/telegram/media.js';
export * from './channels/telegram/index.js';
export * from './channels/discord/media.js';
export * from './channels/discord/index.js';
export * from './channels/webhook/index.js';

import type { AgentEngine } from '../loop/engine.js';
import { ConnectorManager } from './connectors.js';
import { PairingStore } from './pairing.js';
import { AgentGateway } from './router.js';
import { DiscordChannelAdapter } from './channels/discord/index.js';
import { TelegramChannelAdapter } from './channels/telegram/index.js';
import { GenericWebhookChannelAdapter } from './channels/webhook/index.js';
import { WhatsAppChannelAdapter } from './channels/whatsapp/index.js';

import { createCorrelationId, GatewayLogger } from './logger.js';

export interface CreateDefaultGatewayOptions {
  readonly engine: AgentEngine;
  readonly defaultModelTarget?: string;
  readonly coreModelTarget?: string;
  readonly workerModelTarget?: string;
  readonly idleTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
  readonly maxTotalTimeoutMs?: number;
  readonly foregroundPromoteAfterMs?: number;
  readonly maxTurnsPerTurn?: number;
  readonly mediaMaxMb?: number;
  readonly allowPrivateExtensionUrls?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: GatewayLogger;
}

export interface DefaultGatewayBundle {
  readonly gateway: AgentGateway;
  readonly pairing: PairingStore;
  readonly connectors: ConnectorManager;
  readonly logger: GatewayLogger;
  readonly whatsapp: WhatsAppChannelAdapter;
  readonly telegram: TelegramChannelAdapter;
  readonly discord: DiscordChannelAdapter;
  readonly webhook: GenericWebhookChannelAdapter;
  restoreAll(): Promise<void>;
}

export function createDefaultGateway(
  options: CreateDefaultGatewayOptions,
): DefaultGatewayBundle {
  const { engine } = options;
  const logger = options.logger ?? new GatewayLogger();
  const pairing = new PairingStore(engine.stateEnv);
  const connectors = new ConnectorManager({
    toolRegistry: engine.toolRegistry,
    extensions: engine.extensions,
    stateEnv: engine.stateEnv,
    fetchImpl: options.fetchImpl,
    allowPrivateUrls: options.allowPrivateExtensionUrls,
  });

  const gateway = new AgentGateway({
    engine,
    pairing,
    connectors,
    logger,
    defaultModelTarget: options.defaultModelTarget,
    coreModelTarget: options.coreModelTarget,
    workerModelTarget: options.workerModelTarget,
    idleTimeoutMs: options.idleTimeoutMs,
    toolTimeoutMs: options.toolTimeoutMs,
    maxTotalTimeoutMs: options.maxTotalTimeoutMs,
    foregroundPromoteAfterMs: options.foregroundPromoteAfterMs,
    maxTurnsPerTurn: options.maxTurnsPerTurn,
    mediaMaxMb: options.mediaMaxMb,
    onTurnError: (err, envelope) => {
      logger.log('error', {
        corrId: envelope.correlationId ?? createCorrelationId('gw'),
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        senderId: envelope.senderId,
        reason: 'on_turn_error',
        detail: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const whatsapp = new WhatsAppChannelAdapter({
    gateway,
    stateEnv: engine.stateEnv,
    pairing,
    mediaMaxMb: options.mediaMaxMb,
  });
  const telegram = new TelegramChannelAdapter({
    gateway,
    stateEnv: engine.stateEnv,
    pairing,
    fetchImpl: options.fetchImpl,
  });
  const discord = new DiscordChannelAdapter({
    gateway,
    stateEnv: engine.stateEnv,
    pairing,
    fetchImpl: options.fetchImpl,
    allowPrivateUrls: options.allowPrivateExtensionUrls,
  });
  const webhook = new GenericWebhookChannelAdapter({
    gateway,
    stateEnv: engine.stateEnv,
    pairing,
    fetchImpl: options.fetchImpl,
    allowPrivateUrls: options.allowPrivateExtensionUrls,
  });

  gateway
    .registerAdapter(whatsapp)
    .registerAdapter(telegram)
    .registerAdapter(discord)
    .registerAdapter(webhook);

  return {
    gateway,
    pairing,
    connectors,
    logger,
    whatsapp,
    telegram,
    discord,
    webhook,
    async restoreAll() {
      await connectors.restoreFromState();
      await Promise.allSettled([
        gateway.backgroundTasks.restore(),
        whatsapp.restoreIfLinked(),
        telegram.restoreIfConfigured(),
        discord.restoreIfConfigured(),
        webhook.restoreIfConfigured(),
      ]);
    },
  };
}
