import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { hasAndroidHostLink } from './bridge-client';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/scrollbars.css';
import './styles/editor.css';
import './styles/android-ui.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root mount element was not found.');
}

if (hasAndroidHostLink()) document.documentElement.setAttribute('data-android-ui', '');

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
