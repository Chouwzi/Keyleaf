import { useEffect, useMemo, useState } from 'react';
import type { HostRuntime } from '../bridge-client';
import { formatTimestampMs } from '../living-editor';
import { CustomButton } from '../ui-primitives';

interface LectureAudio {
  id: string;
  title: string;
  durationMs: number;
  noteIds?: string[];
}

const NO_ATTACHMENTS: LectureAudio[] = [];

export function useAndroidLectureAudio(runtime: HostRuntime, lectureId: string | null, generation: number) {
  const [loaded, setLoaded] = useState<{ lectureId: string; generation: number; tracks: LectureAudio[] }>();
  useEffect(() => {
    if (!lectureId) return;
    let current = true;
    void runtime.submit<'notebook.listMedia', { files: LectureAudio[] }>('notebook.listMedia', { lectureId })
      .then((reply) => {
        if (!current || !reply.ok) return;
        const tracks = (reply.data?.files ?? []).filter((file) => file.durationMs > 0);
        setLoaded({ lectureId, generation, tracks });
      }).catch(() => undefined);
    return () => { current = false; };
  }, [runtime, lectureId, generation]);
  const tracks = loaded?.lectureId === lectureId ? loaded.tracks : NO_ATTACHMENTS;
  const mediaByBlock = useMemo(() => new Map(tracks.flatMap((track) =>
    (track.noteIds ?? []).map((blockId) => [blockId, track.id] as const),
  )), [tracks]);
  return { tracks, mediaByBlock, ready: loaded?.lectureId === lectureId && loaded.generation === generation };
}

export function AndroidLectureAudio({
  tracks, activeMediaId, isPlaying, onPlay,
}: {
  tracks: LectureAudio[];
  activeMediaId: string | null | undefined;
  isPlaying: boolean;
  onPlay: (mediaId: string) => void;
}) {
  if (tracks.length === 0) return null;
  return (
    <ul aria-label="Attached audio" className="m-0 mb-3 flex list-none flex-col gap-2 p-0">
      {tracks.map(({ id, title, durationMs }) => {
        const action = id === activeMediaId && isPlaying ? 'Pause' : 'Play';
        return (
          <li key={id} className="flex items-center gap-2 rounded-xl bg-[var(--bg-subtle)] px-2">
            <CustomButton variant="secondary" aria-label={action + ' ' + title} onClick={() => onPlay(id)}>
              {action}
            </CustomButton>
            <span className="min-w-0 flex-1 truncate text-sm" title={title}>{title}</span>
            <span className="shrink-0 font-mono text-xs tabular-nums">{formatTimestampMs(durationMs)}</span>
          </li>
        );
      })}
    </ul>
  );
}
