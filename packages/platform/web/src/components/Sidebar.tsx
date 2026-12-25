import { useEffect, useState } from 'react';
import { BookOpen, Check, Loader2, Moon, PlugZap, Puzzle, Search, Settings, SquarePen, Sun, Terminal, Trash2 } from 'lucide-react';
import type { Session } from '../lib/types.ts';

interface Props {
  sessions: Session[];
  activeId: string;
  running: ReadonlySet<string>;
  online: boolean | null;
  theme: 'light' | 'dark';
  open: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onExtensions: () => void;
  onSettings: () => void;
  onTheme: () => void;
}

function group(time: number): string {
  const start = new Date().setHours(0, 0, 0, 0);
  if (time >= start) return 'Today';
  if (time >= start - 86_400_000) return 'Yesterday';
  return time >= start - 6 * 86_400_000 ? 'This week' : 'Older';
}

export function Sidebar(props: Props) {
  const [query, setQuery] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  useEffect(() => {
    if (!confirmId) return;
    const t = setTimeout(() => setConfirmId(null), 3000);
    return () => clearTimeout(t);
  }, [confirmId]);
  const list = props.sessions
    .filter((s) => s.messages.length > 0 && s.title.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  return (
    <nav className={props.open ? 'sidebar open' : 'sidebar'} aria-label="Chats">
      <div className="brand">
        <Terminal size={17} />
        <span>Agent</span>
        <i
          className={props.online === false ? 'dot bad' : props.online ? 'dot ok' : 'dot'}
          title={props.online === false ? 'API unreachable' : props.online ? 'API connected' : 'Connecting'}
        />
      </div>
      <button type="button" className="btn primary" onClick={props.onNew}>
        <SquarePen size={14} /> New chat
      </button>
      <label className="search">
        <Search size={13} />
        <input placeholder="Search chats" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>

      <div className="chats">
        {list.map((s, n) => (
          <div key={s.id}>
            {(n === 0 || group(list[n - 1]!.updatedAt) !== group(s.updatedAt)) && <h2>{group(s.updatedAt)}</h2>}
            <div className={s.id === props.activeId ? 'chat active' : 'chat'}>
              <button type="button" className="chat-title" onClick={() => props.onSelect(s.id)}>
                {s.title}
              </button>
              {props.running.has(s.id) ? (
                <Loader2 size={13} className="spin" aria-label="Running" />
              ) : confirmId === s.id ? (
                <button
                  type="button"
                  className="icon-btn small bad"
                  style={{ opacity: 1 }}
                  aria-label={`Confirm delete ${s.title}`}
                  title="Click again to delete"
                  onClick={() => {
                    setConfirmId(null);
                    props.onDelete(s.id);
                  }}
                >
                  <Check size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  className="icon-btn small"
                  aria-label={`Delete ${s.title}`}
                  onClick={() => setConfirmId(s.id)}
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>
        ))}
        {!list.length && <p className="hint">{query ? 'No matching chats.' : 'Your chats will appear here.'}</p>}
      </div>

      <div className="side-links">
        <a href="/apps"><PlugZap size={14} /> Apps &amp; plugins</a>
        <button type="button" onClick={props.onExtensions}><Puzzle size={14} /> Skills and plugins</button>
        <a href="/docs"><BookOpen size={14} /> API docs</a>
        <button type="button" onClick={props.onSettings}><Settings size={14} /> Settings</button>
        <button type="button" onClick={props.onTheme}>
          {props.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          {props.theme === 'dark' ? 'Light theme' : 'Dark theme'}
        </button>
      </div>
    </nav>
  );
}
