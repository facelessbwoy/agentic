import type {
  AppConnectorSummary,
  BackgroundTaskRecord,
  BackgroundTaskStreamEvent,
  ChannelStatusSnapshot,
  Checkpoint,
  ConnectConnectorInput,
  DmPolicy,
  GatewayHealthSnapshot,
  GatewayPairingSnapshot,
  GatewayStatusResponse,
  GroupActivation,
  GroupPolicy,
  Health,
  MarketplaceSkill,
  MarketplaceSourceId,
  Model,
  Plugin,
  Skill,
  UploadedFileRef,
  UserLocationResponse,
  UserLocationUpdateInput,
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

const MAX_PDF_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_JSON_FALLBACK_BYTES = 18 * 1024 * 1024;

function isHtmlLikePayload(contentType: string, text: string): boolean {
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml')) {
    return true;
  }
  const trimmed = text.trimStart().toLowerCase();
  return (
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<!--') ||
    (!lowerCt.includes('json') && trimmed.startsWith('<'))
  );
}

function buildHtmlResponseError(status: number, path: string, bodyText: string, redirected: boolean): ApiError {
  const lower = bodyText.toLowerCase();
  if (
    redirected ||
    /accounts\.google|sign[\s-]*in|authenticate|session expired|oauth/i.test(lower)
  ) {
    return new ApiError(
      status,
      `Session authorization redirected to an HTML page for ${path}. Refresh the page and try again.`,
    );
  }
  return new ApiError(
    status,
    `Received an HTML page instead of JSON from ${path} (HTTP ${status}). The server may have restarted or a proxy intercepted the request — refresh and try again.`,
  );
}

function formatHttpErrorMessage(status: number, serverMessage?: string): string {
  if (serverMessage) return serverMessage;
  if (status === 413) return 'File exceeds the maximum upload size limit (HTTP 413).';
  if (status === 502 || status === 503 || status === 504) {
    return `Server is restarting or temporarily unavailable (HTTP ${status}). Please try again.`;
  }
  return `Request failed (HTTP ${status})`;
}

export async function parseJsonResponse<T>(res: Response, path: string): Promise<T> {
  const contentType = res.headers.get('content-type') ?? '';
  const text = await res.text();
  if (!text.trim()) {
    throw new ApiError(res.status, `Empty response received from ${path} (HTTP ${res.status}).`);
  }
  if (isHtmlLikePayload(contentType, text)) {
    throw buildHtmlResponseError(res.status, path, text, res.redirected);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(res.status, `Invalid JSON response from ${path} (HTTP ${res.status}).`);
  }
}

/** `fetch` with the Bearer key attached and OpenAI error envelopes unwrapped. */
export async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    credentials: init.credentials ?? 'same-origin',
    headers,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let serverMessage: string | undefined;
    if (text.trim() && !isHtmlLikePayload(res.headers.get('content-type') ?? '', text)) {
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
          serverMessage = parsed.error.message;
        }
      } catch {
        // Ignore non-JSON error bodies and fall back to status text.
      }
    }
    throw new ApiError(res.status, formatHttpErrorMessage(res.status, serverMessage));
  }
  return res;
}

const json = async <T>(path: string, init?: RequestInit): Promise<T> =>
  parseJsonResponse<T>(await request(path, init), path);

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

export const getLocation = () => json<UserLocationResponse>('/v1/location');

export const updateLocation = (body: UserLocationUpdateInput) =>
  json<UserLocationResponse>('/v1/location', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

export const clearLocation = () =>
  json<UserLocationResponse>('/v1/location', {
    method: 'DELETE',
  });

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function validateUploadSize(file: File): void {
  const lower = file.name.toLowerCase();
  const limit = lower.endsWith('.zip')
    ? MAX_ZIP_UPLOAD_BYTES
    : file.type.startsWith('image/')
      ? MAX_IMAGE_UPLOAD_BYTES
      : MAX_PDF_UPLOAD_BYTES;
  if (file.size > limit) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(limit / (1024 * 1024));
    throw new ApiError(413, `File is ${mb} MB, which exceeds the ${limitMb} MB upload limit.`);
  }
}

export async function uploadFile(file: File): Promise<UploadedFileRef> {
  validateUploadSize(file);

  const form = new FormData();
  form.append('file', file, file.name);
  try {
    const res = await json<{ file: UploadedFileRef }>('/v1/files', {
      method: 'POST',
      body: form,
    });
    return res.file;
  } catch (err) {
    const isRecoverableProxyOrMultipartError =
      err instanceof ApiError &&
      (err.message.includes('Received an HTML page instead of JSON') ||
        err.message.includes('Invalid JSON response') ||
        err.status === 502 ||
        err.status === 503 ||
        err.status === 504 ||
        (err.status === 415 && err.message.toLowerCase().includes('multipart')));

    if (!isRecoverableProxyOrMultipartError) {
      throw err;
    }

    await new Promise((r) => setTimeout(r, 250));

    if (file.size <= MAX_JSON_FALLBACK_BYTES) {
      const dataBase64 = arrayBufferToBase64(await file.arrayBuffer());
      const res = await json<{ file: UploadedFileRef }>('/v1/files', {
        method: 'POST',
        body: JSON.stringify({
          filename: file.name,
          mimeType: file.type || 'application/octet-stream',
          dataBase64,
        }),
      });
      return res.file;
    }

    const retryForm = new FormData();
    retryForm.append('file', file, file.name);
    const res = await json<{ file: UploadedFileRef }>('/v1/files', {
      method: 'POST',
      body: retryForm,
    });
    return res.file;
  }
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
  modelTarget?: string | null;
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
    | 'group_activation'
    | 'group_allow'
    | 'remove_group_allow'
    | 'allow_group'
    | 'remove_group';
  dmPolicy?: DmPolicy;
  groupPolicy?: GroupPolicy;
  groupActivation?: GroupActivation | 'default';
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

export const getBackgroundTask = (taskId: string) =>
  json<{ object: 'gateway.task'; task: BackgroundTaskRecord }>(`/v1/gateway/tasks/${enc(taskId)}`);

export const sendBackgroundTaskMessage = (taskId: string, message: string) =>
  json<{
    ok: boolean;
    sent: boolean;
    delivered: 'steered' | 'queued_for_resume';
    reason: string;
    task?: BackgroundTaskRecord;
  }>(`/v1/gateway/tasks/${enc(taskId)}/message`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  });

export const continueBackgroundTask = (
  taskId: string,
  options?: { note?: string; extraTurns?: number; extraTimeoutMinutes?: number },
) =>
  json<{
    ok: boolean;
    continued: boolean;
    reason: string;
    task?: BackgroundTaskRecord;
  }>(`/v1/gateway/tasks/${enc(taskId)}/continue`, {
    method: 'POST',
    body: JSON.stringify(options ?? {}),
  });

export interface BackgroundTaskStreamHandlers {
  onSnapshot: (payload: {
    data: BackgroundTaskRecord[];
    activeCount: number;
    health?: GatewayHealthSnapshot;
  }) => void;
  onTaskEvent: (event: BackgroundTaskStreamEvent) => void;
  onConnectionChange?: (connected: boolean) => void;
}

/**
 * Fetch-based SSE subscription that attaches the `Authorization: Bearer` header
 * (native `EventSource` cannot send custom auth headers).
 */
export function subscribeBackgroundTasks(handlers: BackgroundTaskStreamHandlers): () => void {
  const controller = new AbortController();
  let stopped = false;

  const run = async () => {
    try {
      const headers = new Headers({ Accept: 'text/event-stream' });
      if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);

      const res = await fetch('/v1/gateway/tasks/stream', {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        handlers.onConnectionChange?.(false);
        return;
      }

      handlers.onConnectionChange?.(true);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.trimEnd();
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              eventName = line.slice('event:'.length).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice('data:'.length).trim());
            }
          }
          if (dataLines.length === 0) continue;
          const payloadStr = dataLines.join('\n');
          try {
            const parsed = JSON.parse(payloadStr) as Record<string, unknown>;
            if (eventName === 'snapshot' && Array.isArray(parsed.data)) {
              handlers.onSnapshot({
                data: parsed.data as BackgroundTaskRecord[],
                activeCount: typeof parsed.activeCount === 'number' ? parsed.activeCount : 0,
                health: parsed.health as GatewayHealthSnapshot | undefined,
              });
            } else if (eventName === 'task' && typeof parsed.type === 'string') {
              handlers.onTaskEvent(parsed as unknown as BackgroundTaskStreamEvent);
            }
          } catch {
            // Ignore malformed frame chunks and keep stream open.
          }
        }
      }
    } catch {
      // Aborted or disconnected; caller handles polling fallback.
    } finally {
      if (!stopped) {
        handlers.onConnectionChange?.(false);
      }
    }
  };

  void run();

  return () => {
    stopped = true;
    controller.abort();
  };
}


