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
    const openSpy = vi
      .spyOn(window, 'open')
      .mockReturnValue({ focus: vi.fn() } as unknown as Window);
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-report');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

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
    await clickEl(byTestId('report-print-pdf-btn')!);
    expect(createUrlSpy).toHaveBeenCalledTimes(3);
    expect(openSpy).toHaveBeenCalledWith('blob:mock-report', '_blank', 'noopener,noreferrer');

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
});
