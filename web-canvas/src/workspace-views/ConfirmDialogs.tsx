import { useI18n } from '../i18n';
import { CustomAlertDialog } from '../ui-primitives';

export type ConfirmDialogKind =
  | { type: 'end-lecture'; lectureId: string }
  | { type: 'delete-lecture'; lectureId: string; title: string }
  | { type: 'delete-lectures'; lectureIds: readonly string[] }
  | { type: 'delete-course'; courseId: string; title: string }
  | { type: 'sign-out-pending-audio'; pendingCount: number }
  | null;

export interface ConfirmDialogsProps {
  dialog: ConfirmDialogKind;
  onCancel: () => void;
  onConfirmEndLecture: (lectureId: string) => void;
  onConfirmDeleteLecture: (lectureId: string) => void;
  onConfirmDeleteLectures?: (lectureIds: readonly string[]) => void;
  onConfirmDeleteCourse: (courseId: string) => void;
  onConfirmSignOut?: () => void;
}

export function ConfirmDialogs({
  dialog,
  onCancel,
  onConfirmEndLecture,
  onConfirmDeleteLecture,
  onConfirmDeleteLectures,
  onConfirmDeleteCourse,
  onConfirmSignOut,
}: ConfirmDialogsProps) {
  const { t } = useI18n();
  if (!dialog) return null;

  if (dialog.type === 'end-lecture') {
    return (
      <CustomAlertDialog
        open
        onCancel={onCancel}
        onConfirm={() => onConfirmEndLecture(dialog.lectureId)}
        title={t('confirm.endLectureTitle')}
        description={t('confirm.endLectureDesc')}
        cancelLabel={t('confirm.keepRecording')}
        confirmLabel={t('confirm.endLecture')}
        confirmVariant="danger"
      />
    );
  }

  if (dialog.type === 'delete-lecture') {
    return (
      <CustomAlertDialog
        open
        onCancel={onCancel}
        onConfirm={() => onConfirmDeleteLecture(dialog.lectureId)}
        title={t('confirm.deleteLectureTitle')}
        description={t('confirm.deleteLectureDesc')}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('confirm.delete')}
        confirmVariant="danger"
      />
    );
  }

  if (dialog.type === 'delete-lectures') {
    const count = dialog.lectureIds.length;
    return (
      <CustomAlertDialog
        open
        onCancel={onCancel}
        onConfirm={() => onConfirmDeleteLectures?.(dialog.lectureIds)}
        title={t('confirm.deleteSessionsTitle', { count })}
        description={t('confirm.deleteSessionsDesc')}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('confirm.deleteCount', { count })}
        confirmVariant="danger"
      />
    );
  }

  if (dialog.type === 'sign-out-pending-audio') {
    return (
      <CustomAlertDialog
        open
        onCancel={onCancel}
        onConfirm={() => onConfirmSignOut?.()}
        title={t('confirm.signOutPendingAudioTitle')}
        description={t('confirm.signOutPendingAudioDesc', { count: dialog.pendingCount })}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('common.signOut')}
        confirmVariant="danger"
      />
    );
  }

  return (
    <CustomAlertDialog
      open
      onCancel={onCancel}
      onConfirm={() => onConfirmDeleteCourse(dialog.courseId)}
      title={t('confirm.deleteCourseTitle')}
      description={t('confirm.deleteCourseDesc')}
      cancelLabel={t('common.cancel')}
      confirmLabel={t('confirm.delete')}
      confirmVariant="danger"
    />
  );
}
