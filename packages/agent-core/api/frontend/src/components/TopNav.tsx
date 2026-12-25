import { Menu, Moon, Search, Sun, X } from 'lucide-react';
import type { DocsSourceMode } from '../lib/docsLoader.ts';

export interface TopNavProps {
  readonly theme: 'light' | 'dark';
  readonly sourceMode: DocsSourceMode;
  readonly mobileNavOpen: boolean;
  readonly onToggleMobileNav: () => void;
  readonly onToggleTheme: () => void;
  readonly onOpenSearch: () => void;
  readonly onNavigateHome: () => void;
}

export function TopNav({
  theme,
  sourceMode,
  mobileNavOpen,
  onToggleMobileNav,
  onToggleTheme,
  onOpenSearch,
  onNavigateHome,
}: TopNavProps) {
  return (
    <header className="topnav">
      <div className="topnav-left">
        <button
          type="button"
          className="menu-toggle-btn"
          onClick={onToggleMobileNav}
          aria-label={mobileNavOpen ? 'Close navigation' : 'Open navigation'}
        >
          {mobileNavOpen ? <X size={18} /> : <Menu size={18} />}
        </button>

        <button
          type="button"
          className="brand-link"
          onClick={onNavigateHome}
          aria-label="Agent Core API home"
        >
          <span className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <rect x="2" y="2" width="5" height="5" rx="1" fill="currentColor" />
              <rect x="9" y="2" width="5" height="5" rx="1" fill="currentColor" opacity="0.65" />
              <rect x="2" y="9" width="5" height="5" rx="1" fill="currentColor" opacity="0.65" />
              <rect x="9" y="9" width="5" height="5" rx="1" fill="currentColor" />
            </svg>
          </span>
          <span className="brand-title">Agent Core</span>
          <span className="brand-divider" aria-hidden="true" />
          <span className="brand-subtitle">API Reference</span>
        </button>
      </div>

      <div className="topnav-center">
        <button
          type="button"
          className="search-trigger"
          onClick={onOpenSearch}
          aria-label="Search documentation"
        >
          <span className="search-trigger-left">
            <Search size={15} strokeWidth={2} aria-hidden="true" />
            <span>Search docs...</span>
          </span>
          <kbd className="kbd-hint">Ctrl K</kbd>
        </button>
      </div>

      <div className="topnav-right">
        <span className="source-badge">
          {sourceMode === 'live-api' ? 'Live Markdown' : 'v0.1 Reference'}
        </span>

        <button
          type="button"
          className="theme-toggle-btn"
          onClick={onToggleTheme}
          aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
          title={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
        >
          {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
        </button>
      </div>
    </header>
  );
}
