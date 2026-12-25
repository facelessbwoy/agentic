import type { Message, Session, Settings } from './types.ts';

// Keys are versioned: the previous UI stored a different session shape.
const SESSIONS = 'agent.sessions.v2';
const ACTIVE = 'agent.active.v2';
const SETTINGS = 'agent.settings.v2';
const MAX_TURNS_MIGRATED = 'agent.settings.maxTurnsMigrated.v3';
const LEGACY_DEFAULT_MAX_TURNS = 25;
export const DEFAULT_MAX_TURNS = 200;
const THEME = 'agent_platform_theme';
const MAX_SAVED_OUTPUT = 4_000;

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: keep working from memory.
  }
}

export const defaultSettings: Settings = {
  apiKey: '',
  instructions: '',
  maxTurns: DEFAULT_MAX_TURNS,
  fallbackModel: '',
  model: '',
  effort: 'auto',
};

export const loadSettings = (): Settings => {
  const saved = read<Partial<Settings>>(SETTINGS, {});
  const merged: Settings = { ...defaultSettings, ...saved };
  try {
    if (!localStorage.getItem(MAX_TURNS_MIGRATED)) {
      localStorage.setItem(MAX_TURNS_MIGRATED, '1');
      if (merged.maxTurns === LEGACY_DEFAULT_MAX_TURNS) {
        const upgraded = { ...merged, maxTurns: DEFAULT_MAX_TURNS };
        write(SETTINGS, upgraded);
        return upgraded;
      }
    }
  } catch {
    // Ignore storage errors and return merged settings.
  }
  return merged;
};
export const saveSettings = (s: Settings) => write(SETTINGS, s);
export const loadActiveId = () => read<string>(ACTIVE, '');
export const saveActiveId = (id: string) => write(ACTIVE, id);

export function loadTheme(): 'light' | 'dark' {
  try {
    return localStorage.getItem(THEME) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function saveTheme(theme: 'light' | 'dark'): void {
  try {
    localStorage.setItem(THEME, theme);
  } catch {
    // ignore
  }
}

export function loadSessions(): Session[] {
  return read<Session[]>(SESSIONS, []).map((s) => ({
    ...s,
    // A reload kills any in-flight request.
    messages: s.messages.map((m) =>
      m.role === 'assistant' && m.status === 'streaming' ? { ...m, status: 'stopped' } : m,
    ),
  }));
}

function trim(message: Message): Message {
  if (message.role !== 'assistant') return message;
  return {
    ...message,
    blocks: message.blocks.map((b) =>
      b.kind === 'tool' && b.output && b.output.length > MAX_SAVED_OUTPUT
        ? { ...b, output: b.output.slice(0, MAX_SAVED_OUTPUT), truncated: true }
        : b,
    ),
  };
}

export function saveSessions(sessions: Session[]): void {
  write(
    SESSIONS,
    sessions
      .filter((s) => s.messages.length > 0)
      .slice(0, 50)
      .map((s) => ({ ...s, messages: s.messages.map(trim) })),
  );
}
