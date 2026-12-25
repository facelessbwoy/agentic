import { Moon, Sun, Terminal } from 'lucide-react';

export interface AppHeaderProps {
  readonly activeRoute: 'agent' | 'apps' | 'docs';
  readonly theme: 'light' | 'dark';
  readonly pendingPairingCount?: number;
  readonly onToggleTheme: () => void;
}

export function AppHeader(props: AppHeaderProps) {
  return (
    <header className="apps-header">
      <div className="apps-header-inner">
        <a href="/" className="apps-brand">
          <Terminal size={17} />
          <span>Agent</span>
        </a>

        <nav className="apps-nav" aria-label="Primary">
          <a
            href="/"
            className={props.activeRoute === 'agent' ? 'apps-nav-link active' : 'apps-nav-link'}
          >
            Agent
          </a>
          <a
            href="/apps"
            className={props.activeRoute === 'apps' ? 'apps-nav-link active' : 'apps-nav-link'}
          >
            Apps &amp; Plugins
            {props.pendingPairingCount && props.pendingPairingCount > 0 ? (
              <span className="apps-nav-count">{props.pendingPairingCount}</span>
            ) : null}
          </a>
          <a
            href="/docs"
            className={props.activeRoute === 'docs' ? 'apps-nav-link active' : 'apps-nav-link'}
          >
            Docs
          </a>
        </nav>

        <div className="apps-header-actions">
          <button
            type="button"
            className="btn"
            aria-label={props.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            onClick={props.onToggleTheme}
          >
            {props.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            <span>{props.theme === 'dark' ? 'Light' : 'Dark'}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
