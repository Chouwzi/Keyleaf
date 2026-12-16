import { useEffect, useRef, useState } from 'react';
import {
  createDefaultHostRuntime,
  HostRuntimeProvider,
  type HostRuntime,
} from './bridge-client';
import { I18nProvider } from './i18n';
import { ToastProvider } from './ui-primitives';
import { WorkspaceShell } from './workspace-views';

export function App() {
  const [runtime, setRuntime] = useState<HostRuntime>(() => createDefaultHostRuntime());
  const disposedRuntimesRef = useRef<WeakSet<HostRuntime>>(new WeakSet());

  useEffect(() => {
    if (disposedRuntimesRef.current.has(runtime)) {
      setRuntime(createDefaultHostRuntime());
      return;
    }
    return () => {
      disposedRuntimesRef.current.add(runtime);
      runtime.dispose();
    };
  }, [runtime]);

  return (
    <HostRuntimeProvider runtime={runtime}>
      <I18nProvider>
        <ToastProvider>
          <WorkspaceShell />
        </ToastProvider>
      </I18nProvider>
    </HostRuntimeProvider>
  );
}
