import { useState, useRef, useEffect } from 'react';
import { ChevronDown, Brain, Check } from 'lucide-react';
import type { ReasoningEffort } from '../types/agent.ts';

export interface ReasoningPickerProps {
  readonly value: ReasoningEffort;
  readonly onChange: (effort: ReasoningEffort) => void;
  readonly disabled?: boolean;
}

const EFFORTS: { id: ReasoningEffort; label: string; desc: string }[] = [
  { id: 'none', label: 'None', desc: 'Fastest generation, no internal reasoning tokens' },
  { id: 'low', label: 'Low', desc: 'Brief internal rationale before actions' },
  { id: 'medium', label: 'Medium', desc: 'Balanced thought depth for complex tool loops' },
  { id: 'high', label: 'High', desc: 'Deep thorough reasoning for difficult logic' },
  { id: 'auto', label: 'Auto', desc: 'Dynamically adjusted based on task difficulty' },
];

export function ReasoningPicker({
  value,
  onChange,
  disabled = false,
}: ReasoningPickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    }
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [isOpen]);

  const current = EFFORTS.find((e) => e.id === value) || EFFORTS[2];

  return (
    <div ref={dropdownRef} style={{ position: 'relative', display: 'inline-block' }}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setIsOpen(!isOpen)}
        className="flat-btn flat-btn-secondary"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          fontSize: '12px',
          fontWeight: 500,
          padding: '6px 10px',
          opacity: disabled ? 0.6 : 1,
        }}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
      >
        <Brain size={13} style={{ color: 'var(--text-secondary)' }} />
        <span>Reasoning: {current.label}</span>
        <ChevronDown size={12} style={{ color: 'var(--text-muted)' }} />
      </button>

      {isOpen && !disabled && (
        <div
          role="listbox"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 6px)',
            left: 0,
            width: '240px',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius-md)',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.1)',
            zIndex: 100,
            padding: '4px',
          }}
        >
          <div
            style={{
              padding: '6px 8px',
              fontSize: '11px',
              fontWeight: 600,
              color: 'var(--text-muted)',
              textTransform: 'uppercase',
              letterSpacing: '0.5px',
            }}
          >
            Reasoning Effort
          </div>

          {EFFORTS.map((effort) => {
            const isSelected = effort.id === value;
            return (
              <button
                type="button"
                key={effort.id}
                onClick={() => {
                  onChange(effort.id);
                  setIsOpen(false);
                }}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  padding: '7px 10px',
                  borderRadius: 'var(--radius-sm)',
                  border: 'none',
                  background: isSelected ? 'var(--surface-sunken)' : 'transparent',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
                onMouseEnter={(e) => {
                  if (!isSelected) e.currentTarget.style.backgroundColor = 'var(--surface-hover)';
                }}
                onMouseLeave={(e) => {
                  if (!isSelected) e.currentTarget.style.backgroundColor = 'transparent';
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span
                    style={{
                      fontSize: '12.5px',
                      fontWeight: isSelected ? 600 : 400,
                      color: 'var(--text-primary)',
                    }}
                  >
                    {effort.label}
                  </span>
                  {isSelected && <Check size={14} style={{ color: 'var(--accent)' }} />}
                </div>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{effort.desc}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
