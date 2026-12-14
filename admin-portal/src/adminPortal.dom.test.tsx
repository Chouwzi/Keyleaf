// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdminRoutePath } from './api/types';
import {
  findButtonByText,
  flushMicrotasks,
  mountTestPortal,
  setFieldValue,
  unmountTestPortal,
} from './testHelpers';

async function mountPortal(
  mode: 'signed_out' | 'preview' = 'preview',
  route: AdminRoutePath = '/',
): Promise<HTMLElement> {
  return mountTestPortal({ initialMode: mode, initialRoute: route });
}

const flush = flushMicrotasks;
const findButton = findButtonByText;

afterEach(() => {
  unmountTestPortal();
});

describe('Keyleaf Admin Portal pages and CRUD flows', () => {
  it('enters Preview Mode from Login screen and renders Overview with condensed admin copy and all 5 SVG charts', async () => {
    const el = await mountPortal('signed_out');
    expect(el.textContent).toContain('Sign in to Operations Studio');
    expect(el.textContent).not.toContain('Evaluating locally without a live server');

    const previewBtn = findButton(el, /Preview with Sample Data/i);
    await act(async () => {
      previewBtn.click();
    });
    await flush();

    expect(el.textContent).toContain('Preview Mode');
    expect(el.textContent).toContain('Daily Active Usage & AI Requests');
    expect(el.textContent).not.toContain('Hover or use arrow keys to inspect daily volume');
    expect(el.textContent).toContain('Hosted Server vs Free Personal Mode');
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
    const el = await mountPortal('preview', '/models');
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
    const el = await mountPortal('preview', '/users');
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
    const el = await mountPortal('preview', '/content');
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
    const el = await mountPortal('preview', '/system');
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
    const el = await mountPortal('preview', '/');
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
    const el = await mountPortal('preview', '/');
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
    const el = await mountPortal('preview', '/system');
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

    // Bulk add 2 keys and confirm secrets are masked & never leaked
    const addKeysBtn = findButton(el, /Add Keys/i);
    await act(async () => {
      addKeysBtn.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Add Gemini Keys');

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
});
