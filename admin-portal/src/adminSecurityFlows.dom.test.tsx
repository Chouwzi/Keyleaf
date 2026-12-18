// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STORAGE_API_BASE_KEY,
  STORAGE_CREDENTIAL_KEY,
  STORAGE_THEME_KEY,
} from './api/AdminContext';
import type { AdminDataSource } from './api/adminApiClient';
import { SampleAdminDataStore } from './api/sampleDataStore';
import { ErrorBoundary } from './components/ErrorBoundary';
import { buildAdminUrl, normalizeRoute, normalizeRouteTab } from './router';
import {
  findButtonByText,
  findSwitchByLabel,
  flushMicrotasks,
  mountTestPortal,
  setFieldValue,
  unmountTestPortal,
  waitMs,
} from './testHelpers';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  unmountTestPortal();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('Router sanitization & ErrorBoundary recovery', () => {
  it('sanitizes malformed routes, handles /admin/ base prefix and ?tab= allowlist, and recovers from unexpected render errors', async () => {
    expect(normalizeRoute('/models///')).toBe('/models');
    expect(normalizeRoute('/admin')).toBe('/');
    expect(normalizeRoute('/admin/')).toBe('/');
    expect(normalizeRoute('/admin/models///')).toBe('/models');
    expect(normalizeRoute('/admin/usage')).toBe('/usage');
    expect(normalizeRoute('/admin/system')).toBe('/system');
    expect(normalizeRoute('/users?nearQuota=true')).toBe('/');
    expect(normalizeRoute('https://evil.example/admin')).toBe('/');
    expect(normalizeRoute('/unknown/path')).toBe('/');
    expect(normalizeRouteTab('/usage', 'cache')).toBe('cache');
    expect(normalizeRouteTab('/usage', 'users')).toBe('users');
    expect(normalizeRouteTab('/system', 'errors')).toBe('errors');
    expect(normalizeRouteTab('/system', 'evil-tab')).toBeNull();
    expect(buildAdminUrl('/usage', 'cache', '/admin')).toBe('/admin/usage?tab=cache');
    expect(buildAdminUrl('/system', 'errors', '/admin')).toBe('/admin/system?tab=errors');
    expect(buildAdminUrl('/models', 'keys', '/admin')).toBe('/admin/models?tab=keys');
    expect(buildAdminUrl('/', null, '/admin')).toBe('/admin/');

    let shouldThrow = true;
    function FaultyView() {
      if (shouldThrow) throw new Error('Simulated crash');
      return createElement('div', null, 'Recovered workspace');
    }

    const onReset = vi.fn(() => {
      shouldThrow = false;
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await act(async () => {
        root.render(
          <ErrorBoundary onReset={onReset}>
            <FaultyView />
          </ErrorBoundary>,
        );
      });
      expect(host.textContent).toContain('Something went wrong');

      const resetBtn = findButtonByText(host, /Return to Overview/i);
      await act(async () => {
        resetBtn.click();
      });
      expect(onReset).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('Recovered workspace');
    } finally {
      errSpy.mockRestore();
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('Auth lifecycle, customApiBase validation, and LoginPage controls', () => {
  it('blocks cleartext remote Server Address before fetch and hardens session key input attributes', async () => {
    const fetchSpy = vi.fn();
    const el = await mountTestPortal({ initialMode: 'signed_out', fetchImpl: fetchSpy as unknown as typeof fetch });

    // Expand Alternative Sign-In Options, switch to Admin Session Key, and verify hardening
    await act(async () => {
      findButtonByText(el, /Alternative Sign-In Options/i).click();
    });
    await act(async () => {
      findButtonByText(el, /Use Admin Session Key/i).click();
    });
    const sessionInput = el.querySelector<HTMLInputElement>('#login-session-key');
    expect(sessionInput?.getAttribute('autocomplete')).toBe('off');
    expect(sessionInput?.getAttribute('spellcheck')).toBe('false');

    // Open Server Address override and submit cleartext http:// remote URL
    await act(async () => {
      findButtonByText(el, /Set Custom Server Address/i).click();
    });
    await setFieldValue(sessionInput!, 'signed_cred_123');
    await setFieldValue(
      el.querySelector<HTMLInputElement>('#login-server-address')!,
      'http://api.keyleaf.dev',
    );
    await act(async () => {
      findButtonByText(el, /^Sign in$/i).click();
    });
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Remote Server Addresses must use https://.');
  });

  it('rejects non-admin me.role, clears apiBase on signOut, cancels stale hydration, and auto-signs out on 401', async () => {
    // 1. Non-admin role rejection
    const nonAdminFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/auth/login')) {
        return jsonRes({ accessToken: 'tok_user', refreshToken: 'ref_user' });
      }
      return jsonRes({
        userId: 'u-regular',
        email: 'student@keyleaf.dev',
        displayName: 'Student',
        role: 'user',
        serviceVersion: '1.5.0',
        environment: 'test',
        serverTime: Date.now(),
      });
    }) as unknown as typeof fetch;

    const el1 = await mountTestPortal({ initialMode: 'signed_out', fetchImpl: nonAdminFetch });
    await setFieldValue(el1.querySelector<HTMLInputElement>('#login-email')!, 'student@keyleaf.dev');
    await setFieldValue(el1.querySelector<HTMLInputElement>('#login-password')!, 'Password123!');
    await act(async () => {
      findButtonByText(el1, /^Sign in$/i).click();
    });
    await flushMicrotasks();
    expect(el1.textContent).toContain('Administrator access is required');
    expect(window.sessionStorage.getItem(STORAGE_CREDENTIAL_KEY)).toBeNull();
    unmountTestPortal();

    // 2. Hydration race cancellation: a fresh live sign-in cancels stale in-flight getMe()
    window.sessionStorage.setItem(STORAGE_CREDENTIAL_KEY, 'stale_cred');
    const raceStore = new SampleAdminDataStore();
    const hydrationDeferred: { reject?: () => void } = {};
    const racingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization') ?? '';
      if (url.endsWith('/v1/admin/me') && auth === 'Bearer stale_cred') {
        return new Promise<Response>((_resolve, reject) => {
          hydrationDeferred.reject = () => reject(new Error('network abort'));
        });
      }
      if (url.endsWith('/v1/auth/login')) {
        return jsonRes({ accessToken: 'tok_fresh_admin', refreshToken: 'ref_fresh_admin' });
      }
      if (url.endsWith('/v1/admin/me')) {
        return jsonRes(await raceStore.getMe());
      }
      if (url.includes('/v1/admin/overview')) {
        return jsonRes(await raceStore.getOverview('30d'));
      }
      if (url.endsWith('/v1/admin/system/config')) {
        return jsonRes(await raceStore.getSystemConfig());
      }
      if (url.endsWith('/v1/admin/providers')) {
        return jsonRes(await raceStore.getProviders());
      }
      return jsonRes({ ok: true });
    }) as unknown as typeof fetch;

    const el2 = await mountTestPortal({ initialMode: 'signed_out', fetchImpl: racingFetch });
    expect(el2.textContent).not.toMatch(/Preview with Sample Data|Preview Mode/i);
    await setFieldValue(el2.querySelector<HTMLInputElement>('#login-email')!, 'admin@keyleaf.dev');
    await setFieldValue(el2.querySelector<HTMLInputElement>('#login-password')!, 'ValidPass123!');
    await act(async () => {
      findButtonByText(el2, /^Sign in$/i).click();
    });
    await flushMicrotasks();
    expect(el2.textContent).toContain('Server Online');
    hydrationDeferred.reject?.();
    await flushMicrotasks();
    // Still signed in with fresh credential (not clobbered back to signed_out)
    expect(el2.textContent).toContain('Server Online');
    expect(window.sessionStorage.getItem(STORAGE_CREDENTIAL_KEY)).toBe('tok_fresh_admin');
    unmountTestPortal();

    // 3. Live session sign-in, 401 refresh failure -> automatic sign-out + apiBase cleared
    window.sessionStorage.clear();
    let overviewShouldFail401 = false;
    const liveStore = new SampleAdminDataStore();
    const logoutCalls: string[] = [];
    const liveFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/auth/login')) {
        return jsonRes({ accessToken: 'tok_admin', refreshToken: 'ref_admin' });
      }
      if (url.endsWith('/v1/auth/refresh')) {
        return jsonRes({ error: { code: 'AUTH_REQUIRED', userMessage: 'Refresh expired' } }, 401);
      }
      if (url.endsWith('/v1/auth/logout')) {
        logoutCalls.push(url);
        return jsonRes({ ok: true });
      }
      if (url.endsWith('/v1/admin/me')) {
        return jsonRes(await liveStore.getMe());
      }
      if (url.includes('/v1/admin/overview')) {
        if (overviewShouldFail401) {
          return jsonRes({ error: { code: 'AUTH_REQUIRED', userMessage: 'Expired' } }, 401);
        }
        return jsonRes(await liveStore.getOverview('30d'));
      }
      return jsonRes({});
    }) as unknown as typeof fetch;

    const el3 = await mountTestPortal({ initialMode: 'signed_out', fetchImpl: liveFetch });
    await setFieldValue(el3.querySelector<HTMLInputElement>('#login-email')!, 'admin@keyleaf.dev');
    await setFieldValue(el3.querySelector<HTMLInputElement>('#login-password')!, 'StrongPass123!');
    await act(async () => {
      findButtonByText(el3, /Alternative Sign-In Options/i).click();
    });
    await act(async () => {
      findButtonByText(el3, /Set Custom Server Address/i).click();
    });
    await setFieldValue(
      el3.querySelector<HTMLInputElement>('#login-server-address')!,
      'https://ops.keyleaf.dev/',
    );
    await act(async () => {
      findButtonByText(el3, /^Sign in$/i).click();
    });
    await flushMicrotasks();

    expect(el3.textContent).toContain('Server Online');
    expect(window.sessionStorage.getItem(STORAGE_API_BASE_KEY)).toBe('https://ops.keyleaf.dev');

    // Now expire the session on Refresh -> should trigger 401 -> auto sign-out + clear storage
    overviewShouldFail401 = true;
    await act(async () => {
      findButtonByText(el3, /Refresh/i).click();
    });
    await flushMicrotasks(12);

    expect(el3.textContent).toContain('Sign in to Operations Studio');
    expect(window.sessionStorage.getItem(STORAGE_CREDENTIAL_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_API_BASE_KEY)).toBeNull();
    expect(logoutCalls.length).toBe(0);
  });

  it('respects OS prefers-color-scheme: dark by default on LoginPage when no explicit theme override is stored', async () => {
    window.localStorage.removeItem(STORAGE_THEME_KEY);
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) =>
      ({
        matches: query.includes('prefers-color-scheme: dark'),
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia;

    try {
      await mountTestPortal({ initialMode: 'signed_out' });
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    } finally {
      window.matchMedia = origMatchMedia;
      window.localStorage.removeItem(STORAGE_THEME_KEY);
      document.documentElement.setAttribute('data-theme', 'light');
    }
  });
});

describe('UsersPage password onboarding, quota validation, and self-edit guard', () => {
  it('validates initial password & negative storage GB and disables self role/status selects', async () => {
    const store = new SampleAdminDataStore();
    const createUserSpy = vi.spyOn(store, 'createUser');
    const el = await mountTestPortal({
      initialMode: 'live',
      initialRoute: '/users',
      dataSourceOverride: store,
    });

    // Open Add User modal
    await act(async () => {
      findButtonByText(el, /Add User/i).click();
    });
    await flushMicrotasks();

    await setFieldValue(document.querySelector<HTMLInputElement>('#add-user-email')!, 'new@keyleaf.dev');
    await setFieldValue(document.querySelector<HTMLInputElement>('#add-user-password')!, 'short');
    await act(async () => {
      findButtonByText(document.body, /Create Account/i).click();
    });
    await flushMicrotasks();
    expect(document.body.textContent).toContain('Initial password must be at least 8 characters.');
    expect(createUserSpy).not.toHaveBeenCalled();

    // Reject negative storage GB
    await setFieldValue(document.querySelector<HTMLInputElement>('#add-user-password')!, 'ValidPass123!');
    await setFieldValue(document.querySelector<HTMLInputElement>('#add-user-storage-gb')!, '-2');
    await act(async () => {
      findButtonByText(document.body, /Create Account/i).click();
    });
    await flushMicrotasks();
    expect(document.body.textContent).toContain('Storage Cap (GB) must be greater than zero.');
    expect(createUserSpy).not.toHaveBeenCalled();

    // Valid submit passes password to createUser
    await setFieldValue(document.querySelector<HTMLInputElement>('#add-user-storage-gb')!, '5');
    await act(async () => {
      findButtonByText(document.body, /Create Account/i).click();
    });
    await flushMicrotasks();
    expect(createUserSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'new@keyleaf.dev',
        password: 'ValidPass123!',
      }),
    );

    // Find current admin row "(You)" and open Edit modal -> role & status selects must be disabled
    const rows = Array.from(el.querySelectorAll('tbody tr'));
    const selfRow = rows.find((tr) => tr.textContent?.includes('(You)'));
    expect(selfRow).toBeTruthy();
    await act(async () => {
      findButtonByText(selfRow!, /^Edit$/i).click();
    });
    await flushMicrotasks();
    expect(document.querySelector<HTMLButtonElement>('#edit-user-role')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('#edit-user-status')?.disabled).toBe(true);
  });
});

describe('SystemPage validation, unsaved-config preservation, confirmations, and pagination', () => {
  it('preserves unsaved config edits during audit search, enforces origin/host/numeric rules, requires confirmation, and paginates logs', async () => {
    const store = new SampleAdminDataStore();
    const getConfigSpy = vi.spyOn(store, 'getSystemConfig');
    const updateConfigSpy = vi.spyOn(store, 'updateSystemConfig');
    const listAuditSpy = vi.spyOn(store, 'listAuditLogs').mockImplementation(async (filters) => {
      const page = filters?.page ?? 1;
      return {
        items: [
          {
            id: page,
            createdAt: Date.now(),
            actorId: 'a1',
            actorEmail: 'admin@keyleaf.dev',
            action: 'system.update_config',
            targetType: 'system_config',
            targetId: 'singleton',
            outcome: 'success',
            summary: `Audit row page ${page}`,
            sourceIp: 'vn-hcm-edge-19',
            beforeState: null,
            afterState: null,
          },
        ],
        pagination: { page, pageSize: 25, total: 42, totalPages: 2 },
      };
    });

    const el = await mountTestPortal({
      initialMode: 'live',
      initialRoute: '/system',
      dataSourceOverride: store,
    });
    expect(getConfigSpy).toHaveBeenCalledTimes(1);

    // Tab badge shows pagination.total (42), not items.length (1)
    expect(el.textContent).toContain('42');

    // Expand Rate Limits disclosure and edit rate limit unsaved in Service Settings
    await act(async () => {
      findButtonByText(el, /^Rate Limits/i).click();
    });
    const synthMinInput = el.querySelector<HTMLInputElement>('#rl-synth-min')!;
    await setFieldValue(synthMinInput, '77');
    expect(el.textContent).toContain('Unsaved changes');

    // Switch to Audit Log, type search, paginate -> getSystemConfig MUST NOT re-run
    await act(async () => {
      findButtonByText(el, /Audit Log/i).click();
    });
    await flushMicrotasks();
    await setFieldValue(el.querySelector<HTMLInputElement>('#audit-search')!, 'model');
    await waitMs(300);
    expect(el.textContent).toContain('Page 1 of 2 (42 audit records)');
    await act(async () => {
      findButtonByText(el, /^Next$/i).click();
    });
    await flushMicrotasks();
    expect(listAuditSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }), expect.anything());
    expect(getConfigSpy).toHaveBeenCalledTimes(1);

    // Return to Settings -> unsaved "77" edit is still preserved!
    await act(async () => {
      findButtonByText(el, /^Settings$/i).click();
    });
    await flushMicrotasks();
    expect(el.querySelector<HTMLInputElement>('#rl-synth-min')?.value).toBe('77');

    // Expand Allowed Web Origins & Upstream Hosts disclosure
    await act(async () => {
      findButtonByText(el, /Allowed Web Origins & Upstream Hosts/i).click();
    });

    // Origin with credentials/path rejected
    await setFieldValue(
      el.querySelector<HTMLInputElement>('#add-web-origin')!,
      'https://user:pass@app.keyleaf.dev/admin',
    );
    const originAddButtons = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).filter(
      (b) => b.textContent?.trim() === 'Add',
    );
    await act(async () => {
      originAddButtons[0]?.click();
    });
    expect(el.textContent).toContain('without paths, credentials, queries, or wildcards');

    // Private/metadata upstream host rejected
    await setFieldValue(
      el.querySelector<HTMLInputElement>('#add-upstream-host')!,
      'metadata.google.internal',
    );
    await act(async () => {
      originAddButtons[1]?.click();
    });
    expect(el.textContent).toContain('Local, private, numeric IP, port, wildcard, and metadata hosts are blocked.');

    // Reject invalid zero/negative rate limit before submit
    await setFieldValue(el.querySelector<HTMLInputElement>('#rl-synth-min')!, '0');
    await act(async () => {
      findButtonByText(el, /Save Settings/i).click();
    });
    expect(el.textContent).toContain('Synthesis / min / user must be a whole number between 1');
    expect(updateConfigSpy).not.toHaveBeenCalled();

    // Restore valid rate limit and verify Maintenance Mode triggers confirmation dialog
    await setFieldValue(el.querySelector<HTMLInputElement>('#rl-synth-min')!, '77');
    const maintSwitch = findSwitchByLabel(el, /Maintenance Mode/i);
    await act(async () => {
      maintSwitch.click();
    });
    await act(async () => {
      findButtonByText(el, /Save Settings/i).click();
    });
    await flushMicrotasks();
    expect(document.body.textContent).toContain('Confirm high-impact system changes?');
    expect(updateConfigSpy).not.toHaveBeenCalled();

    await act(async () => {
      findButtonByText(document.body, /Apply Changes/i).click();
    });
    await flushMicrotasks();
    expect(updateConfigSpy).toHaveBeenCalledTimes(1);
  });
});

describe('ModelsPage switch lock & bounds, ContentPage search isolation & pagination', () => {
  it('guards ModelsPage bounds, default-enabled switch, and double-submit toggles', async () => {
    const store = new SampleAdminDataStore();
    const toggleDeferred: { resolve?: () => void } = {};
    const updateModelSpy = vi.spyOn(store, 'updateModel').mockImplementation(
      (id, patch) =>
        new Promise((resolve) => {
          toggleDeferred.resolve = () => {
            void store.listModels().then((models) => {
              const target = models.items.find((m) => m.id === id)!;
              resolve({ model: { ...target, ...patch } });
            });
          };
        }),
    );

    const el = await mountTestPortal({
      initialMode: 'live',
      initialRoute: '/models',
      dataSourceOverride: store,
    });

    // Click an enabled non-default switch twice quickly -> only 1 updateModel call in flight
    const switches = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    const nonDefaultSwitch = switches.find((s) => !s.disabled)!;
    await act(async () => {
      nonDefaultSwitch.click();
    });
    await act(async () => {
      nonDefaultSwitch.click();
    });
    expect(updateModelSpy).toHaveBeenCalledTimes(1);
    toggleDeferred.resolve?.();
    await flushMicrotasks();

    // Edit active default model -> "Enabled in public catalog" switch must be disabled
    const editDefaultBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit Gemini Flash Lite (Latest)"]',
    )!;
    await act(async () => {
      editDefaultBtn.click();
    });
    await flushMicrotasks();
    const dialogRoot = document.querySelector('[role="dialog"]')!;
    const dialogEnabledSwitch = findSwitchByLabel(dialogRoot, /Enabled in public catalog/i);
    expect(dialogEnabledSwitch.disabled).toBe(true);

    // Invalid priority rejected before submit
    await setFieldValue(document.querySelector<HTMLInputElement>('#model-form-priority')!, '50000');
    await act(async () => {
      findButtonByText(document.body, /Save Changes/i).click();
    });
    await flushMicrotasks();
    expect(document.body.textContent).toContain('Priority must be a whole number between 0 and 10,000.');
  });

  it('isolates ContentPage search per tab with debounce and paginates courses', async () => {
    const store = new SampleAdminDataStore();
    const listCoursesSpy = vi.spyOn(store, 'listCourses').mockImplementation(async (filters) => {
      const page = filters?.page ?? 1;
      return {
        items: [
          {
            id: `crs_${page}`,
            userId: 'u1',
            ownerEmail: 'a@keyleaf.dev',
            title: `Course Page ${page}`,
            colorHex: '#2563eb',
            lectureCount: 2,
            blockCount: 10,
            audioBytes: 1024,
            deletedAt: null,
            updatedAt: Date.now(),
          },
        ],
        pagination: { page, pageSize: 25, total: 35, totalPages: 2 },
      };
    });
    const listLecturesSpy = vi.spyOn(store, 'listLectures');
    const listAudioSpy = vi.spyOn(store, 'listAudio');

    const el = await mountTestPortal({
      initialMode: 'live',
      initialRoute: '/content',
      dataSourceOverride: store as unknown as AdminDataSource,
    });

    const initialLecturesCalls = listLecturesSpy.mock.calls.length;
    const initialAudioCalls = listAudioSpy.mock.calls.length;
    const initialCoursesCalls = listCoursesSpy.mock.calls.length;

    // Switch to Courses tab, verify pagination badge shows total 35
    await act(async () => {
      findButtonByText(el, /Courses/i).click();
    });
    await flushMicrotasks();
    expect(el.textContent).toContain('Page 1 of 2 (35 courses)');

    // Type into courses search -> after debounce, ONLY listCourses fires (not lectures or audio!)
    await setFieldValue(el.querySelector<HTMLInputElement>('#courses-search')!, 'CS101');
    await waitMs(300);

    expect(listCoursesSpy.mock.calls.length).toBe(initialCoursesCalls + 1);
    expect(listLecturesSpy.mock.calls.length).toBe(initialLecturesCalls);
    expect(listAudioSpy.mock.calls.length).toBe(initialAudioCalls);
  });
});
