import { describe, expect, it } from 'vitest';
import {
  CHROMIUM_TAB_AUDIO_MISSING_MESSAGE,
  detectBrowserTabAudioSupport,
  DISPLAY_AUDIO_UNAVAILABLE_MESSAGE,
  FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE,
  isFirefoxUserAgent,
  isSafariUserAgent,
  isTabAudioUnsupportedNotice,
  SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE,
} from './browserCaptureSupport';

describe('browserCaptureSupport', () => {
  it('flags Firefox desktop and Gecko derivatives as lacking browser tab audio capture', () => {
    const firefoxWindows =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0';
    const firefoxMac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0';
    const geckoFork = 'Mozilla/5.0 (X11; Linux x86_64; rv:135.0) Gecko/20100101 LibreWolf/135.0';

    for (const ua of [firefoxWindows, firefoxMac, geckoFork]) {
      expect(isFirefoxUserAgent(ua)).toBe(true);
      const support = detectBrowserTabAudioSupport({ userAgent: ua, hasGetDisplayMedia: true });
      expect(support.supported).toBe(false);
      expect(support.browser).toBe('firefox');
      expect(support.browserLabel).toBe('Firefox');
      expect(support.reason).toBe('firefox_no_tab_audio');
      expect(support.unsupportedMessage).toBe(FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE);
      expect(support.shortHint).toContain('Firefox');
    }
  });

  it('flags Safari desktop as lacking browser tab audio capture while allowing Chrome and Edge', () => {
    const safariMac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15';
    const chromeWin =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
    const edgeWin =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0';

    expect(isSafariUserAgent(safariMac)).toBe(true);
    expect(isSafariUserAgent(chromeWin)).toBe(false);
    expect(isSafariUserAgent(edgeWin)).toBe(false);

    const safariSupport = detectBrowserTabAudioSupport({
      userAgent: safariMac,
      hasGetDisplayMedia: true,
    });
    expect(safariSupport.supported).toBe(false);
    expect(safariSupport.browser).toBe('safari');
    expect(safariSupport.unsupportedMessage).toBe(SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE);

    const chromeSupport = detectBrowserTabAudioSupport({
      userAgent: chromeWin,
      hasGetDisplayMedia: true,
    });
    expect(chromeSupport.supported).toBe(true);
    expect(chromeSupport.browser).toBe('chromium');
    expect(chromeSupport.unsupportedMessage).toBeNull();

    const edgeSupport = detectBrowserTabAudioSupport({
      userAgent: edgeWin,
      hasGetDisplayMedia: true,
    });
    expect(edgeSupport.supported).toBe(true);
    expect(edgeSupport.browser).toBe('chromium');
  });

  it('never disables meeting capture on native hosts (e.g. macOS Tauri WKWebView)', () => {
    const macWebViewUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Safari/605.1.15';
    const support = detectBrowserTabAudioSupport({
      userAgent: macWebViewUa,
      isNativeHost: true,
      hasGetDisplayMedia: false,
    });
    expect(support.supported).toBe(true);
    expect(support.browser).toBe('native');
    expect(support.unsupportedMessage).toBeNull();
  });

  it('identifies missing getDisplayMedia and distinguishes unsupported notices from Chromium missing-audio prompts', () => {
    const noDisplay = detectBrowserTabAudioSupport({
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      hasGetDisplayMedia: false,
    });
    expect(noDisplay.supported).toBe(false);
    expect(noDisplay.reason).toBe('no_display_media');
    expect(noDisplay.unsupportedMessage).toBe(DISPLAY_AUDIO_UNAVAILABLE_MESSAGE);

    expect(isTabAudioUnsupportedNotice(FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE)).toBe(true);
    expect(isTabAudioUnsupportedNotice(SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE)).toBe(true);
    expect(isTabAudioUnsupportedNotice(DISPLAY_AUDIO_UNAVAILABLE_MESSAGE)).toBe(true);
    expect(isTabAudioUnsupportedNotice(CHROMIUM_TAB_AUDIO_MISSING_MESSAGE)).toBe(false);
    expect(isTabAudioUnsupportedNotice(null)).toBe(false);
  });

  it('treats missing navigator.mediaDevices in an insecure HTTP context as display-media unavailable', () => {
    const insecure = detectBrowserTabAudioSupport({
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      isSecureContext: false,
    });
    expect(insecure.supported).toBe(false);
    expect(insecure.reason).toBe('no_display_media');
    expect(insecure.unsupportedMessage).toBe(DISPLAY_AUDIO_UNAVAILABLE_MESSAGE);
  });
});
