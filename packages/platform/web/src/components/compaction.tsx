import { Minimize2 } from 'lucide-react';
import type { CompactionItem } from '../types/agent.ts';

export interface CompactionProps {
  readonly compaction: CompactionItem;
}

export function Compaction({ compaction }: CompactionProps) {
  const isMicro = compaction.tier === 'micro';

  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 10px',
        backgroundColor: 'var(--surface-sunken)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        fontSize: '11.5px',
        color: 'var(--text-secondary)',
        margin: '6px 0',
      }}
    >
      <Minimize2 size={12} style={{ color: 'var(--accent)' }} />
      <span>
        <strong>{isMicro ? 'Micro-compaction' : 'Auto-compaction'}:</strong> Saved{' '}
        <span style={{ color: 'var(--success)', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>
          {compaction.tokensSaved.toLocaleString()}
        </span>{' '}
        tokens
      </span>
      {compaction.summaryText && (
        <span style={{ color: 'var(--text-muted)' }}>({compaction.summaryText})</span>
      )}
    </div>
  );
}
