import { useEffect, useRef, useState } from 'react';
import type { HostRuntime, Lecture } from '../bridge-client';
import type { FileSummaryProgress } from '../shared/fileSummary';
import { CustomButton } from '../ui-primitives/CustomButton';
import { labelForProgress } from './FileSummaryDialog';
import { runAndroidImport } from './androidFileImport';

interface AndroidSavedAudioActionsProps {
  lecture: Lecture;
  runtime: HostRuntime;
  playerOpen: boolean;
  hasSummary: boolean;
  onPlay: () => void;
}

export function AndroidSavedAudioActions({
  lecture, runtime, playerOpen, hasSummary, onPlay,
}: AndroidSavedAudioActionsProps) {
  const [progress, setProgress] = useState<FileSummaryProgress | null>(null);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function summarize() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setProgress({ stage: 'preparing' });
    try {
      await runAndroidImport(runtime, {
        courseId: lecture.courseId, lectureId: lecture.id,
        selection: 'summarizeSaved', selectionId: 'saved:' + lecture.id,
      }, controller.signal, setProgress);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : 'Could not summarize the audio. Try again.');
      }
    } finally {
      request.current = null;
      setProgress(null);
    }
  }

  const percent = progress && 'percent' in progress ? progress.percent : null;
  const stage = progress && labelForProgress(progress, true);
  if (playerOpen && hasSummary && !progress && !error) return null;
  return (
    <div className="mb-3 flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {!playerOpen ? <CustomButton variant="secondary" onClick={onPlay}>Play audio</CustomButton> : null}
        {progress ? (
          <CustomButton variant="secondary" onClick={() => request.current?.abort()}>Stop</CustomButton>
        ) : !hasSummary ? (
          <CustomButton variant="secondary" onClick={() => void summarize()}>Summarize audio</CustomButton>
        ) : null}
      </div>
      {stage ? (
        <div role="status" className="flex flex-col gap-1 text-sm text-[var(--text-secondary)]">
          <span>{stage}{percent == null ? null : ' · ' + percent + '%'}</span>
          <progress className="h-1.5 w-full accent-[var(--accent)]"
            aria-label={stage} max={100} value={percent ?? undefined} />
        </div>
      ) : null}
      {error ? <p role="alert" className="m-0 text-sm text-[var(--danger-text)]">{error}</p> : null}
    </div>
  );
}
