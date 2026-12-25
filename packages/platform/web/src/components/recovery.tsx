import { RefreshCw, AlertTriangle, ShieldCheck } from 'lucide-react';
import type { RecoveryItem } from '../types/agent.ts';

export interface RecoveryProps {
  readonly recovery: RecoveryItem;
}

export function Recovery({ recovery }: RecoveryProps) {
  const isMaxTokens = recovery.kind === 'max_tokens';
  const isFallback = recovery.kind === 'model_fallback';

  const label = isMaxTokens
    ? 'Max tokens reached: continuing generation seamlessly'
    : isFallback
      ? `Model fallback invoked (attempt ${recovery.attempt})`
      : `Reactive context compaction triggered (attempt ${recovery.attempt})`;

  const Icon = isFallback ? AlertTriangle : isMaxTokens ? RefreshCw : ShieldCheck;

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 12px',
        backgroundColor: 'var(--surface-sunken)',
        border: '1px solid var(--border-subtle)',
        borderLeft: '3px solid var(--warning)',
        borderRadius: 'var(--radius-sm)',
        fontSize: '12px',
        color: 'var(--text-secondary)',
        margin: '6px 0',
      }}
    >
      <Icon size={14} style={{ color: 'var(--warning)', flexShrink: 0 }} />
      <div>
        <span>{label}</span>
        {recovery.detail && (
          <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: 2 }}>
            {recovery.detail}
          </div>
        )}
      </div>
    </div>
  );
}
