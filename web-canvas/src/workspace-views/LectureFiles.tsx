import { useEffect, useState } from 'react';
import type { HostRuntime } from '../bridge-client';
import type { LectureFile } from '../bridge-client/types';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import { CustomButton, Icon, useToast } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

export function useLectureFiles(runtime: HostRuntime, lectureId: string | null, revision: number) {
  const [result, setResult] = useState<{ lectureId: string; files: LectureFile[] } | null>(null);
  useEffect(() => {
    if (!lectureId) return;
    let cancelled = false;
    void runtime.submit<'notebook.listMedia', { files: LectureFile[] }>(
      'notebook.listMedia',
      { lectureId },
    ).then((reply) => {
      if (!cancelled) setResult({ lectureId, files: reply.ok ? reply.data?.files ?? [] : [] });
    });
    return () => { cancelled = true; };
  }, [lectureId, revision, runtime]);
  return result?.lectureId === lectureId ? result.files : [];
}

type LectureFilesProps = Readonly<{
  runtime: HostRuntime;
  lectureId: string;
  files: readonly LectureFile[];
  canSummarize: boolean;
  isRecording: boolean;
  onSettings: () => void;
  onRefresh: () => void;
}>;

export function LectureFiles({
  runtime,
  lectureId,
  files,
  canSummarize,
  isRecording,
  onSettings,
  onRefresh,
}: LectureFilesProps) {
  const { pushToast } = useToast();
  const [summarizing, setSummarizing] = useState<string | null>(null);
  const [lastGeneratedFile, setLastGeneratedFile] = useState<string | null>(null);
  if (files.length === 0) return null;

  const open = async (file: LectureFile) => {
    const payload = { lectureId, mediaId: file.id };
    const reply = file.durationMs === null
      ? await runtime.submit('notebook.openMedia', payload)
      : await runtime.submit('playback.togglePlayPause', payload);
    if (!reply.ok) {
      pushToast({
        kind: 'error',
        title: 'Could not open file',
        description: sanitizePlainError(reply.error?.userMessage, 'Open the lecture and try again.'),
      });
    }
  };

  const summarize = async (fileId: string) => {
    if (summarizing) return;
    setSummarizing(fileId);
    try {
      const reply = await runtime.submit(
        'notebook.summarizeMedia',
        { lectureId, mediaId: fileId },
        { timeoutMs: 60 * 60_000 },
      );
      if (reply.ok) {
        setLastGeneratedFile(fileId);
        onRefresh();
        pushToast({ kind: 'success', title: 'File notes ready' });
      } else {
        pushToast({
          kind: 'error',
          title: 'Could not create file notes',
          description: sanitizePlainError(reply.error?.userMessage, 'Could not generate notes for this file.'),
        });
      }
    } finally {
      setSummarizing(null);
    }
  };

  return (
    <details className="mb-3 rounded-xl border border-[var(--border-hairline)] px-3" open>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-semibold">
        <Icon name="file-text" size={16} />
        <span className="flex-1">Imported files ({files.length})</span>
        <Icon name="chevron-down" size={16} />
      </summary>
      <ul className="m-0 list-none p-0">
        {files.map((file) => (
          <li key={file.id} className="border-t border-[var(--border-hairline)] py-2">
            <p className="m-0 break-words text-sm font-medium">{file.title}</p>
            {file.durationMs !== null ? (
              <p className="m-0 text-xs text-[var(--text-secondary)]">
                {formatExportTimestampMs(file.durationMs)}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 py-1">
              <CustomButton
                variant="secondary"
                visualSize="sm"
                disabled={file.durationMs !== null && isRecording}
                onClick={() => void open(file)}
              >
                {file.durationMs === null ? 'Open file' : 'Listen'}
              </CustomButton>
              {(file.canGenerateNotes ?? (file.durationMs !== null)) && !file.summary ? (
                <CustomButton
                  variant="secondary"
                  visualSize="sm"
                  disabled={summarizing !== null}
                  onClick={() => canSummarize ? void summarize(file.id) : onSettings()}
                >
                  {summarizing === file.id ? 'Generating notes...' : 'Generate notes'}
                </CustomButton>
              ) : null}
            </div>
            {file.summary ? (
              <details className="pb-2" open={file.id === lastGeneratedFile}>
                <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium">
                  Summary
                </summary>
                <p className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed">{file.summary}</p>
              </details>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
