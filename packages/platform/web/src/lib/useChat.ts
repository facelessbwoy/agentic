import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, request } from './api.ts';
import { applyFrame, settle } from './reducer.ts';
import { readFrames, type Frame } from './sse.ts';
import { loadActiveId, loadSessions, saveActiveId, saveSessions } from './storage.ts';
import type { AssistantMessage, Message, Session, Settings, UploadedFileRef } from './types.ts';

const uid = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export const newSession = (): Session => ({
  id: uid('sess'),
  title: 'New chat',
  updatedAt: Date.now(),
  messages: [],
  usage: { prompt: 0, completion: 0, total: 0 },
  turns: 0,
});

const assistantText = (m: AssistantMessage) =>
  m.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n');

/** Text-only history. The server only needs it if it has no checkpoint for the session. */
const toApiMessages = (messages: Message[]) =>
  messages
    .map((m) => ({ role: m.role, content: m.role === 'user' ? m.text : assistantText(m) }))
    .filter((m) => m.content);

export function useChat(settings: Settings) {
  const [sessions, setSessions] = useState<Session[]>(() => {
    const saved = loadSessions();
    return saved.length ? saved : [newSession()];
  });
  const [activeId, setActiveId] = useState(() => {
    const saved = loadActiveId();
    return sessions.some((s) => s.id === saved) ? saved : sessions[0]!.id;
  });
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const [queue, setQueue] = useState<{ id: string; sessionId: string; text: string; attachments?: UploadedFileRef[] }[]>([]);
  const controllers = useRef(new Map<string, AbortController>());

  const active = sessions.find((s) => s.id === activeId) ?? sessions[0]!;

  useEffect(() => saveActiveId(activeId), [activeId]);

  // Debounced so streaming does not serialise the whole history on every token.
  useEffect(() => {
    const timer = setTimeout(() => saveSessions(sessions), 400);
    return () => clearTimeout(timer);
  }, [sessions]);

  const update = useCallback((id: string, fn: (s: Session) => Session) => {
    setSessions((all) => all.map((s) => (s.id === id ? fn(s) : s)));
  }, []);

  const stream = useCallback(
    async (
      sessionId: string,
      path: string,
      body: object,
      model: string,
      userText?: string,
      attachments?: UploadedFileRef[],
    ) => {
      const reply: AssistantMessage = {
        id: uid('msg'),
        role: 'assistant',
        model,
        blocks: [],
        status: 'streaming',
        startedAt: Date.now(),
      };
      const titleSeed = userText || attachments?.[0]?.originalName || '';
      update(sessionId, (s) => ({
        ...s,
        title: s.messages.length || !titleSeed ? s.title : titleSeed.slice(0, 60),
        updatedAt: Date.now(),
        messages: [
          ...s.messages,
          ...(userText || (attachments && attachments.length > 0)
            ? [
                {
                  id: uid('usr'),
                  role: 'user' as const,
                  text: userText ?? '',
                  ...(attachments && attachments.length > 0 ? { attachments } : {}),
                },
              ]
            : []),
          reply,
        ],
      }));

      const controller = new AbortController();
      controllers.current.set(sessionId, controller);
      setRunning((r) => new Set(r).add(sessionId));

      // Apply frames in small batches to keep slow machines responsive.
      let pending: Frame[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const flush = () => {
        clearTimeout(timer);
        timer = undefined;
        const batch = pending;
        pending = [];
        if (batch.length) {
          update(sessionId, (s) => batch.reduce((acc, f) => applyFrame(acc, reply.id, f), s));
        }
      };
      const finish = (status: AssistantMessage['status'] | null, error?: string) => {
        flush();
        update(sessionId, (s) => ({
          ...s,
          updatedAt: Date.now(),
          messages: s.messages.map((m) => {
            if (m.id !== reply.id || m.role !== 'assistant') return m;
            // Keep the outcome the server reported, if it reported one.
            const next = m.status === 'streaming' ? (status ?? 'done') : m.status;
            return settle(m, next, error);
          }),
        }));
      };

      try {
        const res = await request(path, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        let complete = false;
        for await (const frame of readFrames(res.body!)) {
          if (frame.data === '[DONE]') {
            complete = true;
            break;
          }
          pending.push(frame);
          timer ??= setTimeout(flush, 50);
        }
        finish(complete ? null : 'error', complete ? undefined : 'The connection closed early.');
      } catch (err) {
        if (controller.signal.aborted) finish('stopped');
        else {
          const hint =
            err instanceof ApiError && err.status === 401
              ? ' Add your API key in Settings.'
              : '';
          finish('error', `${err instanceof Error ? err.message : err}${hint}`);
          setQueue((q) => q.filter((item) => item.sessionId !== sessionId));
        }
      } finally {
        controllers.current.delete(sessionId);
        setRunning((r) => {
          const next = new Set(r);
          next.delete(sessionId);
          return next;
        });
      }
    },
    [update],
  );

  const options = (model: string) => ({
    model,
    stream: true,
    include_agent_events: true,
    max_turns: settings.maxTurns,
    fallback_model: settings.fallbackModel || undefined,
    reasoning_effort: settings.effort === 'auto' ? undefined : settings.effort,
  });

  const run = (session: Session, text: string, attachments?: UploadedFileRef[]) => {
    const model = settings.model;
    const system = settings.instructions.trim();
    const cleanAttachments = attachments?.map(({ previewUrl: _omit, ...rest }) => rest);
    const promptText =
      text.trim() ||
      (cleanAttachments && cleanAttachments.length > 0
        ? `Please inspect the attached file${cleanAttachments.length === 1 ? '' : 's'}.`
        : '');
    void stream(
      session.id,
      '/v1/chat/completions',
      {
        ...options(model),
        session_id: session.id,
        ...(cleanAttachments && cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          ...toApiMessages(session.messages),
          { role: 'user', content: promptText },
        ],
      },
      model,
      text,
      attachments,
    );
  };

  /** Sends now, or queues if this chat is already working. */
  const send = (text: string, attachments?: UploadedFileRef[]) => {
    if (running.has(active.id)) {
      setQueue((q) => [...q, { id: uid('q'), sessionId: active.id, text, attachments }]);
    } else {
      run(active, text, attachments);
    }
  };

  // Start the next queued prompt of any chat that has gone idle.
  useEffect(() => {
    const next = queue.find((item) => !running.has(item.sessionId));
    if (!next) return;
    setQueue((q) => q.filter((item) => item.id !== next.id));
    const session = sessions.find((s) => s.id === next.sessionId);
    if (session) run(session, next.text, next.attachments);
  }, [queue, running]);

  /** Carries on from the server checkpoint after the turn limit. */
  const resume = () => {
    // Note: the resume endpoint takes no system prompt, so custom instructions
    // apply again from the next typed message.
    void stream(
      active.id,
      `/v1/sessions/${encodeURIComponent(active.id)}/resume`,
      options(settings.model),
      settings.model,
    );
  };

  const stop = (id = active.id) => {
    setQueue((q) => q.filter((item) => item.sessionId !== id));
    controllers.current.get(id)?.abort();
  };

  const create = () => {
    const blank = sessions.find((s) => s.messages.length === 0);
    if (blank) return setActiveId(blank.id);
    const session = newSession();
    setSessions((all) => [session, ...all]);
    setActiveId(session.id);
  };

  const remove = (id: string) => {
    stop(id);
    const rest = sessions.filter((s) => s.id !== id);
    const next = rest.length ? rest : [newSession()];
    setSessions(next);
    if (id === activeId) setActiveId(next[0]!.id);
  };

  return {
    sessions,
    active,
    running,
    queued: queue.filter((q) => q.sessionId === active.id),
    unqueue: (id: string) => setQueue((q) => q.filter((item) => item.id !== id)),
    select: setActiveId,
    create,
    remove,
    send,
    resume,
    stop: () => stop(),
  };
}
