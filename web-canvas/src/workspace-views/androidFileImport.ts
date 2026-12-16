import type { HostRuntime, NotebookImportAudioResult } from '../bridge-client';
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
    async importFile(file, signal) {
      signal.throwIfAborted();
      const cancel = () => {
        void runtime.submit('notebook.importAudio', {
          ...target, selection: 'cancel', selectionId: file.selectionId,
        }).catch(() => undefined);
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const reply = await runtime.submit<'notebook.importAudio', NotebookImportAudioResult>(
          'notebook.importAudio', { ...target, selection: 'import', selectionId: file.selectionId }, timeout,
        );
        signal.throwIfAborted();
        if (!reply.ok) {
          throw new Error(reply.error?.userMessage ?? 'Could not import this file. Please try again.');
        }
        if (!reply.data?.lectureId) throw new Error('Could not import this file. Please try again.');
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  };
}
