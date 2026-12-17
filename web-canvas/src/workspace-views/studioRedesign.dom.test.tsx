// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StrictMode, act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SegmentedControl } from '../ui-primitives';
import {
  BrowserLiveHostLink,
  createHostRuntime,
  HostRuntimeProvider,
  INITIAL_CAPTURE_PROJECTION,
  INITIAL_DOCUMENT_PROJECTION,
  INITIAL_VAULT_PROJECTION,
  InMemoryHostLink,
  InMemoryNotebookPersistence,
  NotebookStore,
  type HostLink,
  type HostRuntime,
  type HostToWebFrame,
  type Lecture,
} from '../bridge-client';
import { I18nProvider, LANGUAGE_STORAGE_KEY } from '../i18n';
import {
  findTextRanges,
  isPotentiallyCatastrophicRegex,
} from '../living-editor/extensions/findHighlightPlugin';
import {
  computeRubberBandPeekPx,
  isInsideHorizontalScrollContainer,
  MOBILE_TS_PEEK_CONFIG,
  useMobileTimestampPeek,
} from '../living-editor';
import { resolveBookmarkDisplayLabel } from '../living-editor/extensions/AudioBookmarkNode';
import {
  clearAskSuggestions,
  getAskSuggestions,
  MAX_ASK_SUGGESTIONS,
  sanitizeSuggestedQuestions,
  setAskSuggestions,
} from '../shared/askSuggestionsStore';
import {
  analyzeLectureVisual,
  VisualServiceUnavailableError,
  type LectureVisualFile,
} from '../shared/lectureVisuals';
import { formatLecturePrintableHtml } from '../shared/noteFormatting';
import {
  CustomButton,
  CustomSelect,
  ToastProvider,
  ToastViewport,
  useToast,
  type ToastContextValue,
} from '../ui-primitives';
import {
  computeMagneticOffsetBounds,
  computeMagneticPillTargetY,
  computeMaxPillOffsetY,
  isPointerInMagneticField,
  isPointerInsideLivePill,
  useMagneticEdgePill,
} from './useMagneticEdgePill';
import {
  computePaneFlipDelta,
  parseTranslateX,
  usePaneShiftGlide,
} from './usePaneShiftGlide';
import { CourseDetailView } from './CourseDetailView';
import { HomeView } from './HomeView';
import { QuickMarkBar } from './QuickMarkBar';
import { matchBlocksByQuery, normalizeFindText } from './SessionFindBar';
import { TopCourseStrip } from './TopCourseStrip';
import { TranscriptStrip } from './TranscriptStrip';
import { reconcileLecturesForDisplay, WorkspaceShell } from './WorkspaceShell';
import {
  ASK_SIDEBAR_WIDTH_STORAGE_KEY,
  CourseAskSheet,
} from './CourseAskSheet';
import { ExportShareModal } from './ExportShareModal';
import { NewLectureModeDialog } from './NewLectureModeDialog';
import { setPrivateNote } from '../shared/notePrivacy';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function mockViewport(widthPx: number, reducedMotion = false): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      if (query.includes('prefers-reduced-motion')) {
        return {
          matches: reducedMotion,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        };
      }
      const match = query.match(/min-width:\s*(\d+)px/);
      const threshold = match ? Number(match[1]) : 0;
      return {
        matches: widthPx >= threshold,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

function mountShell(options?: {
  widthPx?: number;
  reducedMotion?: boolean;
  seedDemo?: boolean;
  runtime?: HostRuntime;
}): { el: HTMLElement; runtime: HostRuntime } {
  mockViewport(options?.widthPx ?? 1440, options?.reducedMotion ?? false);
  const runtime =
    options?.runtime ??
    createHostRuntime(
      new InMemoryHostLink({
        targetWindow: window,
        autoInstallHook: true,
        seedDemo: options?.seedDemo ?? true,
      }),
    );
  activeRuntime = runtime;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <HostRuntimeProvider runtime={runtime}>
        <ToastProvider>
          <WorkspaceShell />
        </ToastProvider>
      </HostRuntimeProvider>,
    );
  });
  return { el: container, runtime };
}

function unmountAll(): void {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  activeRuntime?.dispose();
  activeRuntime = null;
  container?.remove();
  container = null;
}

afterEach(() => {
  unmountAll();
  document.body.innerHTML = '';
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  delete (window as unknown as Record<string, unknown>).__keyleafMock;
  vi.restoreAllMocks();
});

describe('Apple HIG Studio Redesign — Group 1: Magnetic Edge Pill Physics & Clamping', () => {
  it('computes strict vertical travel clamp from editBarHeight and pillHeight', () => {
    expect(computeMaxPillOffsetY(520, 180)).toBe(170);
    expect(computeMaxPillOffsetY(200, 200)).toBe(0);
    expect(computeMaxPillOffsetY(120, 200)).toBe(0);
    expect(computeMaxPillOffsetY(Number.NaN, 180)).toBe(0);
  });

  it('tracks geometric center across left proximity, travel lane, gap, and edit bar; freezes inside live pill; returns to 0 far away', () => {
    const editRect = { top: 100, bottom: 600, left: 1320, right: 1376, height: 500 };
    const pillBaseRect = { top: 260, bottom: 440, left: 1254, right: 1310, height: 180 };
    const bounds = computeMagneticOffsetBounds(editRect, pillBaseRect);
    expect(bounds).toEqual({ minOffset: -160, maxOffset: 160 });

    // Inside edit bar -> tracks geometric center (rest center = 350; 200 - 350 = -150)
    expect(isPointerInMagneticField(1348, 200, editRect, pillBaseRect)).toBe(true);
    expect(computeMagneticPillTargetY(1348, 200, editRect, pillBaseRect, 0)).toEqual({
      mode: 'track',
      targetY: -150,
    });

    // Left proximity of RecorderPill (within 72px left of pillBaseRect.left=1254 -> 1200) -> tracks!
    expect(isPointerInMagneticField(1200, 500, editRect, pillBaseRect)).toBe(true);
    expect(computeMagneticPillTargetY(1200, 500, editRect, pillBaseRect, 0)).toEqual({
      mode: 'track',
      targetY: 150,
    });

    // Empty vertical travel lane above RecorderPill (same X=1280, Y=170 above live pill [260..440]) -> tracks!
    expect(computeMagneticPillTargetY(1280, 170, editRect, pillBaseRect, 0)).toEqual({
      mode: 'track',
      targetY: -160,
    });

    // Hovering INSIDE live RecorderPill (shifted to currentOffsetY = -120 -> live top=140, bottom=320) -> FREEZES at -120!
    expect(isPointerInsideLivePill(1280, 220, pillBaseRect, -120)).toBe(true);
    expect(computeMagneticPillTargetY(1280, 220, editRect, pillBaseRect, -120)).toEqual({
      mode: 'freeze',
      targetY: -120,
    });

    // Extreme top/bottom inside edit bar -> strictly clamped to [-160, +160]
    expect(computeMagneticPillTargetY(1348, 102, editRect, pillBaseRect, 0)).toEqual({
      mode: 'track',
      targetY: -160,
    });
    expect(computeMagneticPillTargetY(1348, 598, editRect, pillBaseRect, 0)).toEqual({
      mode: 'track',
      targetY: 160,
    });

    // Moving far left onto notes canvas (< 1254 - 72 = 1182) -> returns to 0
    expect(isPointerInMagneticField(600, 250, editRect, pillBaseRect)).toBe(false);
    expect(computeMagneticPillTargetY(600, 250, editRect, pillBaseRect, -120)).toEqual({
      mode: 'return',
      targetY: 0,
    });

    // Outside vertical field -> returns to 0
    expect(computeMagneticPillTargetY(1348, 20, editRect, pillBaseRect, -120)).toEqual({
      mode: 'return',
      targetY: 0,
    });
    expect(computeMagneticPillTargetY(1348, 700, editRect, pillBaseRect, -120)).toEqual({
      mode: 'return',
      targetY: 0,
    });
  });

  it('re-measures edit bar rect after transform transitionend and 380ms settle so magnetic left edge is never stale (+16px bug)', () => {
    vi.useFakeTimers();
    mockViewport(1440, false);

    let settled = false;
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    function MagneticHarness() {
      const editBarRef = useRef<HTMLDivElement | null>(null);
      const pillTrackRef = useRef<HTMLDivElement | null>(null);
      useMagneticEdgePill({
        enabled: true,
        hasOpenPopover: false,
        editBarRef,
        pillTrackRef,
      });
      return (
        <div>
          <div ref={editBarRef} data-testid="harness-edit" />
          <div ref={pillTrackRef} data-testid="harness-pill" />
        </div>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<MagneticHarness />);
    });

    const editEl = container.querySelector<HTMLElement>('[data-testid="harness-edit"]')!;
    const pillEl = container.querySelector<HTMLElement>('[data-testid="harness-pill"]')!;

    vi.spyOn(editEl, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          left: settled ? 1320 : 1336,
          right: settled ? 1376 : 1392,
          top: 100,
          bottom: 600,
          width: 56,
          height: 500,
          x: settled ? 1320 : 1336,
          y: 100,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    vi.spyOn(pillEl, 'getBoundingClientRect').mockReturnValue({
      left: 1254,
      right: 1310,
      top: 260,
      bottom: 440,
      width: 56,
      height: 180,
      x: 1254,
      y: 260,
      toJSON: () => ({}),
    } as DOMRect);

    // Transition settles from +16px offset (1336) to resting left=1320
    settled = true;
    const transitionEvent = new Event('transitionend', { bubbles: true }) as TransitionEvent;
    Object.defineProperty(transitionEvent, 'propertyName', { value: 'transform' });
    act(() => {
      editEl.dispatchEvent(transitionEvent);
    });

    // Pointer at clientX=1316 (4px left of settled editRect.left=1320, well inside leftPaddingPx=8,
    // which would FAIL if cachedEditRect were still stale at 1336!)
    act(() => {
      const move = new Event('pointermove', { bubbles: true }) as PointerEvent;
      Object.defineProperty(move, 'pointerType', { value: 'mouse' });
      Object.defineProperty(move, 'clientX', { value: 1316 });
      Object.defineProperty(move, 'clientY', { value: 200 });
      window.dispatchEvent(move);
      const step = rafQueue.shift();
      step?.(16);
      const step2 = rafQueue.shift();
      step2?.(32);
    });

    const transform = pillEl.style.transform;
    const match = transform.match(/translate3d\(0,\s*(-?[\d.]+)px,\s*0\)/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeLessThan(-1);
    vi.useRealTimers();
  });
});

describe('Apple HIG Studio Redesign — Group 2: Thanh Edit PC 3-State Choreography & Escape', () => {
  it('runs 3-state RecorderPill shift + desktop-edit-rail behind it when rail is collapsed, and exits cleanly on Escape without forcing rail state', () => {
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });

    // Rail starts open -> edge dock hidden (zero duplicate RecorderPill)
    expect(el.querySelector('.kl-rail-dock')?.getAttribute('data-open')).toBe('true');
    expect(el.querySelector('[data-testid="desktop-edit-stage"]')).toBeNull();

    // Collapse studio rail -> State 1 (right-edge RecorderPill visible, no edit rail yet)
    const railToggle = el.querySelector<HTMLButtonElement>('[data-testid="top-studio-rail-toggle"]');
    expect(railToggle).not.toBeNull();
    act(() => {
      railToggle!.click();
    });
    expect(el.querySelector('.kl-rail-dock')?.getAttribute('data-open')).toBe('false');
    expect(el.querySelector('[data-testid="desktop-edit-pill-track"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="desktop-edit-rail"]')).toBeNull();

    // Enter Edit Mode with rail collapsed -> States 2 & 3 (RecorderPill shifts left, vertical Thanh edit PC reveals behind it)
    const editBtn = el.querySelector<HTMLButtonElement>('[data-testid="edit-notes-toggle"]');
    expect(editBtn).not.toBeNull();
    act(() => {
      editBtn!.click();
    });

    expect(el.querySelector('.kl-rail-dock')?.getAttribute('data-open')).toBe('false');
    const edgeDock = el.querySelector<HTMLElement>('[data-testid="desktop-edit-stage"]');
    expect(edgeDock).not.toBeNull();
    expect(edgeDock!.querySelector('.kl-edge-pill-shift')?.getAttribute('data-editing')).toBe('true');
    const editRail = edgeDock!.querySelector<HTMLElement>('[data-testid="desktop-edit-rail"]');
    expect(editRail).not.toBeNull();
    expect(editRail!.getAttribute('data-phase')).toBe('open');
    expect(editRail!.querySelector('[data-testid="desktop-edit-done"]')).not.toBeNull();

    // Press Escape -> exits edit mode cleanly while preserving user's collapsed studio rail state
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(el.querySelector('[data-testid="desktop-edit-rail"]')).toBeNull();
    expect(el.querySelector('.kl-rail-dock')?.getAttribute('data-open')).toBe('false');
    expect(el.querySelector('.kl-edge-pill-shift')?.getAttribute('data-editing')).toBe('false');
  });
});

describe('Apple HIG Studio Redesign — Group 3: Mobile Swipe-Peek Timestamps & Persistent Toggle', () => {
  it('applies 1:1 tracking up to naturalRevealPx and asymptotic rubber-band beyond, and skips horizontal scrollers', () => {
    expect(computeRubberBandPeekPx(0)).toBe(0);
    expect(computeRubberBandPeekPx(40)).toBe(40);
    expect(computeRubberBandPeekPx(MOBILE_TS_PEEK_CONFIG.naturalRevealPx)).toBe(
      MOBILE_TS_PEEK_CONFIG.naturalRevealPx,
    );
    const overdrag = computeRubberBandPeekPx(180);
    expect(overdrag).toBeGreaterThan(MOBILE_TS_PEEK_CONFIG.naturalRevealPx);
    expect(overdrag).toBeLessThan(
      MOBILE_TS_PEEK_CONFIG.naturalRevealPx + MOBILE_TS_PEEK_CONFIG.rubberBandDimPx,
    );

    const rootWrap = document.createElement('div');
    const tableScroll = document.createElement('div');
    tableScroll.className = 'vn-table-scroll';
    const cell = document.createElement('td');
    tableScroll.appendChild(cell);
    rootWrap.appendChild(tableScroll);
    expect(isInsideHorizontalScrollContainer(cell, rootWrap)).toBe(true);

    const normalPara = document.createElement('p');
    rootWrap.appendChild(normalPara);
    expect(isInsideHorizontalScrollContainer(normalPara, rootWrap)).toBe(false);
  });

  it('defaults mobile canvas to peek timestamps and toggles/persists pinned timestamps via quick clock button & controls switch', () => {
    const { el } = mountShell({ widthPx: 390 });

    const prose = el.querySelector<HTMLElement>('.vn-editor-prose');
    expect(prose?.getAttribute('data-timestamps')).toBe('peek');
    expect(prose?.getAttribute('data-ts-peeking')).toBe('idle');

    // Quick clock toggle switches to visible (pinned)
    const clockToggle = el.querySelector<HTMLButtonElement>('[data-testid="mobile-timestamps-toggle"]');
    expect(clockToggle).not.toBeNull();
    expect(clockToggle!.getAttribute('aria-pressed')).toBe('false');
    act(() => {
      clockToggle!.click();
    });
    expect(prose?.getAttribute('data-timestamps')).toBe('visible');
    expect(clockToggle!.getAttribute('aria-pressed')).toBe('true');

    // Controls sheet exposes synchronized CustomSwitch
    const controlsBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Studio controls"]');
    act(() => {
      controlsBtn!.click();
    });
    const tsSwitch = document.getElementById('mobile-show-timestamps') as HTMLButtonElement | null;
    expect(tsSwitch).not.toBeNull();
    expect(tsSwitch!.getAttribute('aria-checked')).toBe('true');
    act(() => {
      tsSwitch!.click();
    });
    expect(prose?.getAttribute('data-timestamps')).toBe('peek');
  });
});

describe('Apple HIG Studio Redesign — Group 4: 1-Tap Ask AI on RecorderPill & Dynamic Suggestions', () => {
  it('sanitizes and caps Deep Summary suggestions to 2 plain-text items and clears on delete', () => {
    const cleaned = sanitizeSuggestedQuestions([
      '  **How does AVL rotation** preserve height?  ',
      'Why use a priority queue in Dijkstra? 🔥',
      'Why use a priority queue in Dijkstra?',
      'A third question that should be truncated by the 2-item cap',
    ]);
    expect(cleaned).toHaveLength(MAX_ASK_SUGGESTIONS);
    expect(cleaned[0]).not.toContain('**');
    expect(cleaned[1]).not.toContain('🔥');

    setAskSuggestions('lec_test_1', cleaned);
    expect(getAskSuggestions('lec_test_1')).toHaveLength(2);
    clearAskSuggestions('lec_test_1');
    expect(getAskSuggestions('lec_test_1')).toHaveLength(0);
  });

  it('opens anchored DesktopAskPopover from collapsed PC RecorderPill and focused MobileAskSheet on mobile', () => {
    // Desktop: collapse studio rail -> 1-tap Ask AI on RecorderPill opens desktop-ask-popover
    const desktop = mountShell({ widthPx: 1440 });
    const railToggle = desktop.el.querySelector<HTMLButtonElement>(
      '[data-testid="top-studio-rail-toggle"]',
    );
    expect(railToggle).not.toBeNull();
    act(() => {
      railToggle!.click();
    });

    const activeLectureId = desktop.runtime.read().document.activeLectureId!;
    act(() => {
      setAskSuggestions(activeLectureId, ['Explain left-right rotation']);
    });

    const pcAskBtn = desktop.el.querySelector<HTMLButtonElement>(
      '[data-testid="recorder-pill-ask-ai"]',
    );
    expect(pcAskBtn).not.toBeNull();
    expect(pcAskBtn!.disabled).toBe(false);
    act(() => {
      pcAskBtn!.click();
    });
    const popover = document.body.querySelector<HTMLElement>('[data-testid="desktop-ask-popover"]');
    expect(popover).not.toBeNull();
    expect(popover!.parentElement?.className).toContain('min-h-[min(360px,calc(100dvh-140px))]');
    const messagesPane = popover!.querySelector<HTMLElement>('[data-testid="ask-messages-pane"]');
    expect(messagesPane).not.toBeNull();
    expect(messagesPane!.className).toContain('min-h-[min(180px,calc(var(--vn-viewport-height,100dvh)-220px))]');
    expect(popover!.querySelectorAll('[data-testid="ask-dynamic-suggestion"]')).toHaveLength(1);
    expect(popover!.textContent).toContain('Explain left-right rotation');

    unmountAll();
    clearAskSuggestions(activeLectureId);

    // Mobile: 1-tap Ask AI on RecorderPill opens focused mobile-ask-sheet (mode="ask-only")
    const mobile = mountShell({ widthPx: 390 });
    const mobAskBtn = mobile.el.querySelector<HTMLButtonElement>(
      '[data-testid="recorder-pill-ask-ai"]',
    );
    expect(mobAskBtn).not.toBeNull();
    act(() => {
      mobAskBtn!.click();
    });
    const mobileSheet = document.body.querySelector<HTMLElement>('[data-testid="mobile-ask-sheet"]');
    expect(mobileSheet).not.toBeNull();
    expect(mobileSheet!.getAttribute('data-sheet-mode')).toBe('ask-only');
    expect(mobileSheet!.querySelectorAll('[data-testid="ask-dynamic-suggestion"]')).toHaveLength(0);
  });
});

describe('Apple HIG Studio Redesign — Group 5: Canvas Liberation & Zero Thick Left-Edge Stripes', () => {
  it('mounts zero stacked tools above main canvas and places Private Notes inside studio-document-tools', () => {
    const { el } = mountShell({ widthPx: 1440 });

    const main = el.querySelector('main#main-content') as HTMLElement;
    expect(main).not.toBeNull();
    // Zero inline Slides & Images, Open tasks collapsible, or Private Notes bar inside/above <main>
    expect(main.querySelector('[data-private-note-controls]')).toBeNull();
    expect(main.querySelector('[aria-label="Slide and image attachments"]')).toBeNull();

    // Relocated cleanly inside DesktopStudioRail document tools row
    const railTools = el.querySelector('[data-testid="studio-document-tools"]');
    expect(railTools).not.toBeNull();
    expect(railTools!.querySelector('[data-private-note-controls]')).not.toBeNull();
  });

  it('maintains zero thick border-left accent stripes in editor.css and exported HTML callouts', () => {
    const editorCss = readFileSync(resolve(__dirname, '../styles/editor.css'), 'utf8');
    expect(editorCss).not.toMatch(/border-left:\s*[2-9]px/i);
    expect(editorCss).not.toMatch(/gradient\(/i);

    const html = formatLecturePrintableHtml(
      {
        id: 'lec_1',
        courseId: 'c_1',
        title: 'Test',
        startedAt: 1,
        endedAt: 2,
        durationMs: 60_000,
        audioPath: '',
        status: 'COMPLETED',
      },
      [
        {
          id: 'b1',
          lectureId: 'lec_1',
          sortKey: 'a0',
          type: 'callout',
          calloutKind: 'note',
          contentMd: 'Important theorem',
          codeLang: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        },
      ],
      { includeTimestamps: true, includeCallouts: true, includeAudioMoments: true },
    );
    expect(html).not.toMatch(/border-left:\s*[2-9]px/i);
  });
});

describe('Apple HIG Studio Redesign — Group 6: Voice-Synced Orb, No Duplicate Orb & Minimalist Audio Clip', () => {
  it('renders live FluidSoundVisualizer canvas inside RecorderPill orb and omits duplicate orb on TranscriptStrip pill', () => {
    const { el } = mountShell({ widthPx: 390 });
    expect(
      el.querySelector('.kl-pill-orb canvas[data-testid="fluid-sound-visualizer"]'),
    ).not.toBeNull();

    // TranscriptStrip variant="pill" with showVisualizer={false} renders zero canvases
    const stripHost = document.createElement('div');
    document.body.appendChild(stripHost);
    const stripRoot = createRoot(stripHost);
    act(() => {
      stripRoot.render(
        <TranscriptStrip
          visible={true}
          variant="pill"
          showVisualizer={false}
          lectureId="lec_1"
          active={true}
          theme="light"
          text="Live caption preview"
        />,
      );
    });
    expect(stripHost.querySelector('canvas')).toBeNull();
    expect(stripHost.textContent).toContain('Live caption preview');
    act(() => stripRoot.unmount());
    stripHost.remove();
  });

  it('resolves clean minimalist audio clip labels while preserving explicit custom labels', () => {
    expect(resolveBookmarkDisplayLabel('Saved audio clip · 00:04', 'Audio clip')).toBe('Audio clip');
    expect(resolveBookmarkDisplayLabel('Audio clip', 'Audio clip')).toBe('Audio clip');
    expect(resolveBookmarkDisplayLabel('Saved audio clip · Retry failed', 'Audio clip')).toBe(
      'Saved audio clip · Retry failed',
    );
  });
});

describe('Apple HIG Studio Redesign — Group 7: Centered Toasts & 1-Tap Home/Course/Session Navigation', () => {
  it('centers both single-line and multi-line toasts vertically (items-center) without icon top-offset drift', () => {
    let api!: ToastContextValue;
    function Harness() {
      api = useToast();
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <ToastProvider>
          <Harness />
          <ToastViewport isCompact={false} />
        </ToastProvider>,
      );
    });
    act(() => {
      api.pushToast({ kind: 'success', title: 'Recording ended' });
      api.pushToast({ kind: 'info', title: 'Recording started', description: 'Data', livePulse: true });
    });

    const single = document.querySelector('[data-toast-layout="singleline"]') as HTMLElement;
    const multi = document.querySelector('[data-toast-layout="multiline"]') as HTMLElement;
    expect(single.className).toContain('items-center');
    expect(multi.className).toContain('items-center');
    expect(multi.className).not.toContain('items-start');
    const multiIcon = multi.querySelector('[data-toast-icon]') as HTMLElement;
    expect(multiIcon.className).not.toContain('mt-0.5');
  });

  it('supports 1-tap Mobile Session -> Course -> Home navigation and exposes Import Audio inside Course Detail', () => {
    const { el } = mountShell({ widthPx: 390 });

    // Mobile Session top-left back button goes straight to Course Detail in 1 tap
    const backCourseBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-back-to-course"]',
    );
    expect(backCourseBtn).not.toBeNull();
    act(() => {
      backCourseBtn!.click();
    });
    const courseView = el.querySelector<HTMLElement>('[data-view="course"]');
    expect(courseView).not.toBeNull();
    expect(courseView!.querySelector('[data-testid="course-import-audio-input"]')).not.toBeNull();

    // 1-tap < Home from Course Detail
    const backHomeBtn = courseView!.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to Home"]',
    );
    expect(backHomeBtn).not.toBeNull();
    act(() => {
      backHomeBtn!.click();
    });
    expect(el.querySelector('[data-view="home"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="home-mobile-courses"]')).not.toBeNull();
  });

  it('restores focus cleanly to Studio controls after closing mobile CourseSidebar via Escape', () => {
    const { el } = mountShell({ widthPx: 390 });
    const controlsBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Studio controls"]')!;
    act(() => {
      controlsBtn.focus();
      controlsBtn.click();
    });
    const showSidebarBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Show sidebar"]',
    )!;
    act(() => {
      showSidebarBtn.click();
    });
    expect(el.querySelector('[role="dialog"][aria-label="Keyleaf"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(el.querySelector('[role="dialog"][aria-label="Keyleaf"]')).toBeNull();
    expect(document.activeElement).toBe(controlsBtn);
  });
});

describe('Apple HIG Studio Redesign — Group 8: Honest Playback Feedback, Choreographed Pill & Replay', () => {
  it('surfaces the honest No saved audio yet toast when playback returns NOT_FOUND', async () => {
    const persistence = new InMemoryNotebookPersistence();
    const store = new NotebookStore({ persistence });
    const savedCourse = store.saveCourse({
      title: 'Algorithms',
      colorHex: '#2563EB',
      glossaryHint: '',
    });
    const lec = store.createLecture(savedCourse.id, 'Silent Note');
    store.updateLecture(lec.id, { status: 'COMPLETED', durationMs: 60_000 });
    store.setBlocks(lec.id, [
      {
        id: 'blk_1',
        lectureId: lec.id,
        sortKey: 'a0',
        type: 'paragraph',
        contentMd: 'Key theorem without saved audio',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 4_000,
        audioEndMs: 8_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1,
      },
    ]);

    const link = new BrowserLiveHostLink({ store });
    const runtime = createHostRuntime(link);
    const { el } = mountShell({ widthPx: 1440, runtime });

    const playPill = el.querySelector<HTMLButtonElement>('[data-testid="session-play-pill"]');
    expect(playPill).not.toBeNull();
    await act(async () => {
      playPill!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const toast = document.querySelector('[data-testid="toast-viewport"]');
    expect(toast?.textContent).toContain('No saved audio yet');
  });

  it('reveals Read Mode inline block replay pill and choreographs Mobile playback pill under lifted RecorderPill & MobileEditDock', () => {
    const { el, runtime } = mountShell({ widthPx: 390 });

    // Tapping a block in Read Mode reveals inline [ ▶ mm:ss ] replay pill
    const block = el.querySelector<HTMLElement>('.vn-block[data-block-id]');
    expect(block).not.toBeNull();
    act(() => {
      block!.click();
    });
    const inlineReplay = el.querySelector<HTMLButtonElement>(
      '[data-testid="block-inline-replay-pill"]',
    );
    expect(inlineReplay).not.toBeNull();

    // Tapping session-play-pill starts playback -> mobile player pill emerges & lifts RecorderPill
    const playPill = el.querySelector<HTMLButtonElement>('[data-testid="session-play-pill"]');
    expect(playPill).not.toBeNull();
    act(() => {
      playPill!.click();
    });

    expect(runtime.read().playback.lectureId).not.toBeNull();
    expect(el.querySelector('[data-testid="mobile-audio-player-pill"]')).not.toBeNull();
    expect(el.querySelector('.kl-mobile-pill-lift')?.getAttribute('data-lifted')).toBe('true');

    // Entering Mobile Edit Mode while playing renders lifted MobileEditDock above playback pill
    const mobileEditBtn = el.querySelector<HTMLButtonElement>('[data-testid="mobile-edit-toggle"]');
    expect(mobileEditBtn).not.toBeNull();
    act(() => {
      mobileEditBtn!.click();
    });
    expect(el.querySelector('[data-testid="mobile-edit-dock"]')).not.toBeNull();
    expect(el.querySelector('.kl-mobile-edit-shell')?.getAttribute('data-lifted')).toBe('true');
  });
});

describe('Apple HIG Studio Redesign — Group 9: Round 2 Visual QA & User Refinements', () => {
  it('places -webkit-backdrop-filter before backdrop-filter in editor.css so LightningCSS preserves Liquid Glass blur', () => {
    const cssPath = resolve(process.cwd(), 'src/styles/editor.css');
    const css = readFileSync(cssPath, 'utf8');
    const lines = css.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\s*backdrop-filter:/i.test(lines[i]!)) {
        expect(lines[i - 1]?.trim().startsWith('-webkit-backdrop-filter:')).toBe(true);
      }
    }
  });

  it('uses grid-cols-1 when studio-document-tools has 1 tool, keeps StudioRail open on Edit, and hides RecorderPill while rail is open', () => {
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });
    const toolsBar = el.querySelector<HTMLElement>('[data-testid="studio-document-tools"]');
    expect(toolsBar).not.toBeNull();
    // InMemoryHostLink exposes Private Notes only (no addLectureVisualNote) -> single full-width column
    expect(toolsBar!.className).toContain('grid-cols-1');
    expect(toolsBar!.className).not.toContain('grid-cols-2');

    // Enter Edit mode with StudioRail OPEN -> StudioRail STAYS open (#136), RecorderPill STAYS hidden (#135),
    // and vertical thanh edit slides out cleanly right beside the open StudioRail.
    const editBtn = el.querySelector<HTMLButtonElement>('[data-testid="edit-notes-toggle"]');
    act(() => {
      editBtn!.click();
    });
    expect(el.querySelector('.kl-rail-dock')?.getAttribute('data-open')).toBe('true');
    expect(el.querySelector('[data-testid="desktop-edit-rail"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="desktop-edit-pill-track"]')).toBeNull();
    expect(el.querySelector('[role="toolbar"][aria-label="Recorder controls"]')).toBeNull();

    // Collapsing StudioRail while editing reveals the shifted RecorderPill alongside thanh edit (States 2 & 3).
    const railToggle = el.querySelector<HTMLButtonElement>('[data-testid="top-studio-rail-toggle"]');
    act(() => {
      railToggle!.click();
    });
    expect(el.querySelector('.kl-rail-dock')?.getAttribute('data-open')).toBe('false');
    expect(el.querySelector('[data-testid="desktop-edit-rail"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="desktop-edit-pill-track"]')).not.toBeNull();
    expect(el.querySelector('.kl-edge-pill-shift')?.getAttribute('data-editing')).toBe('true');

    // Reopening StudioRail keeps Edit mode active and hides RecorderPill again.
    act(() => {
      railToggle!.click();
    });
    expect(el.querySelector('.kl-rail-dock')?.getAttribute('data-open')).toBe('true');
    expect(el.querySelector('[data-testid="desktop-edit-rail"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="desktop-edit-pill-track"]')).toBeNull();
  });

  it('keeps RecorderPill Edit button enabled while paused/recording when notes can be edited', async () => {
    const { el, runtime } = mountShell({ widthPx: 1440, reducedMotion: true });
    const lectureId = runtime.read().document.activeLectureId!;
    // Collapse StudioRail so right-edge RecorderPill is visible
    const railToggle = el.querySelector<HTMLButtonElement>('[data-testid="top-studio-rail-toggle"]');
    act(() => {
      railToggle!.click();
    });
    await act(async () => {
      await runtime.submit('capture.resume', { lectureId });
      await runtime.submit('capture.pause', { lectureId });
    });

    const editPillBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Open editing toolbar"]',
    );
    expect(editPillBtn).not.toBeNull();
    expect(editPillBtn!.disabled).toBe(false);
  });

  it('omits redundant Ask AI empty-state heading/description and uses an upward arrow submit button', () => {
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });
    const askTab = el.querySelector<HTMLButtonElement>(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Ask"]',
    );
    expect(askTab).not.toBeNull();
    act(() => {
      askTab!.click();
    });
    const askPanel = el.querySelector<HTMLElement>('#inspector-panel-ask');
    expect(askPanel).not.toBeNull();
    expect(askPanel!.textContent).not.toContain('Ask anything about this session');
    expect(askPanel!.textContent).not.toContain('Ask questions, translate, rewrite');
    const sendBtn = askPanel!.querySelector<HTMLButtonElement>('button[aria-label="Send question"]');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.textContent?.trim()).toBe('');
    expect(sendBtn!.querySelector('svg')).not.toBeNull();
  });

  it('wraps mobile swipe-left timestamp peek via paddingRight without shifting track left off-screen', () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();

    let proseEl: HTMLDivElement | null = null;
    let trackEl: HTMLDivElement | null = null;

    function PeekHarness() {
      const proseRef = useRef<HTMLDivElement | null>(null);
      const trackRef = useRef<HTMLDivElement | null>(null);
      useMobileTimestampPeek({ proseRef, peekTrackRef: trackRef, enabled: true });
      return (
        <div
          ref={(node) => {
            proseRef.current = node;
            proseEl = node;
          }}
          data-timestamps="peek"
          data-ts-peeking="idle"
        >
          <div
            ref={(node) => {
              trackRef.current = node;
              trackEl = node;
            }}
            className="vn-ts-peek-track"
          />
        </div>
      );
    }

    mockViewport(390, true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<PeekHarness />);
    });

    vi.spyOn(proseEl!, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 390,
      top: 0,
      bottom: 800,
      width: 390,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    act(() => {
      proseEl!.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 300,
          clientY: 200,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 1,
          pointerType: 'touch',
          clientX: 240,
          clientY: 202,
          bubbles: true,
        }),
      );
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!;
        cb(performance.now());
      }
    });

    expect(proseEl!.dataset.tsPeeking).toBe('dragging');
    // Left edge MUST NOT be translated off-screen; right gutter grows so prose wraps cleanly
    expect(trackEl!.style.transform).toBe('');
    expect(Number.parseFloat(trackEl!.style.paddingRight)).toBeCloseTo(60, 1);
    expect(Number.parseFloat(trackEl!.style.getPropertyValue('--ts-peek-progress'))).toBeCloseTo(1, 2);

    // Release resets cleanly under reduced motion
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 1,
          pointerType: 'touch',
          clientX: 240,
          clientY: 202,
          bubbles: true,
        }),
      );
    });
    expect(proseEl!.dataset.tsPeeking).toBe('idle');
    expect(trackEl!.style.paddingRight).toBe('');

    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    vi.useRealTimers();
  });

  it('localizes mobile LectureHeader status subtitles and Export aria-label in Vietnamese', () => {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'vi');
    mockViewport(780, true);
    const runtime = createHostRuntime(
      new InMemoryHostLink({
        targetWindow: window,
        autoInstallHook: true,
        seedDemo: true,
      }),
    );
    activeRuntime = runtime;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider>
          <HostRuntimeProvider runtime={runtime}>
            <ToastProvider>
              <WorkspaceShell />
            </ToastProvider>
          </HostRuntimeProvider>
        </I18nProvider>,
      );
    });

    const header = container.querySelector('header[data-studio-header="mobile"]');
    expect(header?.textContent).toContain('Đã lưu · Sẵn sàng');
    expect(container.querySelector('button[aria-label="Xuất"]')).not.toBeNull();

    const editBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-edit-toggle"]');
    expect(editBtn).not.toBeNull();
    act(() => {
      editBtn!.click();
    });
    expect(header?.textContent).toContain('Đang sửa ghi chú');
    window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  });
});

describe('Apple HIG Studio Redesign — Group 10: Round 3 Live-Test Fixes', () => {
  it('toggles Audio clip bookmark button between Play and Pause while active and pauses/resumes playback on click', async () => {
    const { el, runtime } = mountShell({ widthPx: 1440, reducedMotion: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const bookmarkBtn = el.querySelector<HTMLButtonElement>(
      '[data-block-kind="audio-bookmark"] .vn-block-content button',
    );
    expect(bookmarkBtn).not.toBeNull();
    expect(bookmarkBtn!.getAttribute('data-bookmark-playing')).toBe('false');
    expect(bookmarkBtn!.getAttribute('aria-pressed')).toBe('false');

    // Click Audio clip -> seeks and starts playing -> icon switches to Pause with localized aria-label
    await act(async () => {
      bookmarkBtn!.click();
      await Promise.resolve();
    });
    expect(runtime.read().playback.isPlaying).toBe(true);
    expect(bookmarkBtn!.getAttribute('data-bookmark-playing')).toBe('true');
    expect(bookmarkBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(bookmarkBtn!.getAttribute('aria-label')).toBe('Pause audio clip');

    // Click again while playing -> pauses playback -> switches back to Play
    await act(async () => {
      bookmarkBtn!.click();
      await Promise.resolve();
    });
    expect(runtime.read().playback.isPlaying).toBe(false);
    expect(bookmarkBtn!.getAttribute('data-bookmark-playing')).toBe('false');
    expect(bookmarkBtn!.getAttribute('aria-pressed')).toBe('false');
    expect(bookmarkBtn!.hasAttribute('aria-label')).toBe(false);

    // Click again while paused -> resumes playback cleanly
    await act(async () => {
      bookmarkBtn!.click();
      await Promise.resolve();
    });
    expect(runtime.read().playback.isPlaying).toBe(true);
    expect(bookmarkBtn!.getAttribute('data-bookmark-playing')).toBe('true');
  });

  it('fits all 6 playback speed options cleanly in CustomSelect listbox (max-h-[304px]) with sleek Apple scrollbar class', () => {
    const speeds = ['0.5', '0.75', '1', '1.25', '1.5', '2'].map((v) => ({
      value: v,
      label: `${v}x`,
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <CustomSelect
          id="speed-test"
          ariaLabel="Playback speed"
          value="1.25"
          options={speeds}
          onChange={vi.fn()}
        />,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>('button[role="combobox"]')!;
    act(() => {
      trigger.click();
    });
    const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(listbox).not.toBeNull();
    expect(listbox!.className).toContain('kl-scroll-subtle');
    expect(listbox!.className).toContain('max-h-[304px]');
    expect(listbox!.querySelectorAll('[role="option"]')).toHaveLength(6);
  });

  it('throws VisualServiceUnavailableError cleanly on 404/503 without internal local-file-service jargon', async () => {
    const fakePdf: LectureVisualFile = {
      id: 'vis_1',
      collection: 'next:course_1',
      kind: 'pdf',
      name: 'Bài 4_ Học Tập Theo Tư Tưởng, Đạo Đức, Phong Cách Hồ Chí Minh.pdf',
      extension: 'pdf',
      mimeType: 'application/pdf',
      markers: [{ page: 1, atMs: 0 }],
      bytes: new TextEncoder().encode('%PDF-1.4\n').buffer,
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const controller = new AbortController();
    await expect(analyzeLectureVisual(fakePdf, 'vocabulary', 1, controller.signal)).rejects.toThrow(
      VisualServiceUnavailableError,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Non-JSON 500 fallback must also omit "local file service" jargon
    fetchSpy.mockResolvedValueOnce(new Response('Internal Error', { status: 500 }));
    await expect(analyzeLectureVisual(fakePdf, 'vocabulary', 1, controller.signal)).rejects.toThrow(
      /Could not read this file right now/,
    );
  });

  it('freezes mounted magnetic RecorderPill at current Y when pointer enters live pill and returns to 0 far away', () => {
    vi.useFakeTimers();
    mockViewport(1440, false);

    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    function MagneticFreezeHarness() {
      const editBarRef = useRef<HTMLDivElement | null>(null);
      const pillTrackRef = useRef<HTMLDivElement | null>(null);
      useMagneticEdgePill({
        enabled: true,
        hasOpenPopover: false,
        editBarRef,
        pillTrackRef,
      });
      return (
        <div>
          <div ref={editBarRef} data-testid="freeze-edit" />
          <div ref={pillTrackRef} data-testid="freeze-pill" />
        </div>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<MagneticFreezeHarness />);
    });

    const editEl = container.querySelector<HTMLElement>('[data-testid="freeze-edit"]')!;
    const pillEl = container.querySelector<HTMLElement>('[data-testid="freeze-pill"]')!;
    vi.spyOn(editEl, 'getBoundingClientRect').mockReturnValue({
      left: 1320,
      right: 1376,
      top: 100,
      bottom: 600,
      width: 56,
      height: 500,
      x: 1320,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(pillEl, 'getBoundingClientRect').mockReturnValue({
      left: 1254,
      right: 1310,
      top: 260,
      bottom: 440,
      width: 56,
      height: 180,
      x: 1254,
      y: 260,
      toJSON: () => ({}),
    } as DOMRect);

    const dispatchMouse = (clientX: number, clientY: number) => {
      const move = new Event('pointermove', { bubbles: true }) as PointerEvent;
      Object.defineProperty(move, 'pointerType', { value: 'mouse' });
      Object.defineProperty(move, 'clientX', { value: clientX });
      Object.defineProperty(move, 'clientY', { value: clientY });
      window.dispatchEvent(move);
    };

    // 1. Trigger remeasure & move to left proximity (x=1210, y=180) -> moves upward toward -160
    act(() => {
      vi.advanceTimersByTime(400);
      dispatchMouse(1210, 180);
      for (let i = 1; i <= 40; i += 1) {
        const cb = rafQueue.shift();
        cb?.(i * 16);
      }
    });
    const trackedMatch = pillEl.style.transform.match(/translate3d\(0,\s*(-?[\d.]+)px,\s*0\)/);
    const trackedY = Number(trackedMatch?.[1] ?? 0);
    expect(trackedY).toBeLessThan(-100);

    // 2. Move pointer INSIDE the shifted live pill (x=1280, y=260 + trackedY + 90) -> MUST FREEZE (no snap back to 0!)
    act(() => {
      dispatchMouse(1280, 260 + trackedY + 90);
      for (let i = 41; i <= 60; i += 1) {
        const cb = rafQueue.shift();
        cb?.(i * 16);
      }
    });
    const frozenMatch = pillEl.style.transform.match(/translate3d\(0,\s*(-?[\d.]+)px,\s*0\)/);
    expect(Number(frozenMatch?.[1] ?? 0)).toBeCloseTo(trackedY, 1);

    // 3. Move pointer far left onto canvas (x=600) -> springs back toward 0
    act(() => {
      dispatchMouse(600, 300);
      for (let i = 61; i <= 140; i += 1) {
        const cb = rafQueue.shift();
        cb?.(i * 16);
      }
    });
    const returnedMatch = pillEl.style.transform.match(/translate3d\(0,\s*(-?[\d.]+)px,\s*0\)/);
    expect(Math.abs(Number(returnedMatch?.[1] ?? 99))).toBeLessThan(1);

    vi.useRealTimers();
  });

  it('keeps DesktopStudioRail resize handle flush inside rail left gutter without overlapping canvas scrollbar', () => {
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });
    const resizer = el.querySelector<HTMLElement>('[data-testid="studio-rail-resizer"]');
    expect(resizer).not.toBeNull();
    const wrapper = resizer!.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper!.className).toContain('left-0');
    expect(wrapper!.className).toContain('w-[10px]');
    expect(wrapper!.className).not.toMatch(/(?:^|\s)-?left-\[-/);

    const tokensCss = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');
    expect(tokensCss).toMatch(/\.kl-rail-resizer-line\s*\{[\s\S]*?left:\s*-1px;[\s\S]*?pointer-events:\s*none;/);
    expect(tokensCss).toMatch(/\.kl-rail-resizer-pill\s*\{[\s\S]*?left:\s*0;[\s\S]*?pointer-events:\s*none;/);
    expect(tokensCss).toMatch(/\.kl-rail-width-badge\s*\{[\s\S]*?pointer-events:\s*none;/);
    expect(tokensCss).toMatch(/\.kl-tooltip\s*\{[\s\S]*?pointer-events:\s*none;/);
  });

  it('usePaneShiftGlide performs GPU-only FLIP inversion on sidebar toggle, cleans up on transitionend, and respects reduced motion', () => {
    expect(parseTranslateX('none')).toBe(0);
    expect(parseTranslateX('matrix(1, 0, 0, 1, -72.5, 0)')).toBe(-72.5);
    expect(parseTranslateX('matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 64, 0, 0, 1)')).toBe(64);
    expect(computePaneFlipDelta(340, 484)).toBe(-144);
    expect(computePaneFlipDelta(484, 484.2)).toBe(0);

    mockViewport(1440, false);
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    let currentLeft = 340;
    function GlideHarness({ sidebarOpen }: { sidebarOpen: boolean }) {
      const containerRef = useRef<HTMLDivElement | null>(null);
      usePaneShiftGlide({
        containerRef,
        targetSelector: '.vn-editor-prose',
        layoutKey: `${sidebarOpen}:false`,
        enabled: true,
      });
      return (
        <div ref={containerRef}>
          <div className="vn-editor-prose" data-testid="glide-prose" />
        </div>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<GlideHarness sidebarOpen={false} />);
    });

    const prose = container.querySelector<HTMLElement>('[data-testid="glide-prose"]')!;
    vi.spyOn(prose, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          left: currentLeft,
          right: currentLeft + 760,
          top: 0,
          bottom: 600,
          width: 760,
          height: 600,
          x: currentLeft,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    // Trigger ResizeObserver baseline or re-render with same key first so baseline = 340
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    // Sidebar opens -> layout moves prose right from 340 -> 484 -> FLIP inverts to translate3d(-144px, 0, 0)
    currentLeft = 484;
    act(() => {
      root!.render(<GlideHarness sidebarOpen={true} />);
    });
    expect(prose.style.transform).toBe('translate3d(-144px, 0, 0)');
    expect(prose.style.transition).toBe('none');

    // Next frame plays smooth GPU-only transform transition to 0
    act(() => {
      const cb = rafQueue.shift();
      cb?.(16);
    });
    expect(prose.style.transition).toContain('transform 280ms cubic-bezier(0.22, 1, 0.36, 1)');
    expect(prose.style.transform).toBe('translate3d(0, 0, 0)');

    // transitionend clears all inline FLIP styles cleanly
    act(() => {
      const ev = new Event('transitionend', { bubbles: true }) as TransitionEvent;
      Object.defineProperty(ev, 'propertyName', { value: 'transform' });
      prose.dispatchEvent(ev);
    });
    expect(prose.style.transform).toBe('');
    expect(prose.style.transition).toBe('');

    // Reduced motion skips FLIP inversion completely
    mockViewport(1440, true);
    currentLeft = 340;
    act(() => {
      root!.render(<GlideHarness sidebarOpen={false} />);
    });
    expect(prose.style.transform).toBe('');
    expect(prose.style.transition).toBe('');
  });

  it('caps DesktopAskPopover maxHeight <= 560px below TopCourseStrip (top >= 64) with inner scroll', () => {
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });
    const collapseBtn = el.querySelector<HTMLButtonElement>('[data-testid="studio-rail-collapse"]')!;
    act(() => {
      collapseBtn.click();
    });
    const askBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Ask AI"]')!;
    act(() => {
      askBtn.click();
    });

    const popover = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Ask AI"]');
    expect(popover).not.toBeNull();
    expect(popover!.style.maxHeight).toContain('560px');
    expect(popover!.style.overflowY).toBe('hidden');
    expect(Number.parseFloat(popover!.style.top)).toBeGreaterThanOrEqual(64);
    expect(popover!.querySelector('[data-testid="ask-messages-pane"]')).not.toBeNull();
  });

  it('uses stretched row buttons with pointer-events-none chevrons and uniform trailing icon slots in CourseDetailView and HomeView', () => {
    const sampleCourse = {
      id: 'crs_1',
      title: 'Artificial Intelligence',
      colorHex: '#2563EB',
      glossaryHint: '',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    const sampleLecture = {
      id: 'lec_1',
      courseId: 'crs_1',
      title: 'Session 1',
      startedAt: 1_700_000_100_000,
      endedAt: 1_700_000_700_000,
      durationMs: 600_000,
      status: 'COMPLETED' as const,
      audioPath: '',
      hasAudio: true,
      hasTranscript: true,
      notePreview: 'Summary',
    };
    const onSelectLecture = vi.fn();
    const onToggleStarred = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider>
          <CourseDetailView
            isCompact={false}
            theme="light"
            course={sampleCourse}
            courses={[sampleCourse]}
            lectures={[sampleLecture]}
            starredLectureIds={new Set()}
            supportsLectureQa={true}
            onBackHome={vi.fn()}
            onSelectCourse={vi.fn()}
            onNewCourse={vi.fn()}
            onSelectLecture={onSelectLecture}
            onStartNewLecture={vi.fn()}
            onImportAudioFile={vi.fn()}
            onToggleStarred={onToggleStarred}
            onEditCourse={vi.fn()}
            onDeleteCourse={vi.fn()}
            onDeleteLecture={vi.fn()}
            onOpenExportForCourse={vi.fn()}
            onAskAiForCourse={vi.fn()}
            onToggleTheme={vi.fn()}
            onOpenSettings={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const row = container.querySelector<HTMLElement>('[data-course-lecture="lec_1"]')!;
    const primaryBtn = row.querySelector<HTMLButtonElement>('button')!;
    const chevron = row.querySelector<HTMLElement>('[data-testid="course-lecture-chevron"]')!;
    const starBtn = row.querySelector<HTMLButtonElement>('button[aria-label="Star Session 1"]')!;
    const deleteBtn = row.querySelector<HTMLButtonElement>('button[aria-label="Delete Session 1"]')!;

    expect(row.className).toContain('relative');
    expect(primaryBtn.className).toContain('after:absolute');
    expect(primaryBtn.className).toContain('after:inset-0');
    expect(chevron.className).toContain('pointer-events-none');
    expect(chevron.className).toContain('size-[44px]');
    expect(starBtn.parentElement!.className).toContain('z-10');
    expect(deleteBtn.parentElement!.className).toContain('z-10');

    // Star button stays isolated above the stretched row button
    act(() => {
      starBtn.click();
    });
    expect(onToggleStarred).toHaveBeenCalledWith('lec_1');
    expect(onSelectLecture).not.toHaveBeenCalled();

    // Stretched primary row opens the session cleanly
    act(() => {
      primaryBtn.click();
    });
    expect(onSelectLecture).toHaveBeenCalledWith('lec_1');

    // Verify HomeView mobile Recent Lectures row also stretches under chevron cleanly
    onSelectLecture.mockClear();
    act(() => {
      root!.render(
        <I18nProvider>
          <HomeView
            isCompact={true}
            theme="light"
            courses={[sampleCourse]}
            lectures={[sampleLecture]}
            activeCourseId="crs_1"
            starredLectureIds={new Set()}
            userProfile={{
              name: 'Student',
              initials: 'S',
              email: '',
              plan: 'Local',
              provider: 'guest',
              signedInAt: 1_700_000_000_000,
            }}
            onSelectLecture={onSelectLecture}
            onOpenCourseDetail={vi.fn()}
            onStartNewLecture={vi.fn()}
            onNewCourse={vi.fn()}
            onImportAudioFile={vi.fn()}
            onToggleStarred={onToggleStarred}
            onOpenGlobalSearch={vi.fn()}
            onToggleTheme={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenAccount={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const homeRow = container.querySelector<HTMLElement>('[data-lecture-card="lec_1"]')!;
    const homePrimaryBtn = homeRow.querySelector<HTMLButtonElement>('button')!;
    const homeChevron = homeRow.querySelector<HTMLElement>('[data-testid="home-lecture-chevron"]')!;
    expect(homeRow.className).toContain('relative');
    expect(homePrimaryBtn.className).toContain('after:absolute');
    expect(homePrimaryBtn.className).toContain('after:inset-0');
    expect(homeChevron.className).toContain('pointer-events-none');
  });
});

describe('Apple HIG Studio Redesign — Group 12: Concentric Micro-Pill, Unclipped Top Search, SessionFindBar & StudioRail Edit Matrix (#132, #134, #135, #136)', () => {
  it('#132 renders strictly concentric 4-side p-1 inset on block-inline-action-pill with equal-height inner pills and uniform rounded TopCourseStrip course pills', () => {
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });

    const block = el.querySelector<HTMLElement>('.vn-block[data-block-id]');
    expect(block).not.toBeNull();
    act(() => {
      block!.click();
    });

    const shell = el.querySelector<HTMLElement>('[data-testid="block-inline-action-pill-shell"]');
    const replayBtn = el.querySelector<HTMLButtonElement>('[data-testid="block-inline-replay-pill"]');
    const replayVisual = el.querySelector<HTMLElement>('[data-testid="block-inline-replay-visual"]');
    const lockBtn = el.querySelector<HTMLButtonElement>('[data-testid="block-inline-privacy-toggle"]');
    const lockVisual = el.querySelector<HTMLElement>('[data-testid="block-inline-privacy-visual"]');

    expect(shell).not.toBeNull();
    expect(shell!.className).toContain('p-1');
    expect(shell!.className).toContain('rounded-full');
    expect(shell!.className).not.toMatch(/\bpx-\d/);

    expect(replayBtn!.className).toContain('p-0');
    expect(replayBtn!.className).toContain('min-h-[44px]');
    expect(replayBtn!.className).toContain('-my-2');
    expect(replayVisual!.className).toContain('h-[28px]');
    expect(replayVisual!.className).toContain('rounded-full');

    expect(lockBtn!.className).toContain('p-0');
    expect(lockBtn!.className).toContain('size-[44px]');
    expect(lockBtn!.className).toContain('-m-2');
    expect(lockVisual!.className).toContain('size-[28px]');
    expect(lockVisual!.className).toContain('rounded-full');

    // Split course crumb + switcher both use uniform rounded-[8px] (zero floating flat vertical seam)
    const courseCrumbSpan = el.querySelector<HTMLElement>('[data-testid="nav-crumb-course"] > span');
    const courseSwitcherSpan = el.querySelector<HTMLElement>('[data-testid="top-course-switcher"] > span');
    expect(courseCrumbSpan!.className).toContain('rounded-[8px]');
    expect(courseCrumbSpan!.className).not.toContain('rounded-l-');
    expect(courseSwitcherSpan!.className).toContain('rounded-[8px]');
    expect(courseSwitcherSpan!.className).not.toContain('rounded-r-');
  });

  it('#134.1 gives #sidebar-search unclipped h-[36px] breathing room, portals quick matches via Popover region, and wires Ctrl+K with modal guard', () => {
    vi.useFakeTimers();
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });

    const searchBox = el.querySelector<HTMLElement>('[data-testid="top-search-box"]');
    const searchInput = el.querySelector<HTMLInputElement>('#sidebar-search');
    expect(searchBox).not.toBeNull();
    expect(searchBox!.className).toContain('h-[36px]');
    expect(searchInput!.className).toContain('min-h-[44px]');
    expect(searchInput!.className).toContain('py-[12px]');
    expect(searchInput!.className).toContain('leading-[20px]');

    // Typing opens Quick matches in a document.body Popover portal with role="region"
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(searchInput, 'AVL');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(220);
    });
    const portalRegion = document.body.querySelector<HTMLElement>(
      '[role="region"][aria-label="Search results"]',
    );
    expect(portalRegion).not.toBeNull();
    expect(portalRegion!.parentElement).toBe(document.body);
    expect(el.contains(portalRegion!)).toBe(false);

    // Pressing Escape dismisses quick-matches portal cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[role="region"][aria-label="Search results"]')).toBeNull();

    // Opening Settings modal suppresses Ctrl+K so modals are never stacked
    const settingsBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
    act(() => {
      settingsBtn.click();
    });
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    });
    expect(document.body.querySelectorAll('[role="dialog"][aria-modal="true"]').length).toBe(1);

    vi.useRealTimers();

    // Standalone TopCourseStrip without onOpenGlobalSearch focuses #sidebar-search on Ctrl+K
    const standaloneHost = document.createElement('div');
    document.body.appendChild(standaloneHost);
    const standaloneRoot = createRoot(standaloneHost);
    const inputRef = { current: null as HTMLInputElement | null };
    const closeExistingModal = document.body.querySelector<HTMLButtonElement>(
      '[role="dialog"][aria-modal="true"] button[aria-label="Close"]',
    );
    if (closeExistingModal) {
      act(() => closeExistingModal.click());
    }
    act(() => {
      standaloneRoot.render(
        <I18nProvider>
          <TopCourseStrip
            courses={[
              {
                id: 'c1',
                title: 'Algorithms',
                colorHex: '#2563EB',
                glossaryHint: '',
                createdAt: 1,
                updatedAt: 1,
              },
            ]}
            activeCourseId="c1"
            lectures={[]}
            activeLectureId={null}
            theme="light"
            searchQuery=""
            searchHits={[]}
            searchInputRef={inputRef}
            onOpenSettings={vi.fn()}
            onToggleTheme={vi.fn()}
            onNewCourse={vi.fn()}
            onEditCourse={vi.fn()}
            onDeleteCourse={vi.fn()}
            onSelectCourse={vi.fn()}
            onSelectLecture={vi.fn()}
            onDeleteLecture={vi.fn()}
            onSearchChange={vi.fn()}
            onSelectSearchHit={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    });
    expect(document.activeElement).toBe(inputRef.current);
    act(() => {
      standaloneRoot.unmount();
    });
    standaloneHost.remove();
  });

  it('#134.2 supports Vietnamese diacritic-insensitive matching, Ctrl+F / Enter / Shift+Enter / Escape focus restore, lecture-switch reset, and Desktop/Mobile 1-tap Find triggers', async () => {
    // Pure normalization & block matching checks
    expect(normalizeFindText('Đường đi ngắn nhất')).toBe('duong di ngan nhat');
    const matched = matchBlocksByQuery(
      [
        {
          id: 'b1',
          lectureId: 'l1',
          sortKey: 'a0',
          type: 'paragraph',
          contentMd: 'Thuật toán đường đi ngắn nhất',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        },
        {
          id: 'b2',
          lectureId: 'l1',
          sortKey: 'a1',
          type: 'paragraph',
          contentMd: 'Retracted đường đi',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'retracted',
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        },
      ],
      'duong di',
    );
    expect(matched).toEqual(['b1']);

    // Desktop integrated Ctrl+F flow
    const { el, runtime } = mountShell({ widthPx: 1440, reducedMotion: true });
    const triggerBtn = el.querySelector<HTMLButtonElement>('[data-testid="lecture-find-trigger"]');
    expect(triggerBtn).not.toBeNull();
    act(() => {
      triggerBtn!.focus();
    });

    const ctrlF = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(ctrlF);
    });
    expect(ctrlF.defaultPrevented).toBe(true);

    const findBar = el.querySelector<HTMLElement>('[data-testid="session-find-bar"]');
    const findInput = el.querySelector<HTMLInputElement>('[data-testid="session-find-input"]');
    expect(findBar).not.toBeNull();
    expect(findInput).not.toBeNull();
    expect(document.activeElement).toBe(findInput);

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    // Vietnamese diacritic-insensitive query highlights exact inline substring "đường đi" (never whole-block border)
    act(() => {
      setter?.call(findInput, 'duong di');
      findInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).toBe('1 / 1');
    const vnHits = el.querySelectorAll<HTMLElement>('.vn-find-hit');
    const vnActiveHits = el.querySelectorAll<HTMLElement>('.vn-find-hit-active');
    expect(vnHits.length).toBe(1);
    expect(vnActiveHits.length).toBe(1);
    expect(vnActiveHits[0]?.textContent?.toLowerCase()).toBe('đường đi');
    expect(el.querySelectorAll('.vn-block.vn-find-match').length).toBe(0);

    // Multi-match cycling with Enter & Shift+Enter across inline hits
    act(() => {
      setter?.call(findInput, 'AVL');
      findInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const initialCountText = el.querySelector('[data-testid="session-find-count"]')?.textContent ?? '';
    const totalMatches = Number(initialCountText.split('/')[1]?.trim() ?? '0');
    expect(totalMatches).toBeGreaterThanOrEqual(2);
    expect(initialCountText).toBe(`1 / ${totalMatches}`);
    expect(el.querySelectorAll('.vn-find-hit, .vn-find-atom-hit').length).toBeGreaterThanOrEqual(2);

    act(() => {
      findInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).toBe(
      `2 / ${totalMatches}`,
    );

    act(() => {
      findInput!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
      );
    });
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).toBe(
      `1 / ${totalMatches}`,
    );

    // #153 VS Code inline options: Aa (Match Case), ab (Whole Word), .* (Safe Regex + invalid pattern)
    const caseBtn = el.querySelector<HTMLButtonElement>('[data-testid="session-find-opt-case"]');
    const wordBtn = el.querySelector<HTMLButtonElement>('[data-testid="session-find-opt-word"]');
    const regexBtn = el.querySelector<HTMLButtonElement>('[data-testid="session-find-opt-regex"]');
    expect(caseBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(wordBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(regexBtn?.getAttribute('aria-pressed')).toBe('false');

    act(() => {
      setter?.call(findInput, 'avl');
      findInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).not.toBe('0 / 0');

    act(() => {
      caseBtn!.click();
    });
    expect(caseBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).toBe('0 / 0');

    act(() => {
      caseBtn!.click();
      wordBtn!.click();
      setter?.call(findInput, 'AV');
      findInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(wordBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).toBe('0 / 0');

    act(() => {
      wordBtn!.click();
      regexBtn!.click();
      setter?.call(findInput, 'AVL|đường');
      findInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(regexBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).not.toBe('0 / 0');

    // Invalid regex never throws and shows calm invalid-pattern status
    act(() => {
      setter?.call(findInput, '[unclosed');
      findInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(findInput?.getAttribute('aria-invalid')).toBe('true');
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).toBe('Invalid pattern');

    act(() => {
      regexBtn!.click();
    });

    // Non-matching query displays 0 / 0
    act(() => {
      setter?.call(findInput, 'zzzz-nonexistent-term');
      findInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="session-find-count"]')?.textContent).toBe('0 / 0');

    // Escape closes bar, strips highlight decorations, and restores focus to trigger
    act(() => {
      findInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(el.querySelector('[data-testid="session-find-bar"]')).toBeNull();
    expect(el.querySelectorAll('.vn-find-hit, .vn-find-hit-active, .vn-find-atom-hit').length).toBe(0);
    expect(document.activeElement).toBe(triggerBtn);

    // 1-tap Desktop trigger reopens bar, and switching lectures closes & resets it
    act(() => {
      triggerBtn!.click();
    });
    expect(el.querySelector('[data-testid="session-find-bar"]')).not.toBeNull();

    const otherLecture = runtime.read().document.lectures.find(
      (l) => l.id !== runtime.read().document.activeLectureId,
    );
    if (otherLecture) {
      await act(async () => {
        await runtime.submit('notebook.selectLecture', { lectureId: otherLecture.id });
      });
      expect(el.querySelector('[data-testid="session-find-bar"]')).toBeNull();
    }

    // Mobile 1-tap trigger + Studio Controls trigger open SessionFindBar with >= 16px input font
    act(() => {
      root?.unmount();
      root = null;
    });
    activeRuntime?.dispose();
    activeRuntime = null;
    container?.remove();
    container = null;

    const mobile = mountShell({ widthPx: 390, reducedMotion: true });
    const mobileTrigger = mobile.el.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-find-trigger"]',
    );
    expect(mobileTrigger).not.toBeNull();
    act(() => {
      mobileTrigger!.click();
    });
    const mobileFindInput = mobile.el.querySelector<HTMLInputElement>(
      '[data-testid="session-find-input"]',
    );
    expect(mobileFindInput).not.toBeNull();
    expect(mobileFindInput!.className).toContain('text-[16px]');
  });
});

describe('Apple HIG Studio Redesign — Group 13: Sticky Rail Edit/Scrollspy (#138), Zero-Gap Inline Highlight (#154) & Scrubbable SegmentedControl (#155)', () => {
  it('#138 renders sticky Edit notes + Play audio above untouched studio-document-tools, toggles via Ctrl+Shift+E, deduplicates QuickMarkBar (S4), and tracks Outline scrollspy without scrollIntoView', async () => {
    const { el } = mountShell({ widthPx: 1440 });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Sticky Edit notes button sits in studio-rail-quick-actions ABOVE untouched studio-document-tools
    const quickActions = el.querySelector<HTMLElement>('[data-testid="studio-rail-quick-actions"]');
    const docTools = el.querySelector<HTMLElement>('[data-testid="studio-document-tools"]');
    expect(quickActions).not.toBeNull();
    expect(docTools).not.toBeNull();
    expect(
      Boolean(quickActions!.compareDocumentPosition(docTools!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    const railEditBtn = el.querySelector<HTMLButtonElement>('[data-testid="studio-rail-edit-toggle"]')!;
    expect(railEditBtn).not.toBeNull();
    expect(railEditBtn.getAttribute('aria-pressed')).toBe('false');

    // Click sticky Edit notes -> enters edit mode immediately
    act(() => {
      railEditBtn.click();
    });
    expect(railEditBtn.getAttribute('aria-pressed')).toBe('true');

    // Ctrl+Shift+E toggles edit mode cleanly
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'E', ctrlKey: true, shiftKey: true, bubbles: true }),
      );
    });
    expect(railEditBtn.getAttribute('aria-pressed')).toBe('false');

    // Ctrl+Shift+E is ignored when focus is inside an <input>
    const dummyInput = document.createElement('input');
    document.body.appendChild(dummyInput);
    try {
      dummyInput.focus();
      act(() => {
        dummyInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'E', ctrlKey: true, shiftKey: true, bubbles: true }),
        );
      });
      expect(railEditBtn.getAttribute('aria-pressed')).toBe('false');
    } finally {
      dummyInput.remove();
    }

    // Outline scrollspy updates active heading & reveals studio-outline-jump-top WITHOUT calling scrollIntoView
    const scrollIntoViewSpy = vi.fn();
    const outlinePanel = el.querySelector<HTMLElement>('#inspector-panel-outline')!;
    for (const btn of outlinePanel.querySelectorAll('button')) {
      btn.scrollIntoView = scrollIntoViewSpy;
    }

    const scroller = el.querySelector<HTMLElement>('.vn-canvas-scroll')!;
    Object.defineProperty(scroller, 'scrollTop', { value: 260, writable: true, configurable: true });
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 800,
      left: 0,
      right: 760,
      width: 760,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const headingNodes = Array.from(scroller.querySelectorAll<HTMLElement>('.vn-block[data-block-id]'));
    headingNodes.forEach((node, idx) => {
      vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({
        top: idx === 0 ? -120 : 20,
        bottom: idx === 0 ? -80 : 60,
        left: 0,
        right: 700,
        width: 700,
        height: 40,
        x: 0,
        y: idx === 0 ? -120 : 20,
        toJSON: () => ({}),
      });
    });

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(el.querySelector('[data-testid="studio-outline-jump-top"]')).not.toBeNull();
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it('#154 enforces 0px horizontal padding/margin on inline .vn-hl and .vn-find-hit marks with webkit-first box-decoration-break', () => {
    const editorCss = readFileSync(resolve(__dirname, '../styles/editor.css'), 'utf8');
    const vnHlBlock = editorCss.match(/\.vn-hl\s*\{[\s\S]*?\}/)?.[0] ?? '';
    expect(vnHlBlock).toContain('padding: 0.04em 0;');
    expect(vnHlBlock).toContain('margin: 0;');
    expect(vnHlBlock).not.toMatch(/padding:\s*1px\s+4px/);
    expect(vnHlBlock.indexOf('-webkit-box-decoration-break: clone')).toBeGreaterThan(-1);
    expect(vnHlBlock.indexOf('-webkit-box-decoration-break: clone')).toBeLessThan(
      vnHlBlock.indexOf('box-decoration-break: clone'),
    );

    const findHitBlock = editorCss.match(/\.vn-find-hit\s*\{[\s\S]*?\}/)?.[0] ?? '';
    expect(findHitBlock).toContain('padding: 0.04em 0;');
    expect(findHitBlock).toContain('margin: 0;');
    expect(findHitBlock.indexOf('-webkit-box-decoration-break: clone')).toBeLessThan(
      findHitBlock.indexOf('box-decoration-break: clone'),
    );
  });

  it('#155 SegmentedControl scrubs thumb smoothly across segments on pointerdown->pointermove->pointerup, reverts on pointercancel, and eliminates protruding focus outline', () => {
    const tokensCss = readFileSync(resolve(__dirname, '../styles/tokens.css'), 'utf8');
    expect(tokensCss).toContain('.kl-segment-btn:focus-visible');
    expect(tokensCss).toContain('outline: none;');
    expect(tokensCss).toContain('.kl-segment-btn:focus-visible .kl-segment-label');

    const onChange = vi.fn();
    function Harness() {
      const [val, setVal] = useState<'auto' | 'study' | 'meeting'>('auto');
      return (
        <SegmentedControl
          ariaLabel="Note style"
          fullWidth
          size="md"
          value={val}
          onChange={(next) => {
            onChange(next);
            setVal(next);
          }}
          options={[
            { value: 'auto', label: 'Auto', testId: 'seg-auto' },
            { value: 'study', label: 'Study', testId: 'seg-study' },
            { value: 'meeting', label: 'Meeting', testId: 'seg-meeting' },
          ]}
        />
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<Harness />);
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));
    const inner = buttons[0]!.parentElement as HTMLDivElement;
    vi.spyOn(inner, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 300,
      top: 0,
      bottom: 34,
      width: 300,
      height: 34,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    buttons.forEach((btn, idx) => {
      vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
        left: idx * 100,
        right: (idx + 1) * 100,
        top: 0,
        bottom: 34,
        width: 100,
        height: 34,
        x: idx * 100,
        y: 0,
        toJSON: () => ({}),
      });
    });

    const thumb = container.querySelector<HTMLElement>('[data-testid="segmented-thumb"]')!;
    expect(thumb).not.toBeNull();

    // (a) Press on Auto (x=40) -> drag right over Study (x=150) -> lift -> commits 'study'
    act(() => {
      buttons[0]!.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 1,
          pointerType: 'mouse',
          clientX: 40,
          clientY: 16,
        }),
      );
    });
    act(() => {
      inner.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          pointerType: 'mouse',
          clientX: 150,
          clientY: 16,
        }),
      );
    });
    expect(thumb.getAttribute('data-scrubbing')).toBe('true');
    expect(thumb.style.transform).toContain('translate3d(110.00px');
    expect(buttons[1]!.getAttribute('data-hovered-segment')).toBe('true');

    act(() => {
      inner.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 1,
          pointerType: 'mouse',
          clientX: 150,
          clientY: 16,
        }),
      );
    });
    expect(onChange).toHaveBeenCalledWith('study');
    expect(buttons[1]!.getAttribute('aria-checked')).toBe('true');
    expect(thumb.getAttribute('data-scrubbing')).toBe('false');

    // (b) pointerdown on Study -> drag to Meeting -> pointercancel -> reverts WITHOUT calling onChange
    onChange.mockClear();
    act(() => {
      buttons[1]!.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 2,
          pointerType: 'mouse',
          clientX: 140,
          clientY: 16,
        }),
      );
      inner.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 2,
          pointerType: 'mouse',
          clientX: 255,
          clientY: 16,
        }),
      );
    });
    expect(buttons[2]!.getAttribute('data-hovered-segment')).toBe('true');
    act(() => {
      inner.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          pointerId: 2,
          pointerType: 'mouse',
        }),
      );
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(buttons[1]!.getAttribute('aria-checked')).toBe('true');
    expect(thumb.getAttribute('data-scrubbing')).toBe('false');

    // (c) #161 Item 6: drag past right edge clamps rubber-band within <= +4px; drag vertically > 96px off-track cancels commit
    onChange.mockClear();
    act(() => {
      buttons[1]!.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 3,
          pointerType: 'mouse',
          clientX: 150,
          clientY: 16,
        }),
      );
      inner.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 3,
          pointerType: 'mouse',
          clientX: 600,
          clientY: 16,
        }),
      );
    });
    const overEdgeMatch = thumb.style.transform.match(/translate3d\(([-\d.]+)px/);
    expect(Number(overEdgeMatch?.[1] ?? 0)).toBeLessThanOrEqual(204);

    // Drag vertically far off-track (clientY = 220 -> > 96px away from bottom=34) -> cancels preview & pointerup does NOT commit
    act(() => {
      inner.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 3,
          pointerType: 'mouse',
          clientX: 260,
          clientY: 220,
        }),
      );
      inner.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 3,
          pointerType: 'mouse',
          clientX: 260,
          clientY: 220,
        }),
      );
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(buttons[1]!.getAttribute('aria-checked')).toBe('true');

    // Keyboard ArrowRight advances cleanly
    act(() => {
      buttons[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith('meeting');
  });

  it('#161 Item 5 ultra-rare Find edge cases: NFC/NFD Vietnamese match, adjacent matches, ReDoS rejection, zero-length regex, and invalid regex', () => {
    // 1. NFC vs NFD Vietnamese normalization (both default folded and Aa case-sensitive!)
    const nfdWord = 'đối tượng'.normalize('NFD');
    const nfcQuery = 'tượng'.normalize('NFC');
    const nfdResultFolded = findTextRanges(nfdWord, {
      query: nfcQuery,
      caseSensitive: false,
      wholeWord: true,
      useRegex: false,
    });
    expect(nfdResultFolded.invalidRegex).toBe(false);
    expect(nfdResultFolded.ranges).toHaveLength(1);
    expect(nfdWord.slice(nfdResultFolded.ranges[0]!.start, nfdResultFolded.ranges[0]!.end).normalize('NFC')).toBe('tượng');

    const nfdResultCaseSensitive = findTextRanges(nfdWord, {
      query: nfcQuery,
      caseSensitive: true,
      wholeWord: true,
      useRegex: false,
    });
    expect(nfdResultCaseSensitive.ranges).toHaveLength(1);
    expect(
      nfdWord
        .slice(nfdResultCaseSensitive.ranges[0]!.start, nfdResultCaseSensitive.ranges[0]!.end)
        .normalize('NFC'),
    ).toBe('tượng');

    // 2. Adjacent matches ("aa" in "aaaa" -> 2 non-overlapping hits)
    const adj = findTextRanges('aaaa', {
      query: 'aa',
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(adj.ranges).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);

    // 3. ReDoS / catastrophic backtracking patterns rejected instantaneously
    expect(isPotentiallyCatastrophicRegex('(a+)+$')).toBe(true);
    expect(isPotentiallyCatastrophicRegex('([a-z]+)*')).toBe(true);
    expect(isPotentiallyCatastrophicRegex('(foo|bar)+')).toBe(true);
    const redos = findTextRanges('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaab', {
      query: '(a+)+$',
      caseSensitive: false,
      wholeWord: false,
      useRegex: true,
    });
    expect(redos.invalidRegex).toBe(true);
    expect(redos.ranges).toHaveLength(0);

    // 4. Zero-length regexes (^, .*, \b) terminate immediately without hanging
    for (const pattern of ['^', '.*', '\\b']) {
      const res = findTextRanges('hello world', {
        query: pattern,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      });
      expect(res.invalidRegex).toBe(false);
    }

    // 5. Invalid regex fails gracefully
    const bad = findTextRanges('hello', {
      query: '[unclosed',
      caseSensitive: false,
      wholeWord: false,
      useRegex: true,
    });
    expect(bad.invalidRegex).toBe(true);
    expect(bad.ranges).toHaveLength(0);
  });

  it('#170/#171 NoteLanguageSelector More popover inside NewLectureModeDialog floats above modal and Escape closes only the popover', () => {
    const onCancel = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider>
          <NewLectureModeDialog
            open
            courses={[
              {
                id: 'c1',
                title: 'Algorithms',
                colorHex: '#2563eb',
                glossaryHint: '',
                createdAt: 1,
                updatedAt: 1,
              },
            ]}
            initialCourseId="c1"
            allowCourseChange={false}
            captureSources={[{ id: 'mic_default', kind: 'mic', label: 'Microphone' }]}
            activeSourceId="mic_default"
            noteLanguage="auto"
            onChangeNoteLanguage={vi.fn()}
            tabAudioSupport={{
              supported: true,
              reason: 'supported',
              browser: 'chromium',
              browserLabel: 'Chrome',
              unsupportedMessage: '',
              shortHint: '',
            }}
            onConfirmStart={vi.fn()}
            onClose={onCancel}
          />
        </I18nProvider>,
      );
    });

    const moreBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-language-more"]',
    )!;
    expect(moreBtn).not.toBeNull();

    act(() => {
      moreBtn.click();
    });

    const moreMenu = document.body.querySelector('[data-testid="new-lecture-language-more-menu"]');
    expect(moreMenu).not.toBeNull();
    const popoverSurface = moreMenu!.closest<HTMLElement>('[role="dialog"]')!;
    expect(popoverSurface.getAttribute('data-vn-floating')).toBe('true');
    expect(popoverSurface.style.zIndex).toContain('var(--z-modal)');

    // Escape closes ONLY the More popover, NOT NewLectureModeDialog
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="new-lecture-language-more-menu"]')).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('#176 CourseAskSheet under StrictMode shows pending HomeAskPill question immediately, scrolls without shrinking cards, and supports drag/keyboard resize', async () => {
    window.localStorage.removeItem(ASK_SIDEBAR_WIDTH_STORAGE_KEY);
    let resolveAsk:
      | ((res: {
          turns: Array<{
            id: string;
            courseId: string;
            role: 'user' | 'assistant';
            contentMd: string;
            createdAt: number;
          }>;
        }) => void)
      | null = null;
    const askCourseQuestion = vi.fn(
      () =>
        new Promise<{
          turns: Array<{
            id: string;
            courseId: string;
            role: 'user' | 'assistant';
            contentMd: string;
            createdAt: number;
          }>;
        }>((resolve) => {
          resolveAsk = resolve;
        }),
    );
    const onConsumed = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <StrictMode>
          <I18nProvider>
            <ToastProvider>
              <CourseAskSheet
                open
                isCompact={false}
                theme="light"
                course={{
                  id: '__library__',
                  title: 'All courses',
                  colorHex: '#2563eb',
                  glossaryHint: '',
                  createdAt: 0,
                  updatedAt: 0,
                }}
                lectureCount={4}
                courseQa={{
                  getCourseQaTurns: () => [],
                  clearCourseQa: vi.fn(),
                  askCourseQuestion,
                }}
                initialQuestion={{ id: 1, text: 'Tổng hợp toàn bộ các môn' }}
                onInitialQuestionConsumed={onConsumed}
                onClose={vi.fn()}
                onSelectCitation={vi.fn()}
              />
            </ToastProvider>
          </I18nProvider>
        </StrictMode>,
      );
    });

    // Under React StrictMode double-effect invocation, question is sent ONCE and pending bubble stays visible
    expect(askCourseQuestion).toHaveBeenCalledTimes(1);
    expect(askCourseQuestion).toHaveBeenCalledWith('__library__', 'Tổng hợp toàn bộ các môn');
    const pendingBubble = container.querySelector('[data-testid="course-ask-pending-bubble"]');
    expect(pendingBubble?.textContent).toContain('Tổng hợp toàn bộ các môn');
    expect(pendingBubble?.className).toContain('shrink-0');

    // Scroll container is bounded for desktop scrolling
    const scroller = container.querySelector('[data-testid="course-ask-messages-pane"]')!;
    expect(scroller.className).toContain('min-h-0');
    expect(scroller.className).toContain('overflow-y-auto');

    // Resolve AI response and verify it is NOT orphaned by StrictMode requestSeqRef
    await act(async () => {
      resolveAsk!({
        turns: [
          {
            id: 'u1',
            courseId: '__library__',
            role: 'user',
            contentMd: 'Tổng hợp toàn bộ các môn',
            createdAt: 1,
          },
          {
            id: 'a1',
            courseId: '__library__',
            role: 'assistant',
            contentMd: '4. Lập trình hướng đối tượng (OOP)',
            createdAt: 2,
          },
        ],
      });
    });
    expect(scroller.textContent).toContain('Lập trình hướng đối tượng (OOP)');
    const cards = Array.from(scroller.children).filter((el) => el.tagName === 'DIV');
    expect(cards.every((card) => card.className.includes('shrink-0'))).toBe(true);

    // Drag-resize separator supports keyboard ArrowLeft widening + persistence
    const resizer = container.querySelector<HTMLDivElement>('[data-testid="course-ask-resizer"]')!;
    const aside = container.querySelector<HTMLElement>('[data-testid="course-ask-sheet"]')!;
    expect(resizer.getAttribute('role')).toBe('separator');
    expect(aside.style.width).toBe('392px');

    act(() => {
      resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(aside.style.width).toBe('412px');
    expect(window.localStorage.getItem(ASK_SIDEBAR_WIDTH_STORAGE_KEY)).toBe('412');
    window.localStorage.removeItem(ASK_SIDEBAR_WIDTH_STORAGE_KEY);
  });

  it('#170/#174 ExportShareModal renders Vietnamese UI, Liquid Glass tablist thumb, and private note excluded notice', async () => {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'vi');
    await setPrivateNote('lec-vi-export', 'b-priv', true);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <ExportShareModal
              open
              isCompact={false}
              course={{
                id: 'c-vi',
                title: 'Kinh tế chính trị Mác-Lênin',
                colorHex: '#2563eb',
                glossaryHint: '',
                createdAt: 1,
                updatedAt: 1,
              }}
              lecture={{
                id: 'lec-vi-export',
                courseId: 'c-vi',
                title: 'Buổi 4',
                startedAt: 1,
                endedAt: 2,
                durationMs: 0,
                audioPath: '',
                status: 'COMPLETED',
              }}
              blocks={[
                {
                  id: 'b-priv',
                  lectureId: 'lec-vi-export',
                  type: 'paragraph',
                  sortKey: 'a0',
                  status: 'stable',
                  contentMd: 'Ghi chú cá nhân',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 0,
                  audioEndMs: 0,
                  supersededBy: null,
                  revision: 1,
                  updatedAt: 1,
                },
                {
                  id: 'b-pub',
                  lectureId: 'lec-vi-export',
                  type: 'paragraph',
                  sortKey: 'a1',
                  status: 'stable',
                  contentMd: 'Nội dung công khai',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 0,
                  audioEndMs: 0,
                  supersededBy: null,
                  revision: 1,
                  updatedAt: 1,
                },
              ]}
              hasSavedAudio={false}
              onClose={vi.fn()}
              onExportBridge={vi.fn()}
            />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Xuất & Chia sẻ buổi học');
    expect(dialog.textContent).toContain('Xuất tệp');
    expect(dialog.textContent).toContain('Chia sẻ liên kết');
    expect(dialog.textContent).toContain('1 ghi chú riêng tư đã được loại trừ.');
    expect(dialog.querySelector('[role="tablist"] [data-testid="segmented-thumb"]')).not.toBeNull();

    window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    window.localStorage.removeItem('keyleaf:private-notes:v1:lec-vi-export');
  });
});

describe('UI Focus Ring Polish & Stale Duplicate Recording Badge Defense', () => {
  it('scopes .kl-focus-ring:focus-within away from buttons and defines concentric keyboard focus rules for hit-target pills in tokens.css', () => {
    const tokensCss = readFileSync(resolve(__dirname, '../styles/tokens.css'), 'utf8');

    // Never match bare .kl-focus-ring:focus-within on clicked buttons
    expect(tokensCss).not.toMatch(/^\.kl-focus-ring:focus-within\s*\{/m);
    expect(tokensCss).toContain('.kl-focus-ring:not(button):not([role="button"]):focus-within');
    expect(tokensCss).toContain('button.kl-focus-ring:focus-visible');
    expect(tokensCss).toContain('[role="button"].kl-focus-ring:focus-visible');

    // Concentric WCAG AA keyboard focus ring on inner rounded pill & inset pill buttons
    expect(tokensCss).toMatch(
      /\.kl-hit-target-btn:focus-visible\s+\.kl-hit-target-pill\s*\{[\s\S]*outline:\s*2px\s+solid\s+var\(--accent-text\);[\s\S]*outline-offset:\s*2px;/,
    );
    expect(tokensCss).toMatch(
      /\.kl-hit-target-btn\.kl-focus-inset:focus-visible\s*\{[\s\S]*box-shadow:\s*inset\s+0\s+0\s+0\s+2px\s+var\(--accent-text\);/,
    );
  });

  it('applies kl-hit-target-btn + kl-hit-target-pill to CustomButton(visualSize), QuickMarkBar, and DesktopStudioRail jump-top, and only restores QuickMarkBar focus on keyboard activation', async () => {
    // 1. CustomButton with visualSize wraps a transparent 44px kl-hit-target-btn around a kl-hit-target-pill span
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onMark = vi.fn();

    act(() => {
      root!.render(
        <I18nProvider>
          <div>
            <CustomButton data-testid="visual-pill-btn" visualSize="sm" variant="secondary">
              Mark
            </CustomButton>
            <CustomButton
              data-testid="visual-icon-btn"
              visualSize="sm"
              variant="icon"
              aria-label="Close panel"
            >
              X
            </CustomButton>
            <div data-testid="qm-inline">
              <QuickMarkBar onMark={onMark} floating={false} />
            </div>
            <div data-testid="qm-floating">
              <QuickMarkBar onMark={onMark} floating={true} />
            </div>
          </div>
        </I18nProvider>,
      );
    });

    const visualPillBtn = container.querySelector<HTMLButtonElement>('[data-testid="visual-pill-btn"]')!;
    expect(visualPillBtn.className).toContain('kl-hit-target-btn');
    expect(visualPillBtn.className).not.toContain('kl-focus-ring');
    expect(visualPillBtn.querySelector('span')?.className).toContain('kl-hit-target-pill');

    const visualIconBtn = container.querySelector<HTMLButtonElement>('[data-testid="visual-icon-btn"]')!;
    expect(visualIconBtn.className).toContain('kl-hit-target-btn');
    expect(visualIconBtn.querySelector('span')?.className).toContain('kl-hit-target-pill');

    // 2. QuickMarkBar floating=false uses kl-hit-target-btn + kl-hit-target-pill (no kl-focus-ring)
    const inlineWrap = container.querySelector<HTMLElement>('[data-testid="qm-inline"]')!;
    const inlinePrimary = inlineWrap.querySelector<HTMLButtonElement>('[data-testid="quick-mark-primary"]')!;
    const inlineMenuBtn = inlineWrap.querySelector<HTMLButtonElement>('[data-testid="quick-mark-tag-menu"]')!;
    expect(inlinePrimary.className).toContain('kl-hit-target-btn');
    expect(inlinePrimary.className).not.toContain('kl-focus-ring');
    expect(inlinePrimary.querySelector('span')?.className).toContain('kl-hit-target-pill');
    expect(inlineMenuBtn.className).toContain('kl-hit-target-btn');
    expect(inlineMenuBtn.className).not.toContain('kl-focus-ring');
    expect(inlineMenuBtn.querySelector('span')?.className).toContain('kl-hit-target-pill');

    // Selecting a tag via MOUSE click (detail=1) does NOT restore focus onto quick-mark-tag-menu
    act(() => {
      inlineMenuBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    const popoverId = inlineMenuBtn.getAttribute('aria-controls');
    expect(popoverId).toBeTruthy();
    const popoverDialog = document.getElementById(popoverId!)!;
    expect(popoverDialog).not.toBeNull();
    const firstTagBtn = popoverDialog.querySelector<HTMLButtonElement>('button')!;
    act(() => {
      firstTagBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(onMark).toHaveBeenCalledWith('key-point');
    expect(document.activeElement).not.toBe(inlineMenuBtn);

    // Selecting a tag via KEYBOARD activation (detail=0) DOES restore focus onto quick-mark-tag-menu
    act(() => {
      inlineMenuBtn.click();
    });
    const reopenedId = inlineMenuBtn.getAttribute('aria-controls');
    expect(reopenedId).toBeTruthy();
    const reopenedDialog = document.getElementById(reopenedId!)!;
    expect(reopenedDialog).not.toBeNull();
    const secondTagBtn = reopenedDialog.querySelectorAll<HTMLButtonElement>('button')[1]!;
    act(() => {
      secondTagBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    });
    expect(onMark).toHaveBeenCalledWith('need-review');
    expect(document.activeElement).toBe(inlineMenuBtn);

    // 3. QuickMarkBar floating=true drops kl-focus-ring in favor of rounded inset focus-visible
    const floatingWrap = container.querySelector<HTMLElement>('[data-testid="qm-floating"]')!;
    const floatingPrimary = floatingWrap.querySelector<HTMLButtonElement>('[data-testid="quick-mark-primary"]')!;
    const floatingMenuBtn = floatingWrap.querySelector<HTMLButtonElement>('[data-testid="quick-mark-tag-menu"]')!;
    expect(floatingPrimary.className).not.toContain('kl-focus-ring');
    expect(floatingPrimary.className).toContain('kl-hit-target-btn');
    expect(floatingPrimary.className).toContain('kl-focus-inset');
    expect(floatingPrimary.className).toContain('rounded-l-full');
    expect(floatingMenuBtn.className).not.toContain('kl-focus-ring');
    expect(floatingMenuBtn.className).toContain('kl-hit-target-btn');
    expect(floatingMenuBtn.className).toContain('kl-focus-inset');
    expect(floatingMenuBtn.className).toContain('rounded-r-full');

    unmountAll();

    // 4. DesktopStudioRail studio-outline-jump-top uses kl-hit-target-btn + kl-hit-target-pill
    const { el } = mountShell({ widthPx: 1440, reducedMotion: true });
    const scroller = el.querySelector<HTMLElement>('.vn-canvas-scroll')!;
    Object.defineProperty(scroller, 'scrollTop', { value: 260, writable: true, configurable: true });
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 800,
      left: 0,
      right: 760,
      width: 760,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const headingNodes = Array.from(scroller.querySelectorAll<HTMLElement>('.vn-block[data-block-id]'));
    headingNodes.forEach((node, idx) => {
      vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({
        top: idx === 0 ? -120 : 20,
        bottom: idx === 0 ? -80 : 60,
        left: 0,
        right: 700,
        width: 700,
        height: 40,
        x: 0,
        y: idx === 0 ? -120 : 20,
        toJSON: () => ({}),
      });
    });

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 25));
    });

    const jumpTopBtn = el.querySelector<HTMLButtonElement>('[data-testid="studio-outline-jump-top"]')!;
    expect(jumpTopBtn).not.toBeNull();
    expect(jumpTopBtn.className).toContain('kl-hit-target-btn');
    expect(jumpTopBtn.className).not.toContain('kl-focus-ring');
    expect(jumpTopBtn.querySelector('span')?.className).toContain('kl-hit-target-pill');
  });

  it('reconciles stale duplicate RECORDING lectures in WorkspaceShell so at most one Recording badge ever renders', () => {
    const makeLecture = (overrides: Partial<Lecture> & Pick<Lecture, 'id'>): Lecture => ({
      courseId: 'c1',
      title: `Lecture ${overrides.id}`,
      startedAt: 1000,
      endedAt: null,
      durationMs: 0,
      audioPath: '',
      status: 'RECORDING',
      ...overrides,
    });

    // Unit (a): active recording lectureId suppresses every other RECORDING lecture (PAUSED if endedAt===null, COMPLETED if endedAt!==null)
    const activeInput: Lecture[] = [
      makeLecture({ id: 'lec_ended', startedAt: 500, endedAt: 900, status: 'RECORDING' }),
      makeLecture({ id: 'lec_stale', startedAt: 1000, endedAt: null, status: 'RECORDING' }),
      makeLecture({ id: 'lec_live', startedAt: 2000, endedAt: null, status: 'RECORDING' }),
    ];
    const activeResult = reconcileLecturesForDisplay(activeInput, {
      captureState: 'RECORDING',
      lectureId: 'lec_live',
    });
    expect(activeResult.map((l) => [l.id, l.status])).toEqual([
      ['lec_ended', 'COMPLETED'],
      ['lec_stale', 'PAUSED'],
      ['lec_live', 'RECORDING'],
    ]);

    // Unit (compat): single RECORDING lecture while IDLE stays untouched (reference preserved)
    const singleIdleInput: Lecture[] = [
      makeLecture({ id: 'lec_only', startedAt: 1000, status: 'RECORDING' }),
      makeLecture({ id: 'lec_done', startedAt: 500, endedAt: 800, status: 'COMPLETED' }),
    ];
    const singleIdleResult = reconcileLecturesForDisplay(singleIdleInput, {
      captureState: 'IDLE',
      lectureId: null,
    });
    expect(singleIdleResult).toBe(singleIdleInput);

    // Unit (b): 2+ stale RECORDING lectures while IDLE keep only the most recently started one (or matching audioStatus.lectureId)
    const multiIdleInput: Lecture[] = [
      makeLecture({ id: 'lec_old', startedAt: 1000, endedAt: null, status: 'RECORDING' }),
      makeLecture({ id: 'lec_newer', startedAt: 3000, endedAt: null, status: 'RECORDING' }),
      makeLecture({ id: 'lec_ended_stale', startedAt: 2000, endedAt: 2500, status: 'RECORDING' }),
    ];
    const multiIdleResult = reconcileLecturesForDisplay(multiIdleInput, {
      captureState: 'IDLE',
      lectureId: null,
    });
    expect(multiIdleResult.map((l) => [l.id, l.status])).toEqual([
      ['lec_old', 'PAUSED'],
      ['lec_newer', 'RECORDING'],
      ['lec_ended_stale', 'COMPLETED'],
    ]);

    const multiPausedMatch = reconcileLecturesForDisplay(multiIdleInput, {
      captureState: 'PAUSED',
      lectureId: 'lec_old',
    });
    expect(multiPausedMatch.map((l) => [l.id, l.status])).toEqual([
      ['lec_old', 'RECORDING'],
      ['lec_newer', 'PAUSED'],
      ['lec_ended_stale', 'COMPLETED'],
    ]);

    // DOM integration: mount WorkspaceShell against a HostLink emitting 2 simultaneous RECORDING lectures
    // directly (bypassing BrowserLiveHostLink's own startup healing) to verify UI defense-in-depth
    let emitFrame: ((frame: HostToWebFrame) => void) | null = null;
    const duplicateHostLink: HostLink = {
      send: () => {},
      subscribe: (listener) => {
        emitFrame = listener;
        return () => {
          emitFrame = null;
        };
      },
    };
    const runtime = createHostRuntime(duplicateHostLink);
    const { el } = mountShell({ widthPx: 1440, runtime });

    act(() => {
      emitFrame?.({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'vault',
        patch: { ...INITIAL_VAULT_PROJECTION },
      });
      emitFrame?.({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'capture',
        patch: {
          ...INITIAL_CAPTURE_PROJECTION,
          captureState: 'RECORDING',
          lectureId: 'lec_current',
        },
      });
      emitFrame?.({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'notebook',
        revision: 1,
        patch: {
          ...INITIAL_DOCUMENT_PROJECTION,
          courses: [
            {
              id: 'c_dist',
              title: 'Distributed Systems',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_dist',
          lectures: [
            makeLecture({
              id: 'lec_stale',
              courseId: 'c_dist',
              title: 'Stale Session',
              startedAt: 1_000,
              endedAt: null,
              status: 'RECORDING',
            }),
            makeLecture({
              id: 'lec_current',
              courseId: 'c_dist',
              title: 'Current Session',
              startedAt: 2_000,
              endedAt: null,
              status: 'RECORDING',
            }),
          ],
          activeLectureId: 'lec_current',
          blocks: [],
          revision: 1,
        },
      });
    });

    const sidebar = el.querySelector<HTMLElement>('[data-testid="session-sidebar"]')!;
    expect(sidebar).not.toBeNull();
    const recordingBadges = Array.from(sidebar.querySelectorAll('span')).filter(
      (span) => span.children.length === 0 && span.textContent?.trim() === 'Recording',
    );
    expect(recordingBadges).toHaveLength(1);
    const pausedBadges = Array.from(sidebar.querySelectorAll('span')).filter(
      (span) => span.children.length === 0 && span.textContent?.trim() === 'Paused',
    );
    expect(pausedBadges).toHaveLength(1);
    const staleRow = Array.from(sidebar.querySelectorAll('li')).find((li) =>
      li.textContent?.includes('Stale Session'),
    )!;
    const currentRow = Array.from(sidebar.querySelectorAll('li')).find((li) =>
      li.textContent?.includes('Current Session'),
    )!;
    expect(staleRow.textContent).toContain('Paused');
    expect(staleRow.textContent).not.toContain('Recording');
    expect(currentRow.textContent).toContain('Recording');

    // Also verify navigating to Course Detail renders at most 1 Recording badge across the course session list
    const courseLink = sidebar.querySelector<HTMLButtonElement>('[data-testid="sidebar-course-link"]')!;
    act(() => {
      courseLink.click();
    });
    const courseView = el.querySelector<HTMLElement>('[data-view="course"]')!;
    expect(courseView).not.toBeNull();
    const courseRecordingBadges = Array.from(courseView.querySelectorAll('span')).filter(
      (span) => span.children.length === 0 && span.textContent?.trim() === 'Recording',
    );
    expect(courseRecordingBadges).toHaveLength(1);
  });
});
