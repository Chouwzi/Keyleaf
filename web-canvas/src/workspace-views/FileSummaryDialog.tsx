import { useCallback, useEffect, useRef, useState } from 'react';
import type { AndroidSelectedFile } from '../bridge-client/types';
import {
  MAX_SUMMARY_FILES,
  SUMMARY_FILE_ACCEPT,
  summaryFileExtension,
  summaryFileFormat,
  validateSummaryFile,
  type CourseFileImporter,
  type FileSummaryProgress,
  type LectureFileImporter,
} from '../shared/fileSummary';
import { CustomButton, CustomDialog, Icon } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

interface SelectedFile {
  file: File | AndroidSelectedFile;
  saved: boolean;
  error: string | null;
}

export interface NativeFileImport {
  chooseFiles(): Promise<readonly AndroidSelectedFile[]>;
  importFile(file: AndroidSelectedFile, signal: AbortSignal, onProgress: (progress: FileSummaryProgress) => void): Promise<void>;
}

type FileSummaryDialogProps = {
  onClose: () => void;
  nativeImport?: NativeFileImport;
} & (
  | { importLectureFile?: LectureFileImporter; lecture: { id: string; title: string } }
  | { importCourseFile?: CourseFileImporter; course: { id: string; title: string } }
);

const PROGRESS_LABELS: Record<FileSummaryProgress['stage'], string> = {
  copying: 'Reading file',
  uploading: 'Uploading to Keyleaf',
  preparing: 'Preparing file',
  extracting: 'Extracting audio',
  summarizing: 'Gemini is summarizing',
  switchingModel: 'Trying another Gemini model',
  saving: 'Saving notes',
};

export function FileSummaryDialog(props: FileSummaryDialogProps) {
  const { nativeImport, onClose } = props;
  const isCourseImport = 'course' in props;
  const destination = isCourseImport ? props.course : props.lecture;
  const importFile = isCourseImport ? props.importCourseFile : props.importLectureFile;
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [selectionError, setSelectionError] = useState('');
  const [choosingFiles, setChoosingFiles] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [progress, setProgress] = useState<FileSummaryProgress | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const close = useCallback(() => {
    request.current?.abort();
    onClose();
  }, [onClose]);

  const isWorking = activeIndex !== null;
  const savedCount = files.filter((item) => item.saved).length;
  const canImport = files.some((item) => !item.saved && !validateSummaryFile(item.file));

  const selectFiles = (selected: readonly (File | AndroidSelectedFile)[]) => {
    setSelectionError(selected.length > MAX_SUMMARY_FILES ? 'Choose up to 10 files at a time.' : '');
    setFiles(selected.slice(0, MAX_SUMMARY_FILES).map((file) => ({
      file, saved: false, error: validateSummaryFile(file),
    })));
  };

  const chooseFiles = async () => {
    if (!nativeImport) {
      input.current?.click();
      return;
    }
    setChoosingFiles(true);
    try {
      const selected = await nativeImport.chooseFiles();
      if (selected.length) selectFiles(selected);
    } catch {
      setSelectionError('Could not open the file picker. Please try again.');
    } finally {
      setChoosingFiles(false);
    }
  };

  const importFiles = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    try {
      for (const [index, item] of files.entries()) {
        if (controller.signal.aborted) break;
        if (item.saved || validateSummaryFile(item.file)) continue;
        setActiveIndex(index);
        const format = summaryFileFormat(summaryFileExtension(item.file.name), item.file.type.startsWith('audio/'));
        const savesAudio = isCourseImport && format?.type !== 'document';
        setProgress(savesAudio || nativeImport ? { stage: 'preparing' } : { stage: 'uploading', percent: null });
        let error: string | null = null;
        try {
          if ('selectionId' in item.file && nativeImport) {
            await nativeImport.importFile(item.file, controller.signal, (update) => {
              if (!controller.signal.aborted) setProgress(update);
            });
          } else if (!('selectionId' in item.file) && importFile) {
            await importFile(destination.id, item.file, controller.signal, (update) => {
              if (!controller.signal.aborted) setProgress(update);
            });
          } else {
            throw new Error('Could not open this file. Please try again.');
          }
        } catch (cause) {
          if (controller.signal.aborted) break;
          const message = cause instanceof Error && cause.name !== 'TypeError' ? cause.message : '';
          error = savesAudio
            ? sanitizePlainError(message, 'Could not import this file. Please try again.')
            : message || 'Could not summarize this file. Please try again.';
        }
        if (controller.signal.aborted) break;
        setFiles((current) => current.map((entry, i) => i === index
          ? { ...entry, error, saved: error === null }
          : entry));
      }
    } finally {
      request.current = null;
      setActiveIndex(null);
      setProgress(null);
    }
  };

  return (
    <CustomDialog
      open
      title="Import File & Video"
      description={isCourseImport
        ? 'Create a new lecture for each file in ' + destination.title + '.'
        : 'Add a Vietnamese summary to ' + destination.title + '.'}
      onClose={close}
      footer={
        <>
          <CustomButton variant="secondary" onClick={close}>Close</CustomButton>
          {isWorking ? (
            <CustomButton variant="secondary" onClick={() => request.current?.abort()}>
              Stop
            </CustomButton>
          ) : (
            <CustomButton variant="primary" onClick={() => void importFiles()} disabled={!canImport || choosingFiles}>
              {isCourseImport ? 'Import' : 'Summarize'}
            </CustomButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {!nativeImport ? <input
          ref={input}
          type="file"
          aria-label={isCourseImport ? 'Files to import' : 'Files to summarize'}
          accept={SUMMARY_FILE_ACCEPT}
          multiple
          hidden
          onChange={(event) => {
            selectFiles(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = '';
          }}
        /> : null}
        <CustomButton variant="secondary" disabled={isWorking || choosingFiles} onClick={() => void chooseFiles()}>
          <Icon name="file-text" size={18} />
          Choose Files
        </CustomButton>
        <p className="m-0 text-sm text-[var(--text-secondary)]">
          Up to 10 files. Word and audio can be up to 200 MB, PDF up to 50 MB, and video up to 2 GB per file.
          {' '}{isCourseImport
          ? (nativeImport ? 'Gemini summarizes each file. Audio and video are saved as playable audio.'
            : 'Gemini summarizes Word and PDF files. Audio and video are saved as playable audio.')
            : (nativeImport ? 'Keyleaf extracts video audio on this device and sends only the audio to Gemini.'
              : 'Keyleaf extracts video audio on this computer and sends only the audio to Gemini.')}
        </p>
        {selectionError ? <p role="alert" className="m-0 text-sm text-[var(--danger-text)]">{selectionError}</p> : null}
        {files.length ? (
          <ul className="m-0 list-none divide-y divide-[var(--border-hairline)] p-0">
            {files.map((item, index) => {
              const activeProgress = activeIndex === index ? progress : null;
              const stage = activeProgress ? labelForProgress(activeProgress, Boolean(nativeImport)) : undefined;
              const percent = activeProgress && 'percent' in activeProgress ? activeProgress.percent : null;
              const error = activeProgress ? null : item.error;
              return (
                <li key={index} className="flex flex-col gap-1 py-2 text-sm">
                  <span className="break-all font-medium">{item.file.name}</span>
                  <span
                    role={error ? 'alert' : undefined}
                    className={error ? 'text-[var(--danger-text)]' : 'text-[var(--text-secondary)]'}
                  >
                    {stage ?? (item.saved ? (isCourseImport ? 'Imported' : 'Added to notes') : error ?? (isWorking ? 'Waiting' : 'Ready'))}
                    {percent !== null ? ' · ' + percent + '%' : null}
                  </span>
                  {stage ? (
                    <progress
                      className="h-1.5 w-full accent-[var(--accent)]"
                      aria-label={stage + ': ' + item.file.name}
                      max={100}
                      value={percent ?? undefined}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        <div role="status" className="text-sm text-[var(--text-secondary)]">
          {progress && activeIndex !== null
            ? labelForProgress(progress, Boolean(nativeImport)) + ': ' + files[activeIndex]?.file.name
            : savedCount > 0 ? savedCount + (isCourseImport ? ' imported.' : ' added to notes.') : ''}
        </div>
      </div>
    </CustomDialog>
  );
}

export function labelForProgress(progress: FileSummaryProgress, native: boolean): string {
  return native && progress.stage === 'uploading' ? 'Uploading to Gemini' : PROGRESS_LABELS[progress.stage];
}
