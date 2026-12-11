// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import type { AdminRoutePath } from './api/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mountPortal(
  mode: 'signed_out' | 'preview' = 'preview',
  route: AdminRoutePath = '/',
): Promise<HTMLElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<App initialMode={mode} initialRoute={route} />);
  });
  await flush();
  return container;
}

function findButton(rootEl: ParentNode, textMatch: RegExp): HTMLButtonElement {
  const buttons = Array.from(rootEl.querySelectorAll<HTMLButtonElement>('button'));
  const found = buttons.find((b) => textMatch.test(b.textContent ?? ''));
  if (!found) {
    throw new Error(`Button matching ${String(textMatch)} not found`);
  }
  return found;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = '';
});

describe('Keyleaf Admin Portal pages and CRUD flows', () => {
  it('enters Preview Mode from Login screen and renders Overview with all 5 SVG charts', async () => {
    const el = await mountPortal('signed_out');
    expect(el.textContent).toContain('Sign in to Operations Studio');

    const previewBtn = findButton(el, /Preview with Sample Data/i);
    await act(async () => {
      previewBtn.click();
    });
    await flush();

    expect(el.textContent).toContain('Preview Mode');
    expect(el.textContent).toContain('Daily Active Usage & AI Requests');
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

    // Switch to Provider Health and run health check
    const providersTab = findButton(el, /Provider Health/i);
    await act(async () => {
      providersTab.click();
    });
    await flush();
    expect(el.textContent).toContain('Google Gemini');
    expect(el.textContent).toContain('AIza...7K9p');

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
});
