import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { CustomButton, CustomDialog } from '../ui-primitives';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import {
  analyzeLectureVisual, makeLectureVisual, MAX_SLIDE_PAGE, visualPage,
  type LectureVisual, type LectureVisualFile, type VisualNoteWriter, type VisualTask,
} from '../shared/lectureVisuals';
import {
  attachStagedVisuals, getLectureVisualFile, getLectureVisuals, markSlidePage, putLectureVisual,
} from '../shared/lectureVisualStorage';
import { takeLectureScreenshot } from '../shared/lectureScreenCapture';

interface Props {
  courseId: string;
  lectureId: string | null;
  recordingId: string | null;
  readRecordingMs: (id: string) => number;
  onSeek: (id: string, ms: number) => void;
  onVocabulary: (terms: readonly string[]) => Promise<boolean>;
  onInsertNote: VisualNoteWriter;
}

interface Preview {
  visual: LectureVisualFile;
  page: number;
  atMs: number;
  url: string;
}

function showError(error: unknown): string {
  if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'NotAllowedError')) {
    return 'The image capture was canceled.';
  }
  return error instanceof Error ? error.message : 'Could not complete this attachment action.';
}

export function LectureVisuals({
  courseId, lectureId, recordingId, readRecordingMs, onSeek, onVocabulary, onInsertNote,
}: Props) {
  const staged = 'next:' + courseId;
  const collection = recordingId ?? lectureId;
  const [visuals, setVisuals] = useState<LectureVisual[]>([]);
  const [revision, setRevision] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [working, setWorking] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pageInput, setPageInput] = useState('');
  const [zoomed, setZoomed] = useState(false);
  const pdfInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const work = useRef<AbortController | null>(null);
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
        if (current) setVisuals(values.flat());
      } catch {
        if (current) setFeedback('Could not open attachments on this device.');
      }
    })();
    return () => { current = false; };
  }, [collection, recordingId, staged, revision]);

  useEffect(() => () => work.current?.abort(), []);
  useEffect(() => {
    const url = preview?.url;
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [preview?.url]);

  const closePreview = useCallback(() => {
    work.current?.abort();
    setPreview(null);
  }, []);

  useEffect(() => {
    if (preview && preview.visual.collection !== staged && preview.visual.collection !== collection) closePreview();
  }, [preview, staged, collection, closePreview]);

  async function run(operation: (signal: AbortSignal) => Promise<void>) {
    if (work.current) return;
    const controller = new AbortController();
    work.current = controller;
    setWorking(true);
    setFeedback('');
    try {
      await operation(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setFeedback(showError(error));
    } finally {
      if (work.current === controller) {
        work.current = null;
        setWorking(false);
      }
    }
  }

  async function addVocabulary(visual: LectureVisualFile, signal: AbortSignal) {
    const result = await analyzeLectureVisual(visual, 'vocabulary', 1, signal);
    signal.throwIfAborted();
    const updated = await onVocabulary(result.points);
    if (!signal.aborted) setFeedback(updated ? 'Slide vocabulary added to this course.' : 'No new vocabulary was found.');
  }

  function takePdf(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    void run(async (signal) => {
      const visual = await makeLectureVisual(file, recordingId ?? staged, recordingId ? readRecordingMs(recordingId) : 0, true);
      signal.throwIfAborted();
      await putLectureVisual(visual);
      refresh();
      setFeedback('Slides saved. Reading course vocabulary…');
      await addVocabulary(visual, signal);
    });
  }

  async function addImage(file: File, target: { id: string; ms: number }, signal: AbortSignal) {
    const visual = await makeLectureVisual(file, target.id, target.ms);
    signal.throwIfAborted();
    await putLectureVisual(visual);
    refresh();
    setFeedback('Image saved at ' + formatExportTimestampMs(target.ms) + '.');
  }

  function takeImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    const target = pickingImageAt.current;
    if (file && target) void run((signal) => addImage(file, target, signal));
  }

  function showVisual(visual: LectureVisual, page: number, atMs: number) {
    void run(async (signal) => {
      const file = await getLectureVisualFile(visual);
      signal.throwIfAborted();
      setPageInput(String(page));
      setZoomed(false);
      const media = new Blob([file.bytes], { type: file.mimeType });
      setPreview({ visual: file, page, atMs, url: URL.createObjectURL(media) });
    });
  }

  function goToPage(value: number) {
    if (!preview || !visualPage(String(value)) || preview.page === value) return;
    const { visual } = preview;
    const isLiveSlide = Boolean(recordingId && visual.collection === recordingId);
    const atMs = isLiveSlide ? readRecordingMs(recordingId!) : preview.atMs;
    setPreview({ ...preview, page: value, atMs });
    setPageInput(String(value));
    if (isLiveSlide) {
      void markSlidePage(visual.id, value, atMs).then(() => {
        refresh();
        setFeedback('Slide ' + value + ' marked at ' + formatExportTimestampMs(atMs) + '.');
      }).catch((error: unknown) => setFeedback(showError(error)));
    }
  }

  function extract(task: Extract<VisualTask, 'formula' | 'code'>) {
    if (!preview || preview.visual.collection === staged || preview.visual.collection !== collection) return;
    const { visual, page, atMs } = preview;
    void run(async (signal) => {
      const result = await analyzeLectureVisual(visual, task, page, signal);
      signal.throwIfAborted();
      onInsertNote(visual.collection, task === 'formula' ? 'math' : 'code', result.overview, atMs, result.points[0]);
      setFeedback(task === 'formula' ? 'Formula added to the notes.' : 'Code added to the notes.');
    });
  }

  const entries = visuals.filter((visual) => visual.collection === staged || visual.collection === collection)
    .flatMap((visual) => visual.markers.map((marker, index) => ({ visual, ...marker, index })))
    .sort((left, right) => left.atMs - right.atMs);
  const visiblePreview = preview && (preview.visual.collection === collection || preview.visual.collection === staged) ? preview : null;
  const pageUrl = visiblePreview ? visiblePreview.url + '#page=' + visiblePreview.page + '&zoom=' + (zoomed ? '150' : 'page-fit') : undefined;
  const captureAvailable = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';

  return (
    <>
      <details className="mx-4 mb-2 rounded-xl border border-[var(--border-subtle)] px-3">
        <summary className="flex min-h-[44px] cursor-pointer items-center font-medium">
          Slides &amp; Images{entries.length ? ' (' + entries.length + ')' : ''}
        </summary>
        <div className="flex flex-col gap-2 border-t border-[var(--border-subtle)] py-2">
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
          <input ref={pdfInput} aria-label="Choose a slide PDF" type="file" accept="application/pdf,.pdf" hidden onChange={takePdf} />
          <input ref={imageInput} aria-label="Choose a photo" type="file" accept="image/png,image/jpeg,image/webp" capture="environment" hidden onChange={takeImage} />
          {!recordingId && <p className="text-xs text-[var(--text-secondary)]">New slides will attach when you start the next recording.</p>}
          <p className="text-xs text-[var(--text-secondary)]">Keyleaf sends the PDF to Gemini to read course vocabulary.</p>
          {!visiblePreview && (feedback || working) && <p role="status" className="text-sm">{feedback || 'Working on the attachment…'}</p>}
          {entries.length > 0 && (
            <ul className="m-0 grid max-h-60 list-none gap-2 overflow-y-auto p-0">
              {entries.map(({ visual, page, atMs, index }) => (
                <li key={visual.id + ':' + index} className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] px-2">
                  <button type="button" className="min-h-[44px] min-w-0 flex-1 truncate text-left text-sm font-medium"
                    onClick={() => showVisual(visual, page, atMs)}>
                    {visual.name}{visual.kind === 'pdf' ? ' · Slide ' + page : ''}
                  </button>
                  {visual.collection === staged ? <span className="text-xs">Next recording</span> : (
                    <button type="button" className="min-h-[44px] min-w-[44px] text-xs tabular-nums"
                      aria-label={'Seek to ' + formatExportTimestampMs(atMs)}
                      onClick={() => onSeek(visual.collection, atMs)}>{formatExportTimestampMs(atMs)}</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>

      <CustomDialog open={visiblePreview !== null} onClose={closePreview}
        title={visiblePreview?.visual.name ?? 'Attachment'} maxWidthClass="max-w-[960px]">
        {visiblePreview && (
          <div className="flex flex-col gap-3">
            {visiblePreview.visual.kind === 'pdf' ? (
              <>
                <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
                  event.preventDefault();
                  const value = visualPage(pageInput.trim());
                  if (value) goToPage(value);
                  else setFeedback('Enter a slide number between 1 and ' + MAX_SLIDE_PAGE + '.');
                }}>
                  <CustomButton type="button" variant="secondary" size="sm" disabled={working || visiblePreview.page <= 1}
                    onClick={() => goToPage(visiblePreview.page - 1)}>Previous slide</CustomButton>
                  <label className="flex items-center gap-2 text-sm">Slide
                    <input value={pageInput} onChange={(event) => setPageInput(event.target.value)} inputMode="numeric"
                      className="min-h-[44px] w-16 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-base" />
                  </label>
                  <CustomButton type="submit" variant="secondary" size="sm" disabled={working}>Go</CustomButton>
                  <CustomButton type="button" variant="secondary" size="sm" disabled={working || visiblePreview.page >= MAX_SLIDE_PAGE}
                    onClick={() => goToPage(visiblePreview.page + 1)}>Next slide</CustomButton>
                </form>
                {recordingId === visiblePreview.visual.collection && (
                  <p className="text-xs text-[var(--text-secondary)]">Changing slides here saves the current recording time.</p>
                )}
                <iframe title={'Slide ' + visiblePreview.page} src={pageUrl} className="h-[50dvh] min-h-[240px] w-full rounded-lg border border-[var(--border-subtle)]" />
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
                  onClick={() => void run((signal) => addVocabulary(visiblePreview.visual, signal))}>Read Vocabulary</CustomButton>
              )}
              {visiblePreview.visual.collection !== staged && (
                <>
                  <CustomButton variant="secondary" size="sm" disabled={working} onClick={() => extract('formula')}>Extract Formula</CustomButton>
                  <CustomButton variant="secondary" size="sm" disabled={working} onClick={() => extract('code')}>Extract Code</CustomButton>
                </>
              )}
            </div>
            {visiblePreview.visual.collection !== staged && (
              <p className="text-xs text-[var(--text-secondary)]">Formula and code extraction sends this attachment to Gemini.</p>
            )}
            {(feedback || working) && <p role="status" className="text-sm">{feedback || 'Working on the attachment…'}</p>}
          </div>
        )}
      </CustomDialog>
    </>
  );
}
