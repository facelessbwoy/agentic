/**
 * Agent Gateway & Apps/Connectors HTTP Routes:
 * - `GET    /v1/gateway/status`
 * - `POST   /v1/gateway/whatsapp/pair`
 * - `POST   /v1/gateway/channels/:channelId/connect`
 * - `POST   /v1/gateway/channels/:channelId/disconnect`
 * - `GET    /v1/gateway/pairing`
 * - `POST   /v1/gateway/pairing/approve`
 * - `GET    /v1/gateway/connectors`
 * - `POST   /v1/gateway/connectors/connect`
 * - `DELETE /v1/gateway/connectors/:connectorId`
 * - `GET    /v1/gateway/tasks`
 * - `GET    /v1/gateway/tasks/stream`
 * - `GET    /v1/gateway/tasks/:taskId`
 * - `POST   /v1/gateway/tasks/:taskId/message`
 * - `POST   /v1/gateway/tasks/:taskId/continue`
 * - `POST   /v1/gateway/tasks/:taskId/stop`
 * - `DELETE /v1/gateway/tasks/:taskId`
 * - `POST   /v1/gateway/webhooks/:channelId`
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TelegramUpdateLike } from '../../../gateway/channels/telegram/index.js';
import type { GenericWebhookPayload } from '../../../gateway/channels/webhook/index.js';
import { createDefaultGateway, type DefaultGatewayBundle } from '../../../gateway/index.js';
import type { BackgroundTaskStatus } from '../../../gateway/backgroundTasks.js';
import type {
  AppConnectorType,
  ConnectConnectorInput,
  DmPolicy,
  GroupActivation,
  GroupPolicy,
  StatusReactionMode,
} from '../../../gateway/types.js';
import {
  ApiHttpError,
  DEFAULT_MAX_BODY_BYTES,
  applyHeaders,
  readJsonBody,
  sendJson,
} from '../middleware.js';
import type { AgentApiServiceContext } from '../types.js';

const VALID_DM_POLICIES: readonly DmPolicy[] = ['pairing', 'allowlist', 'open'];
const VALID_GROUP_POLICIES: readonly GroupPolicy[] = ['allowlist', 'open', 'disabled'];
const VALID_GROUP_ACTIVATIONS: readonly GroupActivation[] = ['mention', 'always'];
const VALID_STATUS_REACTIONS: readonly StatusReactionMode[] = ['off', 'ack', 'status'];
const VALID_CONNECTOR_TYPES: readonly AppConnectorType[] = ['openapi', 'github', 'notion', 'mcp'];

function ensureGateway(ctx: AgentApiServiceContext): DefaultGatewayBundle {
  if (!ctx.gateway) {
    ctx.gateway = createDefaultGateway({
      engine: ctx.engine,
      allowPrivateExtensionUrls: ctx.allowPrivateExtensionUrls,
    });
  }
  return ctx.gateway;
}

function parseDmPolicy(raw: unknown): DmPolicy | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_DM_POLICIES.includes(raw as DmPolicy)) {
    throw new ApiHttpError(
      400,
      `Invalid dmPolicy "${String(raw)}". Expected one of: pairing, allowlist, open.`,
      { param: 'dmPolicy', code: 'invalid_dm_policy' },
    );
  }
  return raw as DmPolicy;
}

function parseGroupPolicy(raw: unknown): GroupPolicy | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_GROUP_POLICIES.includes(raw as GroupPolicy)) {
    throw new ApiHttpError(
      400,
      `Invalid groupPolicy "${String(raw)}". Expected one of: allowlist, open, disabled.`,
      { param: 'groupPolicy', code: 'invalid_group_policy' },
    );
  }
  return raw as GroupPolicy;
}

function parseGroupActivation(raw: unknown): GroupActivation | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_GROUP_ACTIVATIONS.includes(raw as GroupActivation)) {
    throw new ApiHttpError(
      400,
      `Invalid groupActivation "${String(raw)}". Expected one of: mention, always.`,
      { param: 'groupActivation', code: 'invalid_group_activation' },
    );
  }
  return raw as GroupActivation;
}

function parseStatusReactions(raw: unknown): StatusReactionMode | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_STATUS_REACTIONS.includes(raw as StatusReactionMode)) {
    throw new ApiHttpError(
      400,
      `Invalid statusReactions "${String(raw)}". Expected one of: off, ack, status.`,
      { param: 'statusReactions', code: 'invalid_status_reactions' },
    );
  }
  return raw as StatusReactionMode;
}

async function readRawBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        chunks.length = 0;
        req.pause();
        reject(
          new ApiHttpError(413, `Webhook payload exceeded ${maxBytes} bytes.`, {
            code: 'payload_too_large',
          }),
        );
        return;
      }
      chunks.push(buf);
    });
    req.on('error', (err) => {
      reject(new ApiHttpError(400, `Failed reading request stream: ${err.message}`));
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
  });
}

export async function handleGatewayStatusRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const [channels, pending, connectors] = await Promise.all([
    Promise.resolve(gw.gateway.listStatuses()),
    gw.pairing.listPending(),
    gw.connectors.listConnectors(),
  ]);

  await gw.gateway.backgroundTasks.restore();
  sendJson(
    res,
    200,
    {
      object: 'gateway.status',
      channels,
      activeQueues: gw.gateway.getActiveQueueCount(),
      activeBackgroundTasksCount: gw.gateway.getActiveBackgroundTaskCount(),
      pendingPairingCount: pending.length,
      connectedConnectorsCount: connectors.filter((c) => c.connected).length,
      health: gw.gateway.getHealthSnapshot(),
      recentErrors: gw.gateway.getRecentErrors(10),
    },
    corsHeaders,
  );
}

export async function handleWhatsappPairRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const body = await readJsonBody<{
    phoneNumber?: string;
    mode?: 'code' | 'qr';
    dmPolicy?: DmPolicy;
    agentName?: string;
    modelTarget?: string | null;
  }>(req, ctx.maxBodyBytes);
  const mode = body.mode === 'qr' ? 'qr' : 'code';
  const phoneNumber = body.phoneNumber?.trim();
  const policy = parseDmPolicy(body.dmPolicy);
  const agentName = body.agentName?.trim();
  if (Object.prototype.hasOwnProperty.call(body, 'modelTarget')) {
    const rawModel = typeof body.modelTarget === 'string' ? body.modelTarget.trim() : '';
    if (!rawModel) {
      throw new ApiHttpError(
        400,
        'Choose a model for WhatsApp before pairing or enabling communications.',
        { param: 'modelTarget', code: 'missing_model_target' },
      );
    }
    await gw.whatsapp.setModelTarget(rawModel);
  } else if (!gw.whatsapp.getStatus().modelTarget?.trim()) {
    throw new ApiHttpError(
      400,
      'Choose a model for WhatsApp before pairing or enabling communications.',
      { param: 'modelTarget', code: 'missing_model_target' },
    );
  }

  if (mode === 'qr') {
    try {
      const qrResult = await gw.whatsapp.startQrLogin(policy, agentName);
      sendJson(
        res,
        200,
        {
          channelId: 'whatsapp',
          status: gw.whatsapp.getStatus(),
          qrDataUrl: qrResult.qrDataUrl,
          connected: qrResult.connected,
        },
        corsHeaders,
      );
      return;
    } catch (err) {
      throw new ApiHttpError(
        400,
        err instanceof Error ? err.message : String(err),
        { code: 'whatsapp_qr_failed' },
      );
    }
  }

  if (!phoneNumber) {
    throw new ApiHttpError(400, 'WhatsApp pairing requires a "phoneNumber" (or mode: "qr").', {
      param: 'phoneNumber',
      code: 'missing_phone_number',
    });
  }

  try {
    const result = await gw.whatsapp.startPairing(phoneNumber, policy, agentName);
    sendJson(
      res,
      200,
      {
        channelId: 'whatsapp',
        status: gw.whatsapp.getStatus(),
        pairingCode: result.pairingCode,
        qrDataUrl: result.qrDataUrl,
        phoneNumber: result.phoneNumber,
      },
      corsHeaders,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const statusCode = /rate-limited|rate-overlimit|429/i.test(msg) ? 429 : 400;
    throw new ApiHttpError(
      statusCode,
      msg,
      {
        code: statusCode === 429 ? 'whatsapp_rate_limited' : 'whatsapp_pairing_failed',
        param: 'phoneNumber',
      },
    );
  }
}

export async function handleChannelConnectRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  channelId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const body = await readJsonBody<Record<string, unknown>>(req, ctx.maxBodyBytes);
  const policy = parseDmPolicy(body.dmPolicy);

  try {
    if (channelId === 'whatsapp') {
      const phone = typeof body.phoneNumber === 'string' ? body.phoneNumber.trim() : '';
      const agentName = typeof body.agentName === 'string' ? body.agentName.trim() : undefined;
      const statusReactions = parseStatusReactions(body.statusReactions);
      const progressDrafts =
        typeof body.progressDrafts === 'boolean' ? body.progressDrafts : undefined;
      const hasModelTarget =
        Object.prototype.hasOwnProperty.call(body, 'modelTarget') &&
        (typeof body.modelTarget === 'string' || body.modelTarget === null);
      const rawModelTarget =
        hasModelTarget && typeof body.modelTarget === 'string' ? body.modelTarget.trim() : undefined;
      if (hasModelTarget && !rawModelTarget) {
        throw new ApiHttpError(
          400,
          'A model must be selected to enable WhatsApp communications.',
          { param: 'modelTarget', code: 'missing_model_target' },
        );
      }
      const effectiveModelTarget =
        rawModelTarget || gw.whatsapp.getStatus().modelTarget?.trim() || undefined;
      if (!effectiveModelTarget) {
        throw new ApiHttpError(
          400,
          'Choose a model for WhatsApp before pairing or enabling communications.',
          { param: 'modelTarget', code: 'missing_model_target' },
        );
      }
      const modelTarget = rawModelTarget;
      if (phone) {
        if (statusReactions !== undefined || progressDrafts !== undefined || hasModelTarget) {
          await gw.whatsapp.setStatusSettings({ statusReactions, progressDrafts, modelTarget });
        }
        const resPair = await gw.whatsapp.startPairing(phone, policy, agentName);
        sendJson(
          res,
          200,
          { channel: gw.whatsapp.getStatus(), pairingCode: resPair.pairingCode },
          corsHeaders,
        );
        return;
      }
      if (agentName !== undefined) {
        await gw.whatsapp.setAgentName(agentName);
      }
      if (statusReactions !== undefined || progressDrafts !== undefined || hasModelTarget) {
        await gw.whatsapp.setStatusSettings({ statusReactions, progressDrafts, modelTarget });
      }
      if (policy) {
        await gw.pairing.setDmPolicy('whatsapp', policy);
      }
      const hasMetaOnlyUpdate =
        (agentName !== undefined ||
          statusReactions !== undefined ||
          progressDrafts !== undefined ||
          hasModelTarget) &&
        !policy;
      const curStatus = gw.whatsapp.getStatus().status;
      if (hasMetaOnlyUpdate && (curStatus === 'connected' || curStatus === 'connecting')) {
        sendJson(res, 200, { channel: gw.whatsapp.getStatus() }, corsHeaders);
        return;
      }
      await gw.whatsapp.start();
      sendJson(res, 200, { channel: gw.whatsapp.getStatus() }, corsHeaders);
      return;
    }

    if (channelId === 'telegram') {
      const botToken = typeof body.botToken === 'string' ? body.botToken : '';
      const mode = body.mode === 'webhook' ? 'webhook' : 'polling';
      const webhookSecret =
        typeof body.webhookSecret === 'string' ? body.webhookSecret : undefined;
      const status = await gw.telegram.configureAndStart({
        botToken,
        mode,
        webhookSecret,
        dmPolicy: policy,
      });
      sendJson(res, 200, { channel: status }, corsHeaders);
      return;
    }

    if (channelId === 'discord') {
      const botToken = typeof body.botToken === 'string' ? body.botToken : '';
      const status = await gw.discord.configureAndStart({
        botToken,
        dmPolicy: policy,
      });
      sendJson(res, 200, { channel: status }, corsHeaders);
      return;
    }

    if (channelId === 'webhook') {
      const secret = typeof body.secret === 'string' ? body.secret : '';
      const callbackUrl =
        typeof body.callbackUrl === 'string' ? body.callbackUrl : undefined;
      const status = await gw.webhook.configureAndStart({
        secret,
        callbackUrl,
        dmPolicy: policy,
        allowPrivateUrls: ctx.allowPrivateExtensionUrls,
      });
      sendJson(res, 200, { channel: status }, corsHeaders);
      return;
    }

    throw new ApiHttpError(404, `Unknown channel "${channelId}".`, {
      param: 'channelId',
      code: 'channel_not_found',
    });
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    throw new ApiHttpError(
      400,
      err instanceof Error ? err.message : String(err),
      { code: 'channel_connect_failed' },
    );
  }
}

export async function handleChannelDisconnectRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  channelId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const body = await readJsonBody<{ clearCredentials?: boolean }>(req, ctx.maxBodyBytes).catch(
    () => ({ clearCredentials: false }),
  );
  const clear = Boolean(body.clearCredentials);

  if (channelId === 'whatsapp') {
    if (clear) await gw.whatsapp.clearConfigAndStop();
    else await gw.whatsapp.stop();
    sendJson(res, 200, { channel: gw.whatsapp.getStatus() }, corsHeaders);
    return;
  }
  if (channelId === 'telegram') {
    if (clear) await gw.telegram.clearConfigAndStop();
    else await gw.telegram.stop();
    sendJson(res, 200, { channel: gw.telegram.getStatus() }, corsHeaders);
    return;
  }
  if (channelId === 'discord') {
    if (clear) await gw.discord.clearConfigAndStop();
    else await gw.discord.stop();
    sendJson(res, 200, { channel: gw.discord.getStatus() }, corsHeaders);
    return;
  }
  if (channelId === 'webhook') {
    if (clear) await gw.webhook.clearConfigAndStop();
    else await gw.webhook.stop();
    sendJson(res, 200, { channel: gw.webhook.getStatus() }, corsHeaders);
    return;
  }

  throw new ApiHttpError(404, `Unknown channel "${channelId}".`, {
    param: 'channelId',
    code: 'channel_not_found',
  });
}

export async function handleGatewayPairingListRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const channelIds = gw.gateway.listAdapters().map((a) => a.id);
  const [policies, pending] = await Promise.all([
    gw.pairing.getSummary(channelIds),
    gw.pairing.listPending(),
  ]);

  sendJson(
    res,
    200,
    {
      object: 'gateway.pairing',
      policies,
      pending,
    },
    corsHeaders,
  );
}

export async function handleGatewayPairingApproveRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const body = await readJsonBody<{
    channelId?: string;
    code?: string;
    senderId?: string;
    chatId?: string;
    groupName?: string;
    action?:
      | 'approve'
      | 'reject'
      | 'policy'
      | 'allow'
      | 'remove_allow'
      | 'group_policy'
      | 'group_activation'
      | 'group_allow'
      | 'remove_group_allow'
      | 'allow_group'
      | 'remove_group';
    dmPolicy?: DmPolicy;
    groupPolicy?: GroupPolicy;
    groupActivation?: GroupActivation | 'default';
  }>(req, ctx.maxBodyBytes);

  const channelId = body.channelId?.trim();
  if (!channelId) {
    throw new ApiHttpError(400, 'Pairing action requires "channelId".', {
      param: 'channelId',
    });
  }

  const action = body.action ?? 'approve';

  if (action === 'policy') {
    const policy = parseDmPolicy(body.dmPolicy);
    if (!policy) {
      throw new ApiHttpError(400, 'Policy update requires "dmPolicy".', { param: 'dmPolicy' });
    }
    await gw.pairing.setDmPolicy(channelId, policy);
    sendJson(res, 200, { updated: true, channelId, dmPolicy: policy }, corsHeaders);
    return;
  }

  if (action === 'group_policy') {
    const groupPolicy = parseGroupPolicy(body.groupPolicy);
    if (!groupPolicy) {
      throw new ApiHttpError(400, 'Group policy update requires "groupPolicy".', {
        param: 'groupPolicy',
      });
    }
    await gw.pairing.setGroupPolicy(channelId, groupPolicy);
    sendJson(res, 200, { updated: true, channelId, groupPolicy }, corsHeaders);
    return;
  }

  if (action === 'group_activation') {
    const chatId = body.chatId?.trim() || undefined;
    if (body.groupActivation === 'default' && chatId) {
      await gw.pairing.setGroupActivation(channelId, null, chatId);
      sendJson(res, 200, { updated: true, channelId, chatId, groupActivation: 'default' }, corsHeaders);
      return;
    }
    const groupActivation = parseGroupActivation(body.groupActivation);
    if (!groupActivation) {
      throw new ApiHttpError(400, 'Group activation update requires "groupActivation".', {
        param: 'groupActivation',
      });
    }
    await gw.pairing.setGroupActivation(channelId, groupActivation, chatId);
    sendJson(
      res,
      200,
      { updated: true, channelId, ...(chatId ? { chatId } : {}), groupActivation },
      corsHeaders,
    );
    return;
  }

  if (action === 'group_allow') {
    const senderId = body.senderId?.trim();
    if (!senderId) {
      throw new ApiHttpError(400, 'Group allowlist add requires "senderId".', {
        param: 'senderId',
      });
    }
    const added = await gw.pairing.addToGroupAllowlist(channelId, senderId);
    sendJson(res, 200, { added, channelId, senderId }, corsHeaders);
    return;
  }

  if (action === 'remove_group_allow') {
    const senderId = body.senderId?.trim();
    if (!senderId) {
      throw new ApiHttpError(400, 'Group allowlist remove requires "senderId".', {
        param: 'senderId',
      });
    }
    const removed = await gw.pairing.removeFromGroupAllowlist(channelId, senderId);
    sendJson(res, 200, { removed, channelId, senderId }, corsHeaders);
    return;
  }

  if (action === 'allow_group') {
    const chatId = body.chatId?.trim();
    if (!chatId) {
      throw new ApiHttpError(400, 'Group allowlist add requires "chatId".', { param: 'chatId' });
    }
    const added = await gw.pairing.allowGroup(channelId, chatId, body.groupName);
    sendJson(res, 200, { added, channelId, chatId }, corsHeaders);
    return;
  }

  if (action === 'remove_group') {
    const chatId = body.chatId?.trim();
    if (!chatId) {
      throw new ApiHttpError(400, 'Group allowlist remove requires "chatId".', { param: 'chatId' });
    }
    const removed = await gw.pairing.removeAllowedGroup(channelId, chatId);
    sendJson(res, 200, { removed, channelId, chatId }, corsHeaders);
    return;
  }

  if (action === 'allow') {
    const senderId = body.senderId?.trim();
    if (!senderId) {
      throw new ApiHttpError(400, 'Allowlist add requires "senderId".', { param: 'senderId' });
    }
    const added = await gw.pairing.addToAllowlist(channelId, senderId);
    sendJson(res, 200, { added, channelId, senderId }, corsHeaders);
    return;
  }

  if (action === 'remove_allow') {
    const senderId = body.senderId?.trim();
    if (!senderId) {
      throw new ApiHttpError(400, 'Allowlist remove requires "senderId".', { param: 'senderId' });
    }
    const removed = await gw.pairing.removeFromAllowlist(channelId, senderId);
    sendJson(res, 200, { removed, channelId, senderId }, corsHeaders);
    return;
  }

  const codeOrSender = body.code?.trim() || body.senderId?.trim();
  if (!codeOrSender) {
    throw new ApiHttpError(400, 'Pairing request action requires "code" or "senderId".', {
      param: 'code',
    });
  }

  if (action === 'reject') {
    const rejected = await gw.pairing.rejectPairing(channelId, codeOrSender);
    if (!rejected) {
      throw new ApiHttpError(404, `No pending pairing request matching "${codeOrSender}".`, {
        code: 'pairing_request_not_found',
      });
    }
    sendJson(res, 200, { rejected: true, channelId, code: codeOrSender }, corsHeaders);
    return;
  }

  const result = await gw.pairing.approvePairing(channelId, codeOrSender);
  if (!result.approved) {
    throw new ApiHttpError(404, `No pending pairing request matching "${codeOrSender}".`, {
      code: 'pairing_request_not_found',
    });
  }

  sendJson(
    res,
    200,
    {
      approved: true,
      channelId,
      request: result.request,
    },
    corsHeaders,
  );
}

export async function handleListConnectorsRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const connectors = await gw.connectors.listConnectors();
  sendJson(res, 200, { object: 'list', data: connectors }, corsHeaders);
}

export async function handleConnectConnectorRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const body = await readJsonBody<ConnectConnectorInput>(req, ctx.maxBodyBytes);
  if (!body.type || !VALID_CONNECTOR_TYPES.includes(body.type)) {
    throw new ApiHttpError(
      400,
      `Invalid connector type "${String(body.type ?? '')}". Expected openapi, github, notion, or mcp.`,
      { param: 'type', code: 'invalid_connector_type' },
    );
  }

  try {
    const connector = await gw.connectors.connect({
      ...body,
      allowPrivateUrls: body.allowPrivateUrls ?? ctx.allowPrivateExtensionUrls,
    });
    sendJson(res, 201, { connector }, corsHeaders);
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    throw new ApiHttpError(
      400,
      err instanceof Error ? err.message : String(err),
      { code: 'connector_connect_failed' },
    );
  }
}

export async function handleDeleteConnectorRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  connectorId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const deleted = await gw.connectors.disconnect(connectorId);
  if (!deleted) {
    throw new ApiHttpError(404, `Connector "${connectorId}" not found.`, {
      param: 'connectorId',
      code: 'connector_not_found',
    });
  }
  sendJson(res, 200, { deleted: true, id: connectorId }, corsHeaders);
}

export async function handleGatewayWebhookRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  channelId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const rawBuf = await readRawBody(req, ctx.maxBodyBytes);

  let parsed: unknown;
  try {
    parsed = rawBuf.byteLength > 0 ? JSON.parse(rawBuf.toString('utf8')) : {};
  } catch {
    throw new ApiHttpError(400, 'Malformed JSON webhook payload.', { code: 'invalid_json' });
  }

  if (channelId === 'telegram') {
    const secretHeader =
      typeof req.headers['x-telegram-bot-api-secret-token'] === 'string'
        ? req.headers['x-telegram-bot-api-secret-token']
        : undefined;
    try {
      await gw.telegram.handleWebhookUpdate(parsed as TelegramUpdateLike, secretHeader);
      sendJson(res, 200, { ok: true }, corsHeaders);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /secret/i.test(msg) ? 401 : 400;
      throw new ApiHttpError(status, msg, { code: 'webhook_rejected' });
    }
    return;
  }

  if (channelId === 'webhook') {
    const sigHeader =
      typeof req.headers['x-webhook-signature'] === 'string'
        ? req.headers['x-webhook-signature']
        : undefined;
    try {
      const reply = await gw.webhook.handleInboundWebhook({
        rawBody: rawBuf,
        signatureHeader: sigHeader,
        payload: parsed as GenericWebhookPayload,
      });
      sendJson(
        res,
        200,
        {
          ok: true,
          reply: reply
            ? {
                chatId: reply.chatId,
                text: reply.text,
                attachmentsCount: reply.attachments?.length ?? 0,
              }
            : null,
        },
        corsHeaders,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /signature/i.test(msg) ? 401 : 400;
      throw new ApiHttpError(status, msg, { code: 'webhook_rejected' });
    }
    return;
  }

  throw new ApiHttpError(404, `Webhook receiver is not supported for channel "${channelId}".`, {
    param: 'channelId',
    code: 'webhook_not_supported',
  });
}

const VALID_TASK_STATUSES: readonly BackgroundTaskStatus[] = [
  'queued',
  'running',
  'paused_limit',
  'completed',
  'failed',
  'timed_out',
  'canceled',
  'interrupted',
];

export async function handleListBackgroundTasksRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  await gw.gateway.backgroundTasks.restore();
  const url = new URL(req.url ?? '/v1/gateway/tasks', 'http://localhost');
  const rawStatus = url.searchParams.get('status')?.trim();
  const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
  let statusFilter: BackgroundTaskStatus | undefined;
  if (rawStatus && rawStatus !== 'all') {
    if (!VALID_TASK_STATUSES.includes(rawStatus as BackgroundTaskStatus)) {
      throw new ApiHttpError(
        400,
        `Invalid task status "${rawStatus}".`,
        { param: 'status', code: 'invalid_task_status' },
      );
    }
    statusFilter = rawStatus as BackgroundTaskStatus;
  }

  const tasks = gw.gateway.backgroundTasks.listTasks({ status: statusFilter, sessionId });
  sendJson(
    res,
    200,
    {
      object: 'list',
      data: tasks,
      activeCount: gw.gateway.backgroundTasks.getActiveCount(),
    },
    corsHeaders,
  );
}

export async function handleStopBackgroundTaskRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  taskId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const result = await gw.gateway.backgroundTasks.stopTask(taskId);
  if (!result.task) {
    throw new ApiHttpError(404, result.reason, { param: 'taskId', code: 'task_not_found' });
  }
  sendJson(res, 200, { ok: result.stopped, task: result.task, reason: result.reason }, corsHeaders);
}

export async function handleDismissBackgroundTaskRoute(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  taskId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const result = await gw.gateway.backgroundTasks.dismissTask(taskId);
  if (!result.dismissed) {
    const status = /not found/i.test(result.reason) ? 404 : 409;
    throw new ApiHttpError(status, result.reason, { param: 'taskId', code: 'task_dismiss_rejected' });
  }
  sendJson(res, 200, { deleted: true, taskId }, corsHeaders);
}

export async function handleGetBackgroundTaskRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  taskId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  await gw.gateway.backgroundTasks.restore();
  const url = new URL(req.url ?? `/v1/gateway/tasks/${encodeURIComponent(taskId)}`, 'http://localhost');
  const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
  const task = gw.gateway.backgroundTasks.getTask(taskId, sessionId ? { sessionId } : undefined);
  if (!task) {
    throw new ApiHttpError(404, `No background task found with ID "${taskId}".`, {
      param: 'taskId',
      code: 'task_not_found',
    });
  }
  sendJson(res, 200, { object: 'gateway.task', task }, corsHeaders);
}

export async function handleSendBackgroundTaskMessageRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  taskId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const body = await readJsonBody<{ message?: string; sessionId?: string }>(req, ctx.maxBodyBytes);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    throw new ApiHttpError(400, 'Message cannot be empty.', {
      param: 'message',
      code: 'missing_message',
    });
  }
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
  const result = await gw.gateway.backgroundTasks.sendToTask(taskId, message, { sessionId });
  if (!result.sent) {
    const status = /not found|does not belong/i.test(result.reason) ? 404 : 400;
    throw new ApiHttpError(status, result.reason, { param: 'taskId', code: 'task_message_rejected' });
  }
  const task = gw.gateway.backgroundTasks.getTask(taskId, sessionId ? { sessionId } : undefined);
  sendJson(
    res,
    200,
    { ok: true, sent: result.sent, delivered: result.delivered, reason: result.reason, task },
    corsHeaders,
  );
}

export async function handleContinueBackgroundTaskRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  taskId: string,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  const body = await readJsonBody<{
    note?: string;
    sessionId?: string;
    extraTurns?: number;
    extraTimeoutMinutes?: number;
  }>(req, ctx.maxBodyBytes).catch(() => ({} as {
    note?: string;
    sessionId?: string;
    extraTurns?: number;
    extraTimeoutMinutes?: number;
  }));

  const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
  const extraTurns =
    typeof body.extraTurns === 'number' && Number.isFinite(body.extraTurns)
      ? Math.max(5, Math.min(200, Math.round(body.extraTurns)))
      : undefined;
  const extraTimeoutMs =
    typeof body.extraTimeoutMinutes === 'number' && Number.isFinite(body.extraTimeoutMinutes)
      ? Math.max(1, Math.min(240, body.extraTimeoutMinutes)) * 60_000
      : undefined;

  const result = await gw.gateway.backgroundTasks.continueTask(taskId, body.note, {
    sessionId,
    extraTurns,
    extraTimeoutMs,
  });
  if (!result.continued) {
    const status = /not found|does not belong/i.test(result.reason) ? 404 : 409;
    throw new ApiHttpError(status, result.reason, { param: 'taskId', code: 'task_continue_rejected' });
  }
  sendJson(
    res,
    200,
    { ok: true, continued: result.continued, reason: result.reason, task: result.task },
    corsHeaders,
  );
}

export async function handleStreamBackgroundTasksRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const gw = ensureGateway(ctx);
  await gw.gateway.backgroundTasks.restore();
  const url = new URL(req.url ?? '/v1/gateway/tasks/stream', 'http://localhost');
  const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;

  applyHeaders(res, {
    ...corsHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.statusCode = 200;
  res.flushHeaders?.();

  const writeEvent = (event: string, data: unknown): void => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const initialTasks = gw.gateway.backgroundTasks.listTasks(sessionId ? { sessionId } : {});
  writeEvent('snapshot', {
    data: initialTasks,
    activeCount: gw.gateway.backgroundTasks.getActiveCount(sessionId),
    health: gw.gateway.getHealthSnapshot(),
    ts: Date.now(),
  });

  const unsubscribe = gw.gateway.backgroundTasks.subscribe((ev) => {
    if (sessionId && ev.task && ev.task.origin.sessionId !== sessionId) {
      return;
    }
    writeEvent('task', ev);
  });

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref?.();

  const cleanup = (): void => {
    clearInterval(heartbeat);
    unsubscribe();
  };

  req.once('close', cleanup);
  res.once('close', cleanup);
}

