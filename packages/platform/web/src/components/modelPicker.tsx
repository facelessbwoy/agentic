import { useState, useRef, useEffect } from 'react';
import { ChevronDown, Sparkles, Check } from 'lucide-react';
import type { ModelItem } from '../types/agent.ts';

export interface ModelPickerProps {
  readonly models: readonly ModelItem[];
  readonly selectedModelId: string;
  readonly onSelectModel: (modelId: string) => void;
  readonly disabled?: boolean;
}

export function ModelPicker({
  models,
  selectedModelId,
  onSelectModel,
  disabled = false,
}: ModelPickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const selectedModel = models.find((m) => m.id === selectedModelId) || {
    id: selectedModelId,
    displayName: selectedModelId,
    provider: 'default',
    capabilities: { streaming: true, tools: true, vision: false, reasoning: false },
  };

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

  function formatContextWindow(tokens?: number): string {
    if (!tokens) return '';
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(0)}M ctx`;
    return `${Math.round(tokens / 1000)}k ctx`;
  }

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
        }}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
      >
        <Sparkles size={13} style={{ color: 'var(--accent)' }} />
        <span>{selectedModel.displayName || selectedModel.id}</span>
        <ChevronDown size={12} style={{ color: 'var(--text-muted)' }} />
      </button>

      {isOpen && (
        <div
          role="listbox"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 6px)',
            left: 0,
            width: '280px',
            maxHeight: '320px',
            overflowY: 'auto',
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
            Available Models
          </div>

          {models.length === 0 ? (
            <div style={{ padding: '8px', fontSize: '12px', color: 'var(--text-muted)' }}>
              Loading models...
            </div>
          ) : (
            models.map((model) => {
              const isSelected = model.id === selectedModelId;
              return (
                <button
                  type="button"
                  key={model.id}
                  onClick={() => {
                    onSelectModel(model.id);
                    setIsOpen(false);
                  }}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    padding: '8px 10px',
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
                      {model.displayName}
                    </span>
                    {isSelected && <Check size={14} style={{ color: 'var(--accent)' }} />}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '11px' }}>
                    <span style={{ color: 'var(--text-muted)' }}>{model.provider}</span>
                    {model.contextWindow && (
                      <span className="pill-badge pill-neutral" style={{ fontSize: '10px', padding: '1px 5px' }}>
                        {formatContextWindow(model.contextWindow)}
                      </span>
                    )}
                    {model.capabilities.reasoning && (
                      <span
                        className="pill-badge pill-neutral"
                        style={{ fontSize: '10px', padding: '1px 5px', color: 'var(--accent)' }}
                      >
                        reasoning
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
