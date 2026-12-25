import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../packages/platform/web/src/styles/index.css';
import '../packages/agent-core/api/frontend/src/styles/theme.css';
import App from './App.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
