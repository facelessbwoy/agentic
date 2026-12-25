import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUp, ChevronDown, CircleAlert, Loader2, Paperclip, Square, X } from 'lucide-react';
import type { Model, ReasoningEffort, Skill, UploadedFileRef } from '../lib/types.ts';
import { AttachmentChip } from './AttachmentChip.tsx';

const EFFORTS: ReasoningEffort[] = ['auto', 'none', 'low', 'medium', 'high'];

function ModelPicker(props: { models: Model[]; value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const current = props.models.find((m) => m.id === props.value);
  const matches = props.models.filter((m) =>
    `${m.id} ${m.name}`.toLowerCase().includes(query.toLowerCase()),
  );

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof globalThis.KeyboardEvent ? e.key === 'Escape' : !root.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  return (
    <div className="picker" ref={root}>
      <button type="button" className="chip" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{current?.name ?? (props.value || 'No model')}</span>
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className="popover">
          <input autoFocus placeholder="Search models" value={query} onChange={(e) => setQuery(e.target.value)} />
          <ul>
            {matches.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  className={m.id === props.value ? 'selected' : ''}
                  onClick={() => {
                    props.onChange(m.id);
                    setOpen(false);
                  }}
                >
                  <span>{m.name}</span>
                  <small>
                    {m.provider}
                    {m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}k context` : ''}
                  </small>
                </button>
              </li>
            ))}
            {!matches.length && <li className="hint">No models match.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

interface Props {
  models: Model[];
  model: string;
  onModel: (id: string) => void;
  effort: ReasoningEffort;
  onEffort: (e: ReasoningEffort) => void;
  skills: Skill[];
  running: boolean;
  queued: { id: string; text: string }[];
  onUnqueue: (id: string) => void;
  onSend: (text: string, attachments?: UploadedFileRef[]) => void;
  onStop: () => void;
  disabled: boolean;
  attachments: UploadedFileRef[];
  uploading: boolean;
  uploadError: string;
  onPickFiles: (files: File[]) => void;
  onRemoveAttachment: (file: UploadedFileRef) => void;
  onDismissUploadError: () => void;
}

export function Composer(props: Props) {
  const [text, setText] = useState('');
  const [highlight, setHighlight] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // "/name" at the start of the box suggests registered skills.
  const slash = text.match(/^\/(\S*)$/)?.[1];
  const suggestions =
    slash === undefined
      ? []
      : props.skills.filter((s) => s.trigger.toLowerCase().includes(slash.toLowerCase()));

  useEffect(() => {
    const el = area.current!;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  useEffect(() => setHighlight(0), [slash]);

  const pick = (skill: Skill) => {
    setText(`Use the "${skill.name}" skill: `);
    area.current?.focus();
  };

  const canSend = Boolean(text.trim() || props.attachments.length > 0) && !props.disabled && !props.uploading;

  const submit = () => {
    const value = text.trim();
    if (!canSend) return;
    props.onSend(value, props.attachments.length > 0 ? props.attachments : undefined);
    setText('');
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (suggestions.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setHighlight((highlight + step + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        pick(suggestions[highlight]!);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape' && props.running) {
      props.onStop();
    }
  };

  return (
    <div className="composer-wrap">
      <div className="column">
        {props.queued.map((q) => (
          <div className="queued" key={q.id}>
            <span className="tag">Queued</span>
            <span className="tool-summary">{q.text}</span>
            <button type="button" className="icon-btn small" aria-label="Remove queued message" onClick={() => props.onUnqueue(q.id)}>
              <X size={13} />
            </button>
          </div>
        ))}

        {suggestions.length > 0 && (
          <ul className="slash">
            {suggestions.map((s, n) => (
              <li key={s.id}>
                <button type="button" className={n === highlight ? 'selected' : ''} onClick={() => pick(s)}>
                  <strong>/{s.trigger}</strong>
                  {s.source && <span className="pill-tag">{s.source}</span>}
                  {s.argumentHint && <code className="muted">{s.argumentHint}</code>}
                  <span className="tool-summary">{s.description}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {props.uploadError && (
          <div className="banner bad upload-err" role="alert">
            <CircleAlert size={14} />
            <span>{props.uploadError}</span>
            <button type="button" className="icon-btn small" aria-label="Dismiss error" onClick={props.onDismissUploadError}>
              <X size={13} />
            </button>
          </div>
        )}

        <div className="composer">
          {(props.attachments.length > 0 || props.uploading) && (
            <div className="att-row">
              {props.attachments.map((file) => (
                <AttachmentChip
                  key={file.id}
                  file={file}
                  onRemove={() => props.onRemoveAttachment(file)}
                />
              ))}
              {props.uploading && (
                <span className="att-chip muted">
                  <Loader2 size={12} className="spin" />
                  <span>Uploading…</span>
                </span>
              )}
            </div>
          )}
          <textarea
            ref={area}
            rows={1}
            value={text}
            aria-label="Message the agent"
            placeholder={props.running ? 'Add a follow-up to the queue' : 'Ask the agent to do something, attach files, or type / for skills'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="composer-bar">
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length > 0) props.onPickFiles(picked);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label="Attach files"
              title="Attach files (images, PDF, code, CSV, notebook, ZIP)"
              disabled={props.uploading}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip size={15} />
            </button>
            <ModelPicker models={props.models} value={props.model} onChange={props.onModel} />
            <label className="chip">
              <span>Reasoning</span>
              <select value={props.effort} onChange={(e) => props.onEffort(e.target.value as ReasoningEffort)}>
                {EFFORTS.map((e) => (
                  <option key={e}>{e}</option>
                ))}
              </select>
            </label>
            <span className="spacer" />
            {props.running && (
              <button type="button" className="send stop" aria-label="Stop" title="Stop (Esc)" onClick={props.onStop}>
                <Square size={13} fill="currentColor" />
              </button>
            )}
            <button type="button" className="send" aria-label={props.running ? 'Queue message' : 'Send'} disabled={!canSend} onClick={submit}>
              <ArrowUp size={16} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
