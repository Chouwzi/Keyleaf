import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAdmin } from '../api/AdminContext';
import type { AdminRoutePath } from '../api/types';
import {
  Badge,
  CustomButton,
  CustomTooltip,
  Icon,
  KeyleafLogo,
  cn,
  useBodyScrollLock,
  useOverlayFocus,
  type IconName,
} from '../ui';
import { formatTimestamp } from '../utils/format';

interface NavItem {
  path: AdminRoutePath;
  label: string;
  icon: IconName;
}

const NAV_ITEMS: readonly NavItem[] = [
  { path: '/', label: 'Overview', icon: 'overview' },
  { path: '/models', label: 'AI Models', icon: 'cpu' },
  { path: '/users', label: 'Users & Quotas', icon: 'users' },
  { path: '/content', label: 'Content & Audio', icon: 'folder' },
  { path: '/system', label: 'System & Logs', icon: 'settings' },
];

const ROUTE_TITLES: Record<AdminRoutePath, string> = {
  '/': 'Overview',
  '/models': 'AI Models',
  '/users': 'Users & Quotas',
  '/content': 'Content & Audio',
  '/system': 'System & Logs',
};

export interface AdminShellProps {
  route: AdminRoutePath;
  onNavigate: (route: AdminRoutePath) => void;
  activeDefaultModel?: string;
  children: ReactNode;
}

export function AdminShell({
  route,
  onNavigate,
  activeDefaultModel = 'gemini-flash-lite-latest',
  children,
}: AdminShellProps) {
  const { mode, adminUser, theme, toggleTheme, signOut, lastRefreshedAt, triggerRefresh } =
    useAdmin();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const mobileCloseRef = useRef<HTMLButtonElement | null>(null);

  const closeMobileNav = useCallback(() => {
    setMobileNavOpen(false);
  }, []);

  useOverlayFocus({
    open: mobileNavOpen,
    panelRef: mobileDrawerRef,
    initialFocusRef: mobileCloseRef,
    onDismiss: closeMobileNav,
  });

  useBodyScrollLock(mobileNavOpen);

  useEffect(() => {
    if (!mobileNavOpen || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(min-width: 1024px)');
    const handleChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setMobileNavOpen(false);
      }
    };
    const handleResize = () => {
      if (mq.matches) {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('resize', handleResize);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handleChange);
      return () => {
        window.removeEventListener('resize', handleResize);
        mq.removeEventListener('change', handleChange);
      };
    }
    mq.addListener(handleChange);
    return () => {
      window.removeEventListener('resize', handleResize);
      mq.removeListener(handleChange);
    };
  }, [mobileNavOpen]);

  const title = ROUTE_TITLES[route] ?? ROUTE_TITLES['/'];

  const handleSelectNav = (path: AdminRoutePath) => {
    onNavigate(path);
    setMobileNavOpen(false);
  };

  const renderNavLinks = (isCollapsed: boolean) => (
    <nav
      aria-label="Primary administration"
      className="kl-scroll-subtle flex flex-1 flex-col gap-1 overflow-y-auto px-2.5 py-3"
    >
      {NAV_ITEMS.map((item) => {
        const active = route === item.path;
        const navBtn = (
          <button
            type="button"
            aria-current={active ? 'page' : undefined}
            aria-label={isCollapsed ? item.label : undefined}
            onClick={() => handleSelectNav(item.path)}
            className={cn(
              'flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] border-0 px-3 text-left text-[13.5px] font-medium transition-colors duration-150',
              isCollapsed ? 'justify-center px-0' : 'gap-2.5',
            )}
            style={{
              backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
              color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
            }}
          >
            <Icon name={item.icon} size={18} className="shrink-0" />
            {!isCollapsed ? <span className="truncate">{item.label}</span> : null}
          </button>
        );

        return (
          <CustomTooltip
            key={item.path}
            content={item.label}
            placement="right"
            disabled={!isCollapsed}
            wrapperClassName="w-full"
          >
            {navBtn}
          </CustomTooltip>
        );
      })}
    </nav>
  );

  return (
    <div
      className="flex min-h-dvh w-full"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Desktop persistent collapsible sidebar */}
      <aside
        aria-label="Sidebar navigation"
        className={cn(
          'sticky top-0 hidden h-dvh shrink-0 flex-col transition-[width] duration-150 ease-out lg:flex',
          collapsed ? 'w-[72px]' : 'w-[240px]',
        )}
        style={{
          backgroundColor: 'var(--bg-sidebar)',
          borderRight: '1px solid var(--border-hairline)',
        }}
      >
        <div
          className={cn(
            'flex h-[56px] shrink-0 items-center px-4',
            collapsed ? 'justify-center px-2' : 'justify-between',
          )}
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <KeyleafLogo
            size={24}
            showWordmark={!collapsed}
            subtitle={!collapsed ? 'Operations Studio' : undefined}
          />
          {!collapsed ? (
            <Badge tone={mode === 'preview' ? 'warning' : 'accent'}>
              {mode === 'preview' ? 'Preview' : 'Admin'}
            </Badge>
          ) : null}
        </div>

        {renderNavLinks(collapsed)}

        <div
          className="flex shrink-0 flex-col gap-2 p-3"
          style={{ borderTop: '1px solid var(--border-hairline)' }}
        >
          {!collapsed ? (
            <div className="px-1.5">
              <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {adminUser?.displayName ?? 'Keyleaf Operator'}
              </div>
              <div className="truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                {adminUser?.email ?? 'admin@keyleaf.dev'}
              </div>
            </div>
          ) : null}
          <div className={cn('flex items-center gap-1', collapsed ? 'flex-col' : 'justify-between')}>
            <CustomTooltip
              content={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
              placement="right"
              disabled={!collapsed}
            >
              <CustomButton
                variant="ghost"
                visualSize="sm"
                onClick={toggleTheme}
                aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
              >
                <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
                {!collapsed ? <span>{theme === 'light' ? 'Dark' : 'Light'}</span> : null}
              </CustomButton>
            </CustomTooltip>
            <CustomTooltip content="Sign out" placement="right" disabled={!collapsed}>
              <CustomButton
                variant="ghost"
                visualSize="sm"
                onClick={signOut}
                aria-label="Sign out"
              >
                <Icon name="logout" size={15} />
                {!collapsed ? <span>Sign out</span> : null}
              </CustomButton>
            </CustomTooltip>
          </div>
        </div>
      </aside>

      {/* Mobile slide-over navigation drawer */}
      {mobileNavOpen ? (
        <div
          className="fixed inset-0 flex lg:hidden"
          style={{ zIndex: 'var(--z-drawer)' }}
        >
          <button
            type="button"
            tabIndex={-1}
            aria-label="Dismiss navigation menu"
            onClick={closeMobileNav}
            className="fixed inset-0 cursor-default border-0 p-0"
            style={{ backgroundColor: 'var(--scrim)' }}
          />
          <div
            ref={mobileDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Navigation menu"
            tabIndex={-1}
            className="relative z-10 flex h-full w-[272px] max-w-[84vw] flex-col outline-none"
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              borderRight: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div
              className="flex h-[56px] shrink-0 items-center justify-between px-4"
              style={{ borderBottom: '1px solid var(--border-hairline)' }}
            >
              <KeyleafLogo size={24} subtitle="Operations Studio" />
              <CustomButton
                ref={mobileCloseRef}
                variant="icon"
                visualSize="sm"
                aria-label="Close navigation menu"
                onClick={closeMobileNav}
              >
                <Icon name="x" size={17} />
              </CustomButton>
            </div>
            {renderNavLinks(false)}
            <div
              className="flex shrink-0 flex-col gap-2.5 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
              style={{ borderTop: '1px solid var(--border-hairline)' }}
            >
              <div className="flex items-center justify-between gap-2 px-1.5">
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {adminUser?.displayName ?? 'Keyleaf Operator'}
                  </div>
                  <div className="truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                    {adminUser?.email ?? 'admin@keyleaf.dev'}
                  </div>
                </div>
                <Badge tone={mode === 'preview' ? 'warning' : 'accent'}>
                  {mode === 'preview' ? 'Preview' : 'Admin'}
                </Badge>
              </div>
              <div className="flex items-center justify-between gap-1">
                <CustomButton variant="ghost" visualSize="sm" onClick={toggleTheme}>
                  <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
                  <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
                </CustomButton>
                <CustomButton variant="ghost" visualSize="sm" onClick={signOut}>
                  <Icon name="logout" size={15} />
                  <span>Sign out</span>
                </CustomButton>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="sticky top-0 flex h-[56px] shrink-0 flex-nowrap items-center justify-between gap-2 px-3 sm:px-4 lg:px-6"
          style={{
            zIndex: 'var(--z-sticky)',
            backgroundColor: 'var(--bg-canvas)',
            borderBottom: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
            <span className="inline-flex shrink-0 lg:hidden">
              <CustomButton
                variant="icon"
                visualSize="sm"
                aria-label="Open navigation menu"
                aria-expanded={mobileNavOpen}
                onClick={() => setMobileNavOpen(true)}
              >
                <Icon name="menu" size={18} />
              </CustomButton>
            </span>
            <span className="hidden shrink-0 lg:inline-flex">
              <CustomButton
                variant="icon"
                visualSize="sm"
                aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                onClick={() => setCollapsed((c) => !c)}
              >
                <Icon name="panel-left" size={17} />
              </CustomButton>
            </span>
            <h1 className="m-0 min-w-0 truncate text-[15.5px] font-semibold leading-[1.25] tracking-[-0.015em] text-balance sm:text-[16px]">
              {title}
            </h1>
          </div>

          <div className="flex shrink-0 flex-nowrap items-center gap-1.5 sm:gap-2">
            {mode === 'preview' ? (
              <Badge tone="warning" dot>
                <span className="sm:hidden">Preview</span>
                <span className="hidden sm:inline">Preview Mode</span>
              </Badge>
            ) : (
              <Badge tone="success" dot>
                <span className="sm:hidden">Online</span>
                <span className="hidden sm:inline">Server Online</span>
              </Badge>
            )}

            <span className="hidden xl:inline-flex">
              <CustomTooltip
                content="Active default Fast note model served to clients"
                placement="bottom"
                tapToggle
              >
                <button
                  type="button"
                  aria-label={`Default fast model: ${activeDefaultModel}`}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[6px] px-2.5 py-1 font-mono text-[11.5px] tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    border: '1px solid var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Icon name="sparkles" size={13} />
                  <span>{activeDefaultModel}</span>
                </button>
              </CustomTooltip>
            </span>

            <span className="hidden md:inline-flex">
              <CustomTooltip
                content="Last refreshed timestamp (UTC)"
                placement="bottom"
                tapToggle
              >
                <button
                  type="button"
                  aria-label={`Last refreshed ${formatTimestamp(lastRefreshedAt)} UTC`}
                  className="cursor-pointer border-0 bg-transparent p-0 font-mono text-[11.5px] whitespace-nowrap tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {formatTimestamp(lastRefreshedAt)} UTC
                </button>
              </CustomTooltip>
            </span>

            <CustomButton
              variant="outline"
              visualSize="sm"
              onClick={triggerRefresh}
              aria-label="Refresh view"
            >
              <Icon name="refresh" size={14} />
              <span className="hidden sm:inline">Refresh</span>
            </CustomButton>

            <span className="inline-flex shrink-0 lg:hidden">
              <CustomButton
                variant="icon"
                visualSize="sm"
                onClick={toggleTheme}
                aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
              >
                <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
              </CustomButton>
            </span>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] flex-1 px-3.5 py-4 sm:px-5 sm:py-5 lg:px-6 lg:py-6">
          {children}
        </main>
      </div>
    </div>
  );
}
