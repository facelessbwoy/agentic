import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronRight, CircleAlert, Info, Play, RotateCcw } from 'lucide-react';
import type { AssistantMessage, Block, Session } from '../lib/types.ts';
import { AttachmentChip } from './AttachmentChip.tsx';
import { CopyButton, Markdown } from './Markdown.tsx';
import { ToolCall } from './ToolCall.tsx';

function Thinking({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} className={open ? 'chevron open' : 'chevron'} />
        <span className={live ? 'shimmer' : ''}>{live ? 'Thinking' : 'Thought process'}</span>
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function BlockView({ block, live }: { block: Block; live: boolean }) {
  switch (block.kind) {
    case 'text':
      return <Markdown text={block.text} />;
    case 'thinking':
      return <Thinking text={block.text} live={live} />;
    case 'notice':
      return (
        <div className="notice">
          <Info size={13} /> {block.text}
        </div>
      );
    case 'tool':
      return <ToolCall tool={block} />;
  }
}

interface ReplyProps {
  message: AssistantMessage;
  isLast: boolean;
  onResume: () => void;
  onRetry: () => void;
}

const Reply = memo(function Reply({ message, isLast, onResume, onRetry }: ReplyProps) {
  const live = message.status === 'streaming';
  const text = message.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n\n');
  const seconds = message.endedAt ? Math.round((message.endedAt - message.startedAt) / 1000) : null;

  return (
    <article className="reply">
      {message.blocks.map((block, n) => (
        <BlockView key={n} block={block} live={live && n === message.blocks.length - 1} />
      ))}

      {live && !message.blocks.length && <div className="working shimmer">Working</div>}

      {message.status === 'error' && (
        <div className="banner bad" role="alert">
          <CircleAlert size={15} />
          <span>{message.error ?? 'The run failed.'}</span>
          {isLast && (
            <button type="button" className="btn" onClick={onRetry}>
              <RotateCcw size={13} /> Retry
            </button>
          )}
        </div>
      )}
      {message.status === 'max_turns' && (
        <div className="banner">
          <Info size={15} />
          <span>Reached the turn limit for this run.</span>
          {isLast && (
            <button type="button" className="btn" onClick={onResume}>
              <Play size={13} /> Continue
            </button>
          )}
        </div>
      )}

      {!live && (
        <footer>
          {text && <CopyButton text={text} label="Copy reply" />}
          <span>{message.model}</span>
          {seconds !== null && <span>{seconds}s</span>}
          {message.status === 'stopped' && <span>Stopped</span>}
        </footer>
      )}
    </article>
  );
});

const STARTERS = [
  'Give me a tour of this workspace and how it is organised.',
  'Run the tests and explain anything that fails.',
  'Search the web for recent news on a topic I care about and summarise it.',
  'Review the latest changes and point out likely bugs.',
];

interface Props {
  session: Session;
  onSend: (text: string) => void;
  onResume: () => void;
}

export function Thread({ session, onSend, onResume }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  useEffect(() => {
    pinned.current = true;
    toBottom();
  }, [session.id]);

  // Follow the stream only while the reader is already at the bottom.
  useLayoutEffect(() => {
    if (pinned.current) toBottom();
  }, [session.messages]);

  const onScroll = () => {
    const el = scroller.current!;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setShowJump(!pinned.current);
  };

  // Retry re-sends the last prompt as a new turn in the same session.
  const lastPrompt = session.messages.findLast((m) => m.role === 'user');

  return (
    <div className="thread" ref={scroller} onScroll={onScroll}>
      <div className="column">
        {session.messages.length === 0 ? (
          <div className="empty">
            <h1>What should the agent work on?</h1>
            <p>It can read and edit files, run commands, search the web and delegate to sub-agents.</p>
            <div className="starters">
              {STARTERS.map((s) => (
                <button type="button" key={s} onClick={() => onSend(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          session.messages.map((m, n) => {
            if (m.role === 'user') {
              return (
                <div className="user-wrap" key={m.id}>
                  {m.attachments && m.attachments.length > 0 && (
                    <div className="user-atts">
                      {m.attachments.map((file) => (
                        <AttachmentChip key={file.id} file={file} />
                      ))}
                    </div>
                  )}
                  {m.text && <div className="user">{m.text}</div>}
                </div>
              );
            }
            const isLast = n === session.messages.length - 1;
            return (
              <Reply
                key={m.id}
                message={m}
                isLast={isLast}
                onResume={onResume}
                onRetry={() => lastPrompt?.role === 'user' && onSend(lastPrompt.text)}
              />
            );
          })
        )}
      </div>
      {showJump && (
        <button
          type="button"
          className="jump"
          aria-label="Jump to latest"
          onClick={() => {
            pinned.current = true;
            toBottom();
          }}
        >
          <ArrowDown size={16} />
        </button>
      )}
    </div>
  );
}
