import type {
  AppConnectorSummary,
  BackgroundTaskRecord,
  ChannelStatusSnapshot,
  Checkpoint,
  ConnectConnectorInput,
  DmPolicy,
  GatewayPairingSnapshot,
  GatewayStatusResponse,
  GroupPolicy,
  Health,
  MarketplaceSkill,
  MarketplaceSourceId,
  Model,
  Plugin,
  Skill,
  UploadedFileRef,
} from './types.ts';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let apiKey = '';
export function setApiKey(key: string): void {
  apiKey = key.trim();
}

/** `fetch` with the Bearer key attached and OpenAI error envelopes unwrapped. */
export async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new ApiError(res.status, body?.error?.message ?? `Request failed (HTTP ${res.status})`);
  }
  return res;
}

const json = async <T>(path: string, init?: RequestInit): Promise<T> =>
  (await request(path, init)).json() as Promise<T>;

const enc = encodeURIComponent;

export const getHealth = () => json<Health>('/health');

export async function listModels(): Promise<Model[]> {
  const { data } = await json<{ data: Record<string, any>[] }>('/v1/models');
  return data.map((m) => ({
    id: m.id,
    name: m.display_name ?? m.id,
    ...(typeof m.description === 'string' ? { description: m.description } : {}),
    provider: m.provider ?? m.owned_by,
    contextWindow: m.context_window,
    maxOutputTokens: m.max_output_tokens,
    reasoning: Boolean(m.capabilities?.reasoning),
    vision: Boolean(m.capabilities?.vision),
    tools: Boolean(m.capabilities?.tools),
  }));
}

export const getCheckpoint = (id: string) => json<Checkpoint>(`/v1/sessions/${enc(id)}`);

export const listSkills = async () =>
  (await json<{ data: Skill[] }>('/v1/extensions/skills')).data;

export const addSkill = (body: {
  name: string;
  description: string;
  promptTemplate: string;
}) => request('/v1/extensions/skills', { method: 'POST', body: JSON.stringify(body) });

export const removeSkill = (id: string) =>
  request(`/v1/extensions/skills/${enc(id)}`, { method: 'DELETE' });

export const searchMarketplace = (query = '', source: 'all' | MarketplaceSourceId = 'all') =>
  json<{
    data: MarketplaceSkill[];
    errors?: { source: string; error: string }[];
  }>(`/v1/extensions/marketplace?q=${enc(query)}&source=${enc(source)}`);

export const installMarketplaceSkill = (skillId: string, source: MarketplaceSourceId) =>
  json<{ installed: boolean; baseDir: string; skill: Skill }>('/v1/extensions/marketplace/install', {
    method: 'POST',
    body: JSON.stringify({ skillId, source }),
  });

export const listPlugins = async () =>
  (await json<{ data: Plugin[] }>('/v1/extensions/plugins')).data;

export const addPlugin = (body: {
  id: string;
  name: string;
  mcpServers: { name: string; transport: 'streamable-http' | 'sse'; url: string }[];
  connectMcp: boolean;
}) => request('/v1/extensions/plugins', { method: 'POST', body: JSON.stringify(body) });

export const removePlugin = (id: string) =>
  request(`/v1/extensions/plugins/${enc(id)}`, { method: 'DELETE' });

export const consolidateMemory = (model: string) =>
  json<{ dream: unknown }>('/v1/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ model, force: true }),
  });

export async function uploadFile(file: File): Promise<UploadedFileRef> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await json<{ file: UploadedFileRef }>('/v1/files', {
    method: 'POST',
    body: form,
  });
  return res.file;
}

export const listFiles = async () =>
  (await json<{ data: UploadedFileRef[] }>('/v1/files')).data;

export const deleteFile = (filename: string) =>
  json<{ deleted: boolean; filename: string }>(`/v1/files/${enc(filename)}`, {
    method: 'DELETE',
  });

export const getGatewayStatus = () =>
  json<GatewayStatusResponse>('/v1/gateway/status');

export const pairWhatsapp = (body: {
  phoneNumber?: string;
  mode?: 'code' | 'qr';
  dmPolicy?: DmPolicy;
  agentName?: string;
}) =>
  json<{
    channelId: string;
    status: ChannelStatusSnapshot;
    pairingCode?: string;
    qrDataUrl?: string;
    phoneNumber?: string;
    connected?: boolean;
  }>('/v1/gateway/whatsapp/pair', {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const connectGatewayChannel = (
  channelId: string,
  body: Record<string, unknown>,
) =>
  json<{ channel: ChannelStatusSnapshot; pairingCode?: string }>(
    `/v1/gateway/channels/${enc(channelId)}/connect`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );

export const disconnectGatewayChannel = (channelId: string, clearCredentials = false) =>
  json<{ channel: ChannelStatusSnapshot }>(
    `/v1/gateway/channels/${enc(channelId)}/disconnect`,
    {
      method: 'POST',
      body: JSON.stringify({ clearCredentials }),
    },
  );

export const listGatewayPairing = () =>
  json<GatewayPairingSnapshot>('/v1/gateway/pairing');

export const updatePairingAction = (body: {
  channelId: string;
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
    | 'allow_group'
    | 'remove_group';
  dmPolicy?: DmPolicy;
  groupPolicy?: GroupPolicy;
}) =>
  json<Record<string, unknown>>('/v1/gateway/pairing/approve', {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const listConnectors = async () =>
  (await json<{ data: AppConnectorSummary[] }>('/v1/gateway/connectors')).data;

export const connectConnector = (body: ConnectConnectorInput) =>
  json<{ connector: AppConnectorSummary }>('/v1/gateway/connectors/connect', {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const removeConnector = (connectorId: string) =>
  json<{ deleted: boolean; id: string }>(`/v1/gateway/connectors/${enc(connectorId)}`, {
    method: 'DELETE',
  });

export const listBackgroundTasks = (status?: string) => {
  const query = status && status !== 'all' ? `?status=${enc(status)}` : '';
  return json<{ data: BackgroundTaskRecord[]; activeCount: number }>(`/v1/gateway/tasks${query}`);
};

export const stopBackgroundTask = (taskId: string) =>
  json<{ ok: boolean; task: BackgroundTaskRecord; reason: string }>(
    `/v1/gateway/tasks/${enc(taskId)}/stop`,
    { method: 'POST' },
  );

export const dismissBackgroundTask = (taskId: string) =>
  json<{ deleted: boolean; taskId: string }>(`/v1/gateway/tasks/${enc(taskId)}`, {
    method: 'DELETE',
  });

