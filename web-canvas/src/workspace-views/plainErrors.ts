export function sanitizePlainError(rawError: string | null | undefined): string {
  const raw = (rawError ?? '').trim();
  if (!raw) {
    return 'Could not reach server. Check the address or Wi-Fi.';
  }
  const lower = raw.toLowerCase();
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('invalid access key')) {
    return 'Invalid access key.';
  }
  if (lower.includes('ssl') || lower.includes('tls') || lower.includes('certificate')) {
    return 'Secure connection failed. Check your server address.';
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return 'Server took too long to respond.';
  }
  if (
    lower.includes('http ') ||
    lower.includes('exception') ||
    lower.includes('econn') ||
    lower.includes('json') ||
    lower.includes('stack') ||
    lower.includes('socket') ||
    lower.includes('failed to fetch')
  ) {
    return 'Could not reach server. Check the address or Wi-Fi.';
  }
  return raw;
}
