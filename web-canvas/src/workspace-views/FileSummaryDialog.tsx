import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { sanitizeImportedAudioFilename } from '../bridge-client/audioImportValidation';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/translations';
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
import { CustomButton, CustomDialog, CustomSelect, Icon } from '../ui-primitives';
import { localizeFileImportError } from './fileImportMessages';
import { sanitizePlainError } from './plainErrors';

interface SelectedFile {
  file: File;
  displayName: string;
  saved: boolean;
  error: string | null;
}

type ImportDestination = { id: string; title: string };

type FileSummaryDialogProps = {
  onClose: () => void;
} & (
  | { importLectureFile: LectureFileImporter; lecture: ImportDestination }
  | { importCourseFile: CourseFileImporter; course: ImportDestination; courses?: readonly ImportDestination[] }
);

const PROGRESS_LABELS: Record<FileSummaryProgress['stage'], TranslationKey> = {
  uploading: 'fileImport.uploading',
  preparing: 'fileImport.preparing',
  extracting: 'fileImport.extracting',
  summarizing: 'fileImport.summarizing',
  switchingModel: 'fileImport.switchingModel',
  saving: 'fileImport.saving',
};

export function FileSummaryDialog(props: FileSummaryDialogProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const coursePickerId = useId();
  const { onClose } = props;
  const isCourseImport = 'course' in props;
  const courses = isCourseImport ? props.courses : undefined;
  const [selectedCourseId, setSelectedCourseId] = useState(isCourseImport ? props.course.id : '');
  const destination = isCourseImport
    ? courses ? courses.find(({ id }) => id === selectedCourseId) : props.course
    : props.lecture;
  const importFile = isCourseImport ? props.importCourseFile : props.importLectureFile;
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [tooManyFiles, setTooManyFiles] = useState(false);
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
  const canImport = Boolean(destination) && files.some((item) => !item.saved && !validateSummaryFile(item.file));

  const selectFiles = (selected: File[]) => {
    setTooManyFiles(selected.length > MAX_SUMMARY_FILES);
    setFiles(selected.slice(0, MAX_SUMMARY_FILES).map((file) => ({
      file, displayName: sanitizeImportedAudioFilename(file.name), saved: false, error: validateSummaryFile(file),
    })));
  };

  const importFiles = async () => {
    if (request.current || !destination) return;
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
      title={t('export.importFileVideo')}
      description={destination
        ? t(isCourseImport ? 'fileImport.courseDescription' : 'fileImport.lectureDescription', { name: destination.title })
        : t('fileImport.chooseCourse')}
      onClose={close}
      closeLabel={t('common.close')}
      footer={
        <>
          <CustomButton variant="secondary" onClick={close}>{t('common.close')}</CustomButton>
          {isWorking ? (
            <CustomButton variant="secondary" onClick={() => request.current?.abort()}>
              {t('fileImport.stop')}
            </CustomButton>
          ) : (
            <CustomButton variant="primary" onClick={() => void importFiles()} disabled={!canImport}>
              {t(isCourseImport ? 'home.importFile' : 'fileImport.summarize')}
            </CustomButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {courses && (courses.length > 1 || !destination) ? (
          <CustomSelect
            id={coursePickerId}
            label={t('fileImport.targetCourse')}
            placeholder={t('fileImport.chooseCourse')}
            options={courses.map(({ id, title }) => ({ value: id, label: title }))}
            value={selectedCourseId}
            onChange={setSelectedCourseId}
            disabled={isWorking || savedCount > 0}
          />
        ) : null}
        <input
          ref={input}
          type="file"
          aria-label={t(isCourseImport ? 'fileImport.inputCourse' : 'fileImport.inputLecture')}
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
          {t('fileImport.chooseFiles')}
        </CustomButton>
        <p className="m-0 text-sm text-[var(--text-secondary)]">
          {t('fileImport.limits', { count: MAX_SUMMARY_FILES })}
          {' '}{t(isCourseImport ? 'fileImport.courseHint' : 'fileImport.lectureHint')}
        </p>
        {tooManyFiles ? (
          <p role="alert" className="m-0 text-sm text-[var(--danger-text)]">
            {t('fileImport.tooManyFiles', { count: MAX_SUMMARY_FILES })}
          </p>
        ) : null}
        {files.length ? (
          <ul className="m-0 list-none divide-y divide-[var(--border-hairline)] p-0">
            {files.map((item, index) => {
              const activeProgress = activeIndex === index ? progress : null;
              const stage = activeProgress ? t(PROGRESS_LABELS[activeProgress.stage]) : undefined;
              const percent = activeProgress && 'percent' in activeProgress ? activeProgress.percent : null;
              const error = !activeProgress && item.error
                ? localizeFileImportError(i18n, item.error,
                  isCourseImport ? 'fileImport.importFailed' : 'fileImport.summaryFailed')
                : null;
              return (
                <li key={index} className="flex flex-col gap-1 py-2 text-sm">
                  <span className="break-all font-medium">{item.displayName}</span>
                  <span
                    role={error ? 'alert' : undefined}
                    className={error ? 'text-[var(--danger-text)]' : 'text-[var(--text-secondary)]'}
                  >
                    {stage ?? (item.saved ? t(isCourseImport ? 'fileImport.imported' : 'fileImport.addedToNotes')
                      : error ?? t(isWorking ? 'fileImport.waiting' : 'fileImport.ready'))}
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
            ? t(PROGRESS_LABELS[progress.stage]) + ': ' + files[activeIndex]?.displayName
            : savedCount > 0 ? t(isCourseImport ? 'fileImport.importedCount' : 'fileImport.addedCount', { count: savedCount }) : ''}
        </div>
      </div>
    </CustomDialog>
  );
}
