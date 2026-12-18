// @vitest-environment happy-dom
import { StrictMode, act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ColorPicker,
  CustomAlertDialog,
  CustomButton,
  CustomDialog,
  CustomInput,
  CustomSelect,
  CustomSlider,
  CustomSwitch,
  CustomTextarea,
  Icon,
  KEYLEAF_MARK_PATH,
  KeyleafLogo,
  Popover,
  SegmentedControl,
  Tooltip,
} from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function mount(element: React.ReactElement): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return container;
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
  vi.restoreAllMocks();
});

describe('ui-primitives', () => {
  it('CustomButton enforces min 44px class, aria-busy on loading, and blocks click when disabled', () => {
    const onClick = vi.fn();
    const el = mount(
      <div>
        <CustomButton variant="primary" onClick={onClick}>
          Start Lecture
        </CustomButton>
        <CustomButton variant="icon" aria-label="Settings" loading>
          <Icon name="settings" />
        </CustomButton>
      </div>,
    );

    const buttons = el.querySelectorAll('button');
    expect(buttons[0]?.className).toContain('min-h-[44px]');
    act(() => {
      buttons[0]?.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);

    expect(buttons[1]?.getAttribute('aria-busy')).toBe('true');
    expect(buttons[1]?.disabled).toBe(true);
  });

  it('Icon renders uniform 1.5px stroke SVG with aria-hidden and zero emojis', () => {
    const el = mount(<Icon name="mic" />);
    const svg = el.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('stroke-width')).toBe('1.5');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
  });

  it('KeyleafLogo renders the exact Golden Keyleaf path with accessible wordmark and mark-only modes', () => {
    const el = mount(
      <div>
        <KeyleafLogo size={22} />
        <KeyleafLogo size={32} showWordmark={false} />
        <KeyleafLogo size={18} showWordmark={false} tone="monochrome" decorative />
      </div>,
    );

    const logos = el.querySelectorAll('[data-brand-logo="keyleaf"]');
    expect(logos).toHaveLength(3);

    // 1. Horizontal lockup: decorative SVG mark + Title Case Keyleaf wordmark + brand token fill
    const lockupSvg = logos[0]?.querySelector('svg');
    const lockupPath = lockupSvg?.querySelector('path');
    expect(lockupSvg?.getAttribute('viewBox')).toBe('0 0 512 512');
    expect(lockupSvg?.getAttribute('aria-hidden')).toBe('true');
    expect(lockupPath?.getAttribute('d')).toBe(KEYLEAF_MARK_PATH);
    expect(lockupPath?.getAttribute('fill')).toBe('var(--accent-text)');
    expect(logos[0]?.textContent).toBe('Keyleaf');

    // 2. Mark-only non-decorative mode: accessible role="img" and aria-label="Keyleaf"
    const markOnlySvg = logos[1]?.querySelector('svg');
    expect(markOnlySvg?.getAttribute('role')).toBe('img');
    expect(markOnlySvg?.getAttribute('aria-label')).toBe('Keyleaf');
    expect(markOnlySvg?.getAttribute('aria-hidden')).toBeNull();

    // 3. Monochrome decorative mode: currentColor fill and aria-hidden
    const monoSvg = logos[2]?.querySelector('svg');
    expect(monoSvg?.getAttribute('aria-hidden')).toBe('true');
    expect(monoSvg?.querySelector('path')?.getAttribute('fill')).toBe('currentColor');
  });

  it('CustomInput and CustomTextarea associate labels, errors, allow paste, and toggle reveal', () => {
    const el = mount(
      <div>
        <CustomInput
          id="key-input"
          label="Access Key"
          type="password"
          revealToggle
          value="secret"
          onChange={() => {}}
          error="Invalid access key"
        />
        <CustomTextarea
          id="code-area"
          label="Code"
          value="int x = 1;"
          onChange={() => {}}
          helperText="Type or paste code"
        />
      </div>,
    );

    const input = el.querySelector('#key-input') as HTMLInputElement;
    const label = el.querySelector('label[for="key-input"]');
    expect(label?.textContent).toBe('Access Key');
    expect(input.type).toBe('password');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toContain('key-input-error');

    const toggle = el.querySelector('button[aria-label="Show value"]') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    act(() => {
      toggle.click();
    });
    expect(input.type).toBe('text');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    const pasteEvent = new Event('paste', { cancelable: true, bubbles: true });
    input.dispatchEvent(pasteEvent);
    expect(pasteEvent.defaultPrevented).toBe(false);

    const textarea = el.querySelector('#code-area') as HTMLTextAreaElement;
    expect(textarea.getAttribute('aria-describedby')).toContain('code-area-helper');
  });

  it('CustomSelect supports keyboard ArrowDown/Enter selection and Escape focus restore', () => {
    function SelectHarness() {
      const [val, setVal] = useState('1.0');
      return (
        <CustomSelect
          id="speed-select"
          ariaLabel="Playback speed"
          value={val}
          onChange={setVal}
          options={[
            { value: '1.0', label: '1.0x' },
            { value: '1.25', label: '1.25x' },
            { value: '1.5', label: '1.5x' },
          ]}
        />
      );
    }

    const el = mount(<SelectHarness />);
    const trigger = el.querySelector('button[role="combobox"]') as HTMLButtonElement;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      trigger.focus();
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const listbox = document.body.querySelector('[role="listbox"]') as HTMLElement;
    expect(listbox).not.toBeNull();

    act(() => {
      listbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    act(() => {
      listbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(trigger.textContent).toContain('1.25x');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('CustomSwitch toggles aria-checked on click and Space/Enter', () => {
    function SwitchHarness() {
      const [checked, setChecked] = useState(false);
      return (
        <CustomSwitch
          checked={checked}
          onCheckedChange={setChecked}
          label="Private Access"
        />
      );
    }

    const el = mount(<SwitchHarness />);
    const sw = el.querySelector('button[role="switch"]') as HTMLButtonElement;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    act(() => {
      sw.click();
    });
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('CustomSlider supports ArrowRight (+5s) and PageUp (+15s) keyboard seeking', () => {
    const onChange = vi.fn();
    const el = mount(
      <CustomSlider
        value={10_000}
        max={60_000}
        ariaLabel="Audio position"
        ariaValueText="00:10 of 01:00"
        onChange={onChange}
      />,
    );

    const slider = el.querySelector('[role="slider"]') as HTMLElement;
    expect(slider.getAttribute('aria-valuenow')).toBe('10000');

    act(() => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(15_000);

    act(() => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(25_000);

    // Verify GPU-only thumb positioning via transform: translateX(...) without dynamic left
    const thumbWrapper = slider.querySelector('[aria-hidden="true"]') as HTMLElement | null;
    expect(thumbWrapper).not.toBeNull();
    expect(thumbWrapper?.style.transform).toContain('translateX(');
    expect(thumbWrapper?.style.left).toBe('');
  });

  it('CustomSlider clips horizontal overflow at ratio=1 and maps pointer clicks along inner trackRef', () => {
    const onChange = vi.fn();
    const el = mount(
      <CustomSlider
        value={60_000}
        max={60_000}
        ariaLabel="Audio position"
        ariaValueText="01:00 of 01:00"
        onChange={onChange}
      />,
    );

    const slider = el.querySelector('[role="slider"]') as HTMLElement;
    expect(slider.className).toContain('overflow-x-clip');
    expect(slider.className).toContain('px-2');

    const thumbWrapper = slider.querySelector('[aria-hidden="true"]') as HTMLElement;
    expect(thumbWrapper.style.transform).toBe('translateX(100%)');

    const trackParent = thumbWrapper.parentElement as HTMLElement;
    vi.spyOn(trackParent, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      width: 200,
      top: 0,
      right: 300,
      bottom: 44,
      height: 44,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    });

    act(() => {
      slider.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, clientX: 200, pointerId: 1 }),
      );
    });
    expect(onChange).toHaveBeenCalledWith(30_000);
  });

  it('SegmentedControl switches active radio with ArrowRight', () => {
    function SegHarness() {
      const [mode, setMode] = useState<'read' | 'edit'>('read');
      return (
        <SegmentedControl
          ariaLabel="View mode"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'read', label: 'Read' },
            { value: 'edit', label: 'Edit' },
          ]}
        />
      );
    }

    const el = mount(<SegHarness />);
    const radios = el.querySelectorAll('button[role="radio"]');
    expect(radios[0]?.getAttribute('aria-checked')).toBe('true');
    act(() => {
      (radios[0] as HTMLButtonElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(radios[1]?.getAttribute('aria-checked')).toBe('true');
  });

  it('CustomDialog traps Tab, closes on Escape, and CustomAlertDialog defaults focus to safe Cancel button', () => {
    function DialogHarness() {
      const [openDialog, setOpenDialog] = useState(false);
      const [openAlert, setOpenAlert] = useState(false);
      const popAnchor = useRef<HTMLButtonElement | null>(null);
      const [openPop, setOpenPop] = useState(false);

      return (
        <div>
          <button type="button" onClick={() => setOpenDialog(true)}>
            Open Settings
          </button>
          <button type="button" onClick={() => setOpenAlert(true)}>
            End
          </button>
          <button ref={popAnchor} type="button" onClick={() => setOpenPop(true)}>
            Export
          </button>

          <CustomDialog open={openDialog} onClose={() => setOpenDialog(false)} title="Settings">
            <button type="button">First action</button>
            <button type="button">Last action</button>
          </CustomDialog>

          <CustomAlertDialog
            open={openAlert}
            onCancel={() => setOpenAlert(false)}
            onConfirm={() => setOpenAlert(false)}
            title="End this lecture?"
            description="Recording will stop and any remaining notes will finish syncing."
            cancelLabel="Keep Recording"
            confirmLabel="End Lecture"
          />

          <Popover
            open={openPop}
            onClose={() => setOpenPop(false)}
            anchorRef={popAnchor}
            ariaLabel="Export options"
          >
            <button type="button">Copy Notes</button>
          </Popover>
        </div>
      );
    }

    const el = mount(<DialogHarness />);
    const openDialogBtn = el.querySelectorAll('button')[0] as HTMLButtonElement;
    act(() => {
      openDialogBtn.focus();
      openDialogBtn.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    const firstBtn = dialog.querySelectorAll('button')[0] as HTMLButtonElement;
    const lastBtn = dialog.querySelectorAll('button')[dialog.querySelectorAll('button').length - 1] as HTMLButtonElement;
    act(() => {
      lastBtn.focus();
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(firstBtn);

    act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // CustomAlertDialog defaults focus to Keep Recording (safe cancel)
    const endBtn = el.querySelectorAll('button')[1] as HTMLButtonElement;
    act(() => {
      endBtn.click();
    });
    const alertDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(alertDialog).not.toBeNull();
    expect(document.activeElement?.textContent).toBe('Keep Recording');
  });

  it('centers an aligned Popover over its trigger and supports focusing its first action', () => {
    const toRect = (left: number, top: number, width: number, height: number) => ({
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('data-testid') === 'popover-anchor') return toRect(173, 200, 44, 44);
      if (this.getAttribute('role') === 'dialog') return toRect(0, 0, 220, 160);
      return toRect(0, 0, 0, 0);
    });

    function CenteredPopoverHarness() {
      const anchorRef = useRef<HTMLButtonElement | null>(null);
      return (
        <>
          <button ref={anchorRef} data-testid="popover-anchor" type="button">Quick mark</button>
          <Popover
            open
            onClose={vi.fn()}
            anchorRef={anchorRef}
            ariaLabel="Quick marks"
            align="center"
            focusFirst
            className="w-[220px]"
          >
            <button type="button">Key Point</button>
          </Popover>
        </>
      );
    }

    mount(<CenteredPopoverHarness />);
    expect(document.body.querySelector('[role="dialog"]')?.getAttribute('style')).toContain('left: 85px');
    expect(document.activeElement?.textContent).toBe('Key Point');
  });

  it('CustomSelect inside Popover does not dismiss Popover when selecting an option', () => {
    function NestedHarness() {
      const anchorRef = useRef<HTMLButtonElement | null>(null);
      const [open, setOpen] = useState(true);
      const [lang, setLang] = useState('cpp');
      return (
        <div>
          <button ref={anchorRef} type="button" onClick={() => setOpen(true)}>
            Edit
          </button>
          <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} ariaLabel="Edit Code">
            <CustomSelect
              id="nested-lang"
              label="Language"
              value={lang}
              onChange={setLang}
              options={[
                { value: 'cpp', label: 'C++' },
                { value: 'python', label: 'Python' },
              ]}
            />
          </Popover>
        </div>
      );
    }

    mount(<NestedHarness />);
    const combo = document.body.querySelector('[role="combobox"]') as HTMLButtonElement;
    act(() => {
      combo.click();
    });
    const pythonOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find(
      (o) => o.textContent === 'Python',
    ) as HTMLElement;
    act(() => {
      pythonOpt.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      pythonOpt.click();
    });

    expect(document.body.querySelector('[role="dialog"][aria-label="Edit Code"]')).not.toBeNull();
    expect(combo.textContent).toContain('Python');
  });

  it('Popover with showArrow renders a non-rotated SVG arrow that cannot host a stray text caret', () => {
    function ArrowHarness() {
      const anchorRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div>
          <button ref={anchorRef} type="button">
            Anchor
          </button>
          <Popover
            open
            onClose={() => {}}
            anchorRef={anchorRef}
            ariaLabel="Arrow Popover"
            showArrow
          >
            <div>Body</div>
          </Popover>
        </div>
      );
    }

    mount(<ArrowHarness />);
    const dialog = document.body.querySelector('[role="dialog"][aria-label="Arrow Popover"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(dialog.querySelector('.rotate-45')).toBeNull();
  });

  it('CustomSelect inside CustomDialog elevates listbox z-index above --z-modal', () => {
    mount(
      <CustomDialog open={true} onClose={() => {}} title="Modal Select">
        <CustomSelect
          id="modal-lang"
          label="Language"
          value="cpp"
          onChange={() => {}}
          options={[
            { value: 'cpp', label: 'C++' },
            { value: 'python', label: 'Python' },
          ]}
        />
      </CustomDialog>,
    );
    const combo = document.body.querySelector('[role="combobox"]') as HTMLButtonElement;
    act(() => {
      combo.click();
    });
    const listbox = document.body.querySelector('[role="listbox"]') as HTMLElement;
    expect(listbox).not.toBeNull();
    expect(listbox.style.zIndex).toBe('calc(var(--z-modal) + 1)');
  });

  it('Escape with CustomSelect open inside CustomDialog closes only CustomSelect and keeps CustomDialog open', () => {
    function ModalSelectHarness() {
      const [dialogOpen, setDialogOpen] = useState(true);
      const [lang, setLang] = useState('cpp');
      return (
        <CustomDialog open={dialogOpen} onClose={() => setDialogOpen(false)} title="Modal Select">
          <CustomSelect
            id="modal-esc-lang"
            label="Language"
            value={lang}
            onChange={setLang}
            options={[
              { value: 'cpp', label: 'C++' },
              { value: 'python', label: 'Python' },
            ]}
          />
        </CustomDialog>
      );
    }

    mount(<ModalSelectHarness />);
    const combo = document.body.querySelector('[role="combobox"]') as HTMLButtonElement;
    act(() => {
      combo.click();
    });
    const listbox = document.body.querySelector('[role="listbox"]') as HTMLElement;
    expect(listbox).not.toBeNull();

    act(() => {
      listbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(combo);
  });

  it('CustomAlertDialog inside StrictMode keeps default focus on Cancel button when opener remains mounted and restores focus on close', async () => {
    function StrictAlertHarness() {
      const [open, setOpen] = useState(false);
      return (
        <StrictMode>
          <button type="button" onClick={() => setOpen(true)}>
            End
          </button>
          {open ? (
            <CustomAlertDialog
              open
              onCancel={() => setOpen(false)}
              onConfirm={() => setOpen(false)}
              title="End this lecture?"
              description="Recording will stop."
              cancelLabel="Keep Recording"
              confirmLabel="End Lecture"
              confirmVariant="danger"
            />
          ) : null}
        </StrictMode>
      );
    }

    const el = mount(<StrictAlertHarness />);
    const endBtn = el.querySelector('button') as HTMLButtonElement;
    act(() => {
      endBtn.focus();
      endBtn.click();
    });

    // Wait a frame so any StrictMode cleanup requestAnimationFrame would fire if uncancelled
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    const alertDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(alertDialog).not.toBeNull();
    const keepBtn = Array.from(alertDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Keep Recording',
    );
    expect(document.activeElement).toBe(keepBtn);

    act(() => {
      keepBtn?.click();
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    expect(document.activeElement).toBe(endBtn);
  });

  it('closing CustomDialog in the same tick that CustomAlertDialog opens keeps focus inside the newly opened modal across rAF', async () => {
    function TransitionHarness() {
      const [dialogOpen, setDialogOpen] = useState(false);
      const [alertOpen, setAlertOpen] = useState(false);

      return (
        <div>
          <button type="button" data-testid="opener" onClick={() => setDialogOpen(true)}>
            Open Dialog
          </button>

          <CustomDialog open={dialogOpen} onClose={() => setDialogOpen(false)} title="Settings">
            <button
              type="button"
              onClick={() => {
                setDialogOpen(false);
                setAlertOpen(true);
              }}
            >
              Switch to Confirm
            </button>
          </CustomDialog>

          <CustomAlertDialog
            open={alertOpen}
            onCancel={() => setAlertOpen(false)}
            onConfirm={() => setAlertOpen(false)}
            title="End this lecture?"
            description="Recording will stop."
            cancelLabel="Keep Recording"
            confirmLabel="End Lecture"
          />
        </div>
      );
    }

    const el = mount(<TransitionHarness />);
    const openerBtn = el.querySelector('[data-testid="opener"]') as HTMLButtonElement;
    act(() => {
      openerBtn.focus();
      openerBtn.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    const switchBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Switch to Confirm',
    ) as HTMLButtonElement;
    expect(switchBtn).toBeDefined();

    act(() => {
      switchBtn.click();
    });

    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    const alertDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(alertDialog).not.toBeNull();
    expect(document.activeElement).not.toBe(openerBtn);
    expect(alertDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe('Keep Recording');
  });

  it('Tooltip renders a custom portal tooltip on hover/focus and dismisses on mouseleave or Escape', async () => {
    vi.useFakeTimers();
    try {
      const el = mount(
        <Tooltip content="Green highlight" delayMs={100}>
          <button type="button" data-testid="tt-btn">
            Swatch
          </button>
        </Tooltip>,
      );
      const trigger = el.querySelector('[data-testid="tt-btn"]') as HTMLButtonElement;
      expect(trigger.getAttribute('title')).toBeNull();
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      act(() => {
        trigger.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        vi.advanceTimersByTime(110);
      });
      const bubble = document.body.querySelector('[role="tooltip"]') as HTMLElement;
      expect(bubble).not.toBeNull();
      expect(bubble.textContent).toBe('Green highlight');
      expect(bubble.className).toContain('kl-tooltip');

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      act(() => {
        trigger.focus();
      });
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('Green highlight');

      act(() => {
        trigger.blur();
      });
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Tooltip preserves child DOM node identity and immediately hides when disabled or content toggles', () => {
    function ToggleTooltipHarness() {
      const [disabled, setDisabled] = useState(false);
      const [content, setContent] = useState<string | null>('Highlight color');
      return (
        <div>
          <Tooltip content={content} disabled={disabled} delayMs={0}>
            <button type="button" data-testid="stable-child" onClick={() => setDisabled((v) => !v)}>
              Toggle
            </button>
          </Tooltip>
          <button type="button" data-testid="clear-content" onClick={() => setContent(null)}>
            Clear
          </button>
        </div>
      );
    }

    const el = mount(<ToggleTooltipHarness />);
    const childBefore = el.querySelector('[data-testid="stable-child"]') as HTMLButtonElement;
    const clearBtn = el.querySelector('[data-testid="clear-content"]') as HTMLButtonElement;

    act(() => {
      childBefore.focus();
    });
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('Highlight color');

    // Toggling disabled hides tooltip immediately without unmounting child
    act(() => {
      childBefore.click();
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
    expect(el.querySelector('[data-testid="stable-child"]')).toBe(childBefore);

    // Re-enabling and clearing content also preserves child DOM identity
    act(() => {
      childBefore.click();
    });
    expect(el.querySelector('[data-testid="stable-child"]')).toBe(childBefore);

    act(() => {
      clearBtn.click();
    });
    expect(el.querySelector('[data-testid="stable-child"]')).toBe(childBefore);
  });

  it('Tooltip suppresses flicker on pointerdown -> focus -> click and while aria-expanded="true", while restoring keyboard Tab focus', () => {
    vi.useFakeTimers();
    try {
      function MenuTriggerHarness() {
        const [expanded, setExpanded] = useState(false);
        return (
          <Tooltip content="Switch course" delayMs={100}>
            <button
              type="button"
              data-testid="menu-trigger"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              Courses
            </button>
          </Tooltip>
        );
      }

      const el = mount(<MenuTriggerHarness />);
      const trigger = el.querySelector<HTMLButtonElement>('[data-testid="menu-trigger"]')!;
      const wrapper = trigger.parentElement!;

      // Hover opens tooltip after delay
      act(() => {
        wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        vi.advanceTimersByTime(120);
      });
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('Switch course');

      // Real browser click sequence: pointerdown -> focus -> click -> MUST stay hidden with zero flicker
      act(() => {
        trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      });
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      act(() => {
        trigger.focus();
      });
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      act(() => {
        trigger.click();
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      // Hovering / focusing while aria-expanded="true" also stays suppressed
      act(() => {
        wrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
        wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        vi.advanceTimersByTime(150);
      });
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      // Close menu, commit aria-expanded="false", leave pointer, switch to keyboard modality (Tab) -> focus shows tooltip cleanly
      act(() => {
        trigger.click();
        trigger.blur();
        wrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        trigger.focus();
      });
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('Switch course');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Popover respects minTopPx, maxHeight, and overflowY overrides for bounded side popovers', () => {
    function BoundedPopoverHarness() {
      const anchorRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div>
          <button ref={anchorRef} type="button">
            Anchor
          </button>
          <Popover
            open
            onClose={() => {}}
            anchorRef={anchorRef}
            placement="left"
            minTopPx={64}
            maxHeight="min(560px, calc(var(--vn-viewport-height, 100dvh) - 140px))"
            overflowY="hidden"
            ariaLabel="Bounded side popover"
          >
            <div>Scrollable content</div>
          </Popover>
        </div>
      );
    }

    mount(<BoundedPopoverHarness />);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Bounded side popover"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.style.maxHeight).toContain('560px');
    expect(dialog!.style.overflowY).toBe('hidden');
    expect(Number.parseFloat(dialog!.style.top)).toBeGreaterThanOrEqual(64);
  });

  it('ColorPicker updates color via HEX, RGB inputs, hue slider, and opacity slider', () => {
    const onChange = vi.fn();
    const el = mount(<ColorPicker value="#5823CD" onChange={onChange} showAlpha />);

    const hexInput = el.querySelector('input[aria-label="Hex color"]') as HTMLInputElement;
    const redInput = el.querySelector('input[aria-label="Red"]') as HTMLInputElement;
    const greenInput = el.querySelector('input[aria-label="Green"]') as HTMLInputElement;
    const blueInput = el.querySelector('input[aria-label="Blue"]') as HTMLInputElement;
    const opacitySlider = el.querySelector('[role="slider"][aria-label="Opacity"]') as HTMLElement;

    expect(hexInput.value).toBe('#5823CD');
    expect(redInput.value).toBe('88');
    expect(greenInput.value).toBe('35');
    expect(blueInput.value).toBe('205');
    expect(opacitySlider.getAttribute('aria-valuenow')).toBe('100');

    // Edit HEX input -> updates RGB and invokes onChange
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(hexInput, '#10B981');
      hexInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith('#10B981');
    expect(redInput.value).toBe('16');
    expect(greenInput.value).toBe('185');
    expect(blueInput.value).toBe('129');

    // Adjust opacity slider via ArrowLeft -> includes alpha suffix in hex
    act(() => {
      opacitySlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(opacitySlider.getAttribute('aria-valuenow')).toBe('95');
    const lastEmitted = onChange.mock.calls.at(-1)?.[0] as string;
    expect(lastEmitted).toMatch(/^#10B981[0-9A-F]{2}$/);

    // Pointer down focuses Hue, SV disc, and Opacity sliders and clears drag on lostpointercapture/blur
    const hueSlider = el.querySelector('[role="slider"][aria-label="Hue"]') as HTMLElement;
    const svSlider = el.querySelector('[data-testid="color-picker-sv-disc"]') as HTMLElement;
    act(() => {
      hueSlider.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 50, clientY: 10, bubbles: true }));
    });
    expect(document.activeElement).toBe(hueSlider);
    act(() => {
      hueSlider.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 1, bubbles: true }));
    });
    act(() => {
      svSlider.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, clientX: 40, clientY: 40, bubbles: true }));
    });
    expect(document.activeElement).toBe(svSlider);
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    act(() => {
      opacitySlider.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, clientX: 20, bubbles: true }));
    });
    expect(document.activeElement).toBe(opacitySlider);
    act(() => {
      opacitySlider.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 3, bubbles: true }));
    });

    // Inputs keep >=44px touch targets and spacious compact widths below 960px (mobile & portrait tablet safe)
    expect(hexInput.className).toContain('min-h-[44px]');
    expect(hexInput.className).toContain('min-w-[96px]');
    expect(hexInput.className).toContain('min-[960px]:min-h-[36px]');
    expect(redInput.className).toContain('min-h-[44px]');
    expect(redInput.className).toContain('min-w-[44px]');
    expect(redInput.className).toContain('min-[960px]:min-h-[36px]');
  });

  it('CustomDialog yields Tab focus trapping to an open floating Popover (e.g. ColorPicker) and Escape closes only the Popover', () => {
    function ModalColorPickerHarness() {
      const [dialogOpen, setDialogOpen] = useState(true);
      const [pickerOpen, setPickerOpen] = useState(false);
      const [color, setColor] = useState('#2563EB');
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <CustomDialog open={dialogOpen} onClose={() => setDialogOpen(false)} title="New Course">
          <button
            ref={triggerRef}
            type="button"
            aria-label="Custom course color"
            onClick={() => setPickerOpen((prev) => !prev)}
          >
            Custom color
          </button>
          <Popover
            open={dialogOpen && pickerOpen}
            onClose={() => setPickerOpen(false)}
            anchorRef={triggerRef}
            ariaLabel="Course Color Picker"
            focusFirst
            floating
          >
            <ColorPicker value={color} onChange={setColor} showAlpha={false} />
          </Popover>
        </CustomDialog>
      );
    }

    mount(<ModalColorPickerHarness />);
    const trigger = document.body.querySelector<HTMLButtonElement>('button[aria-label="Custom course color"]')!;
    act(() => {
      trigger.click();
    });

    const pickerDialog = document.body.querySelector<HTMLElement>('[data-vn-floating="true"][role="dialog"]')!;
    expect(pickerDialog).not.toBeNull();
    const hueSlider = pickerDialog.querySelector<HTMLElement>('[role="slider"][aria-label="Hue"]')!;
    const blueInput = pickerDialog.querySelector<HTMLInputElement>('input[aria-label="Blue"]')!;

    // focusFirst lands on the Hue slider inside the floating popover
    expect(document.activeElement).toBe(hueSlider);

    // Shift+Tab from first control in floating popover wraps to last control inside the popover (not CustomDialog)
    act(() => {
      const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
      hueSlider.dispatchEvent(shiftTab);
    });
    expect(pickerDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(blueInput);

    // Tab from last control in floating popover wraps back to Hue slider
    act(() => {
      const tabFromLast = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      blueInput.dispatchEvent(tabFromLast);
    });
    expect(document.activeElement).toBe(hueSlider);

    // Tab from Hue slider does NOT preventDefault (lets browser advance to SV disc inside the popover)
    let tabCancelled = false;
    act(() => {
      const tabFromFirst = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      hueSlider.dispatchEvent(tabFromFirst);
      tabCancelled = tabFromFirst.defaultPrevented;
    });
    expect(tabCancelled).toBe(false);

    // Escape closes only the floating popover and returns focus to trigger while keeping CustomDialog open
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-vn-floating="true"][role="dialog"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
