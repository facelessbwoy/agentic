import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';

// The docs portal ships global CSS, so each route is loaded on its own and
// navigation between them is a full page load.
const Route = window.location.pathname.startsWith('/docs')
  ? lazy(() => import('./docs/DocsRoute.tsx'))
  : window.location.pathname.startsWith('/apps')
    ? lazy(() => import('./pages/AppsPage.tsx'))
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
