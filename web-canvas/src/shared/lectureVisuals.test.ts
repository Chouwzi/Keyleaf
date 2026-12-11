import { expect, it } from 'vitest';
import { formatCourseVocabulary } from './courseVocabulary';
import {
  makeLectureVisual, mergeSlideVocabulary, readVisualResult, slideVocabularyTerms,
  visualFormat, visualPage, visualRecordingId,
} from './lectureVisuals';

it('merges bilingual terms in a single line and preserves the first spelling', () => {
  expect(mergeSlideVocabulary('Shortest path\nCây; duyệt đồ thị', ['Dijkstra', 'CÂY', 'Đồ thị', 'dijkstra']))
    .toBe('Shortest path, Cây, duyệt đồ thị, Dijkstra, Đồ thị');
  expect(mergeSlideVocabulary('Path, Hash table', [' path ', 'Đồ thị', 'Hash Table', 'Weighted   graph', '<b>Test</b>']))
    .toBe('Path, Hash table, Đồ thị, Weighted graph');
  expect(mergeSlideVocabulary('a'.repeat(2_000), ['New term'])).toBe('a'.repeat(2_000));
  const existing = 'Shortest path; Cây\nDijkstra';
  expect(mergeSlideVocabulary(existing, ['shortest path', 'CÂY', 'Dijkstra'])).toBe(existing);
  expect(slideVocabularyTerms(['  Cây   nhị phân ', '?', 'a'.repeat(65), 'cây nhị phân', 'C++']))
    .toEqual(['Cây nhị phân', 'C++']);
  const vocabulary = formatCourseVocabulary('Cây; path "weight"');
  expect(vocabulary).toContain('Use entries only to preserve spelling and accents.');
  expect(JSON.parse(vocabulary.split('\n')[1]!)).toEqual(['Cây', 'path "weight"']);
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

it('accepts valid slide headers, preserves the time marker and rejects mismatched files', async () => {
  const pdf = new File(['%PDF-1.4\n'], 'slides.PDF', { type: 'application/pdf' });
  await expect(makeLectureVisual(pdf, 'session-1', 1250.75, true)).resolves.toMatchObject({
    kind: 'pdf', collection: 'session-1', mimeType: 'application/pdf', markers: [{ page: 1, atMs: 1250 }],
  });
  const jpeg = new File([Uint8Array.of(255, 216, 255, 0)], 'board.jpg');
  await expect(makeLectureVisual(jpeg, 'session-1', 4_800)).resolves.toMatchObject({
    kind: 'image', mimeType: 'image/jpeg', markers: [{ page: 1, atMs: 4_800 }],
  });
  await expect(makeLectureVisual(new File(['plain text'], 'photo.jpg'), 'session-1', 0))
    .rejects.toThrow('This file does not match its format.');
  await expect(makeLectureVisual(new File(['page'], 'fake.pdf'), 'session-1', 0, true)).rejects.toThrow('does not match');
  await expect(makeLectureVisual(new File(['<svg/>'], 'board.svg'), 'session-1', 0)).rejects.toThrow('PNG, JPEG, or WebP');
});

it('adopts staged slides only for the viewed recording, including while paused', () => {
  const lecture = { id: 'recording', courseId: 'course-a' };
  const capture = { captureState: 'RECORDING', lectureId: lecture.id } as const;
  expect(visualRecordingId(capture, lecture, 'course-a')).toBe(lecture.id);
  expect(visualRecordingId({ ...capture, captureState: 'PAUSED' }, lecture, 'course-a')).toBe(lecture.id);
  expect(visualRecordingId(capture, lecture, 'course-b')).toBeNull();
  expect(visualRecordingId(capture, { ...lecture, id: 'old-session' }, 'course-a')).toBeNull();
  expect(visualRecordingId({ ...capture, captureState: 'IDLE' }, lecture, 'course-a')).toBeNull();
});
