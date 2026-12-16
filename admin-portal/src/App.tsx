import { useState } from 'react';
import { AdminProvider, useAdmin, type AdminSessionMode } from './api/AdminContext';
import type { AdminDataSource } from './api/adminApiClient';
import type { AdminRoutePath } from './api/types';
import { AdminShell } from './components/AdminShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ContentPage } from './pages/ContentPage';
import { LoginPage } from './pages/LoginPage';
import { ModelsPage } from './pages/ModelsPage';
import { OverviewPage } from './pages/OverviewPage';
import { SystemPage } from './pages/SystemPage';
import { UsagePage } from './pages/UsagePage';
import { UsersPage } from './pages/UsersPage';
import { useAdminRouter } from './router';
import { ToastProvider, ToastViewport } from './ui';

export interface AppProps {
  initialMode?: AdminSessionMode;
  initialRoute?: AdminRoutePath;
  initialTab?: string | null;
  dataSourceOverride?: AdminDataSource;
  fetchImpl?: typeof fetch;
}

function AdminPortalContent({
  initialRoute,
  initialTab,
}: Readonly<{ initialRoute?: AdminRoutePath; initialTab?: string | null }>) {
  const { mode } = useAdmin();
  const { route, tab, navigate, setTab } = useAdminRouter(initialRoute, initialTab);
  const [activeDefaultModel, setActiveDefaultModel] = useState('gemini-flash-lite-latest');

  if (mode === 'signed_out') {
    return <LoginPage />;
  }

  return (
    <ErrorBoundary onReset={() => navigate('/')}>
      <AdminShell
        route={route}
        onNavigate={navigate}
        activeDefaultModel={activeDefaultModel}
      >
        {route === '/' ? (
          <OverviewPage onNavigate={navigate} onDefaultsLoaded={setActiveDefaultModel} />
        ) : null}
        {route === '/usage' ? <UsagePage activeTab={tab} onTabChange={setTab} /> : null}
        {route === '/models' ? (
          <ModelsPage
            activeTab={tab}
            onTabChange={setTab}
            onDefaultsChanged={setActiveDefaultModel}
          />
        ) : null}
        {route === '/users' ? (
          <UsersPage onOpenUsage={() => navigate('/usage', 'users')} />
        ) : null}
        {route === '/content' ? (
          <ContentPage activeTab={tab} onTabChange={setTab} />
        ) : null}
        {route === '/system' ? (
          <SystemPage activeTab={tab} onTabChange={setTab} />
        ) : null}
      </AdminShell>
    </ErrorBoundary>
  );
}

export function App({
  initialMode,
  initialRoute,
  initialTab,
  dataSourceOverride,
  fetchImpl,
}: AppProps) {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <AdminProvider
          initialMode={initialMode}
          dataSourceOverride={dataSourceOverride}
          fetchImpl={fetchImpl}
        >
          <AdminPortalContent initialRoute={initialRoute} initialTab={initialTab} />
          <ToastViewport />
        </AdminProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}
