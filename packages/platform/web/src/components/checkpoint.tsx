import { Save, Check } from 'lucide-react';

export interface CheckpointProps {
  readonly turnNumber: number;
  readonly onResume?: () => void;
}

export function Checkpoint({ turnNumber, onResume }: CheckpointProps) {
  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '3px 8px',
        backgroundColor: 'var(--surface-sunken)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        fontSize: '11px',
        color: 'var(--text-muted)',
        margin: '4px 0',
      }}
    >
      <Save size={11} style={{ color: 'var(--accent)' }} />
      <span>Turn {turnNumber} checkpoint saved</span>
      <Check size={11} style={{ color: 'var(--success)' }} />
      {onResume && (
        <button
          type="button"
          onClick={onResume}
          className="flat-btn flat-btn-secondary"
          style={{ padding: '2px 6px', fontSize: '10.5px', marginLeft: 4 }}
        >
          Resume from here
        </button>
      )}
    </div>
  );
}
