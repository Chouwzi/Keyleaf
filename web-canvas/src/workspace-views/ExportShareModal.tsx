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
import { hasAndroidHostLink } from '../bridge-client/androidHostLink';
import type { Course, ExportMode, Lecture, NoteBlock } from '../bridge-client/types';
import { hasWebKitHostLink } from '../bridge-client/webkitHostLink';
import {
  DEFAULT_EXPORT_OPTIONS,
  formatExportTimestampMs,
  formatLectureDocx,
  formatLectureExport,
  formatLecturePlainText,
  formatLecturePrintableHtml,
  formatTranscriptSubtitles,
  hasExportableTranscriptCues,
  toSafeExportFilename,
  type LectureExportOptions,
  type TranscriptCue,
} from '../shared/noteFormatting';
import { WORD_DOCUMENT_MIME } from '../shared/wordDocument';
import { redactNoteText, reviewNotePrivacy } from '../shared/notePrivacy';
import { ExportPrivacyCheck } from './ExportPrivacyCheck';
import { usePrivateNotes } from './NotePrivacyControls';
import {
  CustomButton,
  CustomSwitch,
  Icon,
  trapTabKey,
  useFocusRestore,
  useToast,
} from '../ui-primitives';

export type ExportShareTab = 'export' | 'share';
export type ExportFileFormat = 'formatted' | 'note_file' | 'pdf' | 'audio' | 'docx' | 'vtt' | 'srt';
export type ShareAccessMode = 'view_only' | 'summary' | 'portable';

export type ExportShareModalProps = Readonly<{
  open: boolean;
  isCompact: boolean;
  course: Course | null;
  lecture: Lecture | null;
  blocks: readonly NoteBlock[];
  hasSavedAudio: boolean;
  subtitleCues?: readonly TranscriptCue[];
  onClose: () => void;
  onImportFile?: () => void;
  importingFile?: boolean;
  onExportBridge: (lectureId: string, mode: ExportMode) => void;
  onDownloadAudio?: (lectureId: string) => Promise<boolean>;
  onOpenFileSummary?: (lecture: Lecture) => void;
}>;

interface FormatOption {
  id: ExportFileFormat;
  badge: string;
  name: string;
  description: string;
  available: boolean;
  disabled?: boolean;
  fullWidth?: boolean;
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

function isMediaFormat(format: ExportFileFormat): boolean {
  return format === 'audio' || format === 'vtt' || format === 'srt';
}

function handleRadioKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
  const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
  const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
  if (!forward && !backward) return;
  event.preventDefault();
  const radios = [...(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled') ?? [])];
  const current = radios.indexOf(event.currentTarget);
  if (current < 0) return;
  const target = radios[(current + (forward ? 1 : -1) + radios.length) % radios.length];
  target?.focus();
  target?.click();
}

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

function triggerBrowserFileDownload(content: string | Uint8Array<ArrayBuffer>, filename: string, mimeType: string): boolean {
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
  course: sourceCourse,
  lecture: sourceLecture,
  blocks,
  hasSavedAudio: sourceHasAudio,
  subtitleCues,
  onClose,
  onImportFile,
  importingFile = false,
  onExportBridge,
  onDownloadAudio,
  onOpenFileSummary,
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
  const [preferredFormat, setSelectedFormat] = useState<ExportFileFormat>('note_file');
  const [options, setOptions] = useState<LectureExportOptions>({ ...DEFAULT_EXPORT_OPTIONS });
  const [preferredShareMode, setShareMode] = useState<ShareAccessMode>('view_only');
  const [shareIncludeTimestamps, setShareIncludeTimestamps] = useState<boolean>(true);
  const [shareAllowCopy, setShareAllowCopy] = useState<boolean>(true);
  const [linkCopied, setLinkCopied] = useState<boolean>(false);
  const [downloadingAudio, setDownloadingAudio] = useState<boolean>(false);
  const [maskedLecture, setMaskedLecture] = useState<string | null>(null);
  const { ids, unavailable } = usePrivateNotes(open ? sourceLecture?.id : null, blocks);
  const masked = Boolean(sourceLecture && maskedLecture === sourceLecture.id);
  const privacy = useMemo(() => reviewNotePrivacy(open ? blocks : [], ids, masked), [open, blocks, ids, masked]);
  const lectureTitle = open ? sourceLecture?.title ?? '' : '';
  const courseTitle = open ? sourceCourse?.title ?? '' : '';
  const lectureTitleReview = useMemo(() => redactNoteText(lectureTitle), [lectureTitle]);
  const courseTitleReview = useMemo(() => redactNoteText(courseTitle), [courseTitle]);
  const protectedExport = privacy.privateCount > 0 || masked || unavailable;
  const copyOnly = protectedExport && typeof window !== 'undefined'
    && (hasAndroidHostLink(window) || hasWebKitHostLink(window));
  const selectedFormat = (copyOnly && preferredFormat !== 'formatted') || (protectedExport && isMediaFormat(preferredFormat))
    ? 'note_file' : preferredFormat;
  const hasSavedAudio = sourceHasAudio && !protectedExport;
  const lecture = useMemo(() => masked && sourceLecture
    ? { ...sourceLecture, title: lectureTitleReview.text } : sourceLecture, [masked, sourceLecture, lectureTitleReview]);
  const course = useMemo(() => masked && sourceCourse
    ? { ...sourceCourse, title: courseTitleReview.text } : sourceCourse, [masked, sourceCourse, courseTitleReview]);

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
    setMaskedLecture(null);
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
    if (options.includeCallouts) return privacy.blocks;
    return privacy.blocks.filter(
      (block) => block.type !== 'h1' && block.type !== 'h2' && block.type !== 'h3',
    );
  }, [privacy.blocks, options.includeCallouts]);

  const subtitleFormat = selectedFormat === 'vtt' || selectedFormat === 'srt' ? selectedFormat : null;
  const subtitleContent = useMemo(() => subtitleFormat && subtitleCues && !protectedExport
    ? formatTranscriptSubtitles(subtitleCues, subtitleFormat) : null, [subtitleFormat, subtitleCues, protectedExport]);

  const hasSubtitles = useMemo(() => !protectedExport && hasExportableTranscriptCues(subtitleCues ?? []), [subtitleCues, protectedExport]);
  const embedded = typeof window !== 'undefined' && window.parent !== window;

  const formatOptions = useMemo<ReadonlyArray<FormatOption>>(
    () => ([
      {
        id: 'formatted',
        badge: 'TXT',
        name: 'Formatted Notes',
        description: 'Clean readable study sheet',
        available: true,
      },
      {
        id: 'note_file',
        badge: '.md',
        name: 'Plain Text (.md)',
        description: 'Portable .md for study tools',
        available: true,
      },
      {
        id: 'pdf',
        badge: embedded ? 'HTML' : 'PDF',
        name: embedded ? 'Printable Notes' : 'Printable PDF',
        description: embedded ? 'Download and open in a browser to print' : 'Formatted + Equations',
        available: true,
      },
      {
        id: 'docx',
        badge: 'DOCX',
        name: 'Word (.docx)',
        description: 'Headings, lists and tables',
        available: true,
      },
      {
        id: 'vtt',
        badge: 'VTT',
        name: 'Captions (.vtt)',
        description: hasSubtitles ? 'Timed captions for web players' : 'Needs a saved transcript',
        available: hasSubtitles,
      },
      {
        id: 'srt',
        badge: 'SRT',
        name: 'Captions (.srt)',
        description: hasSubtitles ? 'Timed captions for media players' : 'Needs a saved transcript',
        available: hasSubtitles,
      },
      {
        id: 'audio',
        badge: 'M4A',
        name: 'Audio Track',
        description: hasSavedAudio
          ? `${formatExportTimestampMs(lecture?.durationMs ?? 0)} · Full recording`
          : 'No audio recorded yet',
        available: hasSavedAudio,
        fullWidth: true,
      },
    ] satisfies FormatOption[])
      .filter(({ id }) => !copyOnly || id === 'formatted' || id === 'note_file')
      .map((format) => protectedExport && isMediaFormat(format.id)
        ? { ...format, available: false, disabled: true, description: 'Blocked by Privacy Check' }
        : format),
    [copyOnly, embedded, hasSavedAudio, lecture?.durationMs, hasSubtitles, protectedExport],
  );

  const shareUrl = useMemo(
    () => (protectedExport ? '' : buildLocalShareUrl(course, lecture)),
    [course, lecture, protectedExport],
  );
  const shareMode = preferredShareMode === 'view_only' && !shareUrl ? 'summary' : preferredShareMode;
  const isLoopbackShareUrl = useMemo(
    () => /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(shareUrl),
    [shareUrl],
  );

  const shareSummaryText = useMemo(() => {
    const shareOpts: LectureExportOptions = {
      includeTimestamps: shareIncludeTimestamps,
      includeCallouts: true,
      includeAudioMoments: false,
    };
    const body =
      shareMode === 'portable'
        ? formatLectureExport(lecture ?? undefined, privacy.blocks, shareOpts)
        : formatLecturePlainText(lecture ?? undefined, privacy.blocks, shareOpts);
    if (shareMode === 'view_only' && shareUrl) {
      const header = course ? `${course.title} - ${lecture?.title ?? 'Lecture'}` : lecture?.title ?? 'Lecture';
      return `${header}\n${shareUrl}\n\n${body}`.trim();
    }
    return body.trim();
  }, [privacy.blocks, course, lecture, shareIncludeTimestamps, shareMode, shareUrl]);

  const sharePreviewLines = useMemo(() => {
    const lines = shareSummaryText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^[=\-_*]{3,}$/.test(line));
    return lines.slice(0, 6).join('\n');
  }, [shareSummaryText]);

  const handleCopyNotes = useCallback(async () => {
    if (!lecture) return;
    const defaultUnmodified = isDefaultExportOptions(options);
    if (!protectedExport && selectedFormat === 'note_file' && defaultUnmodified) {
      onExportBridge(lecture.id, 'clipboard');
      pushToast({
        kind: 'success',
        icon: 'copy',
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
        icon: 'copy',
        title: 'Copied to clipboard',
        description: lecture.title,
      });
      onClose();
      return;
    }

    if (protectedExport) {
      pushToast({ kind: 'error', title: 'Could not copy the filtered notes' });
      return;
    }
    onExportBridge(lecture.id, 'clipboard');
    pushToast({
      kind: 'success',
      icon: 'copy',
      title: 'Copied to clipboard',
      description: lecture.title,
    });
    onClose();
  }, [effectiveBlocks, lecture, onClose, onExportBridge, options, protectedExport, pushToast, selectedFormat]);

  const handleSaveNoteFile = useCallback(() => {
    if (!lecture) return;
    const defaultUnmodified = isDefaultExportOptions(options);
    if (!protectedExport && selectedFormat === 'note_file' && defaultUnmodified) {
      onExportBridge(lecture.id, 'file');
      pushToast({
        kind: 'info',
        icon: 'export',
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
        icon: 'export',
        title: 'Export ready',
        description: filename,
      });
      onClose();
      return;
    }

    if (protectedExport) {
      pushToast({ kind: 'error', title: 'Could not download the filtered notes' });
      return;
    }
    onExportBridge(lecture.id, 'file');
    pushToast({
      kind: 'info',
      icon: 'export',
      title: 'Export ready',
      description: filename,
    });
    onClose();
  }, [effectiveBlocks, lecture, onClose, onExportBridge, options, protectedExport, pushToast, selectedFormat]);

  const handlePrintPdf = useCallback(() => {
    if (!lecture) return;
    const printableHtml = formatLecturePrintableHtml(lecture, effectiveBlocks, options);
    let printed = false;
    try {
      // Popups share an embedded workspace's sandbox. Download printable notes from that view.
      if (!embedded && typeof window !== 'undefined') {
        const printWin =
          typeof window.open === 'function'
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
        } else if (!protectedExport && typeof window.print === 'function') {
          window.print();
          printed = true;
        }
      }
    } catch {
      printed = false;
    }

    const saved = printed || triggerBrowserFileDownload(
      printableHtml, toSafeExportFilename(lecture.title, '.html'), 'text/html;charset=utf-8',
    );
    pushToast({
      kind: saved ? 'success' : 'error',
      icon: 'export',
      title: saved ? 'Printable notes ready' : 'Could not export this file',
      description: lecture.title,
    });
    if (saved) onClose();
  }, [effectiveBlocks, embedded, lecture, onClose, options, protectedExport, pushToast]);

  const handleDownloadDocument = useCallback(() => {
    if (!lecture) return;
    const format = selectedFormat === 'docx' ? 'docx' : subtitleFormat;
    if (!format || (format !== 'docx' && !subtitleContent)) return;
    const filename = toSafeExportFilename(lecture.title, format);
    let saved = false;
    try {
      const content = format === 'docx' ? formatLectureDocx(lecture, effectiveBlocks, options) : subtitleContent!;
      const mimeType = format === 'docx' ? WORD_DOCUMENT_MIME : format === 'vtt' ? 'text/vtt;charset=utf-8' : 'application/x-subrip;charset=utf-8';
      saved = triggerBrowserFileDownload(content, filename, mimeType);
    } catch {
      // A large document can exceed the browser's buffer allocation limit.
    }
    pushToast({ kind: saved ? 'success' : 'error', title: saved ? 'Export ready' : 'Could not export this file', description: filename });
    if (saved) onClose();
  }, [lecture, effectiveBlocks, options, selectedFormat, subtitleFormat, subtitleContent, pushToast, onClose]);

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
          icon: 'export',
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
    if (!shareUrl) return;
    const copied = await copyTextToClipboard(shareUrl);
    if (copied) {
      setLinkCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setLinkCopied(false), 1800);
      pushToast({
        kind: 'success',
        icon: 'copy',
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
    const includeNotes = shareAllowCopy || !shareUrl;
    const payloadText = includeNotes ? shareSummaryText : shareUrl;
    const copied = await copyTextToClipboard(payloadText);
    if (copied) {
      pushToast({
        kind: 'success',
        icon: 'copy',
        title: includeNotes ? 'Study summary copied' : 'Study link copied',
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

  const exportTabRef = useRef<HTMLButtonElement | null>(null);
  const shareTabRef = useRef<HTMLButtonElement | null>(null);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    let nextTab: 'export' | 'share' | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      nextTab = activeTab === 'export' ? 'share' : 'export';
    } else if (event.key === 'Home') {
      nextTab = 'export';
    } else if (event.key === 'End') {
      nextTab = 'share';
    }
    if (nextTab !== null) {
      event.preventDefault();
      setActiveTab(nextTab);
      (nextTab === 'export' ? exportTabRef.current : shareTabRef.current)?.focus();
    }
  };

  if (!open || typeof document === 'undefined') return null;

  const subtitle = isCompact
    ? lecture?.title ?? course?.title ?? 'Lecture notes'
    : course && lecture
      ? `${lecture.title} · ${course.title}`
      : lecture?.title ?? course?.title ?? 'Lecture notes';

  const fileSummaryAction = lecture?.status === 'COMPLETED' && onOpenFileSummary ? (
    <CustomButton
      variant={isCompact ? 'secondary' : 'ghost'}
      visualSize="md"
      className={isCompact ? 'w-full' : undefined}
      pillClassName={isCompact ? 'h-[42px] w-full rounded-[12px] text-[13.5px] font-medium' : undefined}
      onClick={() => onOpenFileSummary(lecture)}
    >
      <Icon name="file-text" size={15} />
      <span>Import File & Video</span>
    </CustomButton>
  ) : null;

  const importFileAction = onImportFile ? (
    <CustomButton
      variant="secondary"
      visualSize="md"
      className={isCompact ? 'w-full' : undefined}
      pillClassName={isCompact ? 'min-h-[44px] w-full rounded-[12px] text-[13.5px]' : undefined}
      onClick={onImportFile}
      loading={importingFile}
      disabled={importingFile}
    >
      <Icon name="upload" size={15} />
      <span>Import File & Video</span>
    </CustomButton>
  ) : null;

  const exportPrimaryAction = () => {
    if (copyOnly) return null;
    const mobileClass = isCompact ? 'w-full' : undefined;
    const mobilePillClass = isCompact
      ? 'h-[46px] w-full rounded-[12px] text-[14.5px] font-semibold'
      : undefined;

    if (selectedFormat === 'pdf') {
      return (
        <CustomButton
          variant="primary"
          visualSize={isCompact ? undefined : 'md'}
          className={mobileClass}
          pillClassName={mobilePillClass}
          disabled={!lecture}
          onClick={handlePrintPdf}
        >
          <Icon name="file-text" size={15} />
          <span>{embedded ? 'Download Printable Notes' : 'Export PDF'}</span>
        </CustomButton>
      );
    }
    if (selectedFormat === 'audio') {
      return (
        <CustomButton
          variant="primary"
          visualSize={isCompact ? undefined : 'md'}
          className={mobileClass}
          pillClassName={mobilePillClass}
          disabled={!lecture || !hasSavedAudio || !onDownloadAudio}
          loading={downloadingAudio}
          onClick={handleDownloadAudio}
        >
          <Icon name="download" size={15} />
          <span>Download Audio</span>
        </CustomButton>
      );
    }
    if (selectedFormat === 'docx' || subtitleFormat) {
      return (
        <CustomButton variant="primary" visualSize={isCompact ? undefined : 'md'} className={mobileClass} pillClassName={mobilePillClass}
          disabled={!lecture || (subtitleFormat !== null && !subtitleContent)} onClick={handleDownloadDocument}>
          <Icon name="download" size={15} />
          <span>{selectedFormat === 'docx' ? 'Download Word' : 'Download Captions'}</span>
        </CustomButton>
      );
    }
    return (
      <CustomButton
        variant="primary"
        visualSize={isCompact ? undefined : 'md'}
        className={mobileClass}
        pillClassName={mobilePillClass}
        disabled={!lecture}
        onClick={handleSaveNoteFile}
      >
        <Icon name="download" size={15} />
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
            : 'kl-modal-enter flex w-full max-w-[560px] flex-col overflow-hidden rounded-[16px] outline-none'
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
          className={
            isCompact
              ? 'flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-1.5'
              : 'flex shrink-0 items-center justify-between gap-3 px-[22px] pb-4 pt-5'
          }
          style={isCompact ? { borderBottom: '1px solid var(--border-hairline)' } : undefined}
        >
          <div className="min-w-0">
            <h2
              id={titleId}
              className={
                isCompact
                  ? 'm-0 text-[16.5px] font-semibold tracking-[-0.015em]'
                  : 'm-0 text-[17px] font-semibold tracking-[-0.02em]'
              }
              style={{ color: 'var(--text-primary)' }}
            >
              {isCompact ? 'Export & Share' : 'Export & Share Lecture'}
            </h2>
            <p
              className="m-0 mt-0.5 truncate text-[12.5px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {subtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="group -my-1.5 -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span
              className={
                isCompact
                  ? 'inline-flex size-8 items-center justify-center rounded-full transition-colors duration-150 group-hover:text-[var(--text-primary)]'
                  : 'inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 group-hover:bg-[var(--bg-subtle)] group-hover:text-[var(--text-primary)]'
              }
              style={isCompact ? { backgroundColor: 'var(--bg-subtle)' } : undefined}
            >
              <Icon name="x" size={16} />
            </span>
          </button>
        </header>

        <div className={isCompact ? 'shrink-0 px-5 pt-4' : 'shrink-0 px-[22px] pb-0.5'}>
          <div
            role="tablist"
            aria-label="Export or share"
            className={
              isCompact
                ? 'grid grid-cols-2 gap-1 rounded-[12px] p-1'
                : 'grid grid-cols-2 gap-1 rounded-[10px] p-1'
            }
            style={{ backgroundColor: 'var(--bg-subtle)' }}
          >
            <button
              ref={exportTabRef}
              id={exportTabId}
              type="button"
              role="tab"
              tabIndex={activeTab === 'export' ? 0 : -1}
              aria-selected={activeTab === 'export'}
              aria-controls={activeTab === 'export' ? exportPanelId : undefined}
              onClick={() => setActiveTab('export')}
              onKeyDown={handleTabKeyDown}
              className={
                isCompact
                  ? '-my-[3px] inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center bg-transparent p-0'
                  : '-my-[5px] inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center bg-transparent p-0'
              }
            >
              <span
                className={
                  isCompact
                    ? 'inline-flex h-[38px] w-full items-center justify-center rounded-[8px] px-3 text-[13.5px] font-medium transition-colors duration-150'
                    : 'inline-flex h-[34px] w-full items-center justify-center rounded-[7px] px-3 text-[13px] font-medium transition-colors duration-150'
                }
                style={{
                  backgroundColor: activeTab === 'export' ? 'var(--bg-canvas)' : 'transparent',
                  color: activeTab === 'export' ? 'var(--text-primary)' : 'var(--text-secondary)',
                  boxShadow:
                    activeTab === 'export' ? '0 1px 3px rgba(15, 23, 42, 0.08)' : 'none',
                }}
              >
                Export File
              </span>
            </button>
            <button
              ref={shareTabRef}
              id={shareTabId}
              type="button"
              role="tab"
              tabIndex={activeTab === 'share' ? 0 : -1}
              aria-selected={activeTab === 'share'}
              aria-controls={activeTab === 'share' ? sharePanelId : undefined}
              onClick={() => setActiveTab('share')}
              onKeyDown={handleTabKeyDown}
              className={
                isCompact
                  ? '-my-[3px] inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center bg-transparent p-0'
                  : '-my-[5px] inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center bg-transparent p-0'
              }
            >
              <span
                className={
                  isCompact
                    ? 'inline-flex h-[38px] w-full items-center justify-center rounded-[8px] px-3 text-[13.5px] font-medium transition-colors duration-150'
                    : 'inline-flex h-[34px] w-full items-center justify-center rounded-[7px] px-3 text-[13px] font-medium transition-colors duration-150'
                }
                style={{
                  backgroundColor: activeTab === 'share' ? 'var(--bg-canvas)' : 'transparent',
                  color: activeTab === 'share' ? 'var(--text-primary)' : 'var(--text-secondary)',
                  boxShadow:
                    activeTab === 'share' ? '0 1px 3px rgba(15, 23, 42, 0.08)' : 'none',
                }}
              >
                Share Link
              </span>
            </button>
          </div>
        </div>

        <div
          className={
            isCompact
              ? 'flex-1 overflow-y-auto overscroll-contain px-5 py-4'
              : 'flex-1 overflow-y-auto overscroll-contain px-[22px] py-[18px]'
          }
        >
          <div className="mb-4">
            {copyOnly && <p className="text-sm text-[var(--text-secondary)]">
              Use Copy Notes to export filtered notes on this device.
            </p>}
            <ExportPrivacyCheck
              privateCount={privacy.privateCount}
              phones={privacy.phones + lectureTitleReview.phones + courseTitleReview.phones}
              emails={privacy.emails + lectureTitleReview.emails + courseTitleReview.emails}
              asides={privacy.asides}
              masked={masked}
              unavailable={unavailable}
              onToggleMask={() => setMaskedLecture((current) => current === sourceLecture?.id ? null : sourceLecture?.id ?? null)}
            />
          </div>
          {activeTab === 'export' ? (
            <div
              id={exportPanelId}
              role="tabpanel"
              aria-labelledby={exportTabId}
              className="flex flex-col gap-[18px]"
            >
              <div className="flex flex-col gap-2">
                {isCompact ? (
                  <span
                    className="text-[13px] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    Format
                  </span>
                ) : null}
                <div
                  role="radiogroup"
                  aria-label="Export format"
                  className={isCompact ? 'grid grid-cols-2 gap-[9px]' : 'grid grid-cols-2 gap-2.5'}
                >
                  {formatOptions.map((fmt) => {
                    const selected = selectedFormat === fmt.id;
                    const unavailable = !fmt.available;
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={fmt.disabled}
                        data-selected={selected ? 'true' : 'false'}
                        data-available={fmt.available ? 'true' : 'false'}
                        onClick={() => setSelectedFormat(fmt.id)}
                        onKeyDown={handleRadioKeyDown}
                        className={
                          isCompact
                            ? `flex min-h-[44px] min-w-[44px] cursor-pointer flex-col items-start gap-[3px] rounded-[12px] p-3 text-left transition-colors duration-150 disabled:cursor-not-allowed ${fmt.fullWidth ? 'col-span-2' : ''}`
                            : `flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-2.5 rounded-[10px] px-[13px] py-3 text-left transition-colors duration-150 disabled:cursor-not-allowed ${fmt.fullWidth ? 'col-span-2' : ''}`
                        }
                        style={{
                          backgroundColor: selected
                            ? 'var(--accent-soft)'
                            : unavailable
                              ? 'var(--bg-rail)'
                              : isCompact
                                ? 'var(--bg-rail)'
                                : 'var(--bg-canvas)',
                          border: selected
                            ? '1.5px solid var(--accent)'
                            : unavailable
                              ? '1px dashed var(--border-hairline)'
                              : '1px solid var(--border-hairline)',
                          opacity: unavailable && !selected ? 0.62 : 1,
                        }}
                      >
                        {!isCompact ? (
                          <span
                            className="flex size-8 shrink-0 items-center justify-center rounded-[8px] font-mono text-[11px] font-semibold"
                            style={{
                              backgroundColor: selected
                                ? 'var(--accent)'
                                : 'var(--bg-subtle)',
                              color: selected
                                ? 'var(--on-accent)'
                                : unavailable
                                  ? 'var(--text-secondary)'
                                  : 'var(--text-primary)',
                            }}
                          >
                            {fmt.badge}
                          </span>
                        ) : null}
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span
                              className={
                                isCompact
                                  ? 'block truncate text-[13.5px] font-semibold leading-[1.3]'
                                  : 'block truncate text-[13px] font-semibold leading-[1.3]'
                              }
                              style={{
                                color:
                                  (unavailable && !selected) || fmt.disabled
                                    ? 'var(--text-secondary)'
                                    : 'var(--text-primary)',
                              }}
                            >
                              {fmt.name}
                            </span>
                            {unavailable ? (
                              <span
                                className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                style={{
                                  backgroundColor: 'var(--bg-subtle)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                Unavailable
                              </span>
                            ) : null}
                          </span>
                          <span
                            className={
                              isCompact || fmt.disabled
                                ? 'mt-0.5 block text-[11.5px] leading-[1.35]'
                                : 'mt-0.5 block truncate text-[11.5px] leading-[1.35]'
                            }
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

              {isCompact ? (
                <div className="flex flex-col gap-2">
                  <span
                    className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Include in Export
                  </span>
                  <div
                    className="flex flex-col overflow-hidden rounded-[12px]"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <div
                      className="px-3.5 py-2.5"
                      style={{ borderBottom: '1px solid var(--border-hairline)' }}
                    >
                      <CustomSwitch
                        id="export-include-timestamps"
                        size="md"
                        label="Include timestamps"
                        description="Add timing chips next to lecture notes"
                        checked={options.includeTimestamps}
                        onCheckedChange={(checked) =>
                          setOptions((prev) => ({ ...prev, includeTimestamps: checked }))
                        }
                      />
                    </div>
                    <div
                      className="px-3.5 py-2.5"
                      style={{ borderBottom: '1px solid var(--border-hairline)' }}
                    >
                      <CustomSwitch
                        id="export-include-outline"
                        size="md"
                        label="Include headings & outline"
                        description="Keep section structure, definitions, and exam tips"
                        checked={options.includeCallouts}
                        onCheckedChange={(checked) =>
                          setOptions((prev) => ({ ...prev, includeCallouts: checked }))
                        }
                      />
                    </div>
                    <div className="px-3.5 py-2.5">
                      <CustomSwitch
                        id="export-include-moments"
                        size="md"
                        label="Include saved moments"
                        description="Append saved audio moments at the end"
                        checked={options.includeAudioMoments}
                        onCheckedChange={(checked) =>
                          setOptions((prev) => ({ ...prev, includeAudioMoments: checked }))
                        }
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <CustomSwitch
                    id="export-include-timestamps"
                    size="sm"
                    label="Include timestamps"
                    checked={options.includeTimestamps}
                    onCheckedChange={(checked) =>
                      setOptions((prev) => ({ ...prev, includeTimestamps: checked }))
                    }
                    className="py-1.5"
                  />
                  <CustomSwitch
                    id="export-include-outline"
                    size="sm"
                    label="Include headings & outline"
                    checked={options.includeCallouts}
                    onCheckedChange={(checked) =>
                      setOptions((prev) => ({ ...prev, includeCallouts: checked }))
                    }
                    className="py-1.5"
                  />
                  <CustomSwitch
                    id="export-include-moments"
                    size="sm"
                    label="Include saved moments"
                    checked={options.includeAudioMoments}
                    onCheckedChange={(checked) =>
                      setOptions((prev) => ({ ...prev, includeAudioMoments: checked }))
                    }
                    className="py-1.5"
                  />
                </div>
              )}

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
                  {SHARE_MODE_OPTIONS.map((modeOpt) => {
                    const selected = shareMode === modeOpt.id;
                    const disabled = modeOpt.id === 'view_only' && !shareUrl;
                    return (
                      <button
                        key={modeOpt.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={disabled}
                        onClick={() => setShareMode(modeOpt.id)}
                        onKeyDown={handleRadioKeyDown}
                        className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[10px] px-3.5 py-2.5 text-left transition-colors duration-150 disabled:cursor-not-allowed"
                        style={{
                          backgroundColor: selected ? 'var(--accent-soft)' : 'var(--bg-rail)',
                          border: `1px solid ${selected ? 'var(--accent)' : 'var(--border-hairline)'}`,
                        }}
                      >
                        <span className="min-w-0">
                          <span
                            className="block text-[13.5px] font-medium"
                            style={{ color: disabled ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                          >
                            {modeOpt.label}
                          </span>
                          <span
                            className="block text-[12px]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {disabled ? (protectedExport ? 'Blocked by Privacy Check' : 'No study link available') : modeOpt.description}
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

              {shareUrl ? <div className="flex flex-col gap-1.5">
                <span
                  className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {isLoopbackShareUrl
                    ? 'Device Shortcut Link (this device only)'
                    : 'Local Study Link'}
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
                  <CustomButton
                    variant="primary"
                    visualSize="sm"
                    onClick={handleCopyShareLink}
                  >
                    <Icon name={linkCopied ? 'check' : 'copy'} size={14} />
                    <span>{linkCopied ? 'Copied' : 'Copy Link'}</span>
                  </CustomButton>
                </div>
              </div> : <p className="text-sm text-[var(--text-secondary)]">Copy the filtered summary to share this lecture.</p>}

              <div className="flex flex-col gap-1.5">
                <span
                  className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Summary Preview
                </span>
                <pre
                  className="kl-scroll-subtle m-0 max-h-[112px] overflow-y-auto whitespace-pre-wrap rounded-[10px] p-3 font-sans text-[12.5px] leading-[1.45]"
                  style={{
                    backgroundColor: 'var(--bg-rail)',
                    border: '1px solid var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {sharePreviewLines || 'Add lecture notes to preview your shareable summary.'}
                </pre>
              </div>

              {isCompact ? (
                <div
                  className="flex flex-col overflow-hidden rounded-[12px]"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div
                    className="px-3.5 py-2.5"
                    style={{ borderBottom: '1px solid var(--border-hairline)' }}
                  >
                    <CustomSwitch
                      id="share-include-timestamps"
                      size="md"
                      label="Include audio timestamps"
                      description="Keep timing markers inside the copied summary"
                      checked={shareIncludeTimestamps}
                      onCheckedChange={setShareIncludeTimestamps}
                    />
                  </div>
                  <div className="px-3.5 py-2.5">
                    <CustomSwitch
                      id="share-allow-copy"
                      size="md"
                      label="Allow copying notes"
                      description="Include full note text with the study link"
                      checked={shareAllowCopy}
                      disabled={!shareUrl}
                      onCheckedChange={setShareAllowCopy}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <CustomSwitch
                    id="share-include-timestamps"
                    size="sm"
                    label="Include audio timestamps"
                    checked={shareIncludeTimestamps}
                    onCheckedChange={setShareIncludeTimestamps}
                    className="py-1.5"
                  />
                  <CustomSwitch
                    id="share-allow-copy"
                    size="sm"
                    label="Allow copying notes"
                    checked={shareAllowCopy}
                    disabled={!shareUrl}
                    onCheckedChange={setShareAllowCopy}
                    className="py-1.5"
                  />
                </div>
              )}
            </div>
          )}
        </div>

        <footer
          className={
            isCompact
              ? 'flex shrink-0 flex-col gap-2 px-5 pt-3 pb-[max(18px,env(safe-area-inset-bottom))]'
              : 'flex shrink-0 items-center justify-between gap-2 px-[22px] pb-[18px] pt-3.5'
          }
          style={{
            backgroundColor: isCompact ? 'var(--bg-canvas)' : 'var(--bg-rail)',
            borderTop: '1px solid var(--border-subtle)',
          }}
        >
          {isCompact ? (
            activeTab === 'export' ? (
              <>
                {exportPrimaryAction()}
                <CustomButton
                  variant="secondary"
                  visualSize="md"
                  className="w-full"
                  pillClassName="h-[42px] w-full rounded-[12px] text-[13.5px] font-medium"
                  disabled={!lecture}
                  onClick={handleCopyNotes}
                >
                  <Icon name="copy" size={15} />
                  <span>Copy Notes</span>
                </CustomButton>
                {importFileAction ?? fileSummaryAction}
              </>
            ) : (
              <CustomButton
                variant="primary"
                className="w-full"
                pillClassName="h-[46px] w-full rounded-[12px] text-[14.5px] font-semibold"
                disabled={!lecture}
                onClick={handleCopyShareableSummary}
              >
                <Icon name="share" size={16} />
                <span>Copy Shareable Summary</span>
              </CustomButton>
            )
          ) : (
            <>
              <div className="flex items-center gap-2">
                {activeTab === 'export' ? importFileAction ?? fileSummaryAction : null}
              </div>

              <div className="flex items-center gap-2">
                <CustomButton variant="secondary" visualSize="md" onClick={onClose}>
                  Cancel
                </CustomButton>

                {activeTab === 'export' ? (
                  <>
                    <CustomButton
                      variant="outline"
                      visualSize="md"
                      disabled={!lecture}
                      onClick={handleCopyNotes}
                    >
                      <Icon name="copy" size={15} />
                      <span>Copy Notes</span>
                    </CustomButton>
                    {exportPrimaryAction()}
                  </>
                ) : (
                  <CustomButton
                    variant="primary"
                    visualSize="md"
                    disabled={!lecture}
                    onClick={handleCopyShareableSummary}
                  >
                    <Icon name="share" size={15} />
                    <span>Copy Shareable Summary</span>
                  </CustomButton>
                )}
              </div>
            </>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
