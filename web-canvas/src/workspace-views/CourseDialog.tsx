import { useEffect, useRef, useState } from 'react';
import type { Course } from '../bridge-client/types';
import { CustomButton, CustomDialog, CustomInput, Icon } from '../ui-primitives';

export const COURSE_SWATCHES = [
  { hex: '#2563EB', label: 'Blue' },
  { hex: '#0F766E', label: 'Teal' },
  { hex: '#B45309', label: 'Amber' },
  { hex: '#E11D48', label: 'Rose' },
  { hex: '#64748B', label: 'Slate' },
  { hex: '#5B53EB', label: 'Indigo' },
] as const;

export interface CourseDialogProps {
  open: boolean;
  editingCourse: Course | null;
  onClose: () => void;
  onSave: (input: {
    id?: string | null;
    title: string;
    colorHex: string;
    glossaryHint: string;
  }) => void;
}

export function CourseDialog({
  open,
  editingCourse,
  onClose,
  onSave,
}: CourseDialogProps) {
  const [title, setTitle] = useState('');
  const [colorHex, setColorHex] = useState<string>(COURSE_SWATCHES[0].hex);
  const [keywords, setKeywords] = useState('');
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(editingCourse?.title ?? '');
    setColorHex(editingCourse?.colorHex ?? COURSE_SWATCHES[0].hex);
    setKeywords(editingCourse?.glossaryHint ?? '');
    setNameError(undefined);
  }, [open, editingCourse]);

  const handleSubmit = () => {
    const trimmed = title.trim();
    if (!trimmed) {
      setNameError('Enter a course name');
      nameInputRef.current?.focus();
      return;
    }
    onSave({
      id: editingCourse?.id ?? null,
      title: trimmed,
      colorHex,
      glossaryHint: keywords.trim(),
    });
    onClose();
  };

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title={editingCourse ? 'Edit Course' : 'New Course'}
      initialFocusRef={nameInputRef}
      footer={
        <>
          <CustomButton variant="secondary" onClick={onClose}>
            Cancel
          </CustomButton>
          <CustomButton variant="primary" onClick={handleSubmit}>
            {editingCourse ? 'Save' : 'Create Course'}
          </CustomButton>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit();
        }}
      >
        <CustomInput
          ref={nameInputRef}
          id="course-name-input"
          label="Course Name"
          placeholder="e.g. Data Structures"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            if (nameError) setNameError(undefined);
          }}
          error={nameError}
        />

        <div className="flex flex-col gap-1.5">
          <span
            className="text-[14px] font-medium leading-[1.4]"
            style={{ color: 'var(--text-primary)' }}
          >
            Color
          </span>
          <div role="radiogroup" aria-label="Course color" className="flex flex-wrap items-center gap-2">
            {COURSE_SWATCHES.map((swatch) => {
              const selected = swatch.hex.toLowerCase() === colorHex.toLowerCase();
              return (
                <button
                  key={swatch.hex}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={swatch.label}
                  onClick={() => setColorHex(swatch.hex)}
                  className="inline-flex size-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-full transition-transform duration-150 active:scale-95"
                  style={{
                    backgroundColor: swatch.hex,
                    color: '#ffffff',
                    outline: selected ? '2px solid var(--accent-text)' : 'none',
                    outlineOffset: '2px',
                  }}
                >
                  {selected ? <Icon name="check" size={18} /> : null}
                </button>
              );
            })}
          </div>
        </div>

        <CustomInput
          id="course-keywords-input"
          label="Topic Keywords"
          placeholder="e.g. AVL tree, Big-O, pointer"
          helperText="Optional words or terms used in this class, separated by commas."
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
        />
      </form>
    </CustomDialog>
  );
}
