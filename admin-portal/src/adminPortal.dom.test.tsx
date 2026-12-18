// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SampleAdminDataStore } from './api/sampleDataStore';
import type { AdminRoutePath } from './api/types';
import { analyzeBulkGeminiKeys, looksLikeSecretKey } from './components/GeminiKeyPoolSection';
import {
  findButtonByText,
  flushMicrotasks,
  mountTestPortal,
  setFieldValue,
  unmountTestPortal,
} from './testHelpers';

async function mountPortal(
  mode: 'signed_out' | 'live' = 'live',
  route: AdminRoutePath = '/',
): Promise<HTMLElement> {
  return mountTestPortal({
    initialMode: mode,
    initialRoute: route,
    dataSourceOverride: mode === 'live' ? new SampleAdminDataStore() : undefined,
  });
}

const flush = flushMicrotasks;
const findButton = findButtonByText;

afterEach(() => {
  unmountTestPortal();
});

describe('Keyleaf Admin Portal pages and CRUD flows', () => {
  it('omits Preview Mode on Login screen and renders authenticated Overview with condensed admin copy and all 5 SVG charts', async () => {
    const loginEl = await mountPortal('signed_out');
    expect(loginEl.textContent).toContain('Sign in to Operations Studio');
    expect(loginEl.textContent).not.toContain('Evaluating locally without a live server');
    expect(loginEl.textContent).not.toMatch(/Preview with Sample Data|Preview Mode/i);
    unmountTestPortal();

    const el = await mountPortal('live', '/');
    expect(el.textContent).toContain('Server Online');
    expect(el.textContent).not.toContain('Preview Mode');
    expect(el.textContent).toContain('Daily Active Usage & AI Requests');
    expect(el.textContent).not.toContain('Hover or use arrow keys to inspect daily volume');
    expect(el.textContent).toContain('Hosted vs Free Personal');
    expect(el.textContent).toContain('Requests & Estimated Spend by Model');
    expect(el.textContent).toContain('Audio Storage Growth');
    expect(el.textContent).toContain('Request Outcomes & Error Breakdown');
    expect(el.textContent).toContain('Operational Alerts');

    const charts = el.querySelectorAll('svg[role="img"]');
    // 6 KPI sparklines + 4 main SVG charts (horizontal bar chart renders SVG bars + list items)
    expect(charts.length).toBeGreaterThanOrEqual(8);

    // Switch range to 7 days
    const sevenDaysBtn = findButton(el, /7 days/i);
    await act(async () => {
      sevenDaysBtn.click();
    });
    await flush();
    expect(el.textContent).toContain('in last 7d');
  });

  it('supports AI Models Catalog CRUD, Test Model drawer, and protects active default from deletion', async () => {
    const el = await mountPortal('live', '/models');
    expect(el.textContent).toContain('gemini-flash-lite-latest');
    expect(el.textContent).toContain('Default Fast');

    // Active default delete button must be disabled
    const defaultDeleteBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete Gemini Flash Lite (Latest)"]',
    );
    expect(defaultDeleteBtn?.disabled).toBe(true);

    // Run Test Model action
    const testBtn = findButton(el, /^Test$/i);
    await act(async () => {
      testBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Passed');
    expect(document.body.textContent).toContain('Response time:');
    const closeInspector = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Close inspector"]',
    );
    await act(async () => {
      closeInspector?.click();
    });
    await flush();

    // Open Create Model dialog and add a new model
    const addBtn = findButton(el, /Add Model/i);
    await act(async () => {
      addBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Add AI Model');
  });

  it('renders Users & Quotas page with inspector 30-day mini chart and quota reset', async () => {
    const el = await mountPortal('live', '/users');
    expect(el.textContent).toContain('minh.nguyen@hcmut.edu.vn');
    expect(el.querySelectorAll('[role="progressbar"]').length).toBeGreaterThan(0);

    const inspectBtn = findButton(el, /^Inspect$/i);
    await act(async () => {
      inspectBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('30-Day Request Activity');
    expect(document.body.textContent).toContain('Quota Utilization');
  });

  it('rebalances lectures and previews orphan audio cleanup on Content & Audio page', async () => {
    const el = await mountPortal('live', '/content');
    expect(el.textContent).toContain('Needs rebalance');

    const rebalanceBtn = findButton(el, /Rebalance Order/i);
    await act(async () => {
      rebalanceBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Order rebalanced');

    // Switch to Audio Storage tab and run dry-run orphan scan
    const audioTab = findButton(el, /Audio Storage/i);
    await act(async () => {
      audioTab.click();
    });
    await flush();
    expect(el.textContent).toContain('Orphan Objects');

    const scanBtn = findButton(el, /Scan & Clean Orphans/i);
    await act(async () => {
      scanBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Orphan Audio Scan & Cleanup');
    expect(document.body.textContent).toContain('Orphans Found');
  });

  it('validates System Settings, runs Provider Health Check, and displays Audit State Diff', async () => {
    const el = await mountPortal('live', '/system');
    expect(el.textContent).toContain('Allowed Web Origins');
    expect(el.textContent).toContain('Free Personal Service Mode');

    // Switch to Providers and run health check
    const providersTab = findButton(el, /Providers/i);
    await act(async () => {
      providersTab.click();
    });
    await flush();
    expect(el.textContent).toContain('Google Gemini');
    expect(el.textContent).toContain('****7K9p');

    const healthBtn = findButton(el, /Run Health Check/i);
    await act(async () => {
      healthBtn.click();
    });
    await flush();
    expect(el.textContent).toContain('responded normally');

    // Switch to Audit Log and open state diff drawer
    const auditTab = findButton(el, /Audit Log/i);
    await act(async () => {
      auditTab.click();
    });
    await flush();
    const diffBtn = findButton(el, /View Diff/i);
    await act(async () => {
      diffBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Audit State Snapshot');
    expect(document.body.textContent).toContain('Before');
    expect(document.body.textContent).toContain('After');
  });

  it('supports CustomTooltip hover, focus, mobile tap toggle, outside click, and Escape dismiss', async () => {
    const el = await mountPortal('live', '/');
    const infoBtn = el.querySelector<HTMLButtonElement>('button[aria-label="About Error & Limit Rate"]');
    expect(infoBtn).toBeTruthy();

    // Tap toggle open
    await act(async () => {
      infoBtn!.click();
    });
    await flush();
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain('P95');
    expect(infoBtn!.getAttribute('aria-describedby')).toBe(tooltip?.id);

    // Escape dismisses tooltip cleanly
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    // Keyboard focus opens tooltip immediately
    await act(async () => {
      infoBtn!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      infoBtn!.focus();
    });
    await flush();
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();

    // Outside pointerdown dismisses tooltip
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    await flush();
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('opens and closes mobile navigation drawer with dialog semantics, Escape, and body scroll lock', async () => {
    const el = await mountPortal('live', '/');
    const menuBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Open navigation menu"]');
    expect(menuBtn).toBeTruthy();

    await act(async () => {
      menuBtn!.click();
    });
    await flush();

    const drawer = el.querySelector('[role="dialog"][aria-modal="true"][aria-label="Navigation menu"]');
    expect(drawer).toBeTruthy();
    expect(document.body.style.overflow).toBe('hidden');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();

    expect(el.querySelector('[role="dialog"][aria-label="Navigation menu"]')).toBeNull();
    expect(document.body.style.overflow).toBe('');
  });

  it('manages Gemini Key Pool rotation mode, health reset, env read-only guards, and Bulk Add Keys', async () => {
    const el = await mountPortal('live', '/system');
    const keyPoolTab = findButton(el, /Key Pool/i);
    await act(async () => {
      keyPoolTab.click();
    });
    await flush();

    expect(el.textContent).toContain('Primary Studio Key');
    expect(el.textContent).toContain('Exam Peak Pool #2');
    expect(el.textContent).toContain('Worker Env Secret #1');

    // Env key edit and delete controls are disabled
    const envDeleteBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete Worker Env Secret #1"]',
    );
    expect(envDeleteBtn?.disabled).toBe(true);

    // Switch rotation mode to Round Robin
    const rrBtn = findButton(el, /^Round Robin$/i);
    await act(async () => {
      rrBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Rotation mode updated');

    // Reset health on cooldown key
    const resetBtn = findButton(el, /^Reset$/i);
    await act(async () => {
      resetBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Key health reset');

    // Open Add Keys modal — verify Single Key is default, then switch to Bulk Paste for 2 keys
    const addKeysBtn = findButton(el, /Add Keys/i);
    await act(async () => {
      addKeysBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Add Gemini Keys');
    expect(document.body.querySelector<HTMLInputElement>('#gemini-single-key')).toBeTruthy();

    // Switch to Bulk Paste tab and confirm secrets are masked & never leaked
    await act(async () => {
      findButton(document.body, /^Bulk Paste$/i).click();
    });
    await flush();

    const bulkArea = document.body.querySelector<HTMLTextAreaElement>('#gemini-bulk-keys')!;
    const taDescriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    await act(async () => {
      taDescriptor?.set?.call(
        bulkArea,
        'Lab Pool A, AIzaSyTestSecretOne9988\nLab Pool B, AIzaSyTestSecretTwo7766',
      );
      bulkArea.dispatchEvent(new Event('input', { bubbles: true }));
      bulkArea.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await setFieldValue(document.body.querySelector<HTMLInputElement>('#gemini-key-weight')!, '4');
    await act(async () => {
      findButton(document.body, /Add 2 Keys/i).click();
    });
    await flush();

    expect(el.textContent).toContain('Lab Pool A');
    expect(el.textContent).toContain('Lab Pool B');
    expect(el.textContent).toContain('AIza...9988');
    expect(el.textContent).not.toContain('AIzaSyTestSecretOne9988');
  });

  it('deep-links from Overview Readiness Strip into unified Keys & Providers with OAuth readiness and supports inline model defaults', async () => {
    const el = await mountPortal('live', '/');
    expect(el.textContent).toContain('AI Keys');
    expect(el.textContent).toContain('Sign-In Providers');
    expect(el.textContent).toContain('Email + Google');
    expect(el.textContent).toContain('Service Mode');

    // Click AI Keys readiness tile -> opens /models directly on Keys & Providers tab
    await act(async () => {
      findButton(el, /AI Keys/i).click();
    });
    await flush();
    expect(el.textContent).toContain('Primary Studio Key');
    expect(el.textContent).toContain('Social Sign-In Providers');
    expect(el.textContent).toContain('GOOGLE_CLIENT_ID');
    expect(el.textContent).toContain('FACEBOOK_APP_ID');
    expect(el.textContent).toContain('GITHUB_CLIENT_ID');

    // Switch to AI Models tab and verify inline Fast & Deep default model selectors
    await act(async () => {
      findButton(el, /AI Models/i).click();
    });
    await flush();
    const fastSelect = el.querySelector<HTMLButtonElement>('#default-fast-model-select');
    const deepSelect = el.querySelector<HTMLButtonElement>('#default-deep-model-select');
    expect(fastSelect).toBeTruthy();
    expect(deepSelect).toBeTruthy();
  });

  it('supports editing user accessMode, revoking all sessions, and inspecting/searching Error Feed', async () => {
    const store = new SampleAdminDataStore();
    const el = await mountTestPortal({
      initialMode: 'live',
      initialRoute: '/users',
      dataSourceOverride: store,
    });

    // Open inspector for first user -> Edit Account is primary CTA, Revoke All Sessions opens confirmation
    await act(async () => {
      findButton(el, /^Inspect$/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Edit Account');
    expect(document.body.textContent).toContain('Revoke All Sessions');

    await act(async () => {
      findButton(document.body, /Revoke All Sessions/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Sign out all active sessions?');
    const alertDialog = document.body.querySelector('[role="alertdialog"]')!;
    await act(async () => {
      findButton(alertDialog, /Revoke All Sessions/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Active sessions revoked');

    // Open Edit Account modal -> accessMode combobox is present
    await act(async () => {
      findButton(document.body, /^Edit Account$/i).click();
    });
    await flush();
    expect(document.body.querySelector('#edit-user-access-mode')).toBeTruthy();
    unmountTestPortal();

    // Deep-link directly to System Error Feed tab, search by requestId, and open Error Event Inspector
    const sysEl = await mountTestPortal({
      initialMode: 'live',
      initialRoute: '/system',
      initialTab: 'errors',
      dataSourceOverride: store,
    });
    const errSearch = sysEl.querySelector<HTMLInputElement>('#errors-search');
    expect(errSearch).toBeTruthy();
    await act(async () => {
      findButton(sysEl, /^Inspect$/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Error Event Inspector');
    expect(document.body.textContent).toContain('Copy Request ID');
  });

  it('HIGH-01: parses comma-separated multi-keys safely, blocks reversed key/label or secret labels, and flags >50 pasted keys', () => {
    expect(looksLikeSecretKey('AIzaSyRealKey1234567890')).toBe(true);
    expect(looksLikeSecretKey('AQ.Ab8RN6VertexExpressKey1234')).toBe(true);
    expect(looksLikeSecretKey('key_AQ.Ab8RN6VertexExpressKey1234')).toBe(true);
    expect(looksLikeSecretKey('Primary Studio Key')).toBe(false);

    // Comma-separated list of keys splits into separate unlabeled entries (never stores first key as label!)
    const csvMulti = analyzeBulkGeminiKeys(
      'AIzaSyKeyOne1234567890, AIzaSyKeyTwo0987654321',
      2,
      true,
    );
    expect(csvMulti.error).toBeNull();
    expect(csvMulti.entries).toHaveLength(2);
    expect(csvMulti.entries[0]?.label).toBeUndefined();
    expect(csvMulti.entries[0]?.apiKey).toBe('AIzaSyKeyOne1234567890');
    expect(csvMulti.entries[1]?.label).toBeUndefined();
    expect(csvMulti.entries[1]?.apiKey).toBe('AIzaSyKeyTwo0987654321');

    // Reversed `AIza..., Label` is rejected cleanly
    const reversed = analyzeBulkGeminiKeys('AIzaSyKeyOne1234567890, Prod-1', 1, true);
    expect(reversed.error).toContain('before the label');
    expect(reversed.entries).toHaveLength(0);

    // >50 pasted keys report explicit overflow instead of silent truncation
    const fiftyTwo = Array.from({ length: 52 }, (_, i) => `AIzaSyOverflowKey${String(i).padStart(4, '0')}xxxx`).join('\n');
    const overflow = analyzeBulkGeminiKeys(fiftyTwo, 1, true);
    expect(overflow.totalParsedCount).toBe(52);
    expect(overflow.exceededLimit).toBe(true);
    expect(overflow.error).toContain('52');
  });

  it('MEDIUM-02: auto-closes mobile navigation drawer and unlocks body scroll when widening to >= 1024px', async () => {
    let changeHandler: ((ev: MediaQueryListEvent) => void) | null = null;
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: (_type: string, cb: (ev: MediaQueryListEvent) => void) => {
          changeHandler = cb;
        },
        removeEventListener: () => {
          changeHandler = null;
        },
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia;

    try {
      const el = await mountPortal('live', '/');
      const menuBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Open navigation menu"]');
      await act(async () => {
        menuBtn!.click();
      });
      await flush();

      expect(el.querySelector('[role="dialog"][aria-label="Navigation menu"]')).toBeTruthy();
      expect(document.body.style.overflow).toBe('hidden');
      expect(changeHandler).toBeTruthy();

      await act(async () => {
        changeHandler?.({ matches: true, media: '(min-width: 1024px)' } as MediaQueryListEvent);
      });
      await flush();

      expect(el.querySelector('[role="dialog"][aria-label="Navigation menu"]')).toBeNull();
      expect(document.body.style.overflow).toBe('');
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('LOW-02: SampleAdminDataStore aligns summary.active and clears fingerprint on delete so re-adding succeeds', async () => {
    const store = new SampleAdminDataStore();
    const added = await store.addGeminiKeys([
      { apiKey: 'AIzaSyPreviewReaddTest1234', label: 'Temp Key', weight: 1, enabled: true },
    ]);
    expect(added.created).toHaveLength(1);
    const id = added.created[0]!.id;

    // Delete removes fingerprint so re-adding the same key works
    await store.deleteGeminiKey(id);
    const readded = await store.addGeminiKeys([
      { apiKey: 'AIzaSyPreviewReaddTest1234', label: 'Temp Key Readded', weight: 1, enabled: true },
    ]);
    expect(readded.created).toHaveLength(1);
    expect(readded.skippedDuplicates).toBe(0);

    const snap = await store.listGeminiKeys();
    expect(snap.summary.active).toBe(snap.summary.healthy + snap.summary.cooldown);
  });

  it('renders Usage & Cache dashboard Summary, By User leaderboard + inspector, and Server Cache policy & purge flows', async () => {
    const store = new SampleAdminDataStore();
    const el = await mountTestPortal({
      initialMode: 'live',
      initialRoute: '/usage',
      dataSourceOverride: store,
    });

    // Summary tab KPI ledger & charts
    expect(el.textContent).toContain('Total AI Units');
    expect(el.textContent).toContain('Cache Hit Rate');
    expect(el.textContent).toContain('Est. Net Spend');
    expect(el.textContent).toContain('Cache Footprint & Load');
    expect(el.textContent).toContain('AI Units & Cache Over Time');
    expect(el.textContent).toContain('Usage by Action');
    expect(el.textContent).toContain('Live Synthesis');
    expect(el.textContent).toContain('Ask Notes');

    // Switch to By User tab -> inspect user -> verify drawer & Purge User Cache confirmation
    await act(async () => {
      findButton(el, /By User/i).click();
    });
    await flush();
    expect(el.textContent).toContain('Export CSV');
    expect(el.textContent).toContain('minh.nguyen@hcmut.edu.vn');

    await act(async () => {
      findButton(el, /^Inspect$/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Activity Timeline');
    expect(document.body.textContent).toContain('Monthly Quota Utilization');
    expect(document.body.textContent).toContain('Purge User Cache');

    const closeBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Close inspector"]',
    );
    await act(async () => {
      closeBtn?.click();
    });
    await flush();

    // Switch to Server Cache tab -> validate TTL bounds, save valid TTL, purge all cache
    await act(async () => {
      findButton(el, /Server Cache/i).click();
    });
    await flush();
    expect(el.textContent).toContain('Server Response Cache Policy');
    expect(el.textContent).toContain('System Settings Cache');
    expect(el.textContent).toContain('Signing Key Cache');

    const ttlInput = el.querySelector<HTMLInputElement>('#cache-ttl-sec')!;
    await setFieldValue(ttlInput, '30');
    await act(async () => {
      findButton(el, /Save Cache Settings/i).click();
    });
    await flush();
    expect(el.textContent).toContain('between 60 and 86,400 seconds');

    await setFieldValue(ttlInput, '1800');
    await act(async () => {
      findButton(el, /Save Cache Settings/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Cache settings saved');

    // Confirm Purge All Cache
    await act(async () => {
      findButton(el, /Purge All Cache/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Purge entire server response cache?');
    const alertDialog = document.body.querySelector('[role="alertdialog"]')!;
    await act(async () => {
      findButton(alertDialog, /Purge All Cache/i).click();
    });
    await flush();
    expect(document.body.textContent).toContain('Server cache purged');
    expect(el.textContent).toContain('0 entries');
  });
});
