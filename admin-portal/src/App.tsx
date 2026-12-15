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
import { UsersPage } from './pages/UsersPage';
import { useAdminRouter } from './router';
import { ToastProvider, ToastViewport } from './ui';

export interface AppProps {
  initialMode?: AdminSessionMode;
  initialRoute?: AdminRoutePath;
  dataSourceOverride?: AdminDataSource;
  fetchImpl?: typeof fetch;
}

function AdminPortalContent({ initialRoute }: Readonly<{ initialRoute?: AdminRoutePath }>) {
  const { mode } = useAdmin();
  const { route, navigate } = useAdminRouter(initialRoute);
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
        {route === '/models' ? <ModelsPage onDefaultsChanged={setActiveDefaultModel} /> : null}
        {route === '/users' ? <UsersPage /> : null}
        {route === '/content' ? <ContentPage /> : null}
        {route === '/system' ? <SystemPage /> : null}
      </AdminShell>
    </ErrorBoundary>
  );
}

export function App({ initialMode, initialRoute, dataSourceOverride, fetchImpl }: AppProps) {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <AdminProvider
          initialMode={initialMode}
          dataSourceOverride={dataSourceOverride}
          fetchImpl={fetchImpl}
        >
          <AdminPortalContent initialRoute={initialRoute} />
          <ToastViewport />
        </AdminProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}
