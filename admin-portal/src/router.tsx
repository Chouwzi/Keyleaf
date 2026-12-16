import { useCallback, useEffect, useState } from 'react';
import type { AdminRoutePath } from './api/types';
import { stripTrailingSlashes } from './utils/url';

const VALID_ROUTES = new Set<AdminRoutePath>([
  '/',
  '/usage',
  '/models',
  '/users',
  '/content',
  '/system',
]);

const VALID_TABS_BY_ROUTE: Record<AdminRoutePath, ReadonlySet<string>> = {
  '/': new Set<string>(),
  '/usage': new Set<string>(['overview', 'users', 'cache']),
  '/models': new Set<string>(['catalog', 'keys']),
  '/users': new Set<string>(),
  '/content': new Set<string>(['lectures', 'courses', 'audio']),
  '/system': new Set<string>(['settings', 'providers', 'keypool', 'errors', 'audit']),
};

export type AdminNavigateFn = (next: AdminRoutePath | string, tab?: string | null) => void;

export function getRouterBasePath(rawBase: string = import.meta.env?.BASE_URL ?? '/'): string {
  const clean = stripTrailingSlashes(String(rawBase ?? '').trim());
  if (!clean || clean === '/') return '';
  return clean.startsWith('/') ? clean : `/${clean}`;
}

export function normalizeRoute(pathname: string, basePath = getRouterBasePath()): AdminRoutePath {
  const raw = stripTrailingSlashes(pathname.trim());
  if (!raw || raw === '/') return '/';

  let candidate = raw;
  const prefixes = new Set<string>(['/admin']);
  if (basePath) prefixes.add(basePath);
  for (const prefix of prefixes) {
    if (candidate === prefix) {
      candidate = '/';
      break;
    }
    if (candidate.startsWith(`${prefix}/`)) {
      candidate = candidate.slice(prefix.length);
      break;
    }
  }

  const clean = stripTrailingSlashes(candidate) || '/';
  if (VALID_ROUTES.has(clean as AdminRoutePath)) {
    return clean as AdminRoutePath;
  }
  return '/';
}

export function normalizeRouteTab(
  route: AdminRoutePath,
  rawTab: string | null | undefined,
): string | null {
  if (!rawTab) return null;
  const trimmed = rawTab.trim().toLowerCase();
  if (!trimmed) return null;
  return VALID_TABS_BY_ROUTE[route].has(trimmed) ? trimmed : null;
}

export function readTabFromSearch(route: AdminRoutePath, search: string): string | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  return normalizeRouteTab(route, params.get('tab'));
}

export function buildAdminUrl(
  route: AdminRoutePath,
  tab?: string | null,
  basePath = getRouterBasePath(),
): string {
  const safeRoute = normalizeRoute(route, basePath);
  const safeTab = normalizeRouteTab(safeRoute, tab);
  const prefixed = basePath
    ? safeRoute === '/'
      ? `${basePath}/`
      : `${basePath}${safeRoute}`
    : safeRoute;
  return safeTab ? `${prefixed}?tab=${encodeURIComponent(safeTab)}` : prefixed;
}

export function useAdminRouter(initialRoute?: AdminRoutePath, initialTab?: string | null) {
  const [locationState, setLocationState] = useState<{
    route: AdminRoutePath;
    tab: string | null;
  }>(() => {
    const resolvedRoute = initialRoute
      ? normalizeRoute(initialRoute)
      : typeof window === 'undefined'
        ? '/'
        : normalizeRoute(window.location.pathname);
    const resolvedTab =
      initialTab !== undefined
        ? normalizeRouteTab(resolvedRoute, initialTab)
        : typeof window === 'undefined'
          ? null
          : readTabFromSearch(resolvedRoute, window.location.search);
    return { route: resolvedRoute, tab: resolvedTab };
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const nextRoute = normalizeRoute(window.location.pathname);
      const nextTab = readTabFromSearch(nextRoute, window.location.search);
      setLocationState({ route: nextRoute, tab: nextTab });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback<AdminNavigateFn>((next, explicitTab) => {
    const raw = String(next ?? '/').trim();
    const [pathPart, searchPart] = raw.split('?', 2);
    const safeRoute = normalizeRoute(pathPart || '/');
    const safeTab =
      explicitTab !== undefined
        ? normalizeRouteTab(safeRoute, explicitTab)
        : searchPart
          ? readTabFromSearch(safeRoute, `?${searchPart}`)
          : null;

    setLocationState({ route: safeRoute, tab: safeTab });
    if (typeof window !== 'undefined') {
      const nextUrl = buildAdminUrl(safeRoute, safeTab);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (currentUrl !== nextUrl) {
        window.history.pushState(null, '', nextUrl);
      }
    }
  }, []);

  const setTab = useCallback((nextTab: string | null) => {
    setLocationState((prev) => {
      const safeTab = normalizeRouteTab(prev.route, nextTab);
      if (typeof window !== 'undefined') {
        const nextUrl = buildAdminUrl(prev.route, safeTab);
        const currentUrl = `${window.location.pathname}${window.location.search}`;
        if (currentUrl !== nextUrl) {
          window.history.replaceState(null, '', nextUrl);
        }
      }
      return prev.tab === safeTab ? prev : { route: prev.route, tab: safeTab };
    });
  }, []);

  return {
    route: locationState.route,
    tab: locationState.tab,
    navigate,
    setTab,
  };
}
