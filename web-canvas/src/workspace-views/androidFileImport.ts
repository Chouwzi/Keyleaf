import type { HostRuntime, NotebookImportAudioPayload, NotebookImportAudioResult } from '../bridge-client';
import { readFileSummaryProgress, type FileSummaryProgress } from '../shared/fileSummary';
import type { NativeFileImport } from './FileSummaryDialog';

export function androidFileImport(runtime: HostRuntime, courseId: string, lectureId?: string): NativeFileImport {
  const target = { courseId, ...(lectureId ? { lectureId } : {}) };
  const timeout = { timeoutMs: 30 * 60_000 };

  return {
    async chooseFiles() {
      const reply = await runtime.submit<'notebook.importAudio', NotebookImportAudioResult>(
        'notebook.importAudio', { ...target, selection: 'pick' }, timeout,
      );
      if (!reply.ok) throw new Error('Could not open the file picker.');
      return reply.data?.files ?? [];
    },
    importFile: (file, signal, onProgress) => runAndroidImport(runtime,
      { ...target, selection: 'import', selectionId: file.selectionId }, signal, onProgress),
  };
}

export async function runAndroidImport(
  runtime: HostRuntime,
  request: NotebookImportAudioPayload,
  signal: AbortSignal,
  onProgress: (progress: FileSummaryProgress) => void,
): Promise<void> {
  signal.throwIfAborted();
  let finished = false;
  let timer: ReturnType<typeof setTimeout>;
  let previous = '';
  const poll = async () => {
    try {
      const reply = await runtime.submit<'notebook.importAudio', NotebookImportAudioResult>(
        'notebook.importAudio', { ...request, selection: 'progress' }, { timeoutMs: 4_000 },
      );
      const progress = reply.ok ? readFileSummaryProgress(reply.data?.progress) : null;
      if (!finished && !signal.aborted && progress) {
        const current = JSON.stringify(progress);
        if (current !== previous) onProgress(progress);
        previous = current;
      }
    } catch {
      // The import supplies its own terminal result even if a status check fails.
    } finally {
      if (!finished && !signal.aborted) timer = setTimeout(() => void poll(), 500);
    }
  };
  const cancel = () => {
    void runtime.submit('notebook.importAudio', { ...request, selection: 'cancel' }).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  timer = setTimeout(() => void poll(), 200);
  try {
    const reply = await runtime.submit<'notebook.importAudio', NotebookImportAudioResult>(
      'notebook.importAudio', request, { timeoutMs: 11 * 60_000 },
    );
    signal.throwIfAborted();
    if (!reply.ok) throw new Error(reply.error?.userMessage ?? 'Could not import this file. Please try again.');
    if (!reply.data?.lectureId) throw new Error('Could not import this file. Please try again.');
  } finally {
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
