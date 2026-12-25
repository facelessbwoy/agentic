import { Menu, Bot, BarChart3, Sun, Moon, BookOpen, Layers } from 'lucide-react';

export interface HeaderProps {
  readonly currentRoute: string;
  readonly onNavigate: (route: string) => void;
  readonly onToggleMobileSidebar: () => void;
  readonly isInspectorOpen: boolean;
  readonly onToggleInspector: () => void;
  readonly theme: 'light' | 'dark';
  readonly onToggleTheme: () => void;
}

export function Header({
  currentRoute,
  onNavigate,
  onToggleMobileSidebar,
  isInspectorOpen,
  onToggleInspector,
  theme,
  onToggleTheme,
}: HeaderProps) {
  const isDocs = currentRoute === '/docs' || currentRoute.startsWith('/docs/');

  return (
    <header className="app-header">
      <div className="header-left">
        <button
          type="button"
          onClick={onToggleMobileSidebar}
          className="flat-btn flat-btn-secondary mobile-only-inline"
          style={{ padding: '6px 8px' }}
          aria-label="Toggle navigation menu"
        >
          <Menu size={16} />
        </button>

        <div
          onClick={() => onNavigate('/')}
          role="button"
          tabIndex={0}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            cursor: 'pointer',
            userSelect: 'none',
          }}
        >
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--accent)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#FFFFFF',
            }}
          >
            <Bot size={17} />
          </div>
          <span style={{ fontWeight: 600, fontSize: '15px', letterSpacing: '-0.2px' }}>
            Harness Agent
          </span>
        </div>

        {/* Clean Google-styled tabs */}
        <nav style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 16 }}>
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className={`flat-btn ${!isDocs ? 'flat-btn-primary' : 'flat-btn-secondary'}`}
            style={{
              padding: '5px 12px',
              fontSize: '12.5px',
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Layers size={13} />
            <span>Agent Workspace</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('/docs')}
            className={`flat-btn ${isDocs ? 'flat-btn-primary' : 'flat-btn-secondary'}`}
            style={{
              padding: '5px 12px',
              fontSize: '12.5px',
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <BookOpen size={13} />
            <span>Documentation</span>
          </button>
        </nav>
      </div>

      <div className="header-right">
        {/* Telemetry Inspector Toggle */}
        <button
          type="button"
          onClick={onToggleInspector}
          className={`flat-btn ${isInspectorOpen ? 'flat-btn-primary' : 'flat-btn-secondary'}`}
          style={{
            padding: '6px 10px',
            fontSize: '12px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
          }}
          title="Toggle telemetry inspector"
        >
          <BarChart3 size={14} />
          <span className="desktop-only-inline">Telemetry</span>
        </button>

        {/* Theme Toggle */}
        <button
          type="button"
          onClick={onToggleTheme}
          className="flat-btn flat-btn-secondary"
          style={{ padding: '6px 8px' }}
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
          title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
        >
          {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </div>
    </header>
  );
}
