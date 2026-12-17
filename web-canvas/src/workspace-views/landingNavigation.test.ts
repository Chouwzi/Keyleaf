import { describe, expect, it } from 'vitest';
import { resolveLandingPageUrl } from './landingNavigation';

describe('resolveLandingPageUrl', () => {
  it('returns root slash for unified /app and /app/ mounts', () => {
    expect(resolveLandingPageUrl({ pathname: '/app/', hostname: 'keyleaf.app' }, '')).toBe('/');
    expect(resolveLandingPageUrl({ pathname: '/app', hostname: 'keyleaf.app' }, '')).toBe('/');
    expect(resolveLandingPageUrl({ pathname: '/app/login', hostname: '127.0.0.1' }, '')).toBe('/');
  });

  it('returns canonical https://keyleaf.app/ for app.keyleaf.app and app.keyleaf.dev subdomains', () => {
    expect(resolveLandingPageUrl({ pathname: '/', hostname: 'app.keyleaf.app' }, '')).toBe(
      'https://keyleaf.app/',
    );
    expect(resolveLandingPageUrl({ pathname: '/', hostname: 'app.keyleaf.dev' }, '')).toBe(
      'https://keyleaf.app/',
    );
    expect(resolveLandingPageUrl({ pathname: '/application', hostname: 'APP.KEYLEAF.APP' }, '')).toBe(
      'https://keyleaf.app/',
    );
  });

  it('uses valid http/https VITE_LANDING_URL override and normalizes href', () => {
    expect(
      resolveLandingPageUrl({ pathname: '/', hostname: 'localhost' }, 'https://keyleaf.app'),
    ).toBe('https://keyleaf.app/');
    expect(
      resolveLandingPageUrl(
        { pathname: '/app/', hostname: '127.0.0.1' },
        '  http://127.0.0.1:8787/welcome  ',
      ),
    ).toBe('http://127.0.0.1:8787/welcome');
  });

  it('rejects javascript:, data:, and malformed URLs and falls back safely', () => {
    expect(
      resolveLandingPageUrl({ pathname: '/app/', hostname: 'keyleaf.app' }, 'javascript:alert(1)'),
    ).toBe('/');
    expect(
      resolveLandingPageUrl(
        { pathname: '/', hostname: 'app.keyleaf.app' },
        'data:text/html,<script>alert(1)</script>',
      ),
    ).toBe('https://keyleaf.app/');
    expect(
      resolveLandingPageUrl({ pathname: '/', hostname: 'localhost' }, 'not a valid url'),
    ).toBe('/');
  });

  it('falls back to root slash on localhost and unknown hosts', () => {
    expect(resolveLandingPageUrl({ pathname: '/', hostname: 'localhost' }, '')).toBe('/');
    expect(resolveLandingPageUrl({ pathname: '/workspace', hostname: '127.0.0.1' }, '')).toBe('/');
  });
});
