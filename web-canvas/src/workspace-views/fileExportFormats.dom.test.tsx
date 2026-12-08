// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Lecture } from '../bridge-client/types';
import type { TranscriptCue } from '../shared/noteFormatting';
import { ExportShareModal } from './ExportShareModal';

const lecture: Lecture = { id: 'lecture', courseId: 'course', title: 'Notes', startedAt: 1, endedAt: 2500,
  durationMs: 2500, audioPath: '', status: 'COMPLETED' };

it.each(['vtt', 'srt'] as const)('downloads %s from supplied transcript cues', async (format) => {
  const reactGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const actEnv = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
  reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:captions');
  const clicks: string[] = [];
  vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicks.push(this.download);
  });
  try {
    const onClose = vi.fn();
    const onExportBridge = vi.fn();
    const render = (subtitleCues: readonly TranscriptCue[]) => act(() => root.render(
      <ExportShareModal open isCompact={false} course={null}
        lecture={lecture} blocks={[]} hasSavedAudio={false}
        subtitleCues={subtitleCues} onClose={onClose} onExportBridge={onExportBridge} />,
    ));
    render([
      { startMs: 1000, endMs: 750, text: 'Invalid timing' },
      { startMs: 750, endMs: 2400, text: '  ' },
    ]);
    const buttons = () => Array.from(document.querySelectorAll('button'));
    const option = () => buttons().find((button) => button.textContent?.includes(`Captions (.${format})`))!;
    const downloadButton = () => buttons().find((button) => button.textContent === 'Download Captions')!;
    expect(option().textContent).toContain('Needs a saved transcript');
    act(() => option().click());
    expect(downloadButton().disabled).toBe(true);
    render([{ startMs: 750, endMs: 2400, text: 'Lời nói gốc', speaker: 'An' }]);
    expect(option().textContent).toContain('Timed captions');
    expect(downloadButton().disabled).toBe(false);
    act(() => downloadButton().click());
    expect(clicks).toEqual([`notes.${format}`]);
    const blob = createUrl.mock.calls[0]?.[0] as Blob;
    const contents = await blob.text();
    expect(contents).toContain('An: Lời nói gốc');
    expect(contents).toContain(format === 'vtt' ? '00:00:00.750 --> 00:00:02.400' : '00:00:00,750 --> 00:00:02,400');
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = actEnv;
    container.remove();
  }
});
