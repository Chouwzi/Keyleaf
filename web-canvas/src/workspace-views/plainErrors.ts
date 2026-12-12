const FALLBACK_SERVER_ERROR = 'Could not reach server. Check the address or Wi-Fi.';

const ALLOWED_PLAIN_PATTERNS: ReadonlyArray<RegExp> = [
  /^Copied$/,
  /^Saved$/,
  /^Could not copy notes\.$/,
  /^Could not save file on this tablet\.$/,
  /^Could not save note file\. Please try again\.$/,
  /^Connected(?: \(\d+(?:\.\d+)?s\))?$/,
  /^Enter a valid server address\.$/,
  /^Enter a fast note mode name\.$/,
  /^Enter a deep summary mode name\.$/,
  /^Invalid access key\.$/,
  /^Enter a valid access key in Settings\.$/,
  /^Access denied\. Check your access key\.$/,
  /^Access denied\. Check your access key or private access settings\.$/,
  /^Selected note mode was not found on the server\.$/,
  /^Usage limit reached for this note mode\. Switch modes or try again later\.$/,
  /^Server is busy right now\. Please try again shortly\.$/,
  /^Server had a temporary problem\. Please try again\.$/,
  /^Server returned an unexpected response\.$/,
  /^Secure connection failed\. Check your server address\.$/,
  /^Server took too long to respond\.$/,
  /^Could not reach server\. Check the (?:server )?address or Wi-Fi\.$/,
  /^Could not polish notes right now\.$/,
  /^Could not rebuild notes right now\.$/,
  /^Cannot rebuild while capture or review is running\.$/,
  /^No saved audio found for this lecture\.$/,
  /^Recorded audio is too short to rebuild notes\.$/,
  /^No clear speech detected in the saved recording\.$/,
  /^Choose audio up to 10 MB to generate notes\.$/,
  /^This audio format cannot be used to generate notes\.$/,
  /^This long recording uses an audio format that cannot be split for notes\.$/,
  /^Choose an audio or video file up to 2 GB\.$/,
  /^Free up some storage and try the import again\.$/,
  /^An import is already in progress\.$/,
  /^This file has no readable audio\.$/,
  /^This audio track could not be read\.$/,
  /^This video uses an unsupported audio format\. Try an MP4 with AAC audio\.$/,
  /^Could not read this audio or video file\. Check available storage and try again\.$/,
  /^Audio saved locally\.$/,
  /^Audio file unavailable\.$/,
];

export function sanitizePlainError(
  rawError: string | null | undefined,
  fallback: string = FALLBACK_SERVER_ERROR,
): string {
  const raw = (rawError ?? '').trim();
  if (!raw) {
    return fallback;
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
    (lower.includes('invalid') && lower.includes('key')) ||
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

  if (lower.includes('clipboard') || lower.includes('copy notes')) {
    return 'Could not copy notes.';
  }

  if (
    lower.includes('save file') ||
    lower.includes('note file') ||
    lower.includes('export') ||
    lower.includes('storage') ||
    lower.includes('disk') ||
    lower.includes('eacces') ||
    lower.includes('enospc')
  ) {
    return 'Could not save note file. Please try again.';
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
    return fallback;
  }

  return fallback;
}
