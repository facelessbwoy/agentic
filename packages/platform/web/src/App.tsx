import { useState, useEffect } from 'react';
import { AgentPage } from './pages/AgentPage.tsx';
import { App as DocsApp } from '@docs/App.tsx';
import '@docs/styles/theme.css';
import { getThemePreference, setThemePreference } from './lib/storage.ts';
import { Layers } from 'lucide-react';

export function App() {
  const [currentRoute, setCurrentRoute] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const pathname = window.location.pathname;
      if (pathname.startsWith('/docs')) return '/docs';
      // Fallback for search or hash params
      if (window.location.search.includes('route=docs')) return '/docs';
      return '/';
    }
    return '/';
  });

  const [theme, setTheme] = useState<'light' | 'dark'>(() => getThemePreference());

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    setThemePreference(theme);
  }, [theme]);

  // Handle browser back/forward buttons
  useEffect(() => {
    function handlePopState() {
      const pathname = window.location.pathname;
      if (pathname.startsWith('/docs')) {
        setCurrentRoute('/docs');
      } else {
        setCurrentRoute('/');
      }
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  function handleNavigate(route: string) {
    setCurrentRoute(route);
    if (typeof window !== 'undefined') {
      const targetUrl = route === '/docs' ? '/docs' : '/';
      window.history.pushState({}, '', targetUrl);
    }
  }

  function toggleTheme() {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  }

  const isDocs = currentRoute === '/docs' || currentRoute.startsWith('/docs');

  if (isDocs) {
    return (
      <div className="platform-app-root">
        {/* Navigation Return Banner */}
        <div
          style={{
            backgroundColor: 'var(--surface-sunken)',
            borderBottom: '1px solid var(--border-subtle)',
            padding: '6px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '12.5px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ color: 'var(--text-muted)' }}>Viewing:</span>
            <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
              Agent Core Documentation Portal
            </span>
          </div>

          <button
            type="button"
            onClick={() => handleNavigate('/')}
            className="flat-btn flat-btn-primary"
            style={{
              padding: '4px 12px',
              fontSize: '12px',
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Layers size={13} />
            <span>← Return to Agent Workspace</span>
          </button>
        </div>

        {/* Mounted Docs Portal */}
        <DocsApp />
      </div>
    );
  }

  return (
    <AgentPage
      currentRoute="/"
      onNavigate={handleNavigate}
      theme={theme}
      onToggleTheme={toggleTheme}
    />
  );
}

export default App;
