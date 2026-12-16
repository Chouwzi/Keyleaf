export type UnsupportedTabAudioBrowser = 'firefox' | 'safari';

export interface BrowserTabAudioSupport {
  readonly supported: boolean;
  readonly browser: UnsupportedTabAudioBrowser | 'chromium' | 'native' | 'other';
  readonly browserLabel: string | null;
  readonly reason: 'supported' | 'firefox_no_tab_audio' | 'safari_no_tab_audio' | 'no_display_media';
  readonly unsupportedMessage: string | null;
  readonly shortHint: string | null;
}

export interface DetectBrowserTabAudioSupportOptions {
  userAgent?: string;
  isNativeHost?: boolean;
  hasGetDisplayMedia?: boolean;
  isSecureContext?: boolean;
}

export const CHROMIUM_TAB_AUDIO_MISSING_MESSAGE =
  'Share a browser tab with audio enabled to capture your meeting.';

export const SCREEN_SELECTION_CANCELLED_MESSAGE =
  'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.';

export const FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE =
  'Firefox cannot share browser tab audio. Record with your microphone over speakers, or use Chrome, Edge, or the Keyleaf desktop app.';

export const SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE =
  'Safari cannot share browser tab audio. Record with your microphone over speakers, or use Chrome, Edge, or the Keyleaf desktop app.';

export const DISPLAY_AUDIO_UNAVAILABLE_MESSAGE =
  'Screen and tab audio sharing is not available in this browser.';

export const FIREFOX_TAB_AUDIO_SHORT_HINT =
  'Firefox does not support sharing browser tab audio. Use your microphone with speakers on, or open Keyleaf in Chrome, Edge, or the Keyleaf desktop app.';

export const SAFARI_TAB_AUDIO_SHORT_HINT =
  'Safari does not support sharing browser tab audio. Use your microphone with speakers on, or open Keyleaf in Chrome, Edge, or the Keyleaf desktop app.';

export const UNAVAILABLE_TAB_AUDIO_SHORT_HINT =
  'Direct browser tab audio is not available here. Use your microphone with speakers on, or open Keyleaf in Chrome, Edge, or the Keyleaf desktop app.';

const TAB_AUDIO_UNSUPPORTED_MESSAGES: ReadonlySet<string> = new Set([
  FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE,
  SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE,
  DISPLAY_AUDIO_UNAVAILABLE_MESSAGE,
]);

export function isFirefoxUserAgent(userAgent: string): boolean {
  if (!userAgent) return false;
  if (/firefox|fxios/i.test(userAgent)) return true;
  return /gecko\/\d/i.test(userAgent) && !/like gecko/i.test(userAgent);
}

export function isSafariUserAgent(userAgent: string): boolean {
  if (!userAgent) return false;
  return (
    /safari/i.test(userAgent) &&
    !/chrome|crios|chromium|edg|edga|edgios|opr|opera|brave|firefox|fxios|vivaldi|arc/i.test(
      userAgent,
    )
  );
}

export function isTabAudioUnsupportedNotice(message: string | null | undefined): boolean {
  if (!message) return false;
  return TAB_AUDIO_UNSUPPORTED_MESSAGES.has(message.trim());
}

function resolveHasGetDisplayMedia(options: DetectBrowserTabAudioSupportOptions): boolean {
  if (options.hasGetDisplayMedia !== undefined) {
    return options.hasGetDisplayMedia;
  }
  const isSecureContext =
    options.isSecureContext ??
    (typeof window !== 'undefined' ? window.isSecureContext : undefined);
  if (typeof navigator === 'undefined' || !navigator.mediaDevices) {
    return isSecureContext !== false;
  }
  return typeof navigator.mediaDevices.getDisplayMedia === 'function';
}

export function detectBrowserTabAudioSupport(
  options: DetectBrowserTabAudioSupportOptions = {},
): BrowserTabAudioSupport {
  if (options.isNativeHost) {
    return {
      supported: true,
      browser: 'native',
      browserLabel: null,
      reason: 'supported',
      unsupportedMessage: null,
      shortHint: null,
    };
  }

  const hasDisplayMedia = resolveHasGetDisplayMedia(options);

  if (!hasDisplayMedia) {
    return {
      supported: false,
      browser: 'other',
      browserLabel: null,
      reason: 'no_display_media',
      unsupportedMessage: DISPLAY_AUDIO_UNAVAILABLE_MESSAGE,
      shortHint: UNAVAILABLE_TAB_AUDIO_SHORT_HINT,
    };
  }

  const ua =
    options.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent ?? '' : '');

  if (isFirefoxUserAgent(ua)) {
    return {
      supported: false,
      browser: 'firefox',
      browserLabel: 'Firefox',
      reason: 'firefox_no_tab_audio',
      unsupportedMessage: FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE,
      shortHint: FIREFOX_TAB_AUDIO_SHORT_HINT,
    };
  }

  if (isSafariUserAgent(ua)) {
    return {
      supported: false,
      browser: 'safari',
      browserLabel: 'Safari',
      reason: 'safari_no_tab_audio',
      unsupportedMessage: SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE,
      shortHint: SAFARI_TAB_AUDIO_SHORT_HINT,
    };
  }

  return {
    supported: true,
    browser: /chrome|chromium|edg|opr|brave/i.test(ua) ? 'chromium' : 'other',
    browserLabel: null,
    reason: 'supported',
    unsupportedMessage: null,
    shortHint: null,
  };
}
