import { CustomAlertDialog } from '../ui-primitives';

export type ConfirmDialogKind =
  | { type: 'end-lecture'; lectureId: string }
  | { type: 'delete-lecture'; lectureId: string; title: string }
  | { type: 'delete-lectures'; lectureIds: readonly string[] }
  | { type: 'delete-course'; courseId: string; title: string }
  | null;

export interface ConfirmDialogsProps {
  dialog: ConfirmDialogKind;
  onCancel: () => void;
  onConfirmEndLecture: (lectureId: string) => void;
  onConfirmDeleteLecture: (lectureId: string) => void;
  onConfirmDeleteLectures?: (lectureIds: readonly string[]) => void;
  onConfirmDeleteCourse: (courseId: string) => void;
}

export function ConfirmDialogs({
  dialog,
  onCancel,
  onConfirmEndLecture,
  onConfirmDeleteLecture,
  onConfirmDeleteLectures,
  onConfirmDeleteCourse,
}: ConfirmDialogsProps) {
  if (!dialog) return null;

  if (dialog.type === 'end-lecture') {
    return (
      <CustomAlertDialog
        open
        onCancel={onCancel}
        onConfirm={() => onConfirmEndLecture(dialog.lectureId)}
        title="End this lecture?"
        description="Recording will stop and any remaining notes will finish syncing. You can continue this lecture later."
        cancelLabel="Keep Recording"
        confirmLabel="End Lecture"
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
        title="Delete this lecture?"
        description="This permanently removes the notes and saved audio from this tablet."
        cancelLabel="Cancel"
        confirmLabel="Delete"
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
        title={`Delete ${count} sessions?`}
        description="This permanently removes their notes and saved audio from this device."
        cancelLabel="Cancel"
        confirmLabel={`Delete ${count}`}
        confirmVariant="danger"
      />
    );
  }

  return (
    <CustomAlertDialog
      open
      onCancel={onCancel}
      onConfirm={() => onConfirmDeleteCourse(dialog.courseId)}
      title="Delete this course?"
      description="This permanently removes the course and all its lectures from this tablet."
      cancelLabel="Cancel"
      confirmLabel="Delete"
      confirmVariant="danger"
    />
  );
}
