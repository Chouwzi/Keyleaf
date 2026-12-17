// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioArtifactsBridge } from '../../../bridge-client';
import { I18nProvider } from '../../../i18n';
import type {
  StudioReportDocument,
  StudioScopePrivacyInfo,
} from '../../../shared/studioArtifactTypes';
import {
  buildDeterministicReport,
  buildDeterministicSingleSection,
  type ReportLectureInput,
} from '../../../shared/studioReportEngine';
import { ToastProvider, ToastViewport } from '../../../ui-primitives';
import { ReportSectionCard } from './ReportSectionCard';
import { ReportStudioView, type ReportStudioViewProps } from './ReportStudioView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function buildBioLectureFixture(): readonly ReportLectureInput[] {
  const lectureId = 'lec_bio_4';
  const entry = (
    id: string,
    type: string,
    contentMd: string,
    audioStartMs: number,
    calloutKind?: string,
  ) => ({
    id,
    lectureId,
    type,
    contentMd,
    audioStartMs,
    calloutKind: calloutKind ?? null,
    status: 'stable',
  });

  return [
    {
      refId: 'L1',
      lectureId,
      lectureTitle: 'Cellular Respiration Workshop',
      durationMs: 1_500_000,
      publicBlocks: [
        entry('bio_1', 'h2', '## Glycolysis Pathway', 45_000),
        entry(
          'bio_2',
          'callout',
          '**ATP Yield**: Cytoplasmic breakdown of glucose produces 2 net ATP and 2 NADH.',
          110_000,
          'definition',
        ),
        entry('bio_3', 'bullet', '- Agreed to benchmark fermentation rates at 37 C.', 215_000),
        entry('bio_4', 'paragraph', 'Why does oxygen deprivation halt the citric acid cycle?', 320_000),
      ],
    },
  ];
}

const BIO_LECTURES = buildBioLectureFixture();

const BIO_PRIVACY: StudioScopePrivacyInfo = {
  excludedPrivateCount: 0,
  publicBlockCount: 4,
  privacyUnavailable: false,
  sourceSignature: 'sig_bio_dom',
};

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 15));
  });
}

async function clickEl(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flushUi();
}

async function setFieldValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  await act(async () => {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
}

function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return document.body.querySelector<T>(`[data-testid="${testId}"]`);
}

function makeMockBridge(initialReports: StudioReportDocument[] = []) {
  let savedReports = [...initialReports];
  let clock = 2000;

  const listReports = vi.fn(async () => [...savedReports]);
  const saveReport = vi.fn(async (doc: StudioReportDocument) => {
    savedReports = [doc, ...savedReports.filter((r) => r.id !== doc.id)];
    return doc;
  });
  const generateReport = vi.fn(async (scope, options) => {
    clock += 100;
    const report = buildDeterministicReport({
      scope,
      scopeTitle: 'Cellular Respiration Workshop',
      lectures: BIO_LECTURES,
      templateId: options.templateId,
      customization: options.customization,
      existingDoc: options.existingDoc,
      nowMs: clock,
      sourceSignature: BIO_PRIVACY.sourceSignature,
    });
    return { report, privacy: BIO_PRIVACY, usedAi: true };
  });
  const regenerateReportSection = vi.fn(
    async (_scope, doc: StudioReportDocument, sectionId: string) => {
      clock += 50;
      const target = doc.sections.find((s) => s.id === sectionId)!;
      const rebuilt = buildDeterministicSingleSection({
        lectures: BIO_LECTURES,
        section: target,
        customization: doc.customization,
      })!;
      const updated: StudioReportDocument = {
        ...doc,
        sections: doc.sections.map((s) =>
          s.id === sectionId
            ? { ...rebuilt, bodyMd: `${rebuilt.bodyMd}\n\n- Freshly regenerated insight.` }
            : s,
        ),
        updatedAt: clock,
      };
      return { report: updated, usedAi: true, changed: true };
    },
  );

  const bridge = {
    getScopeSummary: vi.fn(),
    getScopePrivacyInfo: vi.fn(() => BIO_PRIVACY),
    getScopeNoteBlocks: vi.fn(() => []),
    listActionItems: vi.fn(async () => []),
    saveActionItem: vi.fn(),
    saveActionItems: vi.fn(),
    deleteActionItem: vi.fn(),
    extractActionItems: vi.fn(),
    deleteScopeArtifacts: vi.fn(),
    listMindmaps: vi.fn(async () => []),
    saveMindmap: vi.fn(),
    deleteMindmap: vi.fn(),
    generateMindmap: vi.fn(),
    transformMindmapBranch: vi.fn(),
    listQuizzes: vi.fn(async () => []),
    saveQuiz: vi.fn(),
    deleteQuiz: vi.fn(),
    generateQuiz: vi.fn(),
    listFlashcardDecks: vi.fn(async () => []),
    saveFlashcardDeck: vi.fn(),
    deleteFlashcardDeck: vi.fn(),
    generateFlashcards: vi.fn(),
    listReports,
    saveReport,
    deleteReport: vi.fn(),
    generateReport,
    regenerateReportSection,
  } as unknown as StudioArtifactsBridge;

  return {
    bridge,
    listReports,
    saveReport,
    generateReport,
    regenerateReportSection,
    setSavedReports: (next: StudioReportDocument[]) => {
      savedReports = [...next];
    },
  };
}

async function mountView(props: Partial<ReportStudioViewProps> = {}) {
  const defaultProps: ReportStudioViewProps = {
    scopeKind: 'lecture',
    scopeId: 'lec_bio_4',
    scopeTitle: 'Cellular Respiration Workshop',
    isCompact: false,
    privacy: BIO_PRIVACY,
    ...props,
  };
  await act(async () => {
    root!.render(
      <I18nProvider>
        <ToastProvider>
          <ReportStudioView {...defaultProps} />
          <ToastViewport />
        </ToastProvider>
      </I18nProvider>,
    );
    await Promise.resolve();
  });
  await flushUi();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  vi.restoreAllMocks();
});

describe('ReportStudioView DOM flows & UX compliance', () => {
  it('customizes template/tone/depth/timestamps/focus, generates Cornell report, edits inline with auto-lock, and preserves locked section on full regeneration', async () => {
    const mock = makeMockBridge();
    const onSummaryChanged = vi.fn();
    const onPeekSource = vi.fn();
    const onSeekAudio = vi.fn();
    const onExploreInAi = vi.fn();

    await mountView({
      studioArtifacts: mock.bridge,
      onSummaryChanged,
      onPeekSource,
      onSeekAudio,
      onExploreInAi,
    });

    expect(byTestId('report-empty-state')).not.toBeNull();
    expect(document.body.querySelectorAll('select').length).toBe(0);
    expect(document.body.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    expect(document.body.querySelectorAll('input[type="range"]').length).toBe(0);
    expect(document.body.querySelectorAll('[title]').length).toBe(0);

    await clickEl(byTestId('report-template-cornell_notes')!);
    expect(byTestId('report-template-cornell_notes')?.getAttribute('aria-checked')).toBe('true');

    await clickEl(byTestId('report-tone-formal')!);
    expect(byTestId('report-tone-formal')?.getAttribute('aria-pressed')).toBe('true');

    await clickEl(byTestId('report-depth-comprehensive')!);
    const tsSwitch = document.body.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(tsSwitch.getAttribute('aria-checked')).toBe('true');
    await clickEl(tsSwitch);
    expect(tsSwitch.getAttribute('aria-checked')).toBe('false');
    await clickEl(tsSwitch);
    expect(tsSwitch.getAttribute('aria-checked')).toBe('true');

    const focusInput = byTestId<HTMLInputElement>('report-focus-input')!;
    await setFieldValue(focusInput, 'Highlight ATP stoichiometry');

    await clickEl(byTestId('report-generate-btn')!);
    expect(mock.generateReport).toHaveBeenCalledTimes(1);
    expect(onSummaryChanged).toHaveBeenCalled();

    const generateOpts = mock.generateReport.mock.calls[0]![1];
    expect(generateOpts.templateId).toBe('cornell_notes');
    expect(generateOpts.customization.tone).toBe('formal');
    expect(generateOpts.customization.depth).toBe('comprehensive');
    expect(generateOpts.customization.focusInstruction).toBe('Highlight ATP stoichiometry');

    // Title uses wrapping textarea (zero single-line clipping)
    const titleField = byTestId<HTMLTextAreaElement>('report-title-input')!;
    expect(titleField.tagName).toBe('TEXTAREA');

    // Cornell GFM table rendered cleanly inside paper canvas
    expect(document.body.querySelectorAll('table').length).toBeGreaterThanOrEqual(1);
    const sectionCards = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-testid^="report-section-card-"]'),
    );
    expect(sectionCards.length).toBe(4);
    const firstSectionId = sectionCards[0]!.dataset.testid!.replace('report-section-card-', '');
    const secondSectionId = sectionCards[1]!.dataset.testid!.replace('report-section-card-', '');

    const peekBtn = byTestId(`report-citation-peek-${firstSectionId}-0`);
    const seekBtn = byTestId(`report-citation-seek-${firstSectionId}-0`);
    expect(peekBtn).not.toBeNull();
    expect(seekBtn).not.toBeNull();
    await clickEl(peekBtn!);
    await clickEl(seekBtn!);
    expect(onPeekSource).toHaveBeenCalledTimes(1);
    expect(onSeekAudio).toHaveBeenCalledTimes(1);

    // Inline edit first section -> automatically locks it
    await clickEl(byTestId(`report-section-edit-${firstSectionId}`)!);
    await setFieldValue(
      byTestId<HTMLInputElement>(`report-section-heading-input-${firstSectionId}`)!,
      'Verified Overview',
    );
    await setFieldValue(
      byTestId<HTMLTextAreaElement>(`report-section-body-input-${firstSectionId}`)!,
      'My hand-edited summary that must survive regeneration.',
    );
    await clickEl(byTestId(`report-section-done-${firstSectionId}`)!);

    expect(byTestId(`report-section-locked-badge-${firstSectionId}`)).not.toBeNull();
    expect(byTestId('report-locked-hint')).not.toBeNull();

    // Regenerate full report -> locked section stays verbatim
    await clickEl(byTestId('report-generate-btn')!);
    expect(mock.generateReport).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('Verified Overview');
    expect(document.body.textContent).toContain(
      'My hand-edited summary that must survive regeneration.',
    );

    // Single-section regenerate on second section
    await clickEl(byTestId(`report-section-regen-${secondSectionId}`)!);
    expect(mock.regenerateReportSection).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Freshly regenerated insight.');
    expect(document.body.textContent).toContain(
      'My hand-edited summary that must survive regeneration.',
    );

    // Ask AI callback
    await clickEl(byTestId(`report-section-ask-${firstSectionId}`)!);
    expect(onExploreInAi).toHaveBeenCalledTimes(1);
    expect(onExploreInAi.mock.calls[0]![0]).toContain('Verified Overview');
  });

  it('reorders sections, toggles visibility (omitting hidden from copy), exports .md/.doc/PDF, and resets on accountScopeKey change', async () => {
    const mock = makeMockBridge();
    const clipboardWrite = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-report');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const openSpy = vi.spyOn(window, 'open');

    await mountView({
      studioArtifacts: mock.bridge,
      accountScopeKey: 'user_a',
    });

    await clickEl(byTestId('report-empty-generate-btn')!);
    const getCardIds = () =>
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[data-testid^="report-section-card-"]'),
      ).map((el) => el.dataset.testid!.replace('report-section-card-', ''));

    const initialOrder = getCardIds();
    expect(initialOrder.length).toBeGreaterThanOrEqual(3);

    await clickEl(byTestId(`report-section-up-${initialOrder[1]}`)!);
    const reordered = getCardIds();
    expect(reordered[0]).toBe(initialOrder[1]);
    expect(reordered[1]).toBe(initialOrder[0]);

    const hiddenCard = byTestId(`report-section-card-${reordered[0]}`)!;
    const hiddenHeading = hiddenCard.querySelector('h3')!.textContent!;
    await clickEl(byTestId(`report-section-visibility-${reordered[0]}`)!);
    expect(hiddenCard.getAttribute('data-section-enabled')).toBe('false');

    await clickEl(byTestId('report-copy-md-btn')!);
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    const copiedMd = clipboardWrite.mock.calls[0]![0] as string;
    expect(copiedMd).not.toContain(`## ${hiddenHeading}`);

    await clickEl(byTestId('report-download-md-btn')!);
    await clickEl(byTestId('report-download-doc-btn')!);
    expect(createUrlSpy).toHaveBeenCalledTimes(2);

    // Print/PDF uses a hidden same-document iframe with srcdoc (never window.open)
    const origCreateElement = document.createElement.bind(document);
    const printSpy = vi.fn();
    const focusSpy = vi.fn();
    let capturedAfterPrint: (() => void) | null = null;
    const createElSpy = vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'iframe') {
        Object.defineProperty(el, 'contentWindow', {
          configurable: true,
          value: {
            focus: focusSpy,
            print: printSpy,
            addEventListener: (ev: string, fn: () => void) => {
              if (ev === 'afterprint') capturedAfterPrint = fn;
            },
          },
        });
      }
      return el;
    }) as typeof document.createElement);

    await clickEl(byTestId('report-print-pdf-btn')!);
    expect(openSpy).not.toHaveBeenCalled();
    const printIframe = byTestId<HTMLIFrameElement>('report-print-iframe');
    expect(printIframe).not.toBeNull();
    expect(printIframe!.getAttribute('aria-hidden')).toBe('true');
    expect(printIframe!.srcdoc).toContain('<!DOCTYPE html>');
    expect(printIframe!.srcdoc).toContain("script-src 'none'");

    await act(async () => {
      printIframe!.dispatchEvent(new Event('load'));
      await Promise.resolve();
    });
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(capturedAfterPrint).not.toBeNull();

    await act(async () => {
      capturedAfterPrint!();
      await Promise.resolve();
    });
    expect(byTestId('report-print-iframe')).toBeNull();
    createElSpy.mockRestore();

    mock.setSavedReports([]);
    await mountView({
      studioArtifacts: mock.bridge,
      accountScopeKey: 'user_b',
    });
    expect(byTestId('report-empty-state')).not.toBeNull();
    expect(byTestId('report-title-input')).toBeNull();
  });

  it('collapses customization rail behind Customize toggle on narrow desktop stages (<860px) and compact mode', async () => {
    const mock = makeMockBridge();
    const origResizeObserver = globalThis.ResizeObserver;
    const observers: Array<{ cb: ResizeObserverCallback; target: Element }> = [];
    class NarrowResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observers.push({ cb: this.cb, target });
        this.cb(
          [{ target, contentRect: { width: 572 } } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    }

    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: NarrowResizeObserver,
    });

    try {
      await mountView({
        studioArtifacts: mock.bridge,
        isCompact: false,
      });

      // Stage width 572px < 860px -> Customizer collapses behind Customize toggle
      expect(byTestId('report-customize-toggle')).not.toBeNull();
      expect(byTestId('report-customizer-panel')).toBeNull();

      await clickEl(byTestId('report-customize-toggle')!);
      expect(byTestId('report-customizer-panel')).not.toBeNull();

      // Widening stage to 920px restores side-by-side layout automatically
      await act(async () => {
        for (const entry of observers) {
          entry.cb(
            [{ target: entry.target, contentRect: { width: 920 } } as unknown as ResizeObserverEntry],
            {} as ResizeObserver,
          );
        }
        await Promise.resolve();
      });
      await flushUi();
      expect(byTestId('report-customize-toggle')).toBeNull();
      expect(byTestId('report-customizer-panel')).not.toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: origResizeObserver,
      });
    }
  });

  it('avoids redundant saveReport after bridge generate/section-regen and ignores resolution after unmount (HIGH-1)', async () => {
    const mock = makeMockBridge();
    const onSummaryChanged = vi.fn();

    await mountView({
      studioArtifacts: mock.bridge,
      onSummaryChanged,
    });

    await clickEl(byTestId('report-generate-btn')!);
    expect(mock.generateReport).toHaveBeenCalledTimes(1);
    expect(mock.saveReport).not.toHaveBeenCalled();
    expect(onSummaryChanged).toHaveBeenCalledTimes(1);

    const firstCard = document.body.querySelector<HTMLElement>('[data-testid^="report-section-card-"]')!;
    const sectionId = firstCard.dataset.testid!.replace('report-section-card-', '');
    await clickEl(byTestId(`report-section-regen-${sectionId}`)!);
    expect(mock.regenerateReportSection).toHaveBeenCalledTimes(1);
    expect(mock.saveReport).not.toHaveBeenCalled();
    expect(onSummaryChanged).toHaveBeenCalledTimes(2);

    // Deferred generation resolving after unmount must be ignored completely
    let resolveDeferred!: (val: {
      report: StudioReportDocument | null;
      privacy: StudioScopePrivacyInfo;
      usedAi: boolean;
    }) => void;
    mock.generateReport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    await clickEl(byTestId('report-generate-btn')!);
    expect(mock.generateReport).toHaveBeenCalledTimes(2);

    await act(async () => {
      root!.unmount();
      root = null;
      await Promise.resolve();
    });

    const staleReport = buildDeterministicReport({
      scope: { scopeKind: 'lecture', scopeId: 'lec_bio_4' },
      scopeTitle: 'Stale After Unmount',
      lectures: BIO_LECTURES,
      templateId: 'executive_summary',
      customization: {
        tone: 'concise',
        depth: 'brief',
        language: 'en',
        includeTimestamps: true,
        enabledSections: ['executive_overview'],
        focusInstruction: '',
      },
      nowMs: 9_999,
    });
    await act(async () => {
      resolveDeferred({ report: staleReport, privacy: BIO_PRIVACY, usedAi: true });
      await Promise.resolve();
    });
    await flushUi();

    expect(mock.saveReport).not.toHaveBeenCalled();
    expect(onSummaryChanged).toHaveBeenCalledTimes(2);
  });

  it('preserves concurrent edits and newly locked sections during in-flight regen and enforces Edit/Regenerate mutual exclusion (MEDIUM-2)', async () => {
    const mock = makeMockBridge();
    await mountView({ studioArtifacts: mock.bridge });

    await clickEl(byTestId('report-generate-btn')!);
    const cardIds = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-testid^="report-section-card-"]'),
    ).map((el) => el.dataset.testid!.replace('report-section-card-', ''));
    const secA = cardIds[0]!;
    const secB = cardIds[1]!;

    // 1. Entering Edit disables Regenerate on that section and enforces maxLength=24000
    await clickEl(byTestId(`report-section-edit-${secA}`)!);
    expect(
      byTestId<HTMLButtonElement>(`report-section-regen-${secA}`)!.disabled,
    ).toBe(true);
    expect(
      byTestId<HTMLTextAreaElement>(`report-section-body-input-${secA}`)!.maxLength,
    ).toBe(24_000);
    await clickEl(byTestId(`report-section-done-${secA}`)!);
    // Unlock secA so we can test locking while in flight below
    await clickEl(byTestId(`report-section-lock-${secA}`)!);
    expect(byTestId(`report-section-card-${secA}`)!.getAttribute('data-section-locked')).toBe('false');

    // 2. Start deferred single-section regen on secB while editing title & secA concurrently
    let resolveSingle!: (val: { report: StudioReportDocument; usedAi: boolean; changed: boolean }) => void;
    let capturedPreFlightDoc!: StudioReportDocument;
    mock.regenerateReportSection.mockImplementationOnce(
      (_scope, doc: StudioReportDocument) => {
        capturedPreFlightDoc = doc;
        return new Promise((resolve) => {
          resolveSingle = resolve;
        });
      },
    );

    await clickEl(byTestId(`report-section-regen-${secB}`)!);
    // While secB is regenerating, Edit button on secB is disabled
    expect(byTestId<HTMLButtonElement>(`report-section-edit-${secB}`)!.disabled).toBe(true);

    // Concurrently edit report title & secA
    const titleField = byTestId<HTMLTextAreaElement>('report-title-input')!;
    await setFieldValue(titleField, 'Concurrent Report Title');
    await act(async () => {
      titleField.focus();
      titleField.blur();
      await Promise.resolve();
    });
    await flushUi();

    await clickEl(byTestId(`report-section-edit-${secA}`)!);
    await setFieldValue(
      byTestId<HTMLTextAreaElement>(`report-section-body-input-${secA}`)!,
      'Concurrent edit to section A',
    );
    await clickEl(byTestId(`report-section-done-${secA}`)!);

    // Resolve single-section regen built from stale pre-flight doc
    await act(async () => {
      resolveSingle({
        report: {
          ...capturedPreFlightDoc,
          sections: capturedPreFlightDoc.sections.map((s) =>
            s.id === secB ? { ...s, bodyMd: 'Regenerated section B body' } : s,
          ),
          updatedAt: 5_000,
        },
        usedAi: true,
        changed: true,
      });
      await Promise.resolve();
    });
    await flushUi();

    expect(byTestId<HTMLTextAreaElement>('report-title-input')!.value).toBe(
      'Concurrent Report Title',
    );
    expect(document.body.textContent).toContain('Concurrent edit to section A');
    expect(document.body.textContent).toContain('Regenerated section B body');

    // 3. Locking target secB while its single-section regen is in flight prevents overwrite
    let resolveLockedRace!: (val: {
      report: StudioReportDocument;
      usedAi: boolean;
      changed: boolean;
    }) => void;
    mock.regenerateReportSection.mockImplementationOnce(
      (_scope, doc: StudioReportDocument) =>
        new Promise((resolve) => {
          capturedPreFlightDoc = doc;
          resolveLockedRace = resolve;
        }),
    );
    await clickEl(byTestId(`report-section-regen-${secB}`)!);
    await clickEl(byTestId(`report-section-lock-${secB}`)!);
    expect(byTestId(`report-section-card-${secB}`)!.getAttribute('data-section-locked')).toBe('true');

    await act(async () => {
      resolveLockedRace({
        report: {
          ...capturedPreFlightDoc,
          sections: capturedPreFlightDoc.sections.map((s) =>
            s.id === secB ? { ...s, bodyMd: 'MUST NOT OVERWRITE LOCKED B' } : s,
          ),
          updatedAt: 6_000,
        },
        usedAi: true,
        changed: true,
      });
      await Promise.resolve();
    });
    await flushUi();
    expect(document.body.textContent).toContain('Regenerated section B body');
    expect(document.body.textContent).not.toContain('MUST NOT OVERWRITE LOCKED B');

    // 4. Locking/editing a section while FULL generateReport is in flight preserves that newly locked section
    const secC = cardIds[2]!;
    let resolveFullRace!: (val: {
      report: StudioReportDocument | null;
      privacy: StudioScopePrivacyInfo;
      usedAi: boolean;
    }) => void;
    let preFlightFullDoc!: StudioReportDocument;
    mock.generateReport.mockImplementationOnce((_scope, opts) => {
      preFlightFullDoc = opts.existingDoc!;
      return new Promise((resolve) => {
        resolveFullRace = resolve;
      });
    });

    await clickEl(byTestId('report-generate-btn')!);
    // Edit and auto-lock secC while full regeneration is still in flight
    await clickEl(byTestId(`report-section-edit-${secC}`)!);
    await setFieldValue(
      byTestId<HTMLTextAreaElement>(`report-section-body-input-${secC}`)!,
      'Locked during full regen',
    );
    await clickEl(byTestId(`report-section-done-${secC}`)!);

    await act(async () => {
      resolveFullRace({
        report: {
          ...preFlightFullDoc,
          sections: preFlightFullDoc.sections.map((s) =>
            s.id === secC
              ? { ...s, bodyMd: 'Stale AI overwrite of C', lockedByUser: false }
              : s,
          ),
          updatedAt: 7_000,
        },
        privacy: BIO_PRIVACY,
        usedAi: true,
      });
      await Promise.resolve();
    });
    await flushUi();
    expect(document.body.textContent).toContain('Locked during full regen');
    expect(document.body.textContent).not.toContain('Stale AI overwrite of C');

    // 5. ReportSectionCard automatically exits edit mode when regenerating turns true
    const sampleSection = preFlightFullDoc.sections[0]!;
    const renderCard = async (regenerating: boolean) => {
      await act(async () => {
        root!.render(
          <I18nProvider>
            <ReportSectionCard
              section={sampleSection}
              index={0}
              totalCount={1}
              includeTimestamps={true}
              isCompact={false}
              regenerating={regenerating}
              canRegenerate={true}
              onSaveEdit={vi.fn()}
              onToggleLock={vi.fn()}
              onToggleEnabled={vi.fn()}
              onMove={vi.fn()}
              onRegenerate={vi.fn()}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
      });
      await flushUi();
    };
    await renderCard(false);
    await clickEl(byTestId(`report-section-edit-${sampleSection.id}`)!);
    expect(byTestId(`report-section-body-input-${sampleSection.id}`)).not.toBeNull();
    await renderCard(true);
    expect(byTestId(`report-section-body-input-${sampleSection.id}`)).toBeNull();
    expect(byTestId<HTMLButtonElement>(`report-section-edit-${sampleSection.id}`)!.disabled).toBe(
      true,
    );
  });

  it('resets generating and section-regenerating busy states on accountScopeKey switch (MEDIUM-3)', async () => {
    const mock = makeMockBridge();
    let resolveGenerate!: (val: {
      report: StudioReportDocument | null;
      privacy: StudioScopePrivacyInfo;
      usedAi: boolean;
    }) => void;
    mock.generateReport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGenerate = resolve;
        }),
    );

    await mountView({
      studioArtifacts: mock.bridge,
      accountScopeKey: 'user_a',
    });

    await clickEl(byTestId('report-generate-btn')!);
    expect(byTestId<HTMLButtonElement>('report-generate-btn')!.disabled).toBe(true);

    // Switch account mid-flight on same scopeKind/scopeId -> busy state MUST reset!
    await mountView({
      studioArtifacts: mock.bridge,
      accountScopeKey: 'user_b',
    });
    expect(byTestId<HTMLButtonElement>('report-generate-btn')!.disabled).toBe(false);

    // Resolve user_a's stale promise to confirm no leakage into user_b
    await act(async () => {
      resolveGenerate({ report: null, privacy: BIO_PRIVACY, usedAi: false });
      await Promise.resolve();
    });
    await flushUi();
    expect(byTestId<HTMLButtonElement>('report-generate-btn')!.disabled).toBe(false);

    // Now test single-section regen busy reset on accountScopeKey switch
    await clickEl(byTestId('report-generate-btn')!);
    const firstCard = document.body.querySelector<HTMLElement>('[data-testid^="report-section-card-"]')!;
    const sectionId = firstCard.dataset.testid!.replace('report-section-card-', '');
    const savedForUserC = buildDeterministicReport({
      scope: { scopeKind: 'lecture', scopeId: 'lec_bio_4' },
      scopeTitle: 'User C Report',
      lectures: BIO_LECTURES,
      templateId: 'executive_summary',
      customization: {
        tone: 'concise',
        depth: 'brief',
        language: 'en',
        includeTimestamps: true,
        enabledSections: ['executive_overview', 'key_concepts'],
        focusInstruction: '',
      },
      nowMs: 3_000,
    })!;
    mock.regenerateReportSection.mockImplementationOnce(() => new Promise(() => {}));

    await clickEl(byTestId(`report-section-regen-${sectionId}`)!);
    expect(byTestId<HTMLButtonElement>(`report-section-regen-${sectionId}`)!.disabled).toBe(true);

    mock.setSavedReports([savedForUserC]);
    await mountView({
      studioArtifacts: mock.bridge,
      accountScopeKey: 'user_c',
    });
    const userCSectionId = savedForUserC.sections[0]!.id;
    expect(byTestId<HTMLButtonElement>(`report-section-regen-${userCSectionId}`)!.disabled).toBe(
      false,
    );
  });

  it('shows error toast when Print/PDF or file download fails (MEDIUM-4)', async () => {
    const mock = makeMockBridge();
    await mountView({ studioArtifacts: mock.bridge });
    await clickEl(byTestId('report-generate-btn')!);

    // 1. Download failure -> error toast
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('blob blocked');
    });
    await clickEl(byTestId('report-download-md-btn')!);
    expect(document.body.textContent).toContain('Unavailable');
    createUrlSpy.mockRestore();

    // 2. Print/PDF failure when iframe contentWindow.print is unavailable -> error toast & iframe cleaned up
    const origCreateElement = document.createElement.bind(document);
    const createElSpy = vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'iframe') {
        Object.defineProperty(el, 'contentWindow', {
          configurable: true,
          value: null,
        });
      }
      return el;
    }) as typeof document.createElement);

    await clickEl(byTestId('report-print-pdf-btn')!);
    expect(byTestId('report-print-iframe')).toBeNull();
    expect(document.body.textContent).toContain('Print / PDF');
    createElSpy.mockRestore();
  });
});
