/**
 * OpenClaw-inspired `AgentGateway`:
 * - Maps `(channelId, chatId)` -> canonical session `gw:<channelId>:<chatId>`
 * - Serializes concurrent inbound turns per `sessionId` via FIFO execution queues
 * - Enforces `PairingStore` (`pairing` | `allowlist` | `open`) before touching AgentEngine
 * - Stages inbound media/files via Phase 9A `processAndStageUpload` + `buildAttachmentContext`
 * - Runs `AgentEngine.run()` / `resume()` and returns chunked replies + newly created workspace files
 */

import * as path from 'node:path';
import {
  buildAttachmentContext,
  getExtension,
  processAndStageUpload,
} from '../api/service/files.js';
import type { UploadedFileRef } from '../api/service/types.js';
import type { AgentEngine } from '../loop/engine.js';
import type { ContentBlock } from '../types/messages.js';
import type { ExecutionEnvironment } from '../types/tools.js';
import type { ConnectorManager } from './connectors.js';
import {
  formatPairingChallengeReply,
  PairingStore,
} from './pairing.js';
import type {
  ChannelAdapter,
  ChannelId,
  ChannelStatusSnapshot,
  GatewayInboundSink,
  InboundEnvelope,
  OutboundAttachment,
  OutboundMessage,
} from './types.js';

const MAX_OUTBOUND_FILES_PER_TURN = 5;
const MAX_OUTBOUND_FILE_BYTES = 15 * 1024 * 1024;
const SKIP_DIR_PREFIXES = ['.git/', 'node_modules/', '.agent/', 'uploads/'];

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.zip': 'application/zip',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

async function snapshotWorkspaceFiles(
  env: ExecutionEnvironment,
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const entries = await env.listFiles('.', true);
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      if (SKIP_DIR_PREFIXES.some((prefix) => entry.path.startsWith(prefix))) {
        continue;
      }
      let mtime = entry.sizeBytes ?? 0;
      if (typeof env.statFile === 'function') {
        const stat = await env.statFile(entry.path).catch(() => undefined);
        if (stat?.exists) {
          mtime = stat.mtimeMs || stat.size;
        }
      }
      result.set(entry.path, mtime);
    }
  } catch {
    // Workspace might not support listing in minimal mocks.
  }
  return result;
}

export interface AgentGatewayOptions {
  readonly engine: AgentEngine;
  readonly pairing?: PairingStore;
  readonly connectors?: ConnectorManager;
  readonly defaultModelTarget?: string;
  readonly onTurnError?: (err: unknown, envelope: InboundEnvelope) => void;
}

export class AgentGateway implements GatewayInboundSink {
  public readonly engine: AgentEngine;
  public readonly pairing: PairingStore;
  public readonly connectors?: ConnectorManager;
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  private readonly sessionQueues = new Map<string, Promise<void>>();
  private defaultModelTarget?: string;
  private readonly onTurnError?: (err: unknown, envelope: InboundEnvelope) => void;

  public constructor(options: AgentGatewayOptions) {
    this.engine = options.engine;
    this.pairing = options.pairing ?? new PairingStore(options.engine.stateEnv);
    this.connectors = options.connectors;
    this.defaultModelTarget = options.defaultModelTarget;
    this.onTurnError = options.onTurnError;
  }

  public setDefaultModelTarget(modelTarget: string): void {
    this.defaultModelTarget = modelTarget;
  }

  public registerAdapter(adapter: ChannelAdapter): this {
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  public getAdapter<T extends ChannelAdapter = ChannelAdapter>(channelId: ChannelId): T | undefined {
    return this.adapters.get(channelId) as T | undefined;
  }

  public listAdapters(): ChannelAdapter[] {
    return Array.from(this.adapters.values());
  }

  public listStatuses(): ChannelStatusSnapshot[] {
    return Array.from(this.adapters.values()).map((adapter) => adapter.getStatus());
  }

  public getActiveQueueCount(): number {
    return this.sessionQueues.size;
  }

  public resolveSessionId(channelId: ChannelId, chatId: string): string {
    return `gw:${channelId}:${chatId}`;
  }

  public async stopAll(): Promise<void> {
    await Promise.allSettled(
      Array.from(this.adapters.values()).map((adapter) => adapter.stop()),
    );
    await Promise.allSettled(Array.from(this.sessionQueues.values()));
  }

  private async resolveModelTarget(): Promise<string> {
    if (this.defaultModelTarget) return this.defaultModelTarget;
    const models = await this.engine.catalog.listAllModels().catch(() => []);
    if (models.length > 0) {
      const preferred =
        models.find((m) =>
          /gemini-2\.5-flash$|gemini-flash-latest$|nemotron|gpt-4o|claude/i.test(m.id),
        ) ?? models[0]!;
      return `${preferred.provider}/${preferred.id}`;
    }
    throw new Error('No configured LLM provider/model is available for gateway turns.');
  }

  private enqueueSession(sessionId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(work)
      .finally(() => {
        if (this.sessionQueues.get(sessionId) === next) {
          this.sessionQueues.delete(sessionId);
        }
      });
    this.sessionQueues.set(sessionId, next);
    return next;
  }

  private async deliverMessage(envelope: InboundEnvelope, msg: OutboundMessage): Promise<void> {
    if (envelope.reply) {
      await envelope.reply(msg);
      return;
    }
    const adapter = this.adapters.get(envelope.channelId);
    if (!adapter) {
      throw new Error(`No registered channel adapter for "${envelope.channelId}".`);
    }
    await adapter.send(msg);
  }

  public async handleInbound(envelope: InboundEnvelope): Promise<void> {
    const access = await this.pairing.checkAccess({
      channelId: envelope.channelId,
      senderId: envelope.senderId,
      isSelfChat: envelope.isSelfChat,
    });

    if (!access.allowed) {
      if (access.reason === 'pairing_required') {
        const upsert = await this.pairing.upsertPairingRequest({
          channelId: envelope.channelId,
          senderId: envelope.senderId,
          chatId: envelope.chatId,
          senderName: envelope.senderName,
        });
        if (upsert.created && upsert.request) {
          await this.deliverMessage(envelope, {
            channelId: envelope.channelId,
            chatId: envelope.chatId,
            replyToMessageId: envelope.messageId,
            text: formatPairingChallengeReply({
              channelId: envelope.channelId,
              senderId: envelope.senderId,
              code: upsert.request.code,
            }),
          }).catch(() => undefined);
        }
      }
      return;
    }

    const sessionId = this.resolveSessionId(envelope.channelId, envelope.chatId);
    await this.enqueueSession(sessionId, async () => {
      await this.processAuthorizedTurn(sessionId, envelope);
    });
  }

  private async processAuthorizedTurn(
    sessionId: string,
    envelope: InboundEnvelope,
  ): Promise<void> {
    try {
      const modelTarget = await this.resolveModelTarget();
      const stagedRefs: UploadedFileRef[] = [];
      const attachmentErrors: string[] = [];

      for (const att of envelope.attachments ?? []) {
        try {
          const ref = await processAndStageUpload({
            filename: att.filename,
            mimeType: att.mimeType,
            data: att.data,
            env: this.engine.env,
            stateEnv: this.engine.stateEnv,
          });
          stagedRefs.push(ref);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          attachmentErrors.push(`Attachment "${att.filename}" could not be processed: ${msg}`);
        }
      }

      const contentBlocks: ContentBlock[] = [];
      if (envelope.text.trim().length > 0) {
        contentBlocks.push({ type: 'text', text: envelope.text });
      }
      if (stagedRefs.length > 0) {
        const attachmentBlocks = await buildAttachmentContext({
          attachments: stagedRefs,
          env: this.engine.env,
          stateEnv: this.engine.stateEnv,
          activeModelTarget: modelTarget,
        });
        contentBlocks.push(...attachmentBlocks);
      }
      if (attachmentErrors.length > 0) {
        contentBlocks.push({
          type: 'text',
          text: `[System notice regarding inbound attachment]\n${attachmentErrors.join('\n')}`,
        });
      }
      if (contentBlocks.length === 0) {
        contentBlocks.push({ type: 'text', text: '(Empty message received)' });
      }

      const beforeFiles = await snapshotWorkspaceFiles(this.engine.env);
      const savedCheckpoint = await this.engine.checkpointStore.load(sessionId);

      const channelContextPrompt = [
        `Active messaging channel: ${envelope.channelId}`,
        `Chat ID: ${envelope.chatId}`,
        `Sender: ${envelope.senderName ? `${envelope.senderName} (${envelope.senderId})` : envelope.senderId}`,
        `Files created or updated in the workspace during this turn will automatically be sent back to the user on ${envelope.channelId}.`,
      ].join('\n');

      const generator = savedCheckpoint
        ? this.engine.resume(sessionId, envelope.text || undefined, {
            overrideContent: contentBlocks,
            model: modelTarget,
            additionalSystemPrompt: channelContextPrompt,
          })
        : this.engine.run({
            sessionId,
            input: envelope.text,
            model: modelTarget,
            additionalSystemPrompt: channelContextPrompt,
            initialMessages: [
              {
                role: 'user',
                content: contentBlocks,
                timestamp: envelope.timestamp ?? Date.now(),
              },
            ],
            metadata: {
              gateway: true,
              channelId: envelope.channelId,
              chatId: envelope.chatId,
              senderId: envelope.senderId,
            },
          });

      let terminalFinalText = '';
      while (true) {
        const next = await generator.next();
        if (next.done) {
          terminalFinalText = next.value.finalText;
          break;
        }
      }

      const afterFiles = await snapshotWorkspaceFiles(this.engine.env);
      const outboundAttachments = await this.collectCreatedWorkspaceFiles(beforeFiles, afterFiles);

      const replyText =
        terminalFinalText.trim() ||
        (outboundAttachments.length > 0
          ? `Attached ${outboundAttachments.length} workspace file(s).`
          : '(Completed with no text output)');

      await this.deliverMessage(envelope, {
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        text: replyText,
        attachments: outboundAttachments.length > 0 ? outboundAttachments : undefined,
      });
    } catch (err) {
      this.onTurnError?.(err, envelope);
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.deliverMessage(envelope, {
        channelId: envelope.channelId,
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        text: `Agent error while processing your request: ${errMsg}`,
      }).catch(() => undefined);
    }
  }

  private async collectCreatedWorkspaceFiles(
    before: ReadonlyMap<string, number>,
    after: ReadonlyMap<string, number>,
  ): Promise<OutboundAttachment[]> {
    const attachments: OutboundAttachment[] = [];
    for (const [relPath, mtimeAfter] of after.entries()) {
      if (attachments.length >= MAX_OUTBOUND_FILES_PER_TURN) break;
      const prev = before.get(relPath);
      if (prev !== undefined && prev === mtimeAfter) {
        continue;
      }
      try {
        const b64 = await this.engine.env.readFile(relPath, 'base64');
        const data = Buffer.from(b64, 'base64');
        if (data.byteLength === 0 || data.byteLength > MAX_OUTBOUND_FILE_BYTES) {
          continue;
        }
        const ext = getExtension(relPath);
        const filename = path.posix.basename(relPath);
        attachments.push({
          filename,
          path: relPath,
          mimeType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
          data,
          isImage: IMAGE_EXTS.has(ext),
        });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
    return attachments;
  }
}
