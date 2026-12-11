import { useCallback, useEffect, useState } from 'react';
import type { AdminRoutePath } from './api/types';

const VALID_ROUTES = new Set<AdminRoutePath>(['/', '/models', '/users', '/content', '/system']);

export function normalizeRoute(pathname: string): AdminRoutePath {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (VALID_ROUTES.has(clean as AdminRoutePath)) {
    return clean as AdminRoutePath;
  }
  return '/';
}

export function useAdminRouter(initialRoute?: AdminRoutePath) {
  const [route, setRoute] = useState<AdminRoutePath>(() => {
    if (initialRoute) return initialRoute;
    if (typeof window === 'undefined') return '/';
    return normalizeRoute(window.location.pathname);
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      setRoute(normalizeRoute(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((next: AdminRoutePath) => {
    setRoute(next);
    if (typeof window !== 'undefined' && window.location.pathname !== next) {
      window.history.pushState(null, '', next);
    }
  }, []);

  return { route, navigate };
}
