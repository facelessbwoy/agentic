import type { ModelItem, PluginItem, SkillItem } from '../types/agent.ts';

export async function fetchModels(signal?: AbortSignal): Promise<ModelItem[]> {
  try {
    const res = await fetch('/v1/models', { signal });
    if (!res.ok) return [];
    const data = await res.json();
    if (!data || !Array.isArray(data.data)) return [];

    return data.data.map((m: Record<string, unknown>) => ({
      id: String(m.id ?? ''),
      displayName: String(m.display_name ?? m.id ?? ''),
      provider: String(m.provider ?? m.owned_by ?? ''),
      contextWindow: typeof m.context_window === 'number' ? m.context_window : undefined,
      maxOutputTokens: typeof m.max_output_tokens === 'number' ? m.max_output_tokens : undefined,
      capabilities: {
        streaming: Boolean((m.capabilities as Record<string, unknown>)?.streaming ?? true),
        tools: Boolean((m.capabilities as Record<string, unknown>)?.tools ?? true),
        vision: Boolean((m.capabilities as Record<string, unknown>)?.vision ?? false),
        reasoning: Boolean((m.capabilities as Record<string, unknown>)?.reasoning ?? false),
      },
    }));
  } catch {
    return [];
  }
}

export async function fetchSession(sessionId: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`/v1/sessions/${encodeURIComponent(sessionId)}`, { signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchSkills(signal?: AbortSignal): Promise<SkillItem[]> {
  try {
    const res = await fetch('/v1/extensions/skills', { signal });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.data) ? data.data : [];
  } catch {
    return [];
  }
}

export async function createSkill(
  payload: {
    name: string;
    description: string;
    promptTemplate?: string;
    markdown?: string;
    trigger?: string;
    content?: string;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const res = await fetch('/v1/extensions/skills', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: payload.name,
        description: payload.description,
        promptTemplate: payload.promptTemplate || payload.content || payload.description,
        markdown: payload.markdown,
        trigger: payload.trigger,
      }),
      signal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function deleteSkill(skillId: string): Promise<boolean> {
  try {
    const res = await fetch(`/v1/extensions/skills/${encodeURIComponent(skillId)}`, {
      method: 'DELETE',
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchPlugins(signal?: AbortSignal): Promise<PluginItem[]> {
  try {
    const res = await fetch('/v1/extensions/plugins', { signal });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.data) ? data.data : [];
  } catch {
    return [];
  }
}

export async function createPlugin(
  payload: {
    id?: string;
    name: string;
    version?: string;
    description?: string;
    mcpServers?: Array<{ name: string; transport: string; url: string }>;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const id = payload.id || payload.name.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const res = await fetch('/v1/extensions/plugins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, id }),
      signal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function deletePlugin(pluginId: string): Promise<boolean> {
  try {
    const res = await fetch(`/v1/extensions/plugins/${encodeURIComponent(pluginId)}`, {
      method: 'DELETE',
    });
    return res.ok;
  } catch {
    return false;
  }
}
