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
  /^Choose a video up to 2 GB\.$/,
  /^Choose a PDF up to 50 MB\.$/,
  /^Choose a file up to 200 MB\.$/,
  /^Could not read the audio in this file\.$/,
  /^Could not read this file\. Check available storage and try again\.$/,
  /^Choose this file again\.$/,
  /^Choose a video up to 2 hours\.$/,
  /^Could not read this video.s duration\.$/,
  /^This file is empty\.$/,
  /^Could not read this Word document\.$/,
  /^No readable text was found in this Word document\.$/,
  /^This Word document has too much text to summarize\.$/,
  /^The server returned no summary for this document\.$/,
  /^This file is unavailable\. Import it again to generate notes\.$/,
  /^Could not save the summary\. Check available storage and try again\.$/,
  /^Could not generate notes for this file\.$/,
  /^Could not read this file\. Check available storage and try again\.$/,
  /^No app can open this file\.$/,
  /^Open this lecture to view its files\.$/,
  /^Notes are already being generated\.$/,
  /^Free up some storage and try the import again\.$/,
  /^An import is already in progress\.$/,
  /^This file has no readable audio\.$/,
  /^This audio track could not be read\.$/,
  /^This video uses an unsupported audio format\. Try an MP4 with AAC audio\.$/,
  /^Could not read this audio or video file\. Check available storage and try again\.$/,
  /^Audio saved locally\.$/,
  /^Audio file unavailable\.$/,
  /^Open the local Keyleaf web app to import this video\.$/,
  /^Open Keyleaf on this computer to import videos\.$/,
  /^Video audio extraction needs FFmpeg and FFprobe on this computer\.$/,
  /^Could not read the video audio\. Try another copy or format\.$/,
  /^This video (?:does not have an audio track|has no readable audio)\.$/,
  /^The video audio is too long to process in one file\. Try splitting the video\.$/,
  /^Other files are still being processed\. Try again shortly\.$/,
  /^This file took too long to process\. Try a shorter file\.$/,
  /^Check that the file can be played and try again\.$/,
  /^Finish recording before importing files\.$/,
  /^Allow microphone access(?: in your browser)? to start recording\.$/,
  /^Microphone access is not available in this browser\.$/,
  /^Screen and tab audio sharing is not available in this browser\.$/,
  /^Share a browser tab with audio enabled to capture your meeting\.$/,
  /^No screen was selected\. Choose a browser tab or screen with audio enabled to record your meeting\.$/,
  /^Firefox cannot share browser tab audio\. Record with your microphone over speakers, or use Chrome, Edge, or the Keyleaf desktop app\.$/,
  /^Safari cannot share browser tab audio\. Record with your microphone over speakers, or use Chrome, Edge, or the Keyleaf desktop app\.$/,
  /^Recording is already in progress\.$/,
  /^Cannot (?:start|continue) recording while rebuilding notes\.$/,
  /^Recording session was cancelled before capture started\.$/,
  /^Selected audio source is not available\.$/,
  /^No active recording matches this session\.$/,
  /^Could not (?:start|stop) recording on this device\.$/,
  /^Could not start recording right now\.$/,
  /^Could not (?:continue|finish) this lecture right now\.$/,
  /^Session could not be found\.$/,
  /^That session could not be found\.$/,
  /^That course could not be found\.$/,
  /^Allow microphone and audio access in Windows Privacy settings, then try again\.$/,
  /^The selected audio device was disconnected\. Choose another audio source and try again\.$/,
  /^Audio capture is currently unavailable on this device\. Choose another source or try again\.$/,
  /^Per-process application capture requires a newer version of Windows\.$/,
  /^Allow System Audio Recording for Keyleaf in System Settings, then try again\.$/,
  /^Could not capture audio from the selected source\. Please try again\.$/,
  /^Please sign in again to continue\.$/,
  /^You do not have access to this lecture\.$/,
  /^This server address is not allowed\. Use a secure web address\.$/,
  /^The note service is temporarily unavailable\. Please try again shortly\.$/,
  /^The note service is busy right now\. Please try again shortly\.$/,
  /^This account is currently paused\. Contact support for help\.$/,
  /^Could not reach the cloud service\. Check your connection and try again\.$/,
  /^Something went wrong\. Please try again shortly\.$/,
  /^Could not load server modes\. Please try again\.$/,
  /^Could not load mode list\. Enter a mode name directly\.$/,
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
