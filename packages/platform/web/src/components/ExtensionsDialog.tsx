import { useState, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { addPlugin, addSkill, removePlugin, removeSkill } from '../lib/api.ts';
import type { Plugin, Skill } from '../lib/types.ts';
import { Dialog } from './Dialog.tsx';

interface Props {
  skills: Skill[];
  plugins: Plugin[];
  onChanged: () => Promise<void>;
  onClose: () => void;
}

export function ExtensionsDialog({ skills, plugins, onChanged, onClose }: Props) {
  const [tab, setTab] = useState<'skills' | 'plugins'>('skills');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await onChanged();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const field = (name: string) => String(new FormData(form).get(name) ?? '').trim();
    const ok = await act(() => {
      if (tab === 'skills') {
        return addSkill({ name: field('name'), description: field('description'), promptTemplate: field('prompt') });
      }
      const name = field('name');
      return addPlugin({
        id: name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-'),
        name,
        connectMcp: true,
        mcpServers: [{ name, transport: field('transport') as 'sse', url: field('url') }],
      });
    });
    if (ok) form.reset();
  };

  const items =
    tab === 'skills'
      ? skills.map((s) => ({ id: s.id, title: `/${s.trigger}`, sub: s.description, remove: removeSkill }))
      : plugins.map((p) => ({
          id: p.id,
          title: `${p.name} ${p.version}`,
          sub: p.mcpServers?.map((m) => m.url).join(', ') || p.description || `${p.skillsCount} skills`,
          remove: removePlugin,
        }));

  return (
    <Dialog title="Skills and plugins" onClose={onClose}>
      <div className="tabs" role="tablist">
        {(['skills', 'plugins'] as const).map((t) => (
          <button type="button" role="tab" aria-selected={tab === t} key={t} onClick={() => { setTab(t); setError(''); }}>
            {t === 'skills' ? `Skills (${skills.length})` : `Plugins (${plugins.length})`}
          </button>
        ))}
      </div>

      <ul className="ext-list">
        {items.map((item) => (
          <li key={item.id}>
            <div>
              <strong>{item.title}</strong>
              <small>{item.sub}</small>
            </div>
            <button type="button" className="icon-btn" disabled={busy} aria-label={`Remove ${item.title}`} onClick={() => confirm(`Remove ${item.title}?`) && act(() => item.remove(item.id))}>
              <Trash2 size={14} />
            </button>
          </li>
        ))}
        {!items.length && <li className="hint">Nothing registered yet.</li>}
      </ul>

      <form onSubmit={submit} key={tab}>
        <h3>{tab === 'skills' ? 'Add a skill' : 'Connect an MCP server'}</h3>
        <label>Name<input name="name" required /></label>
        {tab === 'skills' ? (
          <>
            <label>Description<input name="description" required placeholder="When the agent should use it" /></label>
            <label>Instructions<textarea name="prompt" rows={4} required /></label>
          </>
        ) : (
          <>
            <label>Server URL<input name="url" type="url" required placeholder="https://example.com/mcp" /></label>
            <label>
              Transport
              <select name="transport">
                <option value="streamable-http">Streamable HTTP</option>
                <option value="sse">SSE</option>
              </select>
            </label>
          </>
        )}
        {error && <p className="banner bad" role="alert">{error}</p>}
        <div className="actions">
          <button type="submit" className="btn primary" disabled={busy}>{tab === 'skills' ? 'Add skill' : 'Connect'}</button>
        </div>
      </form>
    </Dialog>
  );
}
