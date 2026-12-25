import { useState } from 'react';
import { ChevronDown, ChevronRight, Brain } from 'lucide-react';

export interface ThinkingProps {
  readonly thinking: string;
  readonly isStreaming?: boolean;
  readonly defaultOpen?: boolean;
}

export function Thinking({ thinking, isStreaming, defaultOpen = true }: ThinkingProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  if (!thinking && !isStreaming) {
    return null;
  }

  const wordCount = thinking ? thinking.trim().split(/\s+/).filter(Boolean).length : 0;

  return (
    <div
      style={{
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-md)',
        backgroundColor: 'var(--surface-sunken)',
        marginBottom: '12px',
        overflow: 'hidden',
      }}
    >
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 12px',
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          color: 'var(--text-secondary)',
          fontSize: '12px',
          fontFamily: 'inherit',
          textAlign: 'left',
        }}
        aria-expanded={isOpen}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Brain size={14} style={{ color: 'var(--accent)' }} />
          <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>
            {isStreaming ? 'Thinking...' : 'Reasoning process'}
          </span>
          {isStreaming && (
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                backgroundColor: 'var(--accent)',
                display: 'inline-block',
              }}
            />
          )}
        </div>

        <span style={{ color: 'var(--text-muted)', fontSize: '11px', fontFamily: 'var(--font-mono)' }}>
          {wordCount} words
        </span>
      </button>

      {isOpen && (
        <div
          style={{
            padding: '10px 14px',
            borderTop: '1px solid var(--border-subtle)',
            fontSize: '12.5px',
            lineHeight: 1.6,
            color: 'var(--text-secondary)',
            fontFamily: 'var(--font-mono)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            maxHeight: '340px',
            overflowY: 'auto',
            backgroundColor: 'var(--surface)',
          }}
        >
          {thinking || (
            <span style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>
              Synthesizing internal thought tokens...
            </span>
          )}
        </div>
      )}
    </div>
  );
}
