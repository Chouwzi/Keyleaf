import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAX_SUMMARY_FILES,
  SUMMARY_FILE_ACCEPT,
  validateSummaryFile,
  type FileSummaryProgress,
  type LectureFileImporter,
} from '../shared/fileSummary';
import { CustomButton, CustomDialog, Icon } from '../ui-primitives';

interface SelectedFile {
  file: File;
  saved: boolean;
  error: string | null;
}

interface FileSummaryDialogProps {
  importLectureFile: LectureFileImporter;
  lecture: { id: string; title: string };
  onClose: () => void;
}

const PROGRESS_LABELS: Record<FileSummaryProgress['stage'], string> = {
  uploading: 'Uploading to Keyleaf',
  preparing: 'Preparing file',
  extracting: 'Extracting audio',
  summarizing: 'Summarizing notes',
  switchingModel: 'Trying another AI model',
  saving: 'Saving notes',
};

export function FileSummaryDialog({ importLectureFile, lecture, onClose }: FileSummaryDialogProps) {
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
  const canSummarize = files.some((item) => !item.saved && !validateSummaryFile(item.file));

  const selectFiles = (selected: File[]) => {
    setSelectionError(selected.length > MAX_SUMMARY_FILES ? 'Choose up to 10 files at a time.' : '');
    setFiles(selected.slice(0, MAX_SUMMARY_FILES).map((file) => ({
      file, saved: false, error: validateSummaryFile(file),
    })));
  };

  const summarize = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    try {
      for (const [index, item] of files.entries()) {
        if (controller.signal.aborted) break;
        if (item.saved || validateSummaryFile(item.file)) continue;
        setActiveIndex(index);
        setProgress({ stage: 'uploading', percent: null });
        let error: string | null = null;
        try {
          await importLectureFile(lecture.id, item.file, controller.signal, (update) => {
            if (!controller.signal.aborted) setProgress(update);
          });
        } catch (cause) {
          if (controller.signal.aborted) break;
          error = cause instanceof Error && cause.name !== 'TypeError'
            ? cause.message : 'Could not summarize this file. Please try again.';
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
      description={'Add a structured summary to ' + lecture.title + '.'}
      onClose={close}
      footer={
        <>
          <CustomButton variant="secondary" onClick={close}>Close</CustomButton>
          {isWorking ? (
            <CustomButton variant="secondary" onClick={() => request.current?.abort()}>
              Stop
            </CustomButton>
          ) : (
            <CustomButton variant="primary" onClick={() => void summarize()} disabled={!canSummarize}>
              Summarize
            </CustomButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <input
          ref={input}
          type="file"
          aria-label="Files to summarize"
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
          Up to 10 files. Word can be up to 200 MB, PDF and audio up to 50 MB, and video up to 2 GB per file.
          Keyleaf extracts video audio on this computer and sends only the audio to Keyleaf AI.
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
                  <span className="break-all font-medium">{item.file.name}</span>
                  <span
                    role={error ? 'alert' : undefined}
                    className={error ? 'text-[var(--danger-text)]' : 'text-[var(--text-secondary)]'}
                  >
                    {stage ?? (item.saved ? 'Added to notes' : error ?? (isWorking ? 'Waiting' : 'Ready'))}
                    {percent !== null ? ' · ' + percent + '%' : null}
                  </span>
                  {stage ? (
                    <div
                      role="progressbar"
                      aria-label={stage + ': ' + item.file.name}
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
            ? PROGRESS_LABELS[progress.stage] + ': ' + files[activeIndex]?.file.name
            : savedCount > 0 ? savedCount + ' added to notes.' : ''}
        </div>
      </div>
    </CustomDialog>
  );
}
