// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { CourseFileImporter, LectureFileImporter } from '../shared/fileSummary';
import { FileSummaryDialog } from './FileSummaryDialog';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement | undefined;

function mount(importLectureFile: LectureFileImporter): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(<FileSummaryDialog
    importLectureFile={importLectureFile}
    lecture={{ id: 'lecture-1', title: 'Session 1' }}
    onClose={() => {}}
  />));
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

function choose(dialog: HTMLElement, files: File[]): void {
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
}

function click(dialog: HTMLElement, label: string): void {
  const button = Array.from(dialog.querySelectorAll('button')).find((item) => item.textContent?.trim() === label);
  expect(button).toBeDefined();
  act(() => { button?.click(); });
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

it('shows the styled file selection error and summarizes at most ten files', async () => {
  const importer = vi.fn<LectureFileImporter>().mockResolvedValue(undefined);
  const dialog = mount(importer);
  choose(dialog, Array.from({ length: 11 }, (_, i) => new File(['pdf'], 'sample-' + i + '.pdf')));
  const alert = dialog.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe('Choose up to 10 files at a time.');
  expect(alert?.className).toContain('text-[var(--danger-text)]');
  click(dialog, 'Summarize');
  await act(async () => {});
  expect(importer).toHaveBeenCalledTimes(10);
  expect(dialog.textContent).toContain('10 added to notes.');
  expect(dialog.textContent).not.toContain('sample-10.pdf');
});

it('cancels the active import and leaves the waiting files unsent', async () => {
  let finish!: () => void;
  const importer = vi.fn<LectureFileImporter>().mockImplementation(async (_, __, ___, progress) => {
    progress?.({ stage: 'switchingModel' });
    await new Promise<void>((resolve) => { finish = resolve; });
  });
  const dialog = mount(importer);
  choose(dialog, [new File(['pdf'], 'first.pdf'), new File(['pdf'], 'second.pdf')]);
  click(dialog, 'Summarize');
  expect(dialog.textContent).toContain('Waiting');
  expect(dialog.querySelector('progress')?.getAttribute('aria-label')).toBe('Trying another Gemini model: first.pdf');
  click(dialog, 'Stop');
  expect(importer.mock.calls[0]?.[2].aborted).toBe(true);
  await act(async () => { finish(); });
  expect(importer).toHaveBeenCalledTimes(1);
  expect(dialog.textContent).not.toContain('Added to notes');
});

it('Home import accepts all four formats at their limits and rejects oversized files', async () => {
  const importer = vi.fn<CourseFileImporter>().mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(<FileSummaryDialog
    importCourseFile={importer}
    course={{ id: 'course-1', title: 'Course 1' }}
    onClose={() => {}}
  />));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const files = [
    ['handout.docx', 200 * 1024 * 1024],
    ['slides.pdf', 50_000_000],
    ['recording.mp3', 200 * 1024 * 1024],
    ['recording.mp4', 2 * 1024 * 1024 * 1024],
  ] as const;
  const makeFile = (name: string, size: number) => {
    const file = new File(['test'], name);
    Object.defineProperty(file, 'size', { value: size });
    return file;
  };
  choose(dialog, [...files.map(([name, size]) => makeFile(name, size)),
    ...files.map(([name, size]) => makeFile('oversized-' + name, size + 1))]);
  click(dialog, 'Import');
  await act(async () => {});
  expect(importer.mock.calls.map(([id, file]) => [id, file.name]))
    .toEqual(files.map(([name]) => ['course-1', name]));
  expect(dialog.textContent).toContain('4 imported.');
  expect(dialog.querySelectorAll('[role="alert"]')).toHaveLength(4);
});

it('keeps the Android file picker separate from confirmation in the shared dialog', async () => {
  const selection = { selectionId: 'android-selection', name: 'slides.pdf', size: 1024, type: 'application/pdf' };
  const chooseFiles = vi.fn().mockResolvedValue([selection]);
  let finishImport!: () => void;
  const importFile = vi.fn<NonNullable<Parameters<typeof FileSummaryDialog>[0]['nativeImport']>['importFile']>()
    .mockImplementation((_file, _signal, onProgress) => {
      onProgress({ stage: 'uploading', percent: 42 });
      return new Promise<void>((resolve) => { finishImport = resolve; });
    });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(<FileSummaryDialog lecture={{ id: 'lecture-1', title: 'Session 1' }}
    nativeImport={{ chooseFiles, importFile }} onClose={() => {}} />));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  click(dialog, 'Choose Files');
  await act(async () => {});
  expect(dialog.textContent).toContain('slides.pdf');
  expect(importFile).not.toHaveBeenCalled();
  click(dialog, 'Summarize');
  await act(async () => {});
  expect(importFile).toHaveBeenCalledWith(selection, expect.any(AbortSignal), expect.any(Function));
  expect(dialog.textContent).toContain('Uploading to Gemini · 42%');
  expect(dialog.querySelector('progress')?.value).toBe(42);
  await act(async () => finishImport());
  expect(dialog.textContent).toContain('1 added to notes.');
});
