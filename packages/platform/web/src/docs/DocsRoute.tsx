import { useEffect } from 'react';
import { App as DocsApp } from '@docs/App.tsx';
import '@docs/styles/theme.css';
import { loadTheme } from '../lib/storage.ts';

export default function DocsRoute() {
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', loadTheme());
  }, []);

  return (
    <>
      <nav style={{ display: 'flex', gap: 16, alignItems: 'center', padding: '8px 20px', fontSize: 13 }}>
        <a href="/">← Back to workspace</a>
        <a href="/apps">Apps &amp; Plugins</a>
      </nav>
      <DocsApp />
    </>
  );
}
