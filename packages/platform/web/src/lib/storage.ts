import type { ReasoningEffort, SessionItem } from '../types/agent.ts';

const STORAGE_KEYS = {
  THEME: 'agent_platform_theme',
  SESSIONS: 'agent_platform_sessions',
  ACTIVE_SESSION: 'agent_platform_active_session',
  MODEL: 'agent_platform_last_model',
  REASONING: 'agent_platform_last_reasoning',
} as const;

export function loadThemePreference(): 'light' | 'dark' {
  if (typeof window === 'undefined') return 'light';
  const saved = window.localStorage.getItem(STORAGE_KEYS.THEME);
  if (saved === 'dark' || saved === 'light') return saved;
  return 'light';
}

export function saveThemePreference(theme: 'light' | 'dark'): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(STORAGE_KEYS.THEME, theme);
}

export function loadSavedSessions(): SessionItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.SESSIONS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SessionItem[]) : [];
  } catch {
    return [];
  }
}

export function saveSessions(sessions: readonly SessionItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEYS.SESSIONS, JSON.stringify(sessions));
  } catch {
    // LocalStorage quota safety
  }
}

export function loadActiveSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION);
}

export function saveActiveSessionId(id: string): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, id);
}

export function loadLastModel(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(STORAGE_KEYS.MODEL);
}

export function saveLastModel(model: string): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(STORAGE_KEYS.MODEL, model);
}

export function loadLastReasoningEffort(): ReasoningEffort {
  if (typeof window === 'undefined') return 'auto';
  const val = window.localStorage.getItem(STORAGE_KEYS.REASONING);
  if (val === 'none' || val === 'low' || val === 'medium' || val === 'high' || val === 'auto') {
    return val;
  }
  return 'auto';
}

export function saveLastReasoningEffort(effort: ReasoningEffort): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(STORAGE_KEYS.REASONING, effort);
}

// Aliases for getter/setter conventions
export const getThemePreference = loadThemePreference;
export const setThemePreference = saveThemePreference;
export const getSavedSessions = loadSavedSessions;
export const getActiveSessionId = loadActiveSessionId;
export const setActiveSessionId = saveActiveSessionId;
export const getLastModel = () => loadLastModel() || 'gpt-4o';
export const setLastModel = saveLastModel;
export const getLastReasoningEffort = loadLastReasoningEffort;
export const setLastReasoningEffort = saveLastReasoningEffort;
