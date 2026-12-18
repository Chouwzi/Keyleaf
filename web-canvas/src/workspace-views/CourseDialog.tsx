import { useEffect, useId, useRef, useState } from 'react';
import type { Course } from '../bridge-client/types';
import {
  ColorPicker,
  CustomButton,
  CustomDialog,
  CustomInput,
  Icon,
  Popover,
  Tooltip,
} from '../ui-primitives';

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
  const [customColorOpen, setCustomColorOpen] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const customColorBtnRef = useRef<HTMLButtonElement | null>(null);
  const colorPickerId = useId();

  useEffect(() => {
    if (!open) {
      setCustomColorOpen(false);
      return;
    }
    setTitle(editingCourse?.title ?? '');
    setColorHex(editingCourse?.colorHex ?? COURSE_SWATCHES[0].hex);
    setKeywords(editingCourse?.glossaryHint ?? '');
    setNameError(undefined);
    setCustomColorOpen(false);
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
          <div
            role="radiogroup"
            aria-label="Course color"
            className="flex flex-wrap items-center gap-1.5 select-none"
            style={{ caretColor: 'transparent' }}
          >
            {COURSE_SWATCHES.map((swatch) => {
              const selected = swatch.hex.toLowerCase() === colorHex.toLowerCase();
              return (
                <Tooltip key={swatch.hex} content={swatch.label} placement="top">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={swatch.label}
                    onClick={() => {
                      setColorHex(swatch.hex);
                      setCustomColorOpen(false);
                    }}
                    className="kl-swatch-trigger inline-flex size-11 min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 focus:outline-none focus-visible:outline-none"
                  >
                    <span
                      className="kl-swatch-dot inline-flex size-8 items-center justify-center rounded-full"
                      style={{
                        backgroundColor: swatch.hex,
                        color: '#ffffff',
                        boxShadow: selected
                          ? `0 0 0 2px var(--bg-elevated), 0 0 0 4px ${swatch.hex}`
                          : undefined,
                      }}
                    >
                      {selected ? <Icon name="check" size={16} /> : null}
                    </span>
                  </button>
                </Tooltip>
              );
            })}

            {(() => {
              const isCustomCourseColor = !COURSE_SWATCHES.some(
                (swatch) => swatch.hex.toLowerCase() === colorHex.toLowerCase(),
              );
              return (
                <Tooltip content="Custom color" placement="top" disabled={customColorOpen}>
                  <button
                    ref={customColorBtnRef}
                    type="button"
                    aria-label="Custom course color"
                    aria-haspopup="dialog"
                    aria-expanded={customColorOpen}
                    aria-controls={customColorOpen ? colorPickerId : undefined}
                    onClick={() => setCustomColorOpen((prev) => !prev)}
                    className="kl-swatch-trigger inline-flex size-11 min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 focus:outline-none focus-visible:outline-none"
                  >
                    <span
                      className="kl-swatch-dot kl-swatch-rainbow inline-flex size-8 items-center justify-center rounded-full"
                      style={{
                        color: '#ffffff',
                        boxShadow: isCustomCourseColor
                          ? `inset 0 0 0 1px rgba(15, 23, 42, 0.08), 0 0 0 2px var(--bg-elevated), 0 0 0 4px ${colorHex}`
                          : 'inset 0 0 0 1px rgba(15, 23, 42, 0.1)',
                      }}
                    >
                      {isCustomCourseColor ? <Icon name="check" size={16} /> : null}
                    </span>
                  </button>
                </Tooltip>
              );
            })()}
          </div>

          <Popover
            id={colorPickerId}
            open={open && customColorOpen}
            onClose={() => setCustomColorOpen(false)}
            anchorRef={customColorBtnRef}
            ariaLabel="Course Color Picker"
            align="center"
            placement="top"
            focusFirst
            showArrow
            floating
            className="w-auto p-3.5"
          >
            <ColorPicker
              value={colorHex}
              onChange={(hex) => setColorHex(hex)}
              showAlpha={false}
            />
          </Popover>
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
