import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent } from 'react';
import { useI18n } from '../i18n';
import { CustomButton, CustomDialog, Icon } from '../ui-primitives';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import {
  analyzeLectureVisual, makeLectureVisual, MAX_SLIDE_PAGE, slideVocabularyTerms, visualPage,
  VisualServiceUnavailableError,
  type LectureVisual, type LectureVisualFile, type VisualNoteWriter, type VisualTask,
} from '../shared/lectureVisuals';
import {
  attachStagedVisuals, deleteLectureVisual, getLectureVisualFile, getLectureVisuals, markSlidePage, putLectureVisual,
} from '../shared/lectureVisualStorage';
import { takeLectureScreenshot } from '../shared/lectureScreenCapture';

interface Props {
  courseId: string;
  lectureId: string | null;
  recordingId: string | null;
  isCollectionAvailable: (id: string) => boolean;
  readRecordingMs: (id: string) => number;
  onSeek: (id: string, ms: number) => void;
  onVocabulary: (terms: readonly string[]) => Promise<boolean>;
  onInsertNote: VisualNoteWriter;
  variant?: 'inline' | 'rail-tool';
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
}

interface Preview {
  visual: LectureVisualFile;
  page: number;
  atMs: number;
  url: string;
}

function showError(error: unknown, unavailableMessage: string): string {
  if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'NotAllowedError')) {
    return 'The image capture was canceled.';
  }
  if (error instanceof VisualServiceUnavailableError) {
    return unavailableMessage;
  }
  return error instanceof Error ? error.message : 'Could not complete this attachment action.';
}

export function LectureVisuals({
  courseId,
  lectureId,
  recordingId,
  isCollectionAvailable,
  readRecordingMs,
  onSeek,
  onVocabulary,
  onInsertNote,
  variant = 'inline',
  expanded,
  onExpandedChange,
}: Props) {
  const { t } = useI18n();
  const panelId = useId();
  const staged = 'next:' + courseId;
  const collection = recordingId ?? lectureId;
  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = expanded ?? internalExpanded;
  const onExpandedChangeRef = useRef(onExpandedChange);
  onExpandedChangeRef.current = onExpandedChange;
  const setIsExpanded = useCallback((next: boolean) => {
    if (onExpandedChangeRef.current) {
      onExpandedChangeRef.current(next);
    } else {
      setInternalExpanded(next);
    }
  }, []);
  const sectionRef = useRef<HTMLElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const [visuals, setVisuals] = useState<LectureVisual[]>([]);
  const [revision, setRevision] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [previewFeedback, setPreviewFeedback] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [suggestions, setSuggestions] = useState<{ visualId: string; name: string; terms: string[] } | null>(null);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [working, setWorking] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pageInput, setPageInput] = useState('');
  const [zoomed, setZoomed] = useState(false);
  const pdfInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const work = useRef<AbortController | null>(null);
  const extraction = useRef<AbortController | null>(null);
  const previewRequest = useRef<AbortController | null>(null);
  const previewUrl = useRef<string | null>(null);
  const pickingImageAt = useRef<{ id: string; ms: number } | null>(null);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        if (recordingId) await attachStagedVisuals(staged, recordingId);
        const values = await Promise.all([
          getLectureVisuals(staged), collection ? getLectureVisuals(collection) : Promise.resolve([]),
        ]);
        if (current) {
          const loaded = values.flat();
          setVisuals(loaded);
          setPreview((previous) => {
            const latest = previous && loaded.find(({ id }) => id === previous.visual.id);
            return latest && latest.collection !== previous.visual.collection
              ? { ...previous, visual: { ...previous.visual, ...latest } }
              : previous;
          });
        }
      } catch {
        if (current) setFeedback('Could not open attachments on this device.');
      }
    })();
    return () => { current = false; };
  }, [collection, recordingId, staged, revision]);

  useEffect(() => () => {
    work.current?.abort();
    extraction.current?.abort();
    previewRequest.current?.abort();
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
  }, []);

  const closePreview = useCallback(() => {
    previewRequest.current?.abort();
    extraction.current?.abort();
    extraction.current = null;
    setExtracting(false);
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
    setPreviewFeedback('');
    setConfirmRemoval(false);
    setRemoving(false);
    setPreview(null);
  }, []);

  useEffect(() => {
    if (preview && preview.visual.collection !== staged && preview.visual.collection !== collection) closePreview();
  }, [preview, staged, collection, closePreview]);

  function reportFeedback(message: string, targetUrl?: string) {
    if (targetUrl && previewUrl.current === targetUrl) setPreviewFeedback(message);
    else setFeedback(message);
  }

  async function run(operation: (signal: AbortSignal) => Promise<void>, targetUrl?: string) {
    if (work.current) return;
    const controller = new AbortController();
    work.current = controller;
    setWorking(true);
    setFeedback('');
    if (targetUrl) setPreviewFeedback('');
    try {
      await operation(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        reportFeedback(showError(error, t('lectureVisuals.readingUnavailable')), targetUrl);
      }
    } finally {
      if (work.current === controller) {
        work.current = null;
        setWorking(false);
      }
    }
  }

  async function suggestVocabulary(visual: LectureVisualFile, signal: AbortSignal, targetUrl?: string) {
    const result = await analyzeLectureVisual(visual, 'vocabulary', 1, signal);
    signal.throwIfAborted();
    const terms = slideVocabularyTerms(result.points);
    setSuggestions(terms.length ? { visualId: visual.id, name: visual.name, terms } : null);
    reportFeedback(terms.length ? '' : 'No vocabulary was found in these slides.', targetUrl);
  }

  async function saveVisual(visual: LectureVisualFile, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!isCollectionAvailable(visual.collection)) throw new Error('This session is no longer available.');
    await putLectureVisual(visual);
    if (!isCollectionAvailable(visual.collection)) {
      await deleteLectureVisual(visual.id);
      throw new Error('This session is no longer available.');
    }
    signal.throwIfAborted();
    refresh();
  }

  function takePdf(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    void run(async (signal) => {
      const visual = await makeLectureVisual(file, recordingId ?? staged, recordingId ? readRecordingMs(recordingId) : 0, true);
      await saveVisual(visual, signal);
      setFeedback(t('lectureVisuals.savedReadingVocabulary'));
      try {
        await suggestVocabulary(visual, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof VisualServiceUnavailableError) {
          setFeedback(t('lectureVisuals.savedNoAutoVocab'));
          return;
        }
        throw error;
      }
    });
  }

  async function addImage(file: File, target: { id: string; ms: number }, signal: AbortSignal) {
    const visual = await makeLectureVisual(file, target.id, target.ms);
    await saveVisual(visual, signal);
    setFeedback('Image saved at ' + formatExportTimestampMs(target.ms) + '.');
  }

  function takeImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    const target = pickingImageAt.current;
    if (file && target) void run((signal) => addImage(file, target, signal));
  }

  async function showVisual(visual: LectureVisual, page: number, atMs: number) {
    closePreview();
    const request = new AbortController();
    previewRequest.current = request;
    try {
      const file = await getLectureVisualFile(visual.id);
      if (request.signal.aborted) return;
      setPageInput(String(page));
      setZoomed(false);
      const media = new Blob([file.bytes], { type: file.mimeType });
      const url = URL.createObjectURL(media);
      previewUrl.current = url;
      setPreview({ visual: file, page, atMs, url });
    } catch (error) {
      if (!request.signal.aborted) setFeedback(showError(error, t('lectureVisuals.readingUnavailable')));
    } finally {
      if (previewRequest.current === request) previewRequest.current = null;
    }
  }

  function goToPage(value: number) {
    if (extraction.current || !preview || !visualPage(String(value)) || preview.page === value) return;
    const { visual } = preview;
    const isLiveSlide = Boolean(recordingId && visual.collection === recordingId);
    const atMs = isLiveSlide ? readRecordingMs(recordingId!) : preview.atMs;
    setPreview({ ...preview, page: value, atMs });
    setPageInput(String(value));
    if (isLiveSlide) {
      void markSlidePage(visual.id, value, atMs).then(() => {
        refresh();
        if (previewUrl.current === preview.url) setPreviewFeedback('Slide ' + value + ' marked at ' + formatExportTimestampMs(atMs) + '.');
      }).catch((error: unknown) => {
        if (previewUrl.current === preview.url) setPreviewFeedback(showError(error, t('lectureVisuals.readingUnavailable')));
      });
    }
  }

  async function extract(task: Extract<VisualTask, 'formula' | 'code'>) {
    if (!preview || extraction.current || preview.visual.collection !== collection) return;
    const { visual, page, atMs } = preview;
    const request = new AbortController();
    extraction.current = request;
    setExtracting(true);
    setPreviewFeedback('');
    try {
      const result = await analyzeLectureVisual(visual, task, page, request.signal);
      request.signal.throwIfAborted();
      onInsertNote(visual.collection, task === 'formula' ? 'math' : 'code', result.overview, atMs, result.points[0]);
      setPreviewFeedback(task === 'formula' ? 'Formula added to the notes.' : 'Code added to the notes.');
    } catch (error) {
      if (!request.signal.aborted) setPreviewFeedback(showError(error, t('lectureVisuals.readingUnavailable')));
    } finally {
      if (extraction.current === request) {
        extraction.current = null;
        setExtracting(false);
      }
    }
  }

  async function removeAttachment() {
    if (!preview || removing) return;
    const { url, visual } = preview;
    setRemoving(true);
    try {
      await deleteLectureVisual(visual.id);
      setSuggestions((current) => current?.visualId === visual.id ? null : current);
      refresh();
      if (previewUrl.current === url) closePreview();
      setFeedback('Attachment removed from this device.');
    } catch (error) {
      if (previewUrl.current === url) {
        setRemoving(false);
        setPreviewFeedback(showError(error, t('lectureVisuals.readingUnavailable')));
      }
    }
  }

  const entries = visuals.filter((visual) => visual.collection === staged || visual.collection === collection)
    .flatMap((visual) => visual.markers.map((marker, index) => ({ visual, ...marker, index })))
    .sort((left, right) => left.atMs - right.atMs);
  const visiblePreview = preview && (preview.visual.collection === collection || preview.visual.collection === staged) ? preview : null;
  const pageUrl = visiblePreview
    ? visiblePreview.url + '#page=' + visiblePreview.page + (zoomed ? '&zoom=150' : '&view=Fit')
    : undefined;
  const captureAvailable = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';

  useEffect(() => {
    if (variant !== 'rail-tool' || !isExpanded || visiblePreview !== null) return;
    const isInsideForeignModal = (target: Node | null): boolean => {
      if (!(target instanceof Element)) return false;
      const modal = target.closest('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]');
      return Boolean(modal && sectionRef.current && !modal.contains(sectionRef.current));
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || sectionRef.current?.contains(target) || isInsideForeignModal(target)) return;
      setIsExpanded(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const openDialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
      if (openDialog && sectionRef.current && !openDialog.contains(sectionRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setIsExpanded(false);
      triggerBtnRef.current?.focus();
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isExpanded, setIsExpanded, variant, visiblePreview]);

  const vocabularyReview = suggestions && (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] p-2">
      <p className="m-0 min-w-0 break-words text-sm">Suggested vocabulary from {suggestions.name} · {suggestions.terms.join(', ')}</p>
      <CustomButton variant="secondary" size="sm" disabled={working} onClick={() => {
        const targetUrl = visiblePreview?.visual.id === suggestions.visualId ? visiblePreview.url : undefined;
        void run(async (signal) => {
          const updated = await onVocabulary(suggestions.terms);
          if (signal.aborted) return;
          setSuggestions(null);
          reportFeedback(updated ? 'Slide vocabulary added to this course.' : 'No new vocabulary was found.', targetUrl);
        }, targetUrl);
      }}>Add Vocabulary</CustomButton>
    </div>
  );

  const attachmentBody = (
    <>
      <div className="flex flex-wrap gap-2">
        <CustomButton variant="secondary" size="sm" disabled={working} onClick={() => pdfInput.current?.click()}>Add Slide PDF</CustomButton>
        {recordingId && captureAvailable && (
          <CustomButton variant="secondary" size="sm" disabled={working} onClick={() => {
            const target = { id: recordingId, ms: readRecordingMs(recordingId) };
            void run(async (signal) => {
              const image = await takeLectureScreenshot();
              await addImage(image, { ...target, ms: Math.max(target.ms, readRecordingMs(target.id)) }, signal);
            });
          }}>Capture Screen</CustomButton>
        )}
        {recordingId && (
          <CustomButton variant="secondary" size="sm" disabled={working} onClick={() => {
            pickingImageAt.current = { id: recordingId, ms: readRecordingMs(recordingId) };
            imageInput.current?.click();
          }}>Take or Add Photo</CustomButton>
        )}
      </div>
      {!recordingId && <p className="text-xs text-[var(--text-secondary)]">New slides will attach when you start the next recording.</p>}
      <p className="text-xs text-[var(--text-secondary)]">Keyleaf sends the PDF to Keyleaf AI to read course vocabulary.</p>
      {!visiblePreview && (feedback || working) && <p role="status" className="m-0 min-w-0 break-words text-sm leading-[1.45]">{feedback || 'Working on the attachment…'}</p>}
      {!visiblePreview && vocabularyReview}
      {entries.length > 0 && (
        <ul className="m-0 flex w-full min-w-0 list-none flex-col gap-2 p-0">
          {entries.map(({ visual, page, atMs, index }) => (
            <li key={visual.id + ':' + index} className="flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-lg border border-[var(--border-hairline)] px-2">
              <button type="button" className="min-h-[44px] min-w-0 flex-1 truncate text-left text-sm font-medium"
                onClick={() => void showVisual(visual, page, atMs)}>
                {visual.name}{visual.kind === 'pdf' ? ' · Slide ' + page : ''}
              </button>
              {visual.collection === staged ? (
                <span className="shrink-0 whitespace-nowrap text-xs" style={{ color: 'var(--text-secondary)' }}>Next recording</span>
              ) : (
                <button type="button" className="min-h-[44px] min-w-[44px] shrink-0 whitespace-nowrap text-xs tabular-nums"
                  aria-label={'Seek to ' + formatExportTimestampMs(atMs)}
                  onClick={() => onSeek(visual.collection, atMs)}>{formatExportTimestampMs(atMs)}</button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );

  return (
    <>
      {variant === 'rail-tool' ? (
        <section ref={sectionRef} aria-label="Slide and image attachments" className="min-w-0">
          <input ref={pdfInput} aria-label="Choose a slide PDF" type="file" accept="application/pdf,.pdf" hidden onChange={takePdf} />
          <input ref={imageInput} aria-label="Choose a photo" type="file" accept="image/png,image/jpeg,image/webp" capture="environment" hidden onChange={takeImage} />
          <button
            ref={triggerBtnRef}
            type="button"
            aria-expanded={isExpanded}
            aria-controls={isExpanded ? panelId : undefined}
            onClick={() => setIsExpanded(!isExpanded)}
            className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-1.5 rounded-[12px] px-2.5 text-left text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: isExpanded ? 'var(--accent-soft)' : 'var(--bg-card)',
              color: isExpanded ? 'var(--accent-text)' : 'var(--text-primary)',
              border: `1px solid ${isExpanded ? 'var(--accent-surface-border)' : 'var(--border-hairline)'}`,
            }}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Icon
                name="paperclip"
                size={14}
                className="shrink-0"
                style={{ color: isExpanded ? 'var(--accent-text)' : 'var(--text-secondary)' }}
              />
              <span className="truncate">{t('desktopStudioRail.slidesAndImages')}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {entries.length > 0 ? (
                <span
                  className="rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums"
                  style={{
                    backgroundColor: isExpanded ? 'var(--bg-elevated)' : 'var(--bg-subtle)',
                    color: isExpanded ? 'var(--accent-text)' : 'var(--text-secondary)',
                  }}
                >
                  {entries.length}
                </span>
              ) : null}
              <Icon
                name="chevron-down"
                aria-hidden="true"
                size={14}
                className={`shrink-0 motion-safe:transition-transform motion-safe:duration-150 ${isExpanded ? 'rotate-180' : ''}`}
                style={{ color: isExpanded ? 'var(--accent-text)' : 'var(--text-secondary)' }}
              />
            </span>
          </button>
          {isExpanded ? (
            <div
              id={panelId}
              className="kl-scroll-subtle absolute left-0 right-0 top-full mt-1.5 flex max-h-[min(52dvh,360px)] w-full min-w-0 flex-col gap-2 overflow-x-hidden overflow-y-auto overscroll-contain rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-popover)]"
              style={{ zIndex: 'var(--z-popover)' }}
            >
              {attachmentBody}
            </div>
          ) : null}
        </section>
      ) : (
        <section aria-label="Slide and image attachments"
          className="mt-1 w-full shrink-0 overflow-hidden py-2 [scrollbar-gutter:stable_both-edges] [&~main_.vn-canvas-scroll]:[scrollbar-gutter:stable_both-edges]">
          <input ref={pdfInput} aria-label="Choose a slide PDF" type="file" accept="application/pdf,.pdf" hidden onChange={takePdf} />
          <input ref={imageInput} aria-label="Choose a photo" type="file" accept="image/png,image/jpeg,image/webp" capture="environment" hidden onChange={takeImage} />
          <div className="mx-auto w-full max-w-[72ch] px-5 min-[960px]:max-w-[760px] min-[960px]:px-10">
            <details className="group/attachments rounded-xl border border-[var(--border-hairline)]">
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-3 font-medium [&::-webkit-details-marker]:hidden">
                <span>Slides &amp; Images{entries.length ? ' (' + entries.length + ')' : ''}</span>
                <Icon name="chevron-down" aria-hidden="true" size={16}
                  className="shrink-0 text-[var(--text-secondary)] group-open/attachments:rotate-180 motion-safe:transition-transform motion-safe:duration-150" />
              </summary>
              <div className="flex max-h-[min(40dvh,18rem)] flex-col gap-2 overflow-y-auto border-t border-[var(--border-hairline)] px-3 py-2">
                {attachmentBody}
              </div>
            </details>
          </div>
        </section>
      )}

      <CustomDialog open={visiblePreview !== null} onClose={closePreview}
        title={visiblePreview?.visual.name ?? 'Attachment'} maxWidthClass="max-w-[960px]">
        {visiblePreview && (
          <div className="flex flex-col gap-3">
            {visiblePreview.visual.kind === 'pdf' ? (
              <>
                <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
                  event.preventDefault();
                  if (extraction.current) return;
                  const value = visualPage(pageInput.trim());
                  if (value) goToPage(value);
                  else setPreviewFeedback('Enter a slide number between 1 and ' + MAX_SLIDE_PAGE + '.');
                }}>
                  <CustomButton type="button" variant="secondary" size="sm" disabled={extracting || visiblePreview.page <= 1}
                    onClick={() => goToPage(visiblePreview.page - 1)}>Previous slide</CustomButton>
                  <label className="flex items-center gap-2 text-sm">Slide
                    <input value={pageInput} onChange={(event) => setPageInput(event.target.value)} inputMode="numeric" disabled={extracting}
                      className="min-h-[44px] w-16 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 text-base" />
                  </label>
                  <CustomButton type="submit" variant="secondary" size="sm" disabled={extracting}>Go</CustomButton>
                  <CustomButton type="button" variant="secondary" size="sm" disabled={extracting || visiblePreview.page >= MAX_SLIDE_PAGE}
                    onClick={() => goToPage(visiblePreview.page + 1)}>Next slide</CustomButton>
                </form>
                {recordingId === visiblePreview.visual.collection && (
                  <p className="text-xs text-[var(--text-secondary)]">Use the slide controls above to save slide changes with the current recording time.</p>
                )}
                <iframe key={pageUrl} title={'Slide ' + visiblePreview.page} src={pageUrl} className="h-[50dvh] min-h-[240px] w-full rounded-lg border border-[var(--border-hairline)]" />
                <a href={pageUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center text-sm underline">Open PDF in a tab</a>
              </>
            ) : (
              <div className="max-h-[60dvh] overflow-auto rounded-lg bg-[var(--bg-subtle)]">
                <img src={visiblePreview.url} alt={visiblePreview.visual.name}
                  className={zoomed ? 'w-[160%] max-w-none' : 'mx-auto max-h-[55dvh] max-w-full object-contain'} />
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <CustomButton variant="secondary" size="sm" onClick={() => setZoomed((value) => !value)}>
                {zoomed ? 'Fit to view' : 'Zoom in'}
              </CustomButton>
              {visiblePreview.visual.kind === 'pdf' && (
                <CustomButton variant="secondary" size="sm" disabled={working}
                  onClick={() => void run((signal) => suggestVocabulary(visiblePreview.visual, signal, visiblePreview.url), visiblePreview.url)}>Read Vocabulary</CustomButton>
              )}
              {visiblePreview.visual.collection !== staged && (
                <>
                  <CustomButton variant="secondary" size="sm" disabled={extracting || removing} onClick={() => void extract('formula')}>Extract Formula</CustomButton>
                  <CustomButton variant="secondary" size="sm" disabled={extracting || removing} onClick={() => void extract('code')}>Extract Code</CustomButton>
                </>
              )}
              <CustomButton variant="secondary" size="sm" disabled={working || extracting || removing}
                onClick={() => setConfirmRemoval(true)}>Remove Attachment</CustomButton>
            </div>
            {confirmRemoval && (
              <div className="flex flex-wrap items-center gap-2" aria-label="Remove attachment confirmation" role="group">
                <span className="text-sm">Remove this attachment and its time markers?</span>
                <CustomButton variant="secondary" size="sm" disabled={removing} onClick={() => setConfirmRemoval(false)}>Keep Attachment</CustomButton>
                <CustomButton variant="primary" size="sm" disabled={removing} onClick={() => void removeAttachment()}>Remove</CustomButton>
              </div>
            )}
            {visiblePreview.visual.collection !== staged && (
              <p className="text-xs text-[var(--text-secondary)]">Formula and code extraction sends this attachment to Keyleaf AI.</p>
            )}
            {suggestions?.visualId === visiblePreview.visual.id && vocabularyReview}
            {(previewFeedback || extracting || working) && (
              <p role="status" className="text-sm">{previewFeedback || (extracting ? 'Reading this attachment…' : 'Working on the attachment…')}</p>
            )}
          </div>
        )}
      </CustomDialog>
    </>
  );
}
