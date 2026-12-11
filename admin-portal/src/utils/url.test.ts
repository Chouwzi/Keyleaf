import { describe, expect, it } from 'vitest';
import {
  AdminValidationError,
  isPrivateOrBlockedHost,
  normalizeHexColor,
  normalizeWebOrigin,
  stripTrailingSlashes,
  validateAdminApiBase,
} from './url';

describe('admin-portal URL, origin, host, and color validators', () => {
  it('strips trailing slashes in linear time without backtracking', () => {
    expect(stripTrailingSlashes('')).toBe('');
    expect(stripTrailingSlashes('///')).toBe('');
    expect(stripTrailingSlashes('/models///')).toBe('/models');
    expect(stripTrailingSlashes('https://api.keyleaf.dev///')).toBe('https://api.keyleaf.dev');

    const pathological = `${'/'.repeat(50_000)}x`;
    const started = performance.now();
    expect(stripTrailingSlashes(pathological)).toBe(pathological);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('validates custom Server Address strictly before sending credentials', () => {
    expect(validateAdminApiBase('')).toBe('');
    expect(validateAdminApiBase('   ')).toBe('');
    expect(validateAdminApiBase('https://api.keyleaf.dev///')).toBe('https://api.keyleaf.dev');
    expect(validateAdminApiBase('https://api.keyleaf.dev/custom/')).toBe(
      'https://api.keyleaf.dev/custom',
    );
    expect(validateAdminApiBase('http://localhost:8787/')).toBe('http://localhost:8787');
    expect(validateAdminApiBase('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');

    for (const invalid of [
      'http://api.keyleaf.dev',
      'ftp://api.keyleaf.dev',
      'javascript:alert(1)',
      'https://user:pass@api.keyleaf.dev',
      'https://api.keyleaf.dev?token=1',
      'https://api.keyleaf.dev#section',
      'not-a-url',
    ]) {
      expect(() => validateAdminApiBase(invalid), `Expected ${invalid} to throw`).toThrow(
        AdminValidationError,
      );
    }
  });

  it('normalizes valid CORS origins and rejects paths, credentials, queries, and wildcards', () => {
    expect(normalizeWebOrigin('https://app.keyleaf.dev/')).toBe('https://app.keyleaf.dev');
    expect(normalizeWebOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeWebOrigin('http://127.0.0.1:5174/')).toBe('http://127.0.0.1:5174');

    for (const bad of [
      '',
      '*',
      'http://app.keyleaf.dev',
      'https://app.keyleaf.dev/admin',
      'https://user:pass@app.keyleaf.dev',
      'https://app.keyleaf.dev?a=1',
      'https://app.keyleaf.dev#hash',
    ]) {
      expect(normalizeWebOrigin(bad), `Expected ${bad} to be rejected`).toBeNull();
    }
  });

  it('blocks private, loopback, numeric IP, metadata, port, and wildcard upstream hosts', () => {
    expect(isPrivateOrBlockedHost('generativelanguage.googleapis.com')).toBe(false);
    expect(isPrivateOrBlockedHost('api.openai.com')).toBe(false);

    const metadataIp = ['169', '254', '169', '254'].join('.');
    const rfc1918Ip = ['10', '0', '0', '1'].join('.');
    const loopbackIp = ['127', '0', '0', '1'].join('.');

    for (const blocked of [
      '',
      'localhost',
      'sub.localhost',
      'printer.local',
      'metadata',
      'metadata.google.internal',
      'instance-data',
      'service.internal',
      loopbackIp,
      metadataIp,
      rfc1918Ip,
      '0x7f000001',
      '2130706433',
      '[::1]',
      'api.openai.com:8443',
      '*.openai.com',
      'user@api.openai.com',
      'intranet',
      'api.openai.com/',
    ]) {
      expect(isPrivateOrBlockedHost(blocked), `Expected ${blocked} to be blocked`).toBe(true);
    }
  });

  it('validates course color hex swatches safely', () => {
    expect(normalizeHexColor('#0f766e')).toBe('#0f766e');
    expect(normalizeHexColor('#abc')).toBe('#abc');
    expect(normalizeHexColor('rgb(0,0,0)')).toBe('#2563eb');
    expect(normalizeHexColor('#123; background:url(x)')).toBe('#2563eb');
    expect(normalizeHexColor(null)).toBe('#2563eb');
  });
});
