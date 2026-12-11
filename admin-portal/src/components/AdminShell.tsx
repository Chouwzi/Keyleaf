import { useState, type ReactNode } from 'react';
import { useAdmin } from '../api/AdminContext';
import type { AdminRoutePath } from '../api/types';
import { Badge, CustomButton, Icon, KeyleafLogo, cn, type IconName } from '../ui';
import { formatTimestamp } from '../utils/format';

interface NavItem {
  path: AdminRoutePath;
  label: string;
  shortLabel: string;
  icon: IconName;
}

const NAV_ITEMS: readonly NavItem[] = [
  { path: '/', label: 'Overview', shortLabel: 'Overview', icon: 'overview' },
  { path: '/models', label: 'AI Models', shortLabel: 'Models', icon: 'cpu' },
  { path: '/users', label: 'Users & Quotas', shortLabel: 'Users', icon: 'users' },
  { path: '/content', label: 'Content & Audio', shortLabel: 'Content', icon: 'folder' },
  { path: '/system', label: 'System & Logs', shortLabel: 'System', icon: 'settings' },
];

const ROUTE_TITLES: Record<AdminRoutePath, { title: string; subtitle: string }> = {
  '/': {
    title: 'Overview',
    subtitle: 'Live operational usage, service mode balance, and storage health',
  },
  '/models': {
    title: 'AI Model Catalog',
    subtitle: 'Configure server-hosted note modes, defaults, and pricing',
  },
  '/users': {
    title: 'Users & Quotas',
    subtitle: 'Manage accounts, monthly allocations, and access status',
  },
  '/content': {
    title: 'Content & Audio Storage',
    subtitle: 'Inspect courses, rebalance lecture order, and clean unreferenced audio',
  },
  '/system': {
    title: 'System Settings & Logs',
    subtitle: 'Rate limits, allowed origins, provider health, and audit trail',
  },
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

  const meta = ROUTE_TITLES[route] ?? ROUTE_TITLES['/'];

  const handleSelectNav = (path: AdminRoutePath) => {
    onNavigate(path);
    setMobileNavOpen(false);
  };

  const renderNavLinks = (isCollapsed: boolean) => (
    <nav aria-label="Primary administration" className="flex flex-1 flex-col gap-1 px-2.5 py-3">
      {NAV_ITEMS.map((item) => {
        const active = route === item.path;
        return (
          <button
            key={item.path}
            type="button"
            aria-current={active ? 'page' : undefined}
            title={isCollapsed ? item.label : undefined}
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
          collapsed ? 'w-[72px]' : 'w-[244px]',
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
            <CustomButton
              variant="ghost"
              visualSize="sm"
              onClick={toggleTheme}
              aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
              title={theme === 'light' ? 'Dark theme' : 'Light theme'}
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
              {!collapsed ? <span>{theme === 'light' ? 'Dark' : 'Light'}</span> : null}
            </CustomButton>
            <CustomButton
              variant="ghost"
              visualSize="sm"
              onClick={signOut}
              aria-label="Sign out"
              title="Sign out"
            >
              <Icon name="logout" size={15} />
              {!collapsed ? <span>Sign out</span> : null}
            </CustomButton>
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
            onClick={() => setMobileNavOpen(false)}
            className="fixed inset-0 cursor-default border-0 p-0"
            style={{ backgroundColor: 'var(--scrim)' }}
          />
          <div
            className="relative z-10 flex h-full w-[264px] flex-col"
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              borderRight: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div
              className="flex h-[56px] items-center justify-between px-4"
              style={{ borderBottom: '1px solid var(--border-hairline)' }}
            >
              <KeyleafLogo size={24} subtitle="Operations Studio" />
              <CustomButton
                variant="icon"
                visualSize="sm"
                aria-label="Close navigation menu"
                onClick={() => setMobileNavOpen(false)}
              >
                <Icon name="x" size={17} />
              </CustomButton>
            </div>
            {renderNavLinks(false)}
            <div
              className="flex items-center justify-between p-3"
              style={{ borderTop: '1px solid var(--border-hairline)' }}
            >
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
      ) : null}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="sticky top-0 flex min-h-[56px] shrink-0 flex-wrap items-center justify-between gap-3 px-4 py-2 lg:px-6"
          style={{
            zIndex: 'var(--z-sticky)',
            backgroundColor: 'var(--bg-canvas)',
            borderBottom: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <CustomButton
              variant="icon"
              visualSize="sm"
              className="lg:hidden"
              aria-label="Open navigation menu"
              onClick={() => setMobileNavOpen(true)}
            >
              <Icon name="menu" size={18} />
            </CustomButton>
            <CustomButton
              variant="icon"
              visualSize="sm"
              className="hidden lg:inline-flex"
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              onClick={() => setCollapsed((c) => !c)}
            >
              <Icon name="panel-left" size={17} />
            </CustomButton>
            <div className="min-w-0">
              <h1 className="m-0 truncate text-[16px] font-semibold leading-[1.25] tracking-[-0.015em]">
                {meta.title}
              </h1>
              <p
                className="m-0 hidden truncate text-[12px] leading-[1.3] sm:block"
                style={{ color: 'var(--text-secondary)' }}
              >
                {meta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {mode === 'preview' ? (
              <Badge tone="warning" dot>
                Preview Mode
              </Badge>
            ) : (
              <Badge tone="success" dot>
                Server Online
              </Badge>
            )}

            <span
              className="hidden items-center gap-1.5 rounded-[6px] px-2.5 py-1 font-mono text-[11.5px] tabular-nums xl:inline-flex"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
              title="Active default note model"
            >
              <Icon name="sparkles" size={13} />
              <span>{activeDefaultModel}</span>
            </span>

            <span
              className="hidden font-mono text-[11.5px] tabular-nums md:inline"
              style={{ color: 'var(--text-muted)' }}
              title="Last synced timestamp (UTC)"
            >
              {formatTimestamp(lastRefreshedAt)} UTC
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

            <CustomButton
              variant="icon"
              visualSize="sm"
              onClick={toggleTheme}
              aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
              className="lg:hidden"
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
            </CustomButton>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-5 lg:px-6 lg:py-6">
          {children}
        </main>
      </div>
    </div>
  );
}
