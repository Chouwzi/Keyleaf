import { useCallback, useEffect, useRef, useState } from 'react';
import type { NativeBridge } from '../bridge-client';
import {
  MAX_SUMMARY_FILES,
  SUMMARY_FILE_ACCEPT,
  validateSummaryFile,
} from '../shared/fileSummary';
import { CustomButton, CustomDialog, Icon } from '../ui-primitives';

interface SelectedFile {
  file: File;
  saved: boolean;
  error: string | null;
}

interface FileSummaryDialogProps {
  bridge: NativeBridge;
  lecture: { id: string; title: string };
  onClose: () => void;
}

export function FileSummaryDialog({ bridge, lecture, onClose }: FileSummaryDialogProps) {
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [selectionError, setSelectionError] = useState('');
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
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
        let error: string | null = null;
        try {
          await bridge.importLectureFile(lecture.id, item.file, controller.signal);
        } catch (cause) {
          if (controller.signal.aborted) break;
          error = cause instanceof Error && cause.name !== 'TypeError'
            ? cause.message : 'Could not summarize this file. Please try again.';
        }
        setFiles((current) => current.map((entry, i) => i === index
          ? { ...entry, error, saved: error === null }
          : entry));
      }
    } finally {
      request.current = null;
      setActiveIndex(null);
    }
  };

  return (
    <CustomDialog
      open
      title="Up File and Video"
      description={'Add a Vietnamese summary to ' + lecture.title + '.'}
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
          Word, PDF, audio, or video. Up to 10 files, 50 MB each. Files are sent to Gemini for summarization.
        </p>
        {selectionError ? <p role="alert" className="m-0 text-sm">{selectionError}</p> : null}
        {files.length ? (
          <ul className="m-0 list-none divide-y divide-[var(--border-hairline)] p-0">
            {files.map((item, index) => (
              <li key={index} className="flex flex-col gap-0.5 py-2 text-sm">
                <span className="break-all font-medium">{item.file.name}</span>
                <span
                  role={item.error && activeIndex !== index ? 'alert' : undefined}
                  className={item.error && activeIndex !== index
                    ? 'text-[var(--danger-text)]' : 'text-[var(--text-secondary)]'}
                >
                  {activeIndex === index ? 'Summarizing…' : item.saved ? 'Added to notes' : item.error ?? 'Ready'}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <div role="status" className="text-sm text-[var(--text-secondary)]">
          {isWorking ? 'Gemini is reading your file.' : savedCount > 0 ? savedCount + ' added to notes.' : ''}
        </div>
      </div>
    </CustomDialog>
  );
}
