const FALLBACK_SERVER_ERROR = 'Could not reach server. Check the address or Wi-Fi.';

const ALLOWED_PLAIN_PATTERNS: ReadonlyArray<RegExp> = [
  /^Copied$/,
  /^Saved$/,
  /^Connected(?: \(\d+(?:\.\d+)?s\))?$/,
  /^Invalid access key\.$/,
  /^Secure connection failed\. Check your server address\.$/,
  /^Server took too long to respond\.$/,
  /^Could not reach server\. Check the address or Wi-Fi\.$/,
  /^Audio saved locally\.$/,
  /^Audio file unavailable\.$/,
];

export function sanitizePlainError(rawError: string | null | undefined): string {
  const raw = (rawError ?? '').trim();
  if (!raw) {
    return FALLBACK_SERVER_ERROR;
  }

  for (const allowed of ALLOWED_PLAIN_PATTERNS) {
    if (allowed.test(raw)) {
      return raw;
    }
  }

  const lower = raw.toLowerCase();
  if (
    /\b(401|403)\b/.test(lower) ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    /invalid.*key/.test(lower) ||
    lower.includes('authentication')
  ) {
    return 'Invalid access key.';
  }

  if (
    lower.includes('ssl') ||
    lower.includes('tls') ||
    lower.includes('cert') ||
    lower.includes('x509')
  ) {
    return 'Secure connection failed. Check your server address.';
  }

  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('etimedout') ||
    /\b504\b/.test(lower)
  ) {
    return 'Server took too long to respond.';
  }

  if (
    /\b(500|502|503|404|429)\b/.test(lower) ||
    lower.includes('http/') ||
    lower.includes('http ') ||
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('network') ||
    lower.includes('fetch') ||
    lower.includes('eof') ||
    lower.includes('error') ||
    lower.includes('exception') ||
    lower.includes('at ') ||
    lower.includes('socket') ||
    lower.includes('json') ||
    lower.includes('stack')
  ) {
    return FALLBACK_SERVER_ERROR;
  }

  return FALLBACK_SERVER_ERROR;
}
