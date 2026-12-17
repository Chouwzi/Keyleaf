import { useCallback, useEffect, useRef, useState } from 'react';
import { sanitizeImportedAudioFilename } from '../bridge-client/audioImportValidation';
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
  file: File;
  displayName: string;
  saved: boolean;
  error: string | null;
}

type FileSummaryDialogProps = {
  onClose: () => void;
} & (
  | { importLectureFile: LectureFileImporter; lecture: { id: string; title: string } }
  | { importCourseFile: CourseFileImporter; course: { id: string; title: string } }
);

const PROGRESS_LABELS: Record<FileSummaryProgress['stage'], string> = {
  uploading: 'Uploading to Keyleaf',
  preparing: 'Preparing file',
  extracting: 'Extracting audio',
  summarizing: 'Summarizing notes',
  switchingModel: 'Trying another AI model',
  saving: 'Saving notes',
};

export function FileSummaryDialog(props: FileSummaryDialogProps) {
  const { onClose } = props;
  const isCourseImport = 'course' in props;
  const destination = isCourseImport ? props.course : props.lecture;
  const importFile = isCourseImport ? props.importCourseFile : props.importLectureFile;
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [selectionError, setSelectionError] = useState('');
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

  const selectFiles = (selected: File[]) => {
    setSelectionError(selected.length > MAX_SUMMARY_FILES ? 'Choose up to 10 files at a time.' : '');
    setFiles(selected.slice(0, MAX_SUMMARY_FILES).map((file) => ({
      file, displayName: sanitizeImportedAudioFilename(file.name), saved: false, error: validateSummaryFile(file),
    })));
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
        setProgress(savesAudio ? { stage: 'preparing' } : { stage: 'uploading', percent: null });
        let error: string | null = null;
        try {
          await importFile(destination.id, item.file, controller.signal, (update) => {
            if (!controller.signal.aborted) setProgress(update);
          });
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
        : 'Add a structured summary to ' + destination.title + '.'}
      onClose={close}
      footer={
        <>
          <CustomButton variant="secondary" onClick={close}>Close</CustomButton>
          {isWorking ? (
            <CustomButton variant="secondary" onClick={() => request.current?.abort()}>
              Stop
            </CustomButton>
          ) : (
            <CustomButton variant="primary" onClick={() => void importFiles()} disabled={!canImport}>
              {isCourseImport ? 'Import' : 'Summarize'}
            </CustomButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <input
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
        />
        <CustomButton variant="secondary" disabled={isWorking} onClick={() => input.current?.click()}>
          <Icon name="file-text" size={18} />
          Choose Files
        </CustomButton>
        <p className="m-0 text-sm text-[var(--text-secondary)]">
          Up to 10 files. Word and audio can be up to 200 MB, PDF up to 50 MB, and video up to 2 GB per file.
          {' '}{isCourseImport
            ? 'Keyleaf summarizes Word and PDF files. Audio and video are saved as playable audio.'
            : 'Keyleaf extracts video audio on this computer and sends only the audio to Keyleaf AI.'}
        </p>
        {selectionError ? <p role="alert" className="m-0 text-sm text-[var(--danger-text)]">{selectionError}</p> : null}
        {files.length ? (
          <ul className="m-0 list-none divide-y divide-[var(--border-hairline)] p-0">
            {files.map((item, index) => {
              const activeProgress = activeIndex === index ? progress : null;
              const stage = activeProgress ? PROGRESS_LABELS[activeProgress.stage] : undefined;
              const percent = activeProgress && 'percent' in activeProgress ? activeProgress.percent : null;
              const error = activeProgress ? null : item.error;
              return (
                <li key={index} className="flex flex-col gap-1 py-2 text-sm">
                  <span className="break-all font-medium">{item.displayName}</span>
                  <span
                    role={error ? 'alert' : undefined}
                    className={error ? 'text-[var(--danger-text)]' : 'text-[var(--text-secondary)]'}
                  >
                    {stage ?? (item.saved ? (isCourseImport ? 'Imported' : 'Added to notes') : error ?? (isWorking ? 'Waiting' : 'Ready'))}
                    {percent !== null ? ' · ' + percent + '%' : null}
                  </span>
                  {stage ? (
                    <div
                      role="progressbar"
                      aria-label={stage + ': ' + item.displayName}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent ?? undefined}
                      className="h-1.5 w-full overflow-hidden rounded-full"
                      style={{ backgroundColor: 'var(--bg-subtle)' }}
                    >
                      <div
                        className={percent === null ? 'vn-refine-bar h-full w-full rounded-full' : 'h-full w-full rounded-full'}
                        style={{
                          backgroundColor: 'var(--accent)',
                          transformOrigin: 'left center',
                          transform:
                            percent === null
                              ? undefined
                              : `scaleX(${Math.max(0, Math.min(100, percent)) / 100})`,
                        }}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        <div role="status" className="text-sm text-[var(--text-secondary)]">
          {progress && activeIndex !== null
            ? PROGRESS_LABELS[progress.stage] + ': ' + files[activeIndex]?.displayName
            : savedCount > 0 ? savedCount + (isCourseImport ? ' imported.' : ' added to notes.') : ''}
        </div>
      </div>
    </CustomDialog>
  );
}
