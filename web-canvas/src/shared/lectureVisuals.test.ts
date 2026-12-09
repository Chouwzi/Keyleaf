import { expect, it } from 'vitest';
import { makeLectureVisual, mergeSlideVocabulary, readVisualResult, visualFormat, visualPage } from './lectureVisuals';

it('retains existing glossary entries, deduplicates and rejects markup', () => {
  expect(mergeSlideVocabulary('Path, Hash table', [' path ', 'Đồ thị', 'Hash Table', 'Weighted   graph', '<b>Test</b>']))
    .toBe('Path, Hash table\nĐồ thị, Weighted graph');
  expect(mergeSlideVocabulary('a'.repeat(2_000), ['New term'])).toBe('a'.repeat(2_000));
});

it('keeps extracted code indentation and validates page numbers', () => {
  expect(readVisualResult({ overview: 'function f() {\r\n  return 42;\r\n}', points: ['javascript'] }, 'code'))
    .toEqual({ overview: 'function f() {\n  return 42;\n}', points: ['javascript'] });
  expect(readVisualResult({ overview: '', points: [] }, 'formula')).toBeNull();
  expect(visualPage('2')).toBe(2);
  expect(visualPage('2.1')).toBeUndefined();
  expect(visualPage('1001')).toBeUndefined();
  expect(visualFormat('png', 'vocabulary')).toBeUndefined();
});

it('validates file signatures and saves a PDF or an image with the correct clock marker', async () => {
  const pdf = await makeLectureVisual(new File(['%PDF-1.4\n'], 'slides.pdf'), 'lecture', 1_214.9, true);
  expect(pdf).toMatchObject({ kind: 'pdf', collection: 'lecture', markers: [{ page: 1, atMs: 1_214 }] });
  expect(pdf.mimeType).toBe('application/pdf');
  const jpeg = await makeLectureVisual(new File([Uint8Array.of(255, 216, 255, 0)], 'board.jpg'), 'lecture', 4_800);
  expect(jpeg.mimeType).toBe('image/jpeg');
  await expect(makeLectureVisual(new File(['page'], 'fake.pdf'), 'lecture', 0, true)).rejects.toThrow('does not match');
  await expect(makeLectureVisual(new File(['<svg/>'], 'board.svg'), 'lecture', 0)).rejects.toThrow('PNG, JPEG, or WebP');
});
