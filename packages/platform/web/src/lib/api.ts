import type { Checkpoint, Health, Model, Plugin, Skill } from './types.ts';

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
  if (init.body) headers.set('Content-Type', 'application/json');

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
    provider: m.provider ?? m.owned_by,
    contextWindow: m.context_window,
    reasoning: Boolean(m.capabilities?.reasoning),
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
