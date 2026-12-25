/**
 * Phase 9B: OpenClaw-Inspired Agent Gateway, Multi-Channel Adapters & Connectors.
 */

export * from './types.js';
export * from './lanes.js';
export * from './backgroundTasks.js';
export * from './pairing.js';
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

export interface CreateDefaultGatewayOptions {
  readonly engine: AgentEngine;
  readonly defaultModelTarget?: string;
  readonly allowPrivateExtensionUrls?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface DefaultGatewayBundle {
  readonly gateway: AgentGateway;
  readonly pairing: PairingStore;
  readonly connectors: ConnectorManager;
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
    defaultModelTarget: options.defaultModelTarget,
  });

  const whatsapp = new WhatsAppChannelAdapter({
    gateway,
    stateEnv: engine.stateEnv,
    pairing,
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
    whatsapp,
    telegram,
    discord,
    webhook,
    async restoreAll() {
      await connectors.restoreFromState();
      await Promise.allSettled([
        whatsapp.restoreIfLinked(),
        telegram.restoreIfConfigured(),
        discord.restoreIfConfigured(),
        webhook.restoreIfConfigured(),
      ]);
    },
  };
}
