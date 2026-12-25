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
      <a href="/" style={{ display: 'block', padding: '8px 20px', fontSize: 13 }}>
        ← Back to workspace
      </a>
      <DocsApp />
    </>
  );
}
