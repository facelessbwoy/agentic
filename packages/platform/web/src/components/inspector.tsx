import { BarChart3, Database, Sparkles, Layers, X, ShieldCheck } from 'lucide-react';
import type { SessionItem, ModelItem } from '../types/agent.ts';

export interface InspectorProps {
  readonly session: SessionItem;
  readonly models: readonly ModelItem[];
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly skillsCount?: number;
  readonly pluginsCount?: number;
}

export function Inspector({
  session,
  models,
  isOpen,
  onClose,
  skillsCount = 0,
  pluginsCount = 0,
}: InspectorProps) {
  if (!isOpen) return null;

  const currentModel = models.find((m) => m.id === session.model);
  const contextMax = currentModel?.contextWindow || 128_000;
  const contextPercent = Math.min(100, Math.round((session.totalTokens / contextMax) * 100));

  return (
    <aside className="inspector-container">
      <div className="inspector-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <BarChart3 size={15} style={{ color: 'var(--accent)' }} />
          <span style={{ fontWeight: 600, fontSize: '13px' }}>Session Telemetry</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flat-btn flat-btn-secondary"
          style={{ padding: 4 }}
          aria-label="Close inspector"
        >
          <X size={14} />
        </button>
      </div>

      <div className="inspector-body">
        {/* Context Window Fill Bar */}
        <div className="inspector-section">
          <div className="inspector-section-title">Context Window Utilization</div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: '12px',
              fontFamily: 'var(--font-mono)',
              marginBottom: 6,
            }}
          >
            <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
              {session.totalTokens.toLocaleString()} tokens
            </span>
            <span style={{ color: 'var(--text-muted)' }}>
              {contextMax >= 1_000_000
                ? `${(contextMax / 1_000_000).toFixed(0)}M max`
                : `${Math.round(contextMax / 1000)}k max`}
            </span>
          </div>

          <div
            style={{
              width: '100%',
              height: 8,
              backgroundColor: 'var(--surface-sunken)',
              borderRadius: 'var(--radius-sm)',
              overflow: 'hidden',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div
              style={{
                width: `${contextPercent}%`,
                height: '100%',
                backgroundColor:
                  contextPercent > 85
                    ? 'var(--error)'
                    : contextPercent > 65
                      ? 'var(--warning)'
                      : 'var(--accent)',
                transition: 'width 0.3s ease',
              }}
            />
          </div>

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: '11px',
              color: 'var(--text-muted)',
              marginTop: 4,
            }}
          >
            <span>{contextPercent}% utilized</span>
            {contextPercent > 70 && (
              <span style={{ color: 'var(--warning)' }}>Compaction active</span>
            )}
          </div>
        </div>

        {/* Token Breakdown */}
        <div className="inspector-section">
          <div className="inspector-section-title">Token Usage Breakdown</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div
              style={{
                padding: '8px 10px',
                backgroundColor: 'var(--surface-sunken)',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Prompt Tokens</div>
              <div
                style={{
                  fontSize: '14px',
                  fontWeight: 600,
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--text-primary)',
                  marginTop: 2,
                }}
              >
                {session.promptTokens.toLocaleString()}
              </div>
            </div>

            <div
              style={{
                padding: '8px 10px',
                backgroundColor: 'var(--surface-sunken)',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Completion Tokens</div>
              <div
                style={{
                  fontSize: '14px',
                  fontWeight: 600,
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--text-primary)',
                  marginTop: 2,
                }}
              >
                {session.completionTokens.toLocaleString()}
              </div>
            </div>
          </div>
        </div>

        {/* Engine Parameters */}
        <div className="inspector-section">
          <div className="inspector-section-title">Active Configuration</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '12px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: 'var(--text-secondary)' }}>Model</span>
              <span className="pill-badge pill-neutral" style={{ fontFamily: 'var(--font-mono)' }}>
                {session.model}
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: 'var(--text-secondary)' }}>Reasoning Effort</span>
              <span className="pill-badge pill-neutral">{session.reasoningEffort}</span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: 'var(--text-secondary)' }}>Session ID</span>
              <span
                style={{
                  fontSize: '11px',
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--text-muted)',
                  maxWidth: '140px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={session.id}
              >
                {session.id}
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: 'var(--text-secondary)' }}>Turns Executed</span>
              <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                {session.turnCount || session.messages.length}
              </span>
            </div>
          </div>
        </div>

        {/* Installed Extensions */}
        <div className="inspector-section">
          <div className="inspector-section-title">Extensions Loaded</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sparkles size={13} style={{ color: 'var(--accent)' }} />
                <span>Domain Skills</span>
              </div>
              <span className="pill-badge pill-neutral">{skillsCount} loaded</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Layers size={13} style={{ color: 'var(--accent)' }} />
                <span>MCP Plugins</span>
              </div>
              <span className="pill-badge pill-neutral">{pluginsCount} active</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Database size={13} style={{ color: 'var(--success)' }} />
                <span>State Storage</span>
              </div>
              <span className="pill-badge pill-done">CheckpointStore</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldCheck size={13} style={{ color: 'var(--accent)' }} />
                <span>Agent Protocol</span>
              </div>
              <span className="pill-badge pill-neutral">OpenAI SSE + agent.*</span>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
