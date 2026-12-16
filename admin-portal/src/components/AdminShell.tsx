import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAdmin, type AdminThemePreference } from '../api/AdminContext';
import type { AdminRoutePath } from '../api/types';
import type { AdminNavigateFn } from '../router';
import {
  Badge,
  CustomButton,
  CustomTooltip,
  Icon,
  KeyleafLogo,
  SegmentedControl,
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
  { path: '/usage', label: 'Usage & Cache', icon: 'activity' },
  { path: '/models', label: 'AI & Keys', icon: 'cpu' },
  { path: '/users', label: 'Users & Quotas', icon: 'users' },
  { path: '/content', label: 'Content & Audio', icon: 'folder' },
  { path: '/system', label: 'System & Logs', icon: 'settings' },
];

const ROUTE_TITLES: Record<AdminRoutePath, string> = {
  '/': 'Overview',
  '/usage': 'Usage & Cache',
  '/models': 'AI & Keys',
  '/users': 'Users & Quotas',
  '/content': 'Content & Audio',
  '/system': 'System & Logs',
};

const APPEARANCE_OPTIONS: ReadonlyArray<{ value: AdminThemePreference; label: string }> = [
  { value: 'system', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

function getInitials(displayName?: string | null, email?: string | null): string {
  const source = (displayName || email || 'KL').trim();
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export interface AdminShellProps {
  route: AdminRoutePath;
  onNavigate: AdminNavigateFn;
  activeDefaultModel?: string;
  children: ReactNode;
}

export function AdminShell({
  route,
  onNavigate,
  activeDefaultModel = 'gemini-flash-lite-latest',
  children,
}: AdminShellProps) {
  const {
    mode,
    adminUser,
    theme,
    themePreference,
    setThemePreference,
    toggleTheme,
    signOut,
    lastRefreshedAt,
    triggerRefresh,
  } = useAdmin();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const mobileCloseRef = useRef<HTMLButtonElement | null>(null);
  const accountWrapRef = useRef<HTMLDivElement | null>(null);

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
    if (!accountMenuOpen || typeof document === 'undefined') return;
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (target && accountWrapRef.current?.contains(target)) return;
      setAccountMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAccountMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [accountMenuOpen]);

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
  const initials = getInitials(adminUser?.displayName, adminUser?.email);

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
              'flex min-h-[44px] w-full cursor-pointer items-center rounded-[9px] border-0 px-3 text-left text-[13.5px] font-medium transition-colors duration-150',
              isCollapsed ? 'justify-center px-0' : 'gap-2.5',
              !active && 'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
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
      {/* Desktop persistent collapsible sidebar — navigation only (Apple HIG sidebars.md) */}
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

        {!collapsed ? (
          <div
            className="shrink-0 px-4 py-3 text-[11.5px]"
            style={{
              borderTop: '1px solid var(--border-hairline)',
              color: 'var(--text-muted)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate">Keyleaf Studio</span>
              <span className="font-mono tabular-nums">
                {adminUser?.serviceVersion ? `v${adminUser.serviceVersion}` : 'Live'}
              </span>
            </div>
          </div>
        ) : null}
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
            className="kl-backdrop-blur fixed inset-0 cursor-default border-0 p-0"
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
                  <span>Sign Out</span>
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
            backgroundColor: 'var(--bg-card)',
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
                content="Active default Fast note model. Click to manage models and defaults."
                placement="bottom"
              >
                <CustomButton
                  variant="secondary"
                  visualSize="xs"
                  onClick={() => onNavigate('/models', 'catalog')}
                  aria-label={`Default fast model: ${activeDefaultModel}. Open AI & Keys`}
                >
                  <Icon name="sparkles" size={13} />
                  <span className="font-mono text-[11.5px] tabular-nums">{activeDefaultModel}</span>
                </CustomButton>
              </CustomTooltip>
            </span>

            <CustomTooltip
              content={`Last refreshed ${formatTimestamp(lastRefreshedAt)} UTC`}
              placement="bottom"
            >
              <CustomButton
                variant="outline"
                visualSize="sm"
                onClick={triggerRefresh}
                aria-label={`Refresh view (last refreshed ${formatTimestamp(lastRefreshedAt)} UTC)`}
              >
                <Icon name="refresh" size={14} />
                <span className="hidden sm:inline">Refresh</span>
              </CustomButton>
            </CustomTooltip>

            {/* Top-right Operator Account & Appearance popover */}
            <div ref={accountWrapRef} className="relative inline-flex shrink-0">
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={accountMenuOpen}
                aria-label="Operator account and appearance"
                onClick={() => setAccountMenuOpen((open) => !open)}
                className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-2 rounded-[9px] border-0 bg-transparent px-1.5 transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <span
                  className="inline-flex size-8 items-center justify-center rounded-full text-[12px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  {initials}
                </span>
                <span className="hidden max-w-[132px] truncate text-[12.5px] font-medium md:inline">
                  {adminUser?.displayName ?? 'Operator'}
                </span>
                <span className="hidden md:inline-flex" style={{ color: 'var(--text-secondary)' }}>
                  <Icon name="chevron-down" size={14} />
                </span>
              </button>

              {accountMenuOpen ? (
                <div
                  role="menu"
                  aria-label="Account and appearance options"
                  className="kl-modal-enter absolute right-0 top-[calc(100%+6px)] w-[272px] rounded-[12px] p-3"
                  style={{
                    zIndex: 'var(--z-popover)',
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                    boxShadow: 'var(--shadow-popover)',
                  }}
                >
                  <div
                    className="pb-3"
                    style={{ borderBottom: '1px solid var(--border-hairline)' }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {adminUser?.displayName ?? 'Keyleaf Operator'}
                      </span>
                      <Badge tone={mode === 'preview' ? 'warning' : 'accent'}>
                        {mode === 'preview' ? 'Preview' : 'Admin'}
                      </Badge>
                    </div>
                    <div className="mt-0.5 truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      {adminUser?.email ?? 'admin@keyleaf.dev'}
                    </div>
                    <div
                      className="mt-1.5 font-mono text-[11px] tabular-nums"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Synced {formatTimestamp(lastRefreshedAt)} UTC
                    </div>
                  </div>

                  <div
                    className="py-3"
                    style={{ borderBottom: '1px solid var(--border-hairline)' }}
                  >
                    <div
                      className="mb-2 text-[11.5px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Appearance
                    </div>
                    <SegmentedControl<AdminThemePreference>
                      ariaLabel="Appearance preference"
                      fullWidth
                      size="sm"
                      value={themePreference}
                      onChange={setThemePreference}
                      options={APPEARANCE_OPTIONS}
                    />
                  </div>

                  <div className="pt-2">
                    <CustomButton
                      variant="ghost"
                      visualSize="sm"
                      className="w-full justify-start"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        signOut();
                      }}
                    >
                      <Icon name="logout" size={15} />
                      <span>Sign Out</span>
                    </CustomButton>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] flex-1 px-3.5 py-4 sm:px-5 sm:py-5 lg:px-6 lg:py-6">
          {children}
        </main>
      </div>
    </div>
  );
}
