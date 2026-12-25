import { useCallback, useEffect, useState } from 'react';
import { PanelLeft, PanelRight } from 'lucide-react';
import { Composer } from './components/Composer.tsx';
import { Details } from './components/Details.tsx';
import { ExtensionsDialog } from './components/ExtensionsDialog.tsx';
import { SettingsDialog } from './components/SettingsDialog.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { Thread } from './components/Thread.tsx';
import { getHealth, listModels, listPlugins, listSkills, setApiKey } from './lib/api.ts';
import { loadSettings, loadTheme, saveSettings, saveTheme } from './lib/storage.ts';
import type { Health, Model, Plugin, Settings, Skill } from './lib/types.ts';
import { useChat } from './lib/useChat.ts';
import './styles/app.css';

export default function App() {
  const [settings, setSettings] = useState(() => {
    const saved = loadSettings();
    setApiKey(saved.apiKey);
    return saved;
  });
  const [theme, setTheme] = useState(loadTheme);
  const [models, setModels] = useState<Model[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [online, setOnline] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState('');
  const [dialog, setDialog] = useState<'settings' | 'extensions' | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const chat = useChat(settings);

  const changeSettings = useCallback((next: Settings) => {
    setApiKey(next.apiKey);
    saveSettings(next);
    setSettings(next);
  }, []);

  const loadExtensions = useCallback(async () => {
    const [s, p] = await Promise.all([listSkills(), listPlugins()]);
    setSkills(s);
    setPlugins(p);
  }, []);

  const connect = useCallback(async () => {
    try {
      setHealth(await getHealth());
      setOnline(true);
    } catch {
      setOnline(false);
      setLoadError('Cannot reach the agent API. Start it, then retry.');
      return;
    }
    try {
      const [list] = await Promise.all([listModels(), loadExtensions()]);
      setModels(list);
      setLoadError(list.length ? '' : 'The API reports no models. Check the provider keys on the server.');
      setSettings((current) => {
        if (list.some((m) => m.id === current.model)) return current;
        const preferred = list.find((m) => /nemotron|gpt-|claude|glm/i.test(m.id)) ?? list[0];
        return { ...current, model: preferred?.id ?? '' };
      });
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [loadExtensions]);

  // Runs on start and again when the API key changes.
  useEffect(() => void connect(), [connect, settings.apiKey]);

  useEffect(() => saveSettings(settings), [settings]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    saveTheme(theme);
  }, [theme]);

  const select = (id: string) => {
    chat.select(id);
    setSidebarOpen(false);
  };

  return (
    <div className={detailsOpen ? 'app with-details' : 'app'}>
      <Sidebar
        sessions={chat.sessions}
        activeId={chat.active.id}
        running={chat.running}
        online={online}
        theme={theme}
        open={sidebarOpen}
        onSelect={select}
        onNew={() => {
          chat.create();
          setSidebarOpen(false);
        }}
        onDelete={chat.remove}
        onExtensions={() => setDialog('extensions')}
        onSettings={() => setDialog('settings')}
        onTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
      />
      {sidebarOpen && <div className="scrim" onClick={() => setSidebarOpen(false)} />}

      <main>
        <header className="topbar">
          <button type="button" className="icon-btn menu" aria-label="Open chats" onClick={() => setSidebarOpen(true)}>
            <PanelLeft size={16} />
          </button>
          <h1>{chat.active.title}</h1>
          <button type="button" className="icon-btn" aria-label="Session details" aria-pressed={detailsOpen} onClick={() => setDetailsOpen(!detailsOpen)}>
            <PanelRight size={16} />
          </button>
        </header>

        {loadError && (
          <div className="banner bad top" role="alert">
            <span>{loadError}</span>
            <button type="button" className="btn" onClick={() => void connect()}>Retry</button>
          </div>
        )}

        <Thread session={chat.active} onSend={chat.send} onResume={chat.resume} />

        <Composer
          key={chat.active.id}
          models={models}
          model={settings.model}
          onModel={(model) => changeSettings({ ...settings, model })}
          effort={settings.effort}
          onEffort={(effort) => changeSettings({ ...settings, effort })}
          skills={skills}
          running={chat.running.has(chat.active.id)}
          queued={chat.queued}
          onUnqueue={chat.unqueue}
          onSend={chat.send}
          onStop={chat.stop}
          disabled={!settings.model}
        />
      </main>

      {detailsOpen && (
        <Details
          session={chat.active}
          model={models.find((m) => m.id === settings.model)}
          running={chat.running.has(chat.active.id)}
          onClose={() => setDetailsOpen(false)}
        />
      )}

      {dialog === 'settings' && (
        <SettingsDialog settings={settings} models={models} health={health} onSave={changeSettings} onClose={() => setDialog(null)} />
      )}
      {dialog === 'extensions' && (
        <ExtensionsDialog skills={skills} plugins={plugins} onChanged={loadExtensions} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}
