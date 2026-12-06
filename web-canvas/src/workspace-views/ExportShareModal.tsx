import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { Course, ExportMode, Lecture, NoteBlock } from '../bridge-client/types';
import {
  DEFAULT_EXPORT_OPTIONS,
  formatExportTimestampMs,
  formatLectureExport,
  formatLecturePlainText,
  formatLecturePrintableHtml,
  toSafeExportFilename,
  type LectureExportOptions,
} from '../shared/noteFormatting';
import {
  CustomButton,
  CustomSwitch,
  Icon,
  trapTabKey,
  useFocusRestore,
  useToast,
} from '../ui-primitives';

export type ExportShareTab = 'export' | 'share';
export type ExportFileFormat = 'formatted' | 'note_file' | 'pdf' | 'audio';
export type ShareAccessMode = 'view_only' | 'summary' | 'portable';

export type ExportShareModalProps = Readonly<{
  open: boolean;
  isCompact: boolean;
  course: Course | null;
  lecture: Lecture | null;
  blocks: readonly NoteBlock[];
  hasSavedAudio: boolean;
  onClose: () => void;
  onExportBridge: (lectureId: string, mode: ExportMode) => void;
  onDownloadAudio?: (lectureId: string) => Promise<boolean>;
}>;

interface FormatOption {
  id: ExportFileFormat;
  badge: string;
  name: string;
  description: string;
}

interface ShareModeOption {
  id: ShareAccessMode;
  label: string;
  description: string;
}

const SHARE_MODE_OPTIONS: ReadonlyArray<ShareModeOption> = [
  {
    id: 'view_only',
    label: 'Read-only study link',
    description: 'Opens this lecture directly on this device',
  },
  {
    id: 'summary',
    label: 'Formatted study summary',
    description: 'Clean text ready to paste into messages or study notes',
  },
  {
    id: 'portable',
    label: 'Portable note copy',
    description: 'Full structured notes with headings and key callouts',
  },
];

function isDefaultExportOptions(options: LectureExportOptions): boolean {
  return (
    options.includeTimestamps === DEFAULT_EXPORT_OPTIONS.includeTimestamps &&
    options.includeCallouts === DEFAULT_EXPORT_OPTIONS.includeCallouts &&
    options.includeAudioMoments === DEFAULT_EXPORT_OPTIONS.includeAudioMoments
  );
}

function buildLocalShareUrl(course: Course | null, lecture: Lecture | null): string {
  const params = new URLSearchParams();
  if (course?.id) params.set('course', course.id);
  if (lecture?.id) params.set('lecture', lecture.id);
  const query = params.toString();

  if (typeof window !== 'undefined' && window.location) {
    const protocol = window.location.protocol;
    if (protocol === 'http:' || protocol === 'https:') {
      const base = `${window.location.origin}${window.location.pathname}`;
      return query ? `${base}?${query}` : base;
    }
  }
  return query ? `keyleaf://lecture?${query}` : 'keyleaf://lecture';
}

function triggerBrowserFileDownload(content: string, filename: string, mimeType: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return false;
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    const blob = new Blob([content], { type: mimeType });
    url = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && anchor.parentNode) {
      anchor.parentNode.removeChild(anchor);
    }
    if (url) {
      const toRevoke = url;
      setTimeout(() => {
        try {
          URL.revokeObjectURL?.(toRevoke);
        } catch {
          // Ignore teardown errors
        }
      }, 1000);
    }
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function ExportShareModal({
  open,
  isCompact,
  course,
  lecture,
  blocks,
  hasSavedAudio,
  onClose,
  onExportBridge,
  onDownloadAudio,
}: ExportShareModalProps) {
  const titleId = useId();
  const exportTabId = useId();
  const shareTabId = useId();
  const exportPanelId = useId();
  const sharePanelId = useId();

  const panelRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { pushToast } = useToast();

  const [activeTab, setActiveTab] = useState<ExportShareTab>('export');
  const [selectedFormat, setSelectedFormat] = useState<ExportFileFormat>('note_file');
  const [options, setOptions] = useState<LectureExportOptions>({ ...DEFAULT_EXPORT_OPTIONS });
  const [shareMode, setShareMode] = useState<ShareAccessMode>('view_only');
  const [shareIncludeTimestamps, setShareIncludeTimestamps] = useState<boolean>(true);
  const [shareAllowCopy, setShareAllowCopy] = useState<boolean>(true);
  const [linkCopied, setLinkCopied] = useState<boolean>(false);
  const [downloadingAudio, setDownloadingAudio] = useState<boolean>(false);

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    setActiveTab('export');
    setSelectedFormat('note_file');
    setOptions({ ...DEFAULT_EXPORT_OPTIONS });
    setShareMode('view_only');
    setShareIncludeTimestamps(true);
    setShareAllowCopy(true);
    setLinkCopied(false);
    setDownloadingAudio(false);
    queueMicrotask(() => {
      panelRef.current?.focus();
    });
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;

    const isTopmostModal = () => {
      if (!panelRef.current) return false;
      const modals = document.querySelectorAll(
        '[role="alertdialog"], [role="dialog"][aria-modal="true"]',
      );
      return modals.length === 0 || modals[modals.length - 1] === panelRef.current;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === 'Tab' && panelRef.current) {
        trapTabKey(event, panelRef.current);
        event.stopPropagation();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, onClose]);

  const effectiveBlocks = useMemo(() => {
    if (options.includeCallouts) return blocks;
    return blocks.filter(
      (block) => block.type !== 'h1' && block.type !== 'h2' && block.type !== 'h3',
    );
  }, [blocks, options.includeCallouts]);

  const formatOptions = useMemo<ReadonlyArray<FormatOption>>(
    () => [
      {
        id: 'formatted',
        badge: 'TXT',
        name: 'Formatted Notes',
        description: 'Clean readable study sheet',
      },
      {
        id: 'note_file',
        badge: '.md',
        name: 'Plain Text (.md)',
        description: 'Portable .md for study tools',
      },
      {
        id: 'pdf',
        badge: 'PDF',
        name: 'Printable PDF',
        description: 'Formatted + Equations',
      },
      {
        id: 'audio',
        badge: 'AUDIO',
        name: 'Audio Track',
        description: hasSavedAudio
          ? `${formatExportTimestampMs(lecture?.durationMs ?? 0)} · Recorded audio`
          : 'No audio recorded yet',
      },
    ],
    [hasSavedAudio, lecture?.durationMs],
  );

  const shareUrl = useMemo(() => buildLocalShareUrl(course, lecture), [course, lecture]);

  const shareSummaryText = useMemo(() => {
    const shareOpts: LectureExportOptions = {
      includeTimestamps: shareIncludeTimestamps,
      includeCallouts: true,
      includeAudioMoments: false,
    };
    const body =
      shareMode === 'portable'
        ? formatLectureExport(lecture ?? undefined, blocks, shareOpts)
        : formatLecturePlainText(lecture ?? undefined, blocks, shareOpts);
    if (shareMode === 'view_only') {
      const header = course ? `${course.title} — ${lecture?.title ?? 'Lecture'}` : lecture?.title ?? 'Lecture';
      return `${header}\n${shareUrl}\n\n${body}`.trim();
    }
    return body.trim();
  }, [blocks, course, lecture, shareIncludeTimestamps, shareMode, shareUrl]);

  const sharePreviewLines = useMemo(() => {
    const lines = shareSummaryText.split('\n').filter((line) => line.trim().length > 0);
    return lines.slice(0, 6).join('\n');
  }, [shareSummaryText]);

  const handleCopyNotes = useCallback(async () => {
    if (!lecture) return;
    const defaultUnmodified = isDefaultExportOptions(options);
    if (selectedFormat === 'note_file' && defaultUnmodified) {
      onExportBridge(lecture.id, 'clipboard');
      pushToast({
        kind: 'success',
        title: 'Copied to clipboard',
        description: lecture.title,
      });
      onClose();
      return;
    }

    const content =
      selectedFormat === 'formatted'
        ? formatLecturePlainText(lecture, effectiveBlocks, options)
        : formatLectureExport(lecture, effectiveBlocks, options);
    const copied = await copyTextToClipboard(content);
    if (copied) {
      pushToast({
        kind: 'success',
        title: 'Copied to clipboard',
        description: lecture.title,
      });
      onClose();
      return;
    }

    // Fallback to host clipboard export if browser clipboard API is unavailable
    onExportBridge(lecture.id, 'clipboard');
    pushToast({
      kind: 'success',
      title: 'Copied to clipboard',
      description: lecture.title,
    });
    onClose();
  }, [effectiveBlocks, lecture, onClose, onExportBridge, options, pushToast, selectedFormat]);

  const handleSaveNoteFile = useCallback(() => {
    if (!lecture) return;
    const defaultUnmodified = isDefaultExportOptions(options);
    if (selectedFormat === 'note_file' && defaultUnmodified) {
      onExportBridge(lecture.id, 'file');
      pushToast({
        kind: 'info',
        title: 'Export ready',
        description: toSafeExportFilename(lecture.title, '.md'),
      });
      onClose();
      return;
    }

    const isPlain = selectedFormat === 'formatted';
    const content = isPlain
      ? formatLecturePlainText(lecture, effectiveBlocks, options)
      : formatLectureExport(lecture, effectiveBlocks, options);
    const filename = toSafeExportFilename(lecture.title, isPlain ? '.txt' : '.md');
    const saved = triggerBrowserFileDownload(content, filename, 'text/plain;charset=utf-8');
    if (saved) {
      pushToast({
        kind: 'success',
        title: 'Export ready',
        description: filename,
      });
      onClose();
      return;
    }

    onExportBridge(lecture.id, 'file');
    pushToast({
      kind: 'info',
      title: 'Export ready',
      description: filename,
    });
    onClose();
  }, [effectiveBlocks, lecture, onClose, onExportBridge, options, pushToast, selectedFormat]);

  const handlePrintPdf = useCallback(() => {
    if (!lecture) return;
    const printableHtml = formatLecturePrintableHtml(lecture, effectiveBlocks, options);
    let printed = false;
    try {
      const printWin =
        typeof window !== 'undefined' && typeof window.open === 'function'
          ? window.open('', '_blank')
          : null;
      if (printWin && printWin.document) {
        printWin.opener = null;
        printWin.document.open();
        printWin.document.write(printableHtml);
        printWin.document.close();
        printWin.focus?.();
        printWin.print?.();
        printed = true;
      } else if (typeof window !== 'undefined' && typeof window.print === 'function') {
        window.print();
        printed = true;
      }
    } catch {
      printed = false;
    }

    if (!printed) {
      const filename = toSafeExportFilename(lecture.title, '.html');
      triggerBrowserFileDownload(printableHtml, filename, 'text/html;charset=utf-8');
    }

    pushToast({
      kind: 'success',
      title: 'Printable notes ready',
      description: lecture.title,
    });
    onClose();
  }, [effectiveBlocks, lecture, onClose, options, pushToast]);

  const handleDownloadAudio = useCallback(async () => {
    if (!lecture) return;
    if (!hasSavedAudio || !onDownloadAudio) {
      pushToast({
        kind: 'info',
        title: 'No recorded audio available',
        description: 'Record or import audio for this lecture to export an audio track.',
      });
      return;
    }

    setDownloadingAudio(true);
    try {
      const ok = await onDownloadAudio(lecture.id);
      if (ok) {
        pushToast({
          kind: 'success',
          title: 'Audio export ready',
          description: lecture.title,
        });
        onClose();
      } else {
        pushToast({
          kind: 'warning',
          title: 'Audio track unavailable',
          description: 'No saved recording was found on this device.',
        });
      }
    } catch {
      pushToast({
        kind: 'error',
        title: 'Could not export audio',
        description: 'Please try again.',
      });
    } finally {
      setDownloadingAudio(false);
    }
  }, [hasSavedAudio, lecture, onClose, onDownloadAudio, pushToast]);

  const handleCopyShareLink = useCallback(async () => {
    const copied = await copyTextToClipboard(shareUrl);
    if (copied) {
      setLinkCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setLinkCopied(false), 1800);
      pushToast({
        kind: 'success',
        title: 'Link copied to clipboard',
        description: lecture?.title,
      });
    } else {
      pushToast({
        kind: 'error',
        title: 'Could not copy link',
        description: 'Clipboard access is unavailable in this view.',
      });
    }
  }, [lecture?.title, pushToast, shareUrl]);

  const handleCopyShareableSummary = useCallback(async () => {
    const payloadText = shareAllowCopy ? shareSummaryText : shareUrl;
    const copied = await copyTextToClipboard(payloadText);
    if (copied) {
      pushToast({
        kind: 'success',
        title: shareAllowCopy ? 'Study summary copied' : 'Study link copied',
        description: lecture?.title,
      });
      onClose();
    } else {
      pushToast({
        kind: 'error',
        title: 'Could not copy to clipboard',
        description: 'Please try again.',
      });
    }
  }, [lecture?.title, onClose, pushToast, shareAllowCopy, shareSummaryText, shareUrl]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      setActiveTab((prev) => (prev === 'export' ? 'share' : 'export'));
    }
  };

  const handleFormatKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    const total = formatOptions.length;
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (currentIdx + 1) % total;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (currentIdx - 1 + total) % total;
    }
    if (nextIdx !== null) {
      event.preventDefault();
      const target = formatOptions[nextIdx];
      if (target) setSelectedFormat(target.id);
    }
  };

  const handleShareModeKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentIdx: number,
  ) => {
    const total = SHARE_MODE_OPTIONS.length;
    let nextIdx: number | null = null;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % total;
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + total) % total;
    }
    if (nextIdx !== null) {
      event.preventDefault();
      const target = SHARE_MODE_OPTIONS[nextIdx];
      if (target) setShareMode(target.id);
    }
  };

  if (!open || typeof document === 'undefined') return null;

  const subtitle = course && lecture
    ? `${course.title} · ${lecture.title}`
    : lecture?.title ?? course?.title ?? 'Lecture notes';

  const exportPrimaryAction = () => {
    if (selectedFormat === 'pdf') {
      return (
        <CustomButton variant="primary" disabled={!lecture} onClick={handlePrintPdf}>
          <Icon name="file-text" size={16} />
          <span>Export PDF</span>
        </CustomButton>
      );
    }
    if (selectedFormat === 'audio') {
      return (
        <CustomButton
          variant="primary"
          disabled={!lecture || !hasSavedAudio || !onDownloadAudio}
          loading={downloadingAudio}
          onClick={handleDownloadAudio}
        >
          <Icon name="download" size={16} />
          <span>Download Audio</span>
        </CustomButton>
      );
    }
    return (
      <CustomButton variant="primary" disabled={!lecture} onClick={handleSaveNoteFile}>
        <Icon name="download" size={16} />
        <span>Save Note File</span>
      </CustomButton>
    );
  };

  return createPortal(
    <div
      className={
        isCompact
          ? 'fixed inset-0 flex items-end justify-center'
          : 'fixed inset-0 flex items-center justify-center p-5'
      }
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={
          isCompact
            ? 'flex w-full flex-col overflow-hidden rounded-t-[22px] outline-none'
            : 'kl-modal-enter flex w-full max-w-[490px] flex-col overflow-hidden rounded-[16px] outline-none'
        }
        style={{
          maxHeight: 'calc(var(--vn-viewport-height, 100dvh) * 0.88)',
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: isCompact ? 'var(--shadow-sheet)' : 'var(--shadow-modal)',
        }}
      >
        {isCompact ? (
          <div className="flex shrink-0 justify-center pb-1 pt-2.5" aria-hidden="true">
            <div
              className="h-1 w-[38px] rounded-full"
              style={{ backgroundColor: 'var(--border-hairline)' }}
            />
          </div>
        ) : null}

        <header
          className="flex shrink-0 items-center justify-between gap-3 px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="min-w-0">
            <h2
              id={titleId}
              className="m-0 text-[16px] font-semibold tracking-[-0.015em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {isCompact ? 'Export & Share' : 'Export & Share Lecture'}
            </h2>
            <p
              className="m-0 mt-0.5 truncate text-[12px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {subtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg hover:bg-[var(--bg-subtle)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Icon name="x" size={18} />
          </button>
        </header>

        <div className="shrink-0 px-5 pt-4">
          <div
            role="tablist"
            aria-label="Export or share"
            className="grid grid-cols-2 gap-1 rounded-[10px] p-1"
            style={{ backgroundColor: 'var(--bg-subtle)' }}
          >
            <button
              id={exportTabId}
              type="button"
              role="tab"
              aria-selected={activeTab === 'export'}
              aria-controls={exportPanelId}
              onClick={() => setActiveTab('export')}
              onKeyDown={handleTabKeyDown}
              className="min-h-[44px] min-w-[44px] rounded-[7px] px-3 text-[13px] font-medium transition-colors duration-150"
              style={{
                backgroundColor: activeTab === 'export' ? 'var(--bg-canvas)' : 'transparent',
                color: activeTab === 'export' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              Export File
            </button>
            <button
              id={shareTabId}
              type="button"
              role="tab"
              aria-selected={activeTab === 'share'}
              aria-controls={sharePanelId}
              onClick={() => setActiveTab('share')}
              onKeyDown={handleTabKeyDown}
              className="min-h-[44px] min-w-[44px] rounded-[7px] px-3 text-[13px] font-medium transition-colors duration-150"
              style={{
                backgroundColor: activeTab === 'share' ? 'var(--bg-canvas)' : 'transparent',
                color: activeTab === 'share' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              Share Link
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {activeTab === 'export' ? (
            <div
              id={exportPanelId}
              role="tabpanel"
              aria-labelledby={exportTabId}
              className="flex flex-col gap-4"
            >
              <div className="flex flex-col gap-2">
                <span
                  className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Format
                </span>
                <div
                  role="radiogroup"
                  aria-label="Export format"
                  className="grid grid-cols-2 gap-2"
                >
                  {formatOptions.map((fmt, idx) => {
                    const selected = selectedFormat === fmt.id;
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-selected={selected ? 'true' : 'false'}
                        onClick={() => setSelectedFormat(fmt.id)}
                        onKeyDown={(e) => handleFormatKeyDown(e, idx)}
                        className="flex min-h-[44px] min-w-[44px] items-center gap-2.5 rounded-[10px] p-3 text-left transition-colors duration-150"
                        style={{
                          backgroundColor: selected ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                          border: `1px solid ${selected ? 'var(--accent)' : 'var(--border-hairline)'}`,
                        }}
                      >
                        <span
                          className="flex size-8 shrink-0 items-center justify-center rounded-[8px] font-mono text-[10.5px] font-semibold"
                          style={{
                            backgroundColor: selected ? 'var(--accent)' : 'var(--bg-subtle)',
                            color: selected ? 'var(--on-accent)' : 'var(--text-primary)',
                          }}
                        >
                          {fmt.badge}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span
                            className="block truncate text-[13px] font-semibold leading-[1.3]"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {fmt.name}
                          </span>
                          <span
                            className="mt-0.5 block truncate text-[11.5px] leading-[1.35]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {fmt.description}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span
                  className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Include in Export
                </span>
                <div
                  className="flex flex-col divide-y rounded-[12px] px-3.5 py-1"
                  style={{
                    backgroundColor: 'var(--bg-rail)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <CustomSwitch
                    id="export-include-timestamps"
                    label="Include timestamps"
                    description="Add timing chips next to lecture notes"
                    checked={options.includeTimestamps}
                    onCheckedChange={(checked) =>
                      setOptions((prev) => ({ ...prev, includeTimestamps: checked }))
                    }
                    className="py-2"
                  />
                  <CustomSwitch
                    id="export-include-outline"
                    label="Include headings & outline"
                    description="Keep section structure, definitions, and exam tips"
                    checked={options.includeCallouts}
                    onCheckedChange={(checked) =>
                      setOptions((prev) => ({ ...prev, includeCallouts: checked }))
                    }
                    className="py-2"
                  />
                  <CustomSwitch
                    id="export-include-moments"
                    label="Include saved moments"
                    description="Append saved audio moments at the end"
                    checked={options.includeAudioMoments}
                    onCheckedChange={(checked) =>
                      setOptions((prev) => ({ ...prev, includeAudioMoments: checked }))
                    }
                    className="py-2"
                  />
                </div>
              </div>

              {selectedFormat === 'audio' && !hasSavedAudio ? (
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-[10px] px-3 py-2.5 text-[12.5px]"
                  style={{
                    backgroundColor: 'var(--bg-rail)',
                    border: '1px solid var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Icon name="info" size={16} className="shrink-0" />
                  <span>No audio track has been saved for this lecture yet.</span>
                </div>
              ) : null}
            </div>
          ) : (
            <div
              id={sharePanelId}
              role="tabpanel"
              aria-labelledby={shareTabId}
              className="flex flex-col gap-4"
            >
              <div className="flex flex-col gap-2">
                <span
                  className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Share Mode
                </span>
                <div
                  role="radiogroup"
                  aria-label="Share access mode"
                  className="flex flex-col gap-1.5"
                >
                  {SHARE_MODE_OPTIONS.map((modeOpt, idx) => {
                    const selected = shareMode === modeOpt.id;
                    return (
                      <button
                        key={modeOpt.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setShareMode(modeOpt.id)}
                        onKeyDown={(e) => handleShareModeKeyDown(e, idx)}
                        className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[10px] px-3.5 py-2.5 text-left transition-colors duration-150"
                        style={{
                          backgroundColor: selected ? 'var(--accent-soft)' : 'var(--bg-rail)',
                          border: `1px solid ${selected ? 'var(--accent)' : 'var(--border-hairline)'}`,
                        }}
                      >
                        <span className="min-w-0">
                          <span
                            className="block text-[13.5px] font-medium"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {modeOpt.label}
                          </span>
                          <span
                            className="block text-[12px]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {modeOpt.description}
                          </span>
                        </span>
                        <span
                          aria-hidden="true"
                          className="flex size-5 shrink-0 items-center justify-center rounded-full"
                          style={{
                            border: `2px solid ${selected ? 'var(--accent)' : 'var(--border-strong)'}`,
                          }}
                        >
                          {selected ? (
                            <span
                              className="size-2.5 rounded-full"
                              style={{ backgroundColor: 'var(--accent)' }}
                            />
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span
                  className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Local Study Link
                </span>
                <div
                  className="flex items-center gap-2 rounded-[10px] py-1 pl-3 pr-1"
                  style={{
                    backgroundColor: 'var(--bg-rail)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <span
                    className="min-w-0 flex-1 truncate font-mono text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {shareUrl}
                  </span>
                  <CustomButton variant="primary" size="sm" onClick={handleCopyShareLink}>
                    <Icon name={linkCopied ? 'check' : 'copy'} size={15} />
                    <span>{linkCopied ? 'Copied' : 'Copy Link'}</span>
                  </CustomButton>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span
                  className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Summary Preview
                </span>
                <pre
                  className="m-0 max-h-[112px] overflow-y-auto whitespace-pre-wrap rounded-[10px] p-3 font-sans text-[12.5px] leading-[1.45]"
                  style={{
                    backgroundColor: 'var(--bg-rail)',
                    border: '1px solid var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {sharePreviewLines || 'Add lecture notes to preview your shareable summary.'}
                </pre>
              </div>

              <div
                className="flex flex-col rounded-[12px] px-3.5 py-1"
                style={{
                  backgroundColor: 'var(--bg-rail)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <CustomSwitch
                  id="share-include-timestamps"
                  label="Include audio timestamps"
                  description="Keep timing markers inside the copied summary"
                  checked={shareIncludeTimestamps}
                  onCheckedChange={setShareIncludeTimestamps}
                  className="py-2"
                />
                <CustomSwitch
                  id="share-allow-copy"
                  label="Allow copying notes"
                  description="Include full note text with the study link"
                  checked={shareAllowCopy}
                  onCheckedChange={setShareAllowCopy}
                  className="py-2"
                />
              </div>
            </div>
          )}
        </div>

        <footer
          className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5 py-3.5"
          style={{
            backgroundColor: 'var(--bg-rail)',
            borderTop: '1px solid var(--border-subtle)',
          }}
        >
          {!isCompact ? (
            <CustomButton variant="ghost" onClick={onClose} className="mr-auto">
              Cancel
            </CustomButton>
          ) : null}

          {activeTab === 'export' ? (
            <>
              <CustomButton variant="secondary" disabled={!lecture} onClick={handleCopyNotes}>
                <Icon name="copy" size={16} />
                <span>Copy Notes</span>
              </CustomButton>
              {exportPrimaryAction()}
            </>
          ) : (
            <CustomButton variant="primary" disabled={!lecture} onClick={handleCopyShareableSummary}>
              <Icon name="share" size={16} />
              <span>Copy Shareable Summary</span>
            </CustomButton>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
