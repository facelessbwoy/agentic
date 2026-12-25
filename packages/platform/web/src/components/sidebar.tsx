import { Plus, MessageSquare, Trash2, Cpu, X } from 'lucide-react';
import type { SessionItem } from '../types/agent.ts';

export interface SidebarProps {
  readonly sessions: readonly SessionItem[];
  readonly currentSessionId: string;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNewSession: () => void;
  readonly onDeleteSession: (sessionId: string) => void;
  readonly onOpenExtensions: () => void;
  readonly isOpenMobile: boolean;
  readonly onCloseMobile: () => void;
}

export function Sidebar({
  sessions,
  currentSessionId,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  onOpenExtensions,
  isOpenMobile,
  onCloseMobile,
}: SidebarProps) {
  function formatTime(timestamp: number): string {
    const diffSec = Math.floor((Date.now() - timestamp) / 1000);
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  return (
    <aside className={`sidebar-container ${isOpenMobile ? 'sidebar-mobile-open' : ''}`}>
      {/* Sidebar Header */}
      <div className="sidebar-header">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
          <button
            type="button"
            onClick={onNewSession}
            className="flat-btn flat-btn-primary"
            style={{
              flex: 1,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              padding: '8px 12px',
              fontSize: '13px',
              fontWeight: 500,
            }}
          >
            <Plus size={15} />
            <span>New Session</span>
          </button>

          {/* Close button on mobile */}
          <button
            type="button"
            onClick={onCloseMobile}
            className="flat-btn flat-btn-secondary mobile-only-inline"
            style={{ marginLeft: 8, padding: 8 }}
            aria-label="Close sidebar"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Sessions List */}
      <div className="sidebar-sessions-list">
        <div
          style={{
            padding: '8px 12px 4px',
            fontSize: '11px',
            fontWeight: 600,
            color: 'var(--text-muted)',
            textTransform: 'uppercase',
            letterSpacing: '0.5px',
          }}
        >
          Recent Sessions
        </div>

        {sessions.length === 0 ? (
          <div style={{ padding: '16px 12px', fontSize: '12px', color: 'var(--text-muted)' }}>
            No sessions yet. Start a new prompt!
          </div>
        ) : (
          sessions.map((session) => {
            const isSelected = session.id === currentSessionId;
            return (
              <div
                key={session.id}
                className={`sidebar-session-item ${isSelected ? 'active' : ''}`}
                onClick={() => {
                  onSelectSession(session.id);
                  onCloseMobile();
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSelectSession(session.id);
                }}
              >
                <MessageSquare
                  size={14}
                  style={{
                    color: isSelected ? 'var(--accent)' : 'var(--text-muted)',
                    flexShrink: 0,
                    marginTop: 2,
                  }}
                />

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="sidebar-session-title">{session.title || 'Untitled Session'}</div>
                  <div className="sidebar-session-meta">
                    <span>{formatTime(session.lastActive)}</span>
                    <span>·</span>
                    <span>{session.turnCount || session.messages.length} turns</span>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteSession(session.id);
                  }}
                  className="sidebar-delete-btn"
                  title="Delete session"
                  aria-label="Delete session"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Sidebar Footer: Skills & Plugins */}
      <div className="sidebar-footer">
        <button
          type="button"
          onClick={onOpenExtensions}
          className="flat-btn flat-btn-secondary"
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            padding: '8px 12px',
            fontSize: '12.5px',
          }}
        >
          <Cpu size={14} style={{ color: 'var(--accent)' }} />
          <span>Skills & MCP Plugins</span>
        </button>
      </div>
    </aside>
  );
}
