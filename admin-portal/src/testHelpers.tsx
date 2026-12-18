import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App, type AppProps } from './App';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeContainer: HTMLElement | null = null;
let activeRoot: Root | null = null;

export async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

export async function waitMs(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  await flushMicrotasks();
}

export function unmountTestPortal(): void {
  if (activeRoot) {
    act(() => {
      activeRoot!.unmount();
    });
    activeRoot = null;
  }
  if (activeContainer) {
    activeContainer.remove();
    activeContainer = null;
  }
  document.body.innerHTML = '';
}

export async function mountTestPortal(props: AppProps = {}): Promise<HTMLElement> {
  unmountTestPortal();
  activeContainer = document.createElement('div');
  document.body.appendChild(activeContainer);
  activeRoot = createRoot(activeContainer);
  await act(async () => {
    activeRoot!.render(createElement(App, props));
  });
  await flushMicrotasks();
  return activeContainer;
}

export function findButtonByText(rootEl: ParentNode, textMatch: RegExp): HTMLButtonElement {
  const buttons = Array.from(rootEl.querySelectorAll<HTMLButtonElement>('button'));
  const found = buttons.find((b) => textMatch.test(b.textContent ?? ''));
  if (!found) {
    throw new Error(`Button matching ${String(textMatch)} not found`);
  }
  return found;
}

export function findSwitchByLabel(rootEl: ParentNode, labelMatch: RegExp): HTMLButtonElement {
  const switches = Array.from(rootEl.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
  const found = switches.find((sw) => {
    const direct = sw.getAttribute('aria-label') ?? '';
    const labelledBy = sw.getAttribute('aria-labelledby');
    const resolved = labelledBy ? (document.getElementById(labelledBy)?.textContent ?? '') : '';
    return labelMatch.test(direct) || labelMatch.test(resolved);
  });
  if (!found) {
    throw new Error(`Switch matching ${String(labelMatch)} not found`);
  }
  return found;
}

export async function setFieldValue(input: HTMLInputElement, value: string): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
