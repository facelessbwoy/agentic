import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';

// Load each route separately so the docs portal's global CSS does not clash
// with the chat workspace styles.
const Route = window.location.pathname.startsWith('/docs')
  ? lazy(() => import('../packages/platform/web/src/docs/DocsRoute.tsx'))
  : window.location.pathname.startsWith('/apps')
    ? lazy(() => import('../packages/platform/web/src/pages/AppsPage.tsx'))
    : lazy(() => import('./App.tsx'));

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <Suspense fallback={null}>
        <Route />
      </Suspense>
    </StrictMode>,
  );
}
