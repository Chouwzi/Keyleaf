import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FILE_SUMMARY_PATH, FILE_SUMMARY_STREAM } from '../../shared/fileSummary';
import { summarizeFileAsNotes } from './pcFileSummary';

class TestUpload {
  static current: TestUpload;
  constructor() { TestUpload.current = this; }
  readonly open = vi.fn();
  readonly setRequestHeader = vi.fn();
  readonly send = vi.fn();
  readonly getResponseHeader = vi.fn(() => FILE_SUMMARY_STREAM);
  readonly upload = { onprogress: null as ((event: ProgressEvent) => void) | null, onload: null as (() => void) | null };
  status = 200;
  responseText = '';
  onprogress?: () => void;
  onload?: () => void;
  onabort?: () => void;
  onloadend?: () => void;
  readonly abort = vi.fn(() => { this.onabort?.(); this.onloadend?.(); });

  append(text: string): void {
    this.responseText += text;
    this.onprogress?.();
  }

  complete(): void {
    this.onload?.();
    this.onloadend?.();
  }
}

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => vi.stubGlobal('window', { location: new URL('http://127.0.0.1:5173') }));

const sample = () => new File(['media'], 'lecture.PDF', { type: 'application/pdf' });
const stream = (value: unknown) => JSON.stringify(value) + '\n';

it('never opens a file upload on a hosted origin', async () => {
  vi.stubGlobal('window', { location: new URL('https://app.keyleaf.example') });
  const upload = vi.fn();
  vi.stubGlobal('XMLHttpRequest', upload);
  await expect(summarizeFileAsNotes(sample(), new AbortController().signal))
    .rejects.toThrow('Open the local Keyleaf web app to summarize this file.');
  expect(upload).not.toHaveBeenCalled();
});

it('reads split NDJSON events, suppresses stale stages, and saves summary text as escaped Markdown', async () => {
  vi.stubGlobal('XMLHttpRequest', TestUpload);
  const onProgress = vi.fn();
  const pending = summarizeFileAsNotes(sample(), new AbortController().signal, onProgress);
  const xhr = TestUpload.current;
  expect(xhr.open).toHaveBeenCalledWith('POST', FILE_SUMMARY_PATH);
  expect(xhr.setRequestHeader).toHaveBeenCalledWith('X-Keyleaf-File-Extension', 'pdf');
  const stage = stream({ type: 'progress', progress: { stage: 'summarizing' } });
  xhr.append(stage.slice(0, 10));
  expect(onProgress).not.toHaveBeenCalled();
  xhr.append(stage.slice(10));
  xhr.upload.onload?.();
  xhr.append(stream({ type: 'progress', progress: { stage: 'switchingModel' } }));
  xhr.append(stream({ type: 'result', summary: { overview: '[source](https://example.com)', points: ['**plain**'] } }));
  xhr.complete();
  expect(onProgress.mock.calls).toEqual([[{ stage: 'summarizing' }], [{ stage: 'switchingModel' }]]);
  expect((await pending).filter((op) => op.kind === 'append').map(({ contentMd }) => contentMd)).toEqual([
    'Summary: lecture.PDF', '&#91;source&#93;(https://example.com)', '- &#42;&#42;plain&#42;&#42;',
  ]);
});

it('rejects malformed response events even if a later event appears to succeed', async () => {
  vi.stubGlobal('XMLHttpRequest', TestUpload);
  const pending = summarizeFileAsNotes(sample(), new AbortController().signal);
  const xhr = TestUpload.current;
  xhr.append(stream({ type: 'error', error: null }));
  xhr.append(stream({ type: 'result', summary: { overview: 'Possible output', points: [] } }));
  xhr.complete();
  await expect(pending).rejects.toThrow('Could not summarize this file.');
});

it('aborts the network upload and rejects with the original cancel reason', async () => {
  vi.stubGlobal('XMLHttpRequest', TestUpload);
  const controller = new AbortController();
  const pending = summarizeFileAsNotes(sample(), controller.signal);
  const xhr = TestUpload.current;
  const reason = new DOMException('Stopped', 'AbortError');
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(xhr.abort).toHaveBeenCalledOnce();
});
