const CANONICAL_LANDING_URL = 'https://keyleaf.app/';
const APP_SUBDOMAIN_HOSTS = new Set(['app.keyleaf.app', 'app.keyleaf.dev']);

function readEnvLandingUrl(): string | undefined {
  const env = (import.meta as { env?: Record<string, unknown> }).env;
  const raw = env?.VITE_LANDING_URL;
  return typeof raw === 'string' ? raw : undefined;
}

function parseSafeHttpUrl(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveLandingPageUrl(
  loc?: Pick<Location, 'pathname' | 'hostname'>,
  envUrl?: string,
): string {
  const configured = parseSafeHttpUrl(envUrl !== undefined ? envUrl : readEnvLandingUrl());
  if (configured !== null) {
    return configured;
  }

  const resolvedLoc = loc ?? (typeof window !== 'undefined' ? window.location : undefined);
  if (!resolvedLoc) {
    return '/';
  }

  if (resolvedLoc.pathname === '/app' || resolvedLoc.pathname.startsWith('/app/')) {
    return '/';
  }

  if (APP_SUBDOMAIN_HOSTS.has(resolvedLoc.hostname.toLowerCase())) {
    return CANONICAL_LANDING_URL;
  }

  return '/';
}
