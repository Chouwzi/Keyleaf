// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Lecture, NoteBlock } from '../bridge-client/types';
import type { TranscriptCue } from '../shared/noteFormatting';
import { ExportShareModal } from './ExportShareModal';

const lecture: Lecture = { id: 'lecture', courseId: 'course', title: 'Notes', startedAt: 1, endedAt: 2500,
  durationMs: 2500, audioPath: '', status: 'COMPLETED' };
const contactNote: NoteBlock = { id: 'contact', lectureId: lecture.id, sortKey: 'a1', type: 'paragraph',
  contentMd: 'Contact name@example.com', codeLang: null, calloutKind: null, audioStartMs: 0, audioEndMs: 0,
  status: 'stable', supersededBy: null, revision: 1, updatedAt: 1 };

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
        lecture={lecture} blocks={[contactNote]} hasSavedAudio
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
    const audioOption = () => buttons().find((button) => button.textContent?.includes('Audio Track'))!;
    const toggle = (label: string) => act(() => buttons().find((button) => button.textContent === label)!.click());
    expect(audioOption().textContent).toContain('Full recording');
    toggle('Hide sensitive details');
    expect(audioOption().disabled).toBe(true);
    expect(option().disabled).toBe(true);
    expect(option().textContent).toContain('Blocked by Privacy Check');
    expect(downloadButton()).toBeUndefined();
    toggle('Show sensitive details');
    expect(audioOption().textContent).toContain('Full recording');
    expect(option().disabled).toBe(false);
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
