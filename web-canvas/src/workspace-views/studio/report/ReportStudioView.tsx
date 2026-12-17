import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { StudioArtifactsBridge } from '../../../bridge-client';
import { useI18n, type TranslationKey } from '../../../i18n';
import type { NoteLanguage } from '../../../shared/noteLanguage';
import type {
  ArtifactSourceRef,
  ReportCustomization,
  ReportDepth,
  ReportSection,
  ReportSectionKind,
  ReportTemplateId,
  ReportTone,
  StudioActionItem,
  StudioReportDocument,
  StudioScopeKind,
  StudioScopePrivacyInfo,
} from '../../../shared/studioArtifactTypes';
import {
  buildDeterministicReport,
  buildDeterministicSingleSection,
  createDefaultReportCustomization,
  downloadReportFile,
  formatReportMarkdown,
  formatReportPrintableHtml,
  MAX_REPORT_SECTION_CHARS,
  mergeRegeneratedSectionIntoLatest,
  mergeReportDocWithLatestLocks,
  normalizeReportCustomization,
  REPORT_TEMPLATE_ORDER,
  REPORT_TEMPLATE_PRESETS,
  REPORT_TONE_ORDER,
  SELECTABLE_REPORT_SECTION_KINDS,
  type ReportLectureInput,
} from '../../../shared/studioReportEngine';
import {
  CustomButton,
  CustomSwitch,
  Icon,
  SegmentedControl,
  useToast,
  type IconName,
  type ToastInput,
} from '../../../ui-primitives';
import { ReportSectionCard } from './ReportSectionCard';

export type ReportStudioViewProps = Readonly<{
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  accountScopeKey?: string;
  isCompact: boolean;
  privacy: StudioScopePrivacyInfo;
  studioArtifacts?: StudioArtifactsBridge;
  noteLanguage?: NoteLanguage;
  onSummaryChanged?: () => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}>;

const WIDE_STAGE_MIN_PX = 860;

interface TemplateMeta {
  readonly titleKey: TranslationKey;
  readonly descKey: TranslationKey;
  readonly icon: IconName;
}

const TEMPLATE_META: Readonly<Record<ReportTemplateId, TemplateMeta>> = {
  executive_summary: {
    titleKey: 'studio.report.templateExecutive',
    descKey: 'studio.report.templateExecutiveDesc',
    icon: 'file-text',
  },
  study_guide: {
    titleKey: 'studio.report.templateStudyGuide',
    descKey: 'studio.report.templateStudyGuideDesc',
    icon: 'book',
  },
  meeting_minutes: {
    titleKey: 'studio.report.templateMeeting',
    descKey: 'studio.report.templateMeetingDesc',
    icon: 'list',
  },
  cornell_notes: {
    titleKey: 'studio.report.templateCornell',
    descKey: 'studio.report.templateCornellDesc',
    icon: 'table',
  },
  analytical_report: {
    titleKey: 'studio.report.templateAnalytical',
    descKey: 'studio.report.templateAnalyticalDesc',
    icon: 'bar-chart',
  },
};

const TONE_LABEL_KEYS: Readonly<Record<ReportTone, TranslationKey>> = {
  neutral: 'studio.report.toneNeutral',
  formal: 'studio.report.toneFormal',
  concise: 'studio.report.toneConcise',
  action_oriented: 'studio.report.toneActionOriented',
};

const SECTION_KIND_LABEL_KEYS: Readonly<Record<ReportSectionKind, TranslationKey>> = {
  executive_overview: 'studio.report.sectionKindExecutiveOverview',
  key_concepts: 'studio.report.sectionKindKeyConcepts',
  discussion: 'studio.report.sectionKindDiscussion',
  key_decisions: 'studio.report.sectionKindKeyDecisions',
  action_items: 'studio.report.sectionKindActionItems',
  open_questions: 'studio.report.sectionKindOpenQuestions',
  comparison_matrix: 'studio.report.sectionKindComparisonMatrix',
  cornell_table: 'studio.report.sectionKindCornellTable',
  glossary: 'studio.report.sectionKindGlossary',
  timeline: 'studio.report.sectionKindTimeline',
  exam_traps: 'studio.report.sectionKindExamTraps',
  recommendations: 'studio.report.sectionKindRecommendations',
  custom: 'studio.report.sectionKindCustom',
};

const PRINT_IFRAME_CLEANUP_MS = 60_000;

function triggerIframePrint(iframe: HTMLIFrameElement, cleanup: () => void): boolean {
  try {
    const frameWin = iframe.contentWindow;
    if (!frameWin || typeof frameWin.print !== 'function') {
      cleanup();
      return false;
    }
    frameWin.addEventListener?.('afterprint', cleanup, { once: true });
    frameWin.focus?.();
    frameWin.print();
    return true;
  } catch {
    cleanup();
    return false;
  }
}

function createHiddenPrintIframe(): HTMLIFrameElement {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('data-testid', 'report-print-iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  return iframe;
}

function createIframeCleanup(iframe: HTMLIFrameElement): {
  cleanup: () => void;
  scheduleSafetyCleanup: () => void;
} {
  let cleaned = false;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    iframe.remove();
  };
  const scheduleSafetyCleanup = () => {
    if (!cleaned) {
      safetyTimer = setTimeout(cleanup, PRINT_IFRAME_CLEANUP_MS);
    }
  };
  return { cleanup, scheduleSafetyCleanup };
}

function hasPrintableFrameWindow(iframe: HTMLIFrameElement): boolean {
  const frameWin = iframe.contentWindow;
  return Boolean(frameWin && typeof frameWin.print === 'function');
}

function printReportHtml(doc: StudioReportDocument, onPrintError?: () => void): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  let iframe: HTMLIFrameElement | null = null;
  try {
    const html = formatReportPrintableHtml(doc);
    iframe = createHiddenPrintIframe();
    const { cleanup, scheduleSafetyCleanup } = createIframeCleanup(iframe);
    let asyncPhase = false;
    let syncFailed = false;
    let printTriggered = false;

    const targetIframe = iframe;
    targetIframe.addEventListener(
      'load',
      () => {
        if (triggerIframePrint(targetIframe, cleanup)) {
          printTriggered = true;
          return;
        }
        if (asyncPhase) onPrintError?.();
        else syncFailed = true;
      },
      { once: true },
    );

    targetIframe.srcdoc = html;
    document.body.appendChild(targetIframe);

    if (syncFailed || (!printTriggered && !hasPrintableFrameWindow(targetIframe))) {
      cleanup();
      return false;
    }

    asyncPhase = true;
    scheduleSafetyCleanup();
    return true;
  } catch {
    iframe?.remove();
    return false;
  }
}

function isActionItemAllowedInLectures(
  item: StudioActionItem,
  allowed: ReadonlySet<string>,
): boolean {
  if (
    item.linkedNoteBlock?.blockId &&
    !allowed.has(`${item.linkedNoteBlock.lectureId}::${item.linkedNoteBlock.blockId}`)
  ) {
    return false;
  }
  if (
    item.sourceRef?.blockId &&
    !allowed.has(`${item.sourceRef.lectureId}::${item.sourceRef.blockId}`)
  ) {
    return false;
  }
  return true;
}

function filterActionItemsByPublicLectures(
  actionItems: readonly StudioActionItem[],
  lectures: readonly ReportLectureInput[],
): StudioActionItem[] {
  if (actionItems.length === 0) return [];
  const allowed = new Set<string>();
  for (const lec of lectures) {
    for (const block of lec.publicBlocks) {
      allowed.add(`${lec.lectureId}::${block.id}`);
    }
  }
  return actionItems.filter((item) => isActionItemAllowedInLectures(item, allowed));
}

function areCitationsEqual(
  left: readonly ArtifactSourceRef[],
  right: readonly ArtifactSourceRef[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.lectureId !== b.lectureId || a.blockId !== b.blockId || a.audioStartMs !== b.audioStartMs) {
      return false;
    }
  }
  return true;
}

function areReportSectionsEqual(
  left: readonly ReportSection[],
  right: readonly ReportSection[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id ||
      a.kind !== b.kind ||
      a.heading !== b.heading ||
      a.bodyMd !== b.bodyMd ||
      a.enabled !== b.enabled ||
      a.lockedByUser !== b.lockedByUser ||
      !areCitationsEqual(a.citations, b.citations)
    ) {
      return false;
    }
  }
  return true;
}

function areReportDocsEqual(a: StudioReportDocument, b: StudioReportDocument): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.title === b.title &&
    (a.subtitle ?? '') === (b.subtitle ?? '') &&
    a.templateId === b.templateId &&
    areReportSectionsEqual(a.sections, b.sections)
  );
}

function readLocalPublicLectures(
  studioArtifacts: StudioArtifactsBridge | undefined,
  scopeKind: StudioScopeKind,
  scopeId: string,
): ReportLectureInput[] {
  if (!studioArtifacts) return [];
  return studioArtifacts.getScopeNoteBlocks({ scopeKind, scopeId }).map((entry, idx) => ({
    refId: `L${idx + 1}`,
    lectureId: entry.lectureId,
    lectureTitle: entry.lectureTitle,
    durationMs: entry.durationMs,
    publicBlocks: entry.publicBlocks,
  }));
}

async function generateReportFromSource(params: Readonly<{
  studioArtifacts: StudioArtifactsBridge | undefined;
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  templateId: ReportTemplateId;
  customization: ReportCustomization;
  existingDoc: StudioReportDocument | null;
  sourceSignature: string;
}>): Promise<{ report: StudioReportDocument | null; usedAi: boolean; persistedByBridge: boolean }> {
  const scope = { scopeKind: params.scopeKind, scopeId: params.scopeId };
  if (params.studioArtifacts?.generateReport) {
    const result = await params.studioArtifacts.generateReport(scope, {
      templateId: params.templateId,
      customization: params.customization,
      existingDoc: params.existingDoc,
    });
    return { report: result.report, usedAi: result.usedAi, persistedByBridge: true };
  }
  const lectures = readLocalPublicLectures(params.studioArtifacts, params.scopeKind, params.scopeId);
  const rawActionItems = params.studioArtifacts
    ? await params.studioArtifacts.listActionItems(scope)
    : [];
  const actionItems = filterActionItemsByPublicLectures(rawActionItems, lectures);
  const report = buildDeterministicReport({
    scope,
    scopeTitle: params.scopeTitle,
    lectures,
    templateId: params.templateId,
    customization: params.customization,
    existingDoc: params.existingDoc,
    actionItems,
    sourceSignature: params.sourceSignature,
  });
  return { report, usedAi: false, persistedByBridge: false };
}

async function regenerateSectionFromSource(params: Readonly<{
  studioArtifacts: StudioArtifactsBridge | undefined;
  scopeKind: StudioScopeKind;
  scopeId: string;
  current: StudioReportDocument;
  sectionId: string;
}>): Promise<{ report: StudioReportDocument | null; persistedByBridge: boolean }> {
  const scope = { scopeKind: params.scopeKind, scopeId: params.scopeId };
  if (params.studioArtifacts?.regenerateReportSection) {
    const res = await params.studioArtifacts.regenerateReportSection(
      scope,
      params.current,
      params.sectionId,
    );
    return { report: res.changed ? res.report : null, persistedByBridge: true };
  }
  const target = params.current.sections.find((s) => s.id === params.sectionId);
  if (!target) return { report: null, persistedByBridge: false };
  const lectures = readLocalPublicLectures(params.studioArtifacts, params.scopeKind, params.scopeId);
  const rawActionItems = params.studioArtifacts
    ? await params.studioArtifacts.listActionItems(scope)
    : [];
  const actionItems = filterActionItemsByPublicLectures(rawActionItems, lectures);
  const rebuilt = buildDeterministicSingleSection({
    lectures,
    section: target,
    customization: params.current.customization,
    actionItems,
  });
  if (!rebuilt) return { report: null, persistedByBridge: false };
  return {
    report: {
      ...params.current,
      sections: params.current.sections.map((s) => (s.id === params.sectionId ? rebuilt : s)),
      updatedAt: Date.now(),
    },
    persistedByBridge: false,
  };
}

function reorderSections(
  sections: readonly ReportSection[],
  sectionId: string,
  direction: -1 | 1,
): ReportSection[] | null {
  const idx = sections.findIndex((s) => s.id === sectionId);
  const targetIdx = idx + direction;
  if (idx < 0 || targetIdx < 0 || targetIdx >= sections.length) return null;
  const next = [...sections];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, moved!);
  return next;
}

function toggleCustomizationSection(
  prev: ReportCustomization,
  kind: ReportSectionKind,
): ReportCustomization {
  const exists = prev.enabledSections.includes(kind);
  if (exists && prev.enabledSections.length <= 1) return prev;
  const enabledSections = exists
    ? prev.enabledSections.filter((item) => item !== kind)
    : [...prev.enabledSections, kind];
  return { ...prev, enabledSections };
}

function useContainerWideStage(
  containerRef: RefObject<HTMLDivElement | null>,
  isCompact: boolean,
): boolean {
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return undefined;

    const recordWidth = (width: number) => {
      if (width > 0) setMeasuredWidth(width);
    };
    recordWidth(node.getBoundingClientRect().width);

    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) recordWidth(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [containerRef]);

  if (isCompact) return false;
  if (measuredWidth === null) return true;
  return measuredWidth >= WIDE_STAGE_MIN_PX;
}

function syncTextareaHeight(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = 'auto';
  if (el.scrollHeight > 0) {
    el.style.height = `${el.scrollHeight}px`;
  }
}

function handleSingleLineEnter(e: KeyboardEvent<HTMLTextAreaElement>): void {
  if (e.key === 'Enter') {
    e.preventDefault();
    e.currentTarget.blur();
  }
}

// ---------------------------------------------------------------------------
// Module-Local Subcomponents (Strict S3776 <= 15 per component)
// ---------------------------------------------------------------------------

function ReportPrivacyBanner({ privacyUnavailable }: Readonly<{ privacyUnavailable: boolean }>) {
  const { t } = useI18n();
  const description = privacyUnavailable
    ? t('studio.privacyUnavailableDesc')
    : t('studio.noPublicNotesDesc');

  return (
    <div
      role="status"
      data-testid="report-privacy-empty"
      className="flex items-start gap-2.5 rounded-[12px] border px-3.5 py-3 text-[13px] leading-[1.5]"
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderColor: 'var(--border-hairline)',
        color: 'var(--text-secondary)',
      }}
    >
      <Icon name="lock" size={16} className="mt-0.5 shrink-0" />
      <div>
        <p className="m-0 font-semibold" style={{ color: 'var(--text-primary)' }}>
          {t('studio.noPublicNotesTitle')}
        </p>
        <p className="m-0 mt-0.5">{description}</p>
      </div>
    </div>
  );
}

interface ReportEmptyCanvasProps {
  generating: boolean;
  canGenerate: boolean;
  onGenerate: () => void;
}

function ReportEmptyCanvas({ generating, canGenerate, onGenerate }: ReportEmptyCanvasProps) {
  const { t } = useI18n();

  return (
    <div
      data-testid="report-empty-state"
      className="flex flex-col items-center justify-center gap-3 rounded-[16px] border border-dashed px-6 py-14 text-center"
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <span
        className="inline-flex size-12 items-center justify-center rounded-[14px]"
        style={{
          backgroundColor: 'var(--accent-soft)',
          color: 'var(--accent-text)',
        }}
      >
        <Icon name="file-text" size={22} />
      </span>
      <h3
        className="m-0 text-[17px] font-semibold tracking-[-0.015em]"
        style={{ color: 'var(--text-primary)' }}
      >
        {t('studio.report.reportEmptyTitle')}
      </h3>
      <p
        className="m-0 max-w-[440px] text-[13.5px] leading-[1.55]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('studio.report.reportEmptyDesc')}
      </p>
      <div className="mt-1">
        <CustomButton
          variant="primary"
          visualSize="md"
          data-testid="report-empty-generate-btn"
          loading={generating}
          disabled={!canGenerate || generating}
          onClick={onGenerate}
        >
          <Icon name="sparkles" size={14} />
          <span>{t('studio.report.generateReport')}</span>
        </CustomButton>
      </div>
    </div>
  );
}

interface ReportTemplateOptionProps {
  id: ReportTemplateId;
  selected: boolean;
  onSelect: (id: ReportTemplateId) => void;
}

function ReportTemplateOption({ id, selected, onSelect }: ReportTemplateOptionProps) {
  const { t } = useI18n();
  const meta = TEMPLATE_META[id];

  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid={`report-template-${id}`}
      onClick={() => onSelect(id)}
      className="flex min-h-[44px] w-full cursor-pointer items-start gap-2.5 rounded-[11px] border px-3 py-2 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-text)]"
      style={{
        backgroundColor: selected ? 'var(--accent-soft)' : 'var(--bg-canvas)',
        borderColor: selected ? 'var(--accent-surface-border)' : 'var(--border-hairline)',
      }}
    >
      <span
        className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-[7px]"
        style={{
          backgroundColor: selected ? 'var(--accent)' : 'var(--bg-subtle)',
          color: selected ? 'var(--on-accent)' : 'var(--text-secondary)',
        }}
      >
        <Icon name={meta.icon} size={13} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          className="text-[13px] font-semibold leading-snug"
          style={{ color: selected ? 'var(--accent-text)' : 'var(--text-primary)' }}
        >
          {t(meta.titleKey)}
        </span>
        <span className="mt-0.5 text-[11.5px] leading-[1.35]" style={{ color: 'var(--text-secondary)' }}>
          {t(meta.descKey)}
        </span>
      </span>
    </button>
  );
}

function ReportTemplatePicker({
  templateId,
  onSelectTemplate,
}: Readonly<{
  templateId: ReportTemplateId;
  onSelectTemplate: (next: ReportTemplateId) => void;
}>) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-2">
      <span
        className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('studio.report.templateLabel')}
      </span>
      <div role="radiogroup" aria-label={t('studio.report.templateLabel')} className="flex flex-col gap-1.5">
        {REPORT_TEMPLATE_ORDER.map((id) => (
          <ReportTemplateOption
            key={id}
            id={id}
            selected={templateId === id}
            onSelect={onSelectTemplate}
          />
        ))}
      </div>
    </div>
  );
}

function ReportTonePicker({
  tone,
  onSelectTone,
}: Readonly<{ tone: ReportTone; onSelectTone: (next: ReportTone) => void }>) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-1.5">
      <span
        className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('studio.report.toneLabel')}
      </span>
      <div className="flex flex-wrap gap-1.5">
        {REPORT_TONE_ORDER.map((item) => {
          const active = tone === item;
          return (
            <button
              key={item}
              type="button"
              aria-pressed={active}
              data-testid={`report-tone-${item}`}
              onClick={() => onSelectTone(item)}
              className="kl-hit-target-btn group -my-1 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
            >
              <span
                className="inline-flex h-[30px] items-center rounded-full border px-3 text-[12px] font-medium transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                  borderColor: active ? 'var(--accent-surface-border)' : 'transparent',
                  color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
                }}
              >
                {t(TONE_LABEL_KEYS[item])}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ReportSectionsChecklist({
  enabledSections,
  onToggleSection,
}: Readonly<{
  enabledSections: readonly ReportSectionKind[];
  onToggleSection: (kind: ReportSectionKind) => void;
}>) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-1.5">
      <span
        className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('studio.report.sectionsLabel')}
      </span>
      <div className="flex flex-wrap gap-1.5">
        {SELECTABLE_REPORT_SECTION_KINDS.map((kind) => {
          const active = enabledSections.includes(kind);
          return (
            <button
              key={kind}
              type="button"
              aria-pressed={active}
              data-testid={`report-section-toggle-${kind}`}
              onClick={() => onToggleSection(kind)}
              className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
            >
              <span
                className="inline-flex h-[28px] items-center gap-1 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                  borderColor: active ? 'var(--accent-surface-border)' : 'var(--border-hairline)',
                  color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
                }}
              >
                {active ? <Icon name="check" size={11} /> : null}
                <span>{t(SECTION_KIND_LABEL_KEYS[kind])}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface ReportCustomizerRailProps {
  templateId: ReportTemplateId;
  customization: ReportCustomization;
  hasReport: boolean;
  hasLockedSections: boolean;
  generating: boolean;
  canGenerate: boolean;
  isCompact: boolean;
  onSelectTemplate: (next: ReportTemplateId) => void;
  onChangeCustomization: (updater: (prev: ReportCustomization) => ReportCustomization) => void;
  onGenerate: () => void;
}

function ReportCustomizerRail({
  templateId,
  customization,
  hasReport,
  hasLockedSections,
  generating,
  canGenerate,
  isCompact,
  onSelectTemplate,
  onChangeCustomization,
  onGenerate,
}: ReportCustomizerRailProps) {
  const { t } = useI18n();
  const focusInputId = useId();
  const timestampsId = useId();
  const focusFontClass = isCompact ? 'text-[16px]' : 'text-[16px] min-[960px]:text-[13.5px]';

  const depthOptions = useMemo(
    () => [
      { value: 'brief' as const, label: t('studio.report.depthBrief'), testId: 'report-depth-brief' },
      { value: 'standard' as const, label: t('studio.report.depthStandard'), testId: 'report-depth-standard' },
      {
        value: 'comprehensive' as const,
        label: t('studio.report.depthComprehensive'),
        testId: 'report-depth-comprehensive',
      },
    ],
    [t],
  );

  let ctaLabel = t('studio.report.generateReport');
  if (generating) {
    ctaLabel = t('studio.report.generatingReport');
  } else if (hasReport) {
    ctaLabel = t('studio.report.regenerateReport');
  }

  return (
    <aside
      data-testid="report-customizer-panel"
      aria-label={t('studio.report.customizeToggle')}
      className="flex flex-col gap-4 rounded-[16px] border p-4"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <ReportTemplatePicker templateId={templateId} onSelectTemplate={onSelectTemplate} />

      <ReportTonePicker
        tone={customization.tone}
        onSelectTone={(tone) => onChangeCustomization((prev) => ({ ...prev, tone }))}
      />

      <div className="flex flex-col gap-1.5">
        <span
          className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('studio.report.depthLabel')}
        </span>
        <div className="max-w-full overflow-x-auto">
          <SegmentedControl<ReportDepth>
            ariaLabel={t('studio.report.depthLabel')}
            size="sm"
            value={customization.depth}
            options={depthOptions}
            onChange={(depth) => onChangeCustomization((prev) => ({ ...prev, depth }))}
          />
        </div>
      </div>

      <div
        className="rounded-[11px] border px-3 py-2"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <CustomSwitch
          id={timestampsId}
          checked={customization.includeTimestamps}
          onCheckedChange={(includeTimestamps) =>
            onChangeCustomization((prev) => ({ ...prev, includeTimestamps }))
          }
          label={t('studio.report.includeTimestamps')}
          size="sm"
        />
      </div>

      <ReportSectionsChecklist
        enabledSections={customization.enabledSections}
        onToggleSection={(kind) =>
          onChangeCustomization((prev) => toggleCustomizationSection(prev, kind))
        }
      />

      <div className="flex flex-col gap-1.5">
        <label
          htmlFor={focusInputId}
          className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('studio.report.focusLabel')}
        </label>
        <input
          id={focusInputId}
          type="text"
          data-testid="report-focus-input"
          value={customization.focusInstruction}
          placeholder={t('studio.report.focusPlaceholder')}
          onChange={(e) => {
            const focusInstruction = e.target.value;
            onChangeCustomization((prev) => ({ ...prev, focusInstruction }));
          }}
          className={`min-h-[44px] w-full rounded-[10px] border px-3 py-2 outline-none placeholder:text-[var(--text-muted)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-text)] ${focusFontClass}`}
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        />
      </div>

      <div className="flex flex-col gap-2 pt-1">
        <CustomButton
          variant="primary"
          visualSize="md"
          data-testid="report-generate-btn"
          loading={generating}
          disabled={!canGenerate || generating}
          onClick={onGenerate}
          className="w-full"
        >
          <Icon name="sparkles" size={14} />
          <span>{ctaLabel}</span>
        </CustomButton>
        {hasLockedSections ? (
          <p
            data-testid="report-locked-hint"
            className="m-0 flex items-start gap-1.5 text-[11.5px] leading-[1.45]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Icon name="lock" size={12} className="mt-0.5 shrink-0" />
            <span>{t('studio.report.lockedPreservedNote')}</span>
          </p>
        ) : null}
      </div>
    </aside>
  );
}

interface ReportDocumentHeaderProps {
  titleDraft: string;
  subtitleDraft: string;
  isCompact: boolean;
  onChangeTitle: (value: string) => void;
  onCommitTitle: () => void;
  onChangeSubtitle: (value: string) => void;
  onCommitSubtitle: () => void;
}

function ReportDocumentHeader({
  titleDraft,
  subtitleDraft,
  isCompact,
  onChangeTitle,
  onCommitTitle,
  onChangeSubtitle,
  onCommitSubtitle,
}: ReportDocumentHeaderProps) {
  const { t } = useI18n();
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const subtitleRef = useRef<HTMLTextAreaElement | null>(null);
  const subtitleFontClass = isCompact ? 'text-[16px]' : 'text-[16px] min-[960px]:text-[14.5px]';

  useLayoutEffect(() => {
    syncTextareaHeight(titleRef.current);
  }, [titleDraft]);

  useLayoutEffect(() => {
    syncTextareaHeight(subtitleRef.current);
  }, [subtitleDraft]);

  return (
    <header className="flex flex-col gap-1.5">
      <textarea
        ref={titleRef}
        rows={1}
        data-testid="report-title-input"
        aria-label={t('studio.report.reportTitleAria')}
        value={titleDraft}
        onChange={(e) => {
          onChangeTitle(e.target.value);
          syncTextareaHeight(e.currentTarget);
        }}
        onBlur={onCommitTitle}
        onKeyDown={handleSingleLineEnter}
        className="min-h-[44px] w-full resize-none overflow-hidden break-words rounded-[8px] border border-transparent bg-transparent px-1.5 py-1 text-[20px] font-semibold leading-[1.28] tracking-[-0.02em] outline-none transition-colors duration-150 hover:border-[var(--border-hairline)] focus:border-[var(--border-control)] sm:text-[24px]"
        style={{ color: 'var(--text-primary)', fontFamily: 'var(--font-sans)' }}
      />
      <textarea
        ref={subtitleRef}
        rows={1}
        data-testid="report-subtitle-input"
        aria-label={t('studio.report.reportSubtitlePlaceholder')}
        placeholder={t('studio.report.reportSubtitlePlaceholder')}
        value={subtitleDraft}
        onChange={(e) => {
          onChangeSubtitle(e.target.value);
          syncTextareaHeight(e.currentTarget);
        }}
        onBlur={onCommitSubtitle}
        onKeyDown={handleSingleLineEnter}
        className={`min-h-[44px] w-full resize-none overflow-hidden break-words rounded-[8px] border border-transparent bg-transparent px-1.5 py-1 leading-[1.45] outline-none transition-colors duration-150 placeholder:text-[var(--text-muted)] hover:border-[var(--border-hairline)] focus:border-[var(--border-control)] ${subtitleFontClass}`}
        style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-sans)' }}
      />
    </header>
  );
}

interface ReportExportBarProps {
  onCopyMarkdown: () => void;
  onDownloadFile: (format: 'md' | 'doc') => void;
  onPrintPdf: () => void;
}

function ReportExportBar({ onCopyMarkdown, onDownloadFile, onPrintPdf }: ReportExportBarProps) {
  const { t } = useI18n();

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-b pb-3.5 sm:justify-end"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <CustomButton
        variant="secondary"
        visualSize="sm"
        data-testid="report-copy-md-btn"
        onClick={onCopyMarkdown}
      >
        <Icon name="copy" size={13.5} />
        <span>{t('studio.report.copyMarkdown')}</span>
      </CustomButton>
      <CustomButton
        variant="secondary"
        visualSize="sm"
        data-testid="report-download-md-btn"
        onClick={() => onDownloadFile('md')}
      >
        <Icon name="download" size={13.5} />
        <span>{t('studio.report.downloadMd')}</span>
      </CustomButton>
      <CustomButton
        variant="secondary"
        visualSize="sm"
        data-testid="report-download-doc-btn"
        onClick={() => onDownloadFile('doc')}
      >
        <Icon name="file-text" size={13.5} />
        <span>{t('studio.report.downloadWord')}</span>
      </CustomButton>
      <CustomButton
        variant="secondary"
        visualSize="sm"
        data-testid="report-print-pdf-btn"
        onClick={onPrintPdf}
      >
        <Icon name="export" size={13.5} />
        <span>{t('studio.report.printPdf')}</span>
      </CustomButton>
    </div>
  );
}

interface ReportDocumentPaperProps {
  doc: StudioReportDocument;
  titleDraft: string;
  subtitleDraft: string;
  isCompact: boolean;
  canGenerate: boolean;
  generating: boolean;
  regeneratingSectionId: string | null;
  onChangeTitle: (value: string) => void;
  onCommitTitle: () => void;
  onChangeSubtitle: (value: string) => void;
  onCommitSubtitle: () => void;
  onCopyMarkdown: () => void;
  onDownloadFile: (format: 'md' | 'doc') => void;
  onPrintPdf: () => void;
  onSaveSectionEdit: (sectionId: string, heading: string, bodyMd: string) => void;
  onToggleSectionLock: (sectionId: string) => void;
  onToggleSectionEnabled: (sectionId: string) => void;
  onMoveSection: (sectionId: string, direction: -1 | 1) => void;
  onRegenerateSection: (sectionId: string) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onAskAiSection?: (section: ReportSection) => void;
}

function ReportDocumentPaper(props: ReportDocumentPaperProps) {
  const { doc } = props;

  return (
    <div
      className="flex flex-col gap-5 rounded-[16px] border p-3.5 sm:p-6"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <ReportExportBar
        onCopyMarkdown={props.onCopyMarkdown}
        onDownloadFile={props.onDownloadFile}
        onPrintPdf={props.onPrintPdf}
      />

      <ReportDocumentHeader
        titleDraft={props.titleDraft}
        subtitleDraft={props.subtitleDraft}
        isCompact={props.isCompact}
        onChangeTitle={props.onChangeTitle}
        onCommitTitle={props.onCommitTitle}
        onChangeSubtitle={props.onChangeSubtitle}
        onCommitSubtitle={props.onCommitSubtitle}
      />

      <div className="flex flex-col gap-3.5">
        {doc.sections.map((section, idx) => (
          <ReportSectionCard
            key={section.id}
            section={section}
            index={idx}
            totalCount={doc.sections.length}
            includeTimestamps={doc.customization.includeTimestamps}
            isCompact={props.isCompact}
            regenerating={props.regeneratingSectionId === section.id}
            canRegenerate={props.canGenerate && !props.generating}
            onSaveEdit={props.onSaveSectionEdit}
            onToggleLock={props.onToggleSectionLock}
            onToggleEnabled={props.onToggleSectionEnabled}
            onMove={props.onMoveSection}
            onRegenerate={props.onRegenerateSection}
            onSeekAudio={props.onSeekAudio}
            onPeekSource={props.onPeekSource}
            onAskAi={props.onAskAiSection}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Module-Local State Hooks (Keeps ReportStudioView S3776 <= 15)
// ---------------------------------------------------------------------------

interface ReportStudioStateParams {
  scopeKind: StudioScopeKind;
  scopeId: string;
  accountScopeKey?: string;
  studioArtifacts?: StudioArtifactsBridge;
  noteLanguage: NoteLanguage;
  onSummaryChanged?: () => void;
}

function findLatestReport(reports: readonly StudioReportDocument[]): StudioReportDocument | null {
  if (reports.length === 0) return null;
  return [...reports].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

function loadScopeReport(
  studioArtifacts: StudioArtifactsBridge | undefined,
  scopeKind: StudioScopeKind,
  scopeId: string,
  isActive: () => boolean,
  onLoaded: (doc: StudioReportDocument | null) => void,
  onDone: () => void,
): void {
  if (!studioArtifacts?.listReports) {
    onDone();
    return;
  }
  void studioArtifacts
    .listReports({ scopeKind, scopeId })
    .then((reports) => {
      if (isActive()) onLoaded(findLatestReport(reports));
    })
    .catch(() => {
      if (isActive()) onLoaded(null);
    })
    .finally(() => {
      if (isActive()) onDone();
    });
}

function useReportDocumentState({
  scopeKind,
  scopeId,
  accountScopeKey,
  studioArtifacts,
  noteLanguage,
  onSummaryChanged,
}: ReportStudioStateParams) {
  const [doc, setDoc] = useState<StudioReportDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [templateId, setTemplateId] = useState<ReportTemplateId>('executive_summary');
  const [customization, setCustomization] = useState<ReportCustomization>(() =>
    createDefaultReportCustomization('executive_summary', noteLanguage),
  );
  const [titleDraft, setTitleDraft] = useState('');
  const [subtitleDraft, setSubtitleDraft] = useState('');

  const activeScopeEpochRef = useRef(0);
  const docRef = useRef<StudioReportDocument | null>(doc);
  docRef.current = doc;

  const applyLoadedReport = useCallback((latest: StudioReportDocument | null) => {
    docRef.current = latest;
    setDoc(latest);
    if (!latest) return;
    setTitleDraft(latest.title);
    setSubtitleDraft(latest.subtitle ?? '');
    setTemplateId(latest.templateId);
    setCustomization(normalizeReportCustomization(latest.customization, latest.templateId));
  }, []);

  const applyReportState = useCallback((next: StudioReportDocument) => {
    docRef.current = next;
    setDoc(next);
    setTitleDraft(next.title);
    setSubtitleDraft(next.subtitle ?? '');
  }, []);

  useEffect(() => {
    let cancelled = false;
    activeScopeEpochRef.current += 1;
    const loadEpoch = activeScopeEpochRef.current;

    setLoading(true);
    docRef.current = null;
    setDoc(null);
    setTitleDraft('');
    setSubtitleDraft('');
    setTemplateId('executive_summary');
    setCustomization(createDefaultReportCustomization('executive_summary', noteLanguage));

    loadScopeReport(
      studioArtifacts,
      scopeKind,
      scopeId,
      () => !cancelled && activeScopeEpochRef.current === loadEpoch,
      applyLoadedReport,
      () => setLoading(false),
    );

    return () => {
      cancelled = true;
      activeScopeEpochRef.current += 1;
    };
  }, [accountScopeKey, applyLoadedReport, noteLanguage, scopeId, scopeKind, studioArtifacts]);

  const persistDoc = useCallback(
    (next: StudioReportDocument) => {
      const writeEpoch = activeScopeEpochRef.current;
      applyReportState(next);
      if (!studioArtifacts?.saveReport) {
        onSummaryChanged?.();
        return;
      }
      void studioArtifacts
        .saveReport(next)
        .then(() => {
          if (activeScopeEpochRef.current === writeEpoch) {
            onSummaryChanged?.();
          }
        })
        .catch(() => {
          // Ignore persistence errors when scope changed or storage is unavailable
        });
    },
    [applyReportState, onSummaryChanged, studioArtifacts],
  );

  const selectTemplate = useCallback((nextTemplate: ReportTemplateId) => {
    setTemplateId(nextTemplate);
    const preset = REPORT_TEMPLATE_PRESETS[nextTemplate];
    setCustomization((prev) => ({
      ...prev,
      tone: preset.defaultTone,
      depth: preset.defaultDepth,
      enabledSections: [...preset.defaultSections],
    }));
  }, []);

  return {
    doc,
    docRef,
    loading,
    templateId,
    customization,
    setCustomization,
    titleDraft,
    setTitleDraft,
    subtitleDraft,
    setSubtitleDraft,
    activeScopeEpochRef,
    applyReportState,
    persistDoc,
    selectTemplate,
  };
}

interface ReportGenerationHookParams {
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  accountScopeKey?: string;
  privacy: StudioScopePrivacyInfo;
  studioArtifacts?: StudioArtifactsBridge;
  canGenerate: boolean;
  isWideStage: boolean;
  state: ReturnType<typeof useReportDocumentState>;
  onSummaryChanged?: () => void;
  onCollapseCustomizer: () => void;
}

function commitMergedReport(
  state: ReturnType<typeof useReportDocumentState>,
  merged: StudioReportDocument,
  sourceReport: StudioReportDocument,
  persistedByBridge: boolean,
  onSummaryChanged?: () => void,
): void {
  if (!persistedByBridge || !areReportDocsEqual(merged, sourceReport)) {
    state.persistDoc(merged);
    return;
  }
  state.applyReportState(merged);
  onSummaryChanged?.();
}

function useReportGenerateAction(params: Readonly<ReportGenerationHookParams>) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const [generating, setGenerating] = useState(false);
  const { state } = params;

  useEffect(() => {
    setGenerating(false);
  }, [params.accountScopeKey, params.scopeKind, params.scopeId, params.studioArtifacts]);

  const handleGenerate = async () => {
    if (!params.canGenerate || generating) return;
    const runEpoch = state.activeScopeEpochRef.current;
    setGenerating(true);
    try {
      const result = await generateReportFromSource({
        studioArtifacts: params.studioArtifacts,
        scopeKind: params.scopeKind,
        scopeId: params.scopeId,
        scopeTitle: params.scopeTitle,
        templateId: state.templateId,
        customization: state.customization,
        existingDoc: state.docRef.current,
        sourceSignature: params.privacy.sourceSignature,
      });
      if (state.activeScopeEpochRef.current !== runEpoch || !result.report) return;
      const merged = mergeReportDocWithLatestLocks(result.report, state.docRef.current);
      commitMergedReport(
        state,
        merged,
        result.report,
        result.persistedByBridge,
        params.onSummaryChanged,
      );
      const toastKey = result.usedAi
        ? 'studio.report.reportGeneratedToast'
        : 'studio.report.reportOfflineToast';
      pushToast({ kind: 'success', icon: 'check', title: t(toastKey) });
      if (!params.isWideStage) params.onCollapseCustomizer();
    } finally {
      if (state.activeScopeEpochRef.current === runEpoch) setGenerating(false);
    }
  };

  return { generating, handleGenerate };
}

function useReportSectionRegenAction(params: Readonly<{
  scopeKind: StudioScopeKind;
  scopeId: string;
  accountScopeKey?: string;
  studioArtifacts?: StudioArtifactsBridge;
  canGenerate: boolean;
  state: ReturnType<typeof useReportDocumentState>;
  onSummaryChanged?: () => void;
}>) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const [regeneratingSectionId, setRegeneratingSectionId] = useState<string | null>(null);
  const { state } = params;

  useEffect(() => {
    setRegeneratingSectionId(null);
  }, [params.accountScopeKey, params.scopeKind, params.scopeId, params.studioArtifacts]);

  const handleRegenerateSection = async (sectionId: string) => {
    const current = state.docRef.current;
    if (!current || regeneratingSectionId || !params.canGenerate) return;
    const runEpoch = state.activeScopeEpochRef.current;
    setRegeneratingSectionId(sectionId);
    try {
      const result = await regenerateSectionFromSource({
        studioArtifacts: params.studioArtifacts,
        scopeKind: params.scopeKind,
        scopeId: params.scopeId,
        current,
        sectionId,
      });
      if (state.activeScopeEpochRef.current !== runEpoch || !result.report) return;
      const latest = state.docRef.current;
      if (!latest) return;
      const merged = mergeRegeneratedSectionIntoLatest(latest, result.report, sectionId);
      if (merged === latest) return;
      commitMergedReport(
        state,
        merged,
        result.report,
        result.persistedByBridge,
        params.onSummaryChanged,
      );
      pushToast({ kind: 'success', icon: 'check', title: t('studio.report.sectionRegeneratedToast') });
    } finally {
      if (state.activeScopeEpochRef.current === runEpoch) setRegeneratingSectionId(null);
    }
  };

  return { regeneratingSectionId, handleRegenerateSection };
}

function withUpdatedTitle(
  current: StudioReportDocument | null,
  draft: string,
): StudioReportDocument | null {
  if (!current) return null;
  const cleaned = draft.trim() || current.title;
  if (cleaned === current.title) return null;
  return { ...current, title: cleaned, updatedAt: Date.now() };
}

function withUpdatedSubtitle(
  current: StudioReportDocument | null,
  draft: string,
): StudioReportDocument | null {
  if (!current) return null;
  const cleaned = draft.trim();
  if (cleaned === (current.subtitle ?? '')) return null;
  return { ...current, subtitle: cleaned || undefined, updatedAt: Date.now() };
}

function withMappedSection(
  current: StudioReportDocument | null,
  sectionId: string,
  updater: (s: ReportSection) => ReportSection,
): StudioReportDocument | null {
  if (!current) return null;
  const sections = current.sections.map((s) => (s.id === sectionId ? updater(s) : s));
  return { ...current, sections, updatedAt: Date.now() };
}

function useReportEditingActions(state: ReturnType<typeof useReportDocumentState>) {
  const commitTitle = () => {
    const next = withUpdatedTitle(state.docRef.current, state.titleDraft);
    if (next) state.persistDoc(next);
    else if (state.docRef.current) state.setTitleDraft(state.docRef.current.title);
  };

  const commitSubtitle = () => {
    const next = withUpdatedSubtitle(state.docRef.current, state.subtitleDraft);
    if (next) state.persistDoc(next);
  };

  const updateSection = (sectionId: string, updater: (s: ReportSection) => ReportSection) => {
    const next = withMappedSection(state.docRef.current, sectionId, updater);
    if (next) state.persistDoc(next);
  };

  const moveSection = (sectionId: string, direction: -1 | 1) => {
    const current = state.docRef.current;
    if (!current) return;
    const sections = reorderSections(current.sections, sectionId, direction);
    if (sections) state.persistDoc({ ...current, sections, updatedAt: Date.now() });
  };

  return { commitTitle, commitSubtitle, updateSection, moveSection };
}

function buildDownloadReportToast(
  format: 'md' | 'doc',
  ok: boolean,
  t: (key: TranslationKey) => string,
): ToastInput {
  if (!ok) {
    const failKey = format === 'md' ? 'studio.report.downloadMd' : 'studio.report.downloadWord';
    return { kind: 'error', title: t(failKey), description: t('export.unavailable') };
  }
  const key =
    format === 'md' ? 'studio.report.downloadedMdToast' : 'studio.report.downloadedWordToast';
  return { kind: 'success', icon: 'check', title: t(key) };
}

function runReportPdfPrint(
  doc: StudioReportDocument | null,
  pushToast: (input: ToastInput) => void,
  t: (key: TranslationKey) => string,
): void {
  if (!doc) return;
  const notifyError = () => {
    pushToast({
      kind: 'error',
      title: t('studio.report.printPdf'),
      description: t('export.unavailable'),
    });
  };
  if (!printReportHtml(doc, notifyError)) {
    notifyError();
  }
}

function useReportExportActions(
  docRef: RefObject<StudioReportDocument | null>,
  scopeTitle: string,
  onExploreInAi?: (prompt: string) => void,
) {
  const { t } = useI18n();
  const { pushToast } = useToast();

  const copyMarkdown = async () => {
    const current = docRef.current;
    if (!current) return;
    try {
      await navigator.clipboard.writeText(formatReportMarkdown(current));
      pushToast({ kind: 'success', icon: 'check', title: t('studio.report.copiedMarkdownToast') });
    } catch {
      pushToast({ kind: 'error', title: t('studio.report.copyMarkdown') });
    }
  };

  const downloadFile = (format: 'md' | 'doc') => {
    const current = docRef.current;
    if (!current) return;
    const { ok } = downloadReportFile(current, format);
    pushToast(buildDownloadReportToast(format, ok, t));
  };

  const printPdf = () => {
    runReportPdfPrint(docRef.current, pushToast, t);
  };

  const askAiSection = (section: ReportSection) => {
    if (!onExploreInAi) return;
    const reportName = docRef.current?.title ?? scopeTitle;
    const snippet = section.bodyMd.replace(/\s+/g, ' ').trim().slice(0, 220);
    onExploreInAi(
      `Help me refine and deepen the "${section.heading}" section of "${reportName}". Current summary: ${snippet}`,
    );
  };

  return {
    copyMarkdown,
    downloadFile,
    printPdf,
    askAiHandler: onExploreInAi ? askAiSection : undefined,
  };
}

// ---------------------------------------------------------------------------
// Main View Component
// ---------------------------------------------------------------------------

export function ReportStudioView({
  scopeKind,
  scopeId,
  scopeTitle,
  accountScopeKey,
  isCompact,
  privacy,
  studioArtifacts,
  noteLanguage = 'auto',
  onSummaryChanged,
  onSeekAudio,
  onPeekSource,
  onExploreInAi,
}: ReportStudioViewProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const isWideStage = useContainerWideStage(rootRef, isCompact);
  const [customizerOpen, setCustomizerOpen] = useState(false);

  useEffect(() => {
    if (isWideStage) setCustomizerOpen(false);
  }, [isWideStage]);

  const state = useReportDocumentState({
    scopeKind,
    scopeId,
    accountScopeKey,
    studioArtifacts,
    noteLanguage,
    onSummaryChanged,
  });

  const canGenerate = !privacy.privacyUnavailable && privacy.publicBlockCount > 0;
  const { generating, handleGenerate } = useReportGenerateAction({
    scopeKind,
    scopeId,
    scopeTitle,
    accountScopeKey,
    privacy,
    studioArtifacts,
    canGenerate,
    isWideStage,
    state,
    onSummaryChanged,
    onCollapseCustomizer: () => setCustomizerOpen(false),
  });
  const { regeneratingSectionId, handleRegenerateSection } = useReportSectionRegenAction({
    scopeKind,
    scopeId,
    accountScopeKey,
    studioArtifacts,
    canGenerate,
    state,
    onSummaryChanged,
  });
  const edits = useReportEditingActions(state);

  const exportsApi = useReportExportActions(state.docRef, scopeTitle, onExploreInAi);
  const hasLockedSections = Boolean(state.doc?.sections.some((s) => s.lockedByUser));
  const showCustomizer = isWideStage || customizerOpen;
  const showEmptyState = !state.loading && !state.doc;
  const layoutClass = isWideStage
    ? 'grid items-start gap-5 grid-cols-[296px_minmax(0,1fr)]'
    : 'flex flex-col gap-4';

  return (
    <div
      ref={rootRef}
      data-testid="report-studio-view"
      className="mx-auto flex w-full max-w-[1120px] flex-col gap-4 pb-8"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2
            className="m-0 text-[16px] font-semibold leading-snug tracking-[-0.015em]"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('studio.report.title')}
          </h2>
          <p className="m-0 mt-0.5 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
            {t('studio.report.subtitle')}
          </p>
        </div>

        {!isWideStage ? (
          <CustomButton
            variant="secondary"
            visualSize="sm"
            data-testid="report-customize-toggle"
            aria-expanded={customizerOpen}
            onClick={() => setCustomizerOpen((prev) => !prev)}
          >
            <Icon name="sliders" size={14} />
            <span>{t('studio.report.customizeToggle')}</span>
          </CustomButton>
        ) : null}
      </div>

      {!canGenerate ? (
        <ReportPrivacyBanner privacyUnavailable={privacy.privacyUnavailable} />
      ) : null}

      <div className={layoutClass}>
        {showCustomizer ? (
          <ReportCustomizerRail
            templateId={state.templateId}
            customization={state.customization}
            hasReport={state.doc !== null}
            hasLockedSections={hasLockedSections}
            generating={generating}
            canGenerate={canGenerate}
            isCompact={isCompact}
            onSelectTemplate={state.selectTemplate}
            onChangeCustomization={state.setCustomization}
            onGenerate={() => void handleGenerate()}
          />
        ) : null}

        <section
          data-testid="report-paper-canvas"
          aria-label={t('studio.report.title')}
          className="min-w-0"
        >
          {showEmptyState ? (
            <ReportEmptyCanvas
              generating={generating}
              canGenerate={canGenerate}
              onGenerate={() => void handleGenerate()}
            />
          ) : null}

          {state.doc ? (
            <ReportDocumentPaper
              doc={state.doc}
              titleDraft={state.titleDraft}
              subtitleDraft={state.subtitleDraft}
              isCompact={isCompact}
              canGenerate={canGenerate}
              generating={generating}
              regeneratingSectionId={regeneratingSectionId}
              onChangeTitle={state.setTitleDraft}
              onCommitTitle={edits.commitTitle}
              onChangeSubtitle={state.setSubtitleDraft}
              onCommitSubtitle={edits.commitSubtitle}
              onCopyMarkdown={() => void exportsApi.copyMarkdown()}
              onDownloadFile={exportsApi.downloadFile}
              onPrintPdf={exportsApi.printPdf}
              onSaveSectionEdit={(id, heading, bodyMd) =>
                edits.updateSection(id, (s) => ({
                  ...s,
                  heading: heading.slice(0, 160),
                  bodyMd: bodyMd.slice(0, MAX_REPORT_SECTION_CHARS),
                  lockedByUser: true,
                }))
              }
              onToggleSectionLock={(id) =>
                edits.updateSection(id, (s) => ({ ...s, lockedByUser: !s.lockedByUser }))
              }
              onToggleSectionEnabled={(id) =>
                edits.updateSection(id, (s) => ({ ...s, enabled: !s.enabled }))
              }
              onMoveSection={edits.moveSection}
              onRegenerateSection={(id) => void handleRegenerateSection(id)}
              onSeekAudio={onSeekAudio}
              onPeekSource={onPeekSource}
              onAskAiSection={exportsApi.askAiHandler}
            />
          ) : null}
        </section>
      </div>
    </div>
  );
}

export default ReportStudioView;
