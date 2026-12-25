import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { getCheckpoint } from '../lib/api.ts';
import type { Checkpoint, Model, Session, ToolBlock } from '../lib/types.ts';
import { CopyButton } from './Markdown.tsx';

interface Props {
  session: Session;
  model?: Model;
  running: boolean;
  onClose: () => void;
}

export function Details({ session, model, running, onClose }: Props) {
  const [checkpoint, setCheckpoint] = useState<Checkpoint | null>(null);

  useEffect(() => {
    setCheckpoint(null);
    if (running || !session.messages.length) return;
    let live = true;
    getCheckpoint(session.id).then(
      (c) => live && setCheckpoint(c),
      () => undefined, // no checkpoint yet
    );
    return () => {
      live = false;
    };
  }, [session.id, session.messages.length, running]);

  const tools = session.messages.flatMap((m) =>
    m.role === 'assistant' ? m.blocks.filter((b): b is ToolBlock => b.kind === 'tool') : [],
  );
  const files = [
    ...new Set(
      tools
        .filter((t) => (t.name === 'write' || t.name === 'edit') && t.status === 'done')
        .map((t) => String(t.input?.path ?? '')),
    ),
  ].filter(Boolean);
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);

  return (
    <aside className="details" aria-label="Session details">
      <header>
        <h2>Session</h2>
        <button type="button" className="icon-btn" aria-label="Close details" onClick={onClose}>
          <X size={15} />
        </button>
      </header>

      <dl>
        <dt>ID</dt>
        <dd className="mono">
          <span className="tool-summary">{session.id}</span>
          <CopyButton text={session.id} label="Copy session ID" />
        </dd>
        <dt>Model turns</dt>
        <dd>{checkpoint?.turnCount ?? session.turns}</dd>
        <dt>Saved on server</dt>
        <dd>{checkpoint ? `${checkpoint.messageCount} messages` : 'Not yet'}</dd>
        <dt>Input tokens</dt>
        <dd>{session.usage.prompt.toLocaleString()}</dd>
        <dt>Output tokens</dt>
        <dd>{session.usage.completion.toLocaleString()}</dd>
        {model?.contextWindow && (
          <>
            <dt>Context window</dt>
            <dd>{model.contextWindow.toLocaleString()}</dd>
          </>
        )}
      </dl>

      <h3>Files changed</h3>
      {files.length ? (
        <ul className="mono">{files.map((f) => <li key={f}>{f}</li>)}</ul>
      ) : (
        <p className="hint">None yet.</p>
      )}

      <h3>Tools used</h3>
      {counts.size ? (
        <ul>
          {[...counts].map(([name, n]) => (
            <li key={name} className="row">
              <span className="mono">{name}</span>
              <span>{n}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="hint">None yet.</p>
      )}
    </aside>
  );
}
