import { useCallback, useEffect, useState } from 'react';
import { PanelLeft, PanelRight, PlugZap } from 'lucide-react';
import { Composer } from './components/Composer.tsx';
import { Details } from './components/Details.tsx';
import { ExtensionsDialog } from './components/ExtensionsDialog.tsx';
import { FileDropzone } from './components/FileDropzone.tsx';
import { SettingsDialog } from './components/SettingsDialog.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { Thread } from './components/Thread.tsx';
import { deleteFile, getHealth, listModels, listPlugins, listSkills, setApiKey, uploadFile } from './lib/api.ts';
import { loadSettings, loadTheme, saveSettings, saveTheme } from './lib/storage.ts';
import type { Health, Model, Plugin, Settings, Skill, UploadedFileRef } from './lib/types.ts';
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
  const [attachments, setAttachments] = useState<UploadedFileRef[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const chat = useChat(settings);

  const handleUploadFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    setUploadError('');
    setUploading(true);
    const errors: string[] = [];
    const added: UploadedFileRef[] = [];
    try {
      for (const file of files) {
        try {
          const uploaded = await uploadFile(file);
          const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
          added.push(previewUrl ? { ...uploaded, previewUrl } : uploaded);
        } catch (err) {
          errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (added.length > 0) setAttachments((prev) => [...prev, ...added]);
      if (errors.length > 0) setUploadError(errors.join(' '));
    } finally {
      setUploading(false);
    }
  }, []);

  const handleRemoveAttachment = useCallback((target: UploadedFileRef) => {
    if (target.previewUrl) URL.revokeObjectURL(target.previewUrl);
    setAttachments((prev) => prev.filter((item) => item.id !== target.id));
    void deleteFile(target.filename).catch(() => undefined);
  }, []);

  const handleSend = useCallback(
    (text: string, sentAttachments?: UploadedFileRef[]) => {
      chat.send(text, sentAttachments);
      if (sentAttachments && sentAttachments.length > 0) {
        setAttachments([]);
        setUploadError('');
      }
    },
    [chat],
  );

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
        const chatModels = list.filter(
          (m) =>
            m.tools !== false &&
            !/(?:^|\/|-)(?:embed|nvclip|safety-guard|nemoguard|guard|topic-control|video-detector|starcoder|decider|decision|riva-translate|gliner|transcribe|image-preview|nano-banana|antigravity|tts|whisper)(?:$|-|\/)/i.test(
              m.id,
            ) &&
            !/gemini-2\.5-(?:flash|pro)/i.test(m.id),
        );
        const pool = chatModels.length > 0 ? chatModels : list;
        const preferred =
          pool.find((m) => /gemini-3\.5-flash$|gemini-3-flash-preview$|gemini-3\.6-flash$/i.test(m.id)) ??
          pool.find((m) => /gemini-flash-latest$|gemini-flash-lite-latest$/i.test(m.id)) ??
          pool.find((m) => /nemotron-3\.5-super-vl-120b|nemotron.*120b/i.test(m.id)) ??
          pool.find((m) => /gpt-4o|gpt-5|claude|nemotron|glm/i.test(m.id)) ??
          pool[0];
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
        <FileDropzone onFiles={(files) => void handleUploadFiles(files)} disabled={uploading}>
          <header className="topbar">
            <button type="button" className="icon-btn menu" aria-label="Open chats" onClick={() => setSidebarOpen(true)}>
              <PanelLeft size={16} />
            </button>
            <h1>{chat.active.title}</h1>
            <a href="/apps" className="btn" aria-label="Open Apps and Plugins" style={{ textDecoration: 'none' }}>
              <PlugZap size={14} />
              <span>Apps</span>
            </a>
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

          <Thread session={chat.active} onSend={(text) => handleSend(text)} onResume={chat.resume} />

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
            onSend={handleSend}
            onStop={chat.stop}
            disabled={!settings.model}
            attachments={attachments}
            uploading={uploading}
            uploadError={uploadError}
            onPickFiles={(files) => void handleUploadFiles(files)}
            onRemoveAttachment={handleRemoveAttachment}
            onDismissUploadError={() => setUploadError('')}
          />
        </FileDropzone>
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
