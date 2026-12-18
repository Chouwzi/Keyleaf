export class AdminValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminValidationError';
  }
}

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

/**
 * Validates an optional custom Keyleaf Server Address before sending credentials.
 * Allows empty string (same-origin), https:// URLs, or loopback http://localhost|127.0.0.1.
 * Rejects embedded userinfo, query strings, and fragments.
 */
export function validateAdminApiBase(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AdminValidationError(
      'Server Address must be a valid https:// address (or http://localhost).',
    );
  }

  const allowedScheme =
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!allowedScheme || parsed.origin === 'null') {
    throw new AdminValidationError('Remote Server Addresses must use https://.');
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new AdminValidationError(
      'Server Address must not include credentials, query parameters, or fragments.',
    );
  }

  const cleanPath = stripTrailingSlashes(parsed.pathname);
  return cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin;
}

/**
 * Validates and normalizes an explicit browser origin entry for CORS allowlisting.
 * Rejects wildcards, credentials, paths, query strings, fragments, and non-HTTPS remote origins.
 */
export function normalizeWebOrigin(raw: string): string | null {
  const trimmed = stripTrailingSlashes(raw.trim());
  if (!trimmed || trimmed === '*') return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    return null;
  }
  if (parsed.origin === 'null') {
    return null;
  }

  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return parsed.origin;
  }
  return null;
}

function isNumericOrBracketedIpHost(host: string): boolean {
  if (host.startsWith('[') || host.endsWith(']') || host.includes(':')) {
    return true;
  }
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) {
    return true;
  }
  const labels = host.split('.');
  return labels.every((part) => /^(?:\d+|0x[0-9a-f]+)$/i.test(part));
}

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.arpa',
];

/**
 * Mirrors cloud-backbone SSRF host validation: rejects private, loopback, metadata,
 * IP literals, ports, credentials, wildcards, single-label names, and invalid DNS labels.
 */
export function isPrivateOrBlockedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) return true;
  if (/[\s\\/@?#%*\u0000-\u001f\u007f]/.test(host)) return true;
  if (host.endsWith('.')) return true;
  if (isNumericOrBracketedIpHost(host)) return true;
  if (BLOCKED_EXACT_HOSTS.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;

  const labels = host.split('.');
  if (labels.length < 2) return true;
  return labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{3,8}$/;

export function normalizeHexColor(raw: unknown, fallback = '#2563eb'): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (HEX_COLOR_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}
