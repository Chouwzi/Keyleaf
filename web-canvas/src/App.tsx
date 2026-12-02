import { useEffect, useState } from 'react';
import { NativeBridge } from './bridge-client';
import { WorkspaceShell } from './workspace-views';

export function App() {
  const [bridge] = useState(() => new NativeBridge());

  useEffect(() => {
    return () => {
      bridge.dispose();
    };
  }, [bridge]);

  return <WorkspaceShell bridge={bridge} />;
}
