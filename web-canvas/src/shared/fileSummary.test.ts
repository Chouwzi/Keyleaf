import { describe, expect, it } from 'vitest';
import {
  MAX_SUMMARY_FILE_BYTES,
  MAX_SUMMARY_PDF_BYTES,
  MAX_SUMMARY_VIDEO_BYTES,
  readFileSummary,
  readFileSummaryProgress,
  SUMMARY_FILE_SIZE_MESSAGE,
  SUMMARY_PDF_SIZE_MESSAGE,
  SUMMARY_VIDEO_SIZE_MESSAGE,
  summaryFileFormat,
  validateSummaryFile,
} from './fileSummary';

describe('validateSummaryFile', () => {
  it.each([
    ['lecture.PDF', '', MAX_SUMMARY_PDF_BYTES, SUMMARY_PDF_SIZE_MESSAGE],
    ['lecture.DOCX', '', MAX_SUMMARY_FILE_BYTES, SUMMARY_FILE_SIZE_MESSAGE],
    ['lecture.mp3', 'audio/mpeg', MAX_SUMMARY_FILE_BYTES, SUMMARY_FILE_SIZE_MESSAGE],
    ['meeting.webm', 'video/webm', MAX_SUMMARY_VIDEO_BYTES, SUMMARY_VIDEO_SIZE_MESSAGE],
    ['recording.webm', 'audio/webm', MAX_SUMMARY_FILE_BYTES, SUMMARY_FILE_SIZE_MESSAGE],
  ])('enforces the size boundary for %s', (name, type, size, message) => {
    expect(validateSummaryFile({ name, type, size })).toBeNull();
    expect(validateSummaryFile({ name, type, size: size + 1 })).toBe(message);
  });

  it('handles unsupported and empty files and distinguishes WebM audio from video', () => {
    expect(validateSummaryFile({ name: 'archive.zip', type: '', size: 1 })).toContain('supported');
    expect(validateSummaryFile({ name: 'lecture.pdf', type: '', size: 0 })).toBe('This file is empty.');
    expect(summaryFileFormat('webm', true)?.type).toBe('audio');
    expect(summaryFileFormat('webm', false)?.type).toBe('video');
  });
});

describe('summary response validation', () => {
  it('normalizes and bounds content and rejects malformed replies', () => {
    expect(readFileSummary({ overview: '  Notes \n from class ', points: ['  first   point ', ' '] }))
      .toEqual({ overview: 'Notes from class', points: ['first point'] });
    expect(readFileSummary({ overview: 'o'.repeat(4_001), points: Array(17).fill('p'.repeat(1_001)) }))
      .toEqual({ overview: 'o'.repeat(4_000), points: Array(16).fill('p'.repeat(1_000)) });
    expect(readFileSummary({ overview: ' ', points: [] })).toBeNull();
    expect(readFileSummary({ overview: 'Notes', points: [{}] })).toBeNull();
  });

  it('validates progress bounds without inventing a percentage', () => {
    expect(readFileSummaryProgress({ stage: 'extracting', percent: null })).toEqual({ stage: 'extracting', percent: null });
    expect(readFileSummaryProgress({ stage: 'uploading', percent: 100 })).toEqual({ stage: 'uploading', percent: 100 });
    expect(readFileSummaryProgress({ stage: 'switchingModel' })).toEqual({ stage: 'switchingModel' });
    expect(readFileSummaryProgress({ stage: 'copying', percent: 0 })).toEqual({ stage: 'copying', percent: 0 });
    expect(readFileSummaryProgress({ stage: 'extracting' })).toEqual({ stage: 'extracting', percent: null });
    for (const percent of [-1, 101, NaN, '10']) {
      expect(readFileSummaryProgress({ stage: 'uploading', percent })).toBeNull();
    }
    expect(readFileSummaryProgress({ stage: 'other' })).toBeNull();
  });
});
