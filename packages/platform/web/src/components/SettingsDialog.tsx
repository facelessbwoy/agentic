import { useState } from 'react';
import { consolidateMemory } from '../lib/api.ts';
import { DEFAULT_MAX_TURNS } from '../lib/storage.ts';
import type { Health, Model, Settings } from '../lib/types.ts';
import { Dialog } from './Dialog.tsx';

interface Props {
  settings: Settings;
  models: Model[];
  health: Health | null;
  onSave: (s: Settings) => void;
  onClose: () => void;
}

export function SettingsDialog({ settings, models, health, onSave, onClose }: Props) {
  const [draft, setDraft] = useState(settings);
  const [memory, setMemory] = useState('');
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setDraft({ ...draft, [key]: value });

  const consolidate = async () => {
    setMemory('Working…');
    try {
      const { dream } = await consolidateMemory(settings.model);
      const d = dream as { status?: string; summary?: string; error?: string };
      setMemory([d.status, d.summary ?? d.error].filter(Boolean).join(': '));
    } catch (err) {
      setMemory(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog title="Settings" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSave(draft);
          onClose();
        }}
      >
        <label>
          API key
          <input type="password" autoComplete="off" value={draft.apiKey} onChange={(e) => set('apiKey', e.target.value)} />
          <small>Only needed if the server sets AGENT_API_KEY. Stored in this browser.</small>
        </label>
        <label>
          Custom instructions
          <textarea rows={4} value={draft.instructions} onChange={(e) => set('instructions', e.target.value)} />
          <small>Sent with every message.</small>
        </label>
        <label>
          Turn limit per message
          <input type="number" min={1} max={1000} value={draft.maxTurns} onChange={(e) => set('maxTurns', Math.max(1, Number(e.target.value) || DEFAULT_MAX_TURNS))} />
          <small>Default: {DEFAULT_MAX_TURNS} turns per message (matches blueprint ceiling).</small>
        </label>
        <label>
          Fallback model
          <select value={draft.fallbackModel} onChange={(e) => set('fallbackModel', e.target.value)}>
            <option value="">None</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.id}</option>
            ))}
          </select>
        </label>

        <section>
          <h3>Server</h3>
          <p className="hint">
            {health
              ? `v${health.version} · ${health.providers.join(', ')} · ${health.modelsCount} models · up ${Math.round(health.uptimeMs / 60000)} min`
              : 'Not reachable. Start the API and reload.'}
          </p>
          <button type="button" className="btn" onClick={consolidate}>Consolidate memory now</button>
          {memory && <p className="hint" role="status">{memory}</p>}
        </section>

        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">Save</button>
        </div>
      </form>
    </Dialog>
  );
}
