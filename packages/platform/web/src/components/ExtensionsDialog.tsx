import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, Download, Search, Trash2 } from 'lucide-react';
import {
  addPlugin,
  addSkill,
  installMarketplaceSkill,
  removePlugin,
  removeSkill,
  searchMarketplace,
} from '../lib/api.ts';
import type { MarketplaceSkill, MarketplaceSourceId, Plugin, Skill } from '../lib/types.ts';
import { Dialog } from './Dialog.tsx';

interface Props {
  skills: Skill[];
  plugins: Plugin[];
  onChanged: () => Promise<void>;
  onClose: () => void;
}

const SOURCE_OPTIONS: readonly { id: 'all' | MarketplaceSourceId; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'product', label: 'Product' },
  { id: 'claude', label: 'Claude' },
  { id: 'openai', label: 'OpenAI' },
];

export function ExtensionsDialog({ skills, plugins, onChanged, onClose }: Props) {
  const [tab, setTab] = useState<'skills' | 'plugins' | 'marketplace'>('skills');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const [marketQuery, setMarketQuery] = useState('');
  const [marketSource, setMarketSource] = useState<'all' | MarketplaceSourceId>('product');
  const [marketResults, setMarketResults] = useState<MarketplaceSkill[]>([]);
  const [marketWarnings, setMarketWarnings] = useState<{ source: string; error: string }[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);

  useEffect(() => {
    if (!confirmId) return;
    const t = setTimeout(() => setConfirmId(null), 3000);
    return () => clearTimeout(t);
  }, [confirmId]);

  const loadMarketplace = useCallback(async (q: string, source: 'all' | MarketplaceSourceId) => {
    setMarketLoading(true);
    setError('');
    try {
      const res = await searchMarketplace(q, source);
      setMarketResults(res.data);
      setMarketWarnings(res.errors ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMarketLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab !== 'marketplace') return;
    void loadMarketplace(marketQuery, marketSource);
  }, [tab, marketSource]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const installSkill = async (item: MarketplaceSkill) => {
    const key = `${item.source}:${item.id}`;
    setInstallingId(key);
    setError('');
    try {
      await installMarketplaceSkill(item.id, item.source);
      await onChanged();
      setMarketResults((prev) =>
        prev.map((m) => (m.id === item.id && m.source === item.source ? { ...m, installed: true } : m)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingId(null);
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
      ? skills.map((s) => ({
          id: s.id,
          title: `/${s.trigger}`,
          badge: s.source,
          sub: s.description,
          remove: removeSkill,
        }))
      : plugins.map((p) => ({
          id: p.id,
          title: `${p.name} ${p.version}`,
          badge: undefined,
          sub: p.mcpServers?.map((m) => m.url).join(', ') || p.description || `${p.skillsCount} skills`,
          remove: removePlugin,
        }));

  return (
    <Dialog title="Skills and plugins" onClose={onClose}>
      <div className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'skills'} onClick={() => { setTab('skills'); setError(''); }}>
          {`Skills (${skills.length})`}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'marketplace'} onClick={() => { setTab('marketplace'); setError(''); }}>
          Marketplace
        </button>
        <button type="button" role="tab" aria-selected={tab === 'plugins'} onClick={() => { setTab('plugins'); setError(''); }}>
          {`Plugins (${plugins.length})`}
        </button>
      </div>

      {tab === 'marketplace' ? (
        <div className="marketplace">
          <div className="market-controls">
            <div className="search market-search">
              <Search size={14} />
              <input
                value={marketQuery}
                placeholder="Search skills (e.g. research, mcp, docs)"
                onChange={(e) => setMarketQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void loadMarketplace(marketQuery, marketSource);
                  }
                }}
              />
            </div>
            <button type="button" className="btn" disabled={marketLoading} onClick={() => void loadMarketplace(marketQuery, marketSource)}>
              {marketLoading ? 'Searching…' : 'Search'}
            </button>
          </div>

          <div className="source-filters" role="group" aria-label="Marketplace source">
            {SOURCE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={marketSource === opt.id ? 'source-btn active' : 'source-btn'}
                onClick={() => setMarketSource(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {marketWarnings.length > 0 && (
            <p className="hint">
              {marketWarnings.map((w) => `${w.source}: ${w.error}`).join(' · ')}
            </p>
          )}
          {error && <p className="banner bad" role="alert">{error}</p>}

          <ul className="ext-list market-list">
            {marketResults.map((item) => {
              const key = `${item.source}:${item.id}`;
              const isInstalled =
                item.installed ||
                skills.some((s) => s.id.toLowerCase() === item.id.toLowerCase() || s.name.toLowerCase() === item.name.toLowerCase());
              return (
                <li key={key}>
                  <div>
                    <div className="ext-title-row">
                      <strong>{item.name}</strong>
                      <span className="pill-tag">{item.source}</span>
                    </div>
                    <small>{item.description}</small>
                  </div>
                  {isInstalled ? (
                    <span className="installed-mark">
                      <Check size={13} />
                      Installed
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn"
                      disabled={installingId !== null}
                      onClick={() => void installSkill(item)}
                    >
                      <Download size={13} />
                      {installingId === key ? 'Installing…' : 'Install'}
                    </button>
                  )}
                </li>
              );
            })}
            {!marketLoading && marketResults.length === 0 && (
              <li className="hint">No matching marketplace skills found.</li>
            )}
          </ul>
        </div>
      ) : (
        <>
          <ul className="ext-list">
            {items.map((item) => (
              <li key={item.id}>
                <div>
                  <div className="ext-title-row">
                    <strong>{item.title}</strong>
                    {item.badge && <span className="pill-tag">{item.badge}</span>}
                  </div>
                  <small>{item.sub}</small>
                </div>
                {confirmId === item.id ? (
                  <button
                    type="button"
                    className="icon-btn bad"
                    disabled={busy}
                    aria-label={`Confirm remove ${item.title}`}
                    title="Click again to remove"
                    onClick={() => {
                      setConfirmId(null);
                      void act(() => item.remove(item.id));
                    }}
                  >
                    <Check size={14} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={busy}
                    aria-label={`Remove ${item.title}`}
                    onClick={() => setConfirmId(item.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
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
        </>
      )}
    </Dialog>
  );
}
