import { useEffect, useRef } from 'react';
import { Bot, User, Sparkles, Terminal, BookOpen, AlertCircle } from 'lucide-react';
import type { MessageItem } from '../types/agent.ts';
import { Turn } from './turn.tsx';

export interface TimelineProps {
  readonly messages: readonly MessageItem[];
  readonly isStreaming: boolean;
  readonly onSelectStarter: (prompt: string) => void;
}

const STARTER_PROMPTS = [
  {
    icon: Terminal,
    title: 'Inspect & Run',
    prompt: 'Check the git status and list all packages in this workspace.',
  },
  {
    icon: Sparkles,
    title: 'Research & Search',
    prompt: 'Search the web for recent TypeScript 5.8 features and summarize key highlights.',
  },
  {
    icon: BookOpen,
    title: 'Explore Documentation',
    prompt: 'List all markdown files in the project docs and give me a high-level overview.',
  },
];

export function Timeline({ messages, isStreaming, onSelectStarter }: TimelineProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming]);

  if (messages.length === 0) {
    return (
      <div className="timeline-container">
        <div className="timeline-centered" style={{ paddingTop: '40px', paddingBottom: '40px' }}>
          <div
            style={{
              textAlign: 'center',
              padding: '32px 16px',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-lg)',
            }}
          >
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: '50%',
                backgroundColor: 'var(--surface-sunken)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: 16,
              }}
            >
              <Bot size={26} style={{ color: 'var(--accent)' }} />
            </div>

            <h2
              style={{
                fontSize: '20px',
                fontWeight: 600,
                color: 'var(--text-primary)',
                marginBottom: 8,
              }}
            >
              Autonomous Agent Workspace
            </h2>
            <p
              style={{
                fontSize: '13.5px',
                color: 'var(--text-secondary)',
                maxWidth: '460px',
                margin: '0 auto 24px',
                lineHeight: 1.5,
              }}
            >
              Watch every step of the Thought-Action-Observation loop execute in real time with
              streaming tool execution, subagent delegation, and automated compaction.
            </p>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 12,
                textAlign: 'left',
              }}
            >
              {STARTER_PROMPTS.map((starter) => {
                const Icon = starter.icon;
                return (
                  <button
                    key={starter.title}
                    type="button"
                    onClick={() => onSelectStarter(starter.prompt)}
                    style={{
                      padding: '12px 14px',
                      backgroundColor: 'var(--surface-sunken)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-md)',
                      cursor: 'pointer',
                      textAlign: 'left',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.borderColor = 'var(--accent)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.borderColor = 'var(--border-subtle)';
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Icon size={14} style={{ color: 'var(--accent)' }} />
                      <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)' }}>
                        {starter.title}
                      </span>
                    </div>
                    <span style={{ fontSize: '11.5px', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                      {starter.prompt}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="timeline-container">
      <div className="timeline-centered">
        {messages.map((message, msgIdx) => {
          const isUser = message.role === 'user';
          const isLastMessage = msgIdx === messages.length - 1;

          if (isUser) {
            return (
              <div
                key={message.id}
                style={{
                  display: 'flex',
                  justifyContent: 'flex-end',
                  marginBottom: '20px',
                }}
              >
                <div
                  style={{
                    maxWidth: '85%',
                    backgroundColor: 'var(--surface-sunken)',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-lg)',
                    borderTopRightRadius: 'var(--radius-sm)',
                    padding: '12px 16px',
                    display: 'flex',
                    gap: 10,
                  }}
                >
                  <div style={{ flex: 1, fontSize: '13.5px', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                    {message.content}
                  </div>
                  <User
                    size={16}
                    style={{ color: 'var(--text-secondary)', flexShrink: 0, marginTop: 2 }}
                  />
                </div>
              </div>
            );
          }

          // Assistant message
          return (
            <div
              key={message.id}
              style={{
                marginBottom: '28px',
                display: 'flex',
                gap: 12,
              }}
            >
              <div
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: '50%',
                  backgroundColor: 'var(--surface-sunken)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  marginTop: 2,
                }}
              >
                <Bot size={18} style={{ color: 'var(--accent)' }} />
              </div>

              <div style={{ flex: 1, minWidth: 0 }}>
                {/* Agent Loop Execution Turns */}
                {message.turns && message.turns.length > 0 && (
                  <div style={{ marginBottom: 12 }}>
                    {message.turns.map((turn, turnIdx) => (
                      <Turn
                        key={turn.turnNumber}
                        turn={turn}
                        isCurrentTurn={isLastMessage && turnIdx === message.turns!.length - 1}
                        isStreaming={isStreaming}
                      />
                    ))}
                  </div>
                )}

                {/* Final Answer / Streaming Answer */}
                {message.content && (
                  <div
                    style={{
                      padding: '14px 18px',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: '13.5px',
                      lineHeight: 1.6,
                      color: 'var(--text-primary)',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {message.content}
                  </div>
                )}

                {/* Error Banner */}
                {message.status === 'error' && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 8,
                      padding: '10px 14px',
                      backgroundColor: 'var(--surface-sunken)',
                      border: '1px solid var(--error)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: '12.5px',
                      color: 'var(--error)',
                      marginTop: 8,
                    }}
                  >
                    <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                    <div>
                      <strong>Execution Error:</strong>{' '}
                      {message.errorMessage || 'Agent execution encountered an unrecoverable error.'}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}

        <div ref={bottomRef} style={{ height: 1 }} />
      </div>
    </div>
  );
}
