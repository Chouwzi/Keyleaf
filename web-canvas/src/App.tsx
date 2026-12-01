import { useEffect, useState } from 'react';
import type { AppTheme } from './bridge-client/types';

function ThemeIcon({ theme }: { theme: AppTheme }) {
  if (theme === 'dark') {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
      </svg>
    );
  }
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79Z" />
    </svg>
  );
}

export function App() {
  const [theme, setTheme] = useState<AppTheme>('light');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const nextTheme: AppTheme = theme === 'light' ? 'dark' : 'light';

  return (
    <div
      className="flex h-dvh flex-col"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
        paddingLeft: 'env(safe-area-inset-left)',
        paddingRight: 'env(safe-area-inset-right)',
      }}
    >
      <header
        className="flex h-[52px] shrink-0 items-center justify-between px-4"
        style={{
          backgroundColor: 'var(--bg-sidebar)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <span className="text-[14px] font-semibold">Lecture Notes</span>
        <button
          type="button"
          onClick={() => setTheme(nextTheme)}
          aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-2 rounded-lg px-3 text-[14px] font-medium transition-transform duration-150 active:scale-[0.98]"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-strong)',
          }}
        >
          <ThemeIcon theme={theme} />
          <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
        </button>
      </header>

      <main className="flex flex-1 items-center justify-center px-6">
        <section className="flex max-w-[420px] flex-col items-center text-center">
          <h1 className="text-[24px] font-semibold leading-[1.25] text-balance">
            Ready for your first lecture
          </h1>
          <p
            className="mt-2 text-[15px] leading-[1.6] text-pretty"
            style={{ color: 'var(--text-secondary)' }}
          >
            Your notes and audio stay saved on this tablet.
          </p>
          <button
            type="button"
            className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-lg px-5 text-[14px] font-medium transition-transform duration-150 active:scale-[0.98]"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--on-accent)',
            }}
          >
            New Course
          </button>
        </section>
      </main>
    </div>
  );
}
