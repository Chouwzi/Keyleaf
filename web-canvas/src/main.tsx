import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initPwaRuntime } from './shared/pwaLifecycle';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/scrollbars.css';
import './styles/editor.css';

initPwaRuntime();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root mount element was not found.');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
