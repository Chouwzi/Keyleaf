import { useEffect, useState } from 'react';
import {
  useOptionalHostRuntime,
  type AppTheme,
  type CaptionTelemetryPayload,
  type CaptureTelemetryPayload,
} from '../bridge-client';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';

export interface TranscriptStripProps {
  visible: boolean;
  lectureId?: string | null;
  text?: string;
  active?: boolean;
  rmsDb?: number;
  theme?: AppTheme;
  variant?: 'bar' | 'pill';
}

function formatCaptionDisplay(caption: CaptionTelemetryPayload | null): string {
  if (!caption) return '';
  const cleaned = caption.text.trim();
  if (!cleaned) return '';
  if (caption.source === 'meet_caption' && caption.speaker) {
    return `${caption.speaker}: ${cleaned}`;
  }
  return cleaned;
}

export function TranscriptStrip({
  visible,
  lectureId = null,
  text,
  active = true,
  rmsDb,
  theme = 'light',
  variant = 'bar',
}: TranscriptStripProps) {
  const runtime = useOptionalHostRuntime();
  const [captureTel, setCaptureTel] = useState<CaptureTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('capture') ?? null,
  );
  const [captionTel, setCaptionTel] = useState<CaptionTelemetryPayload | null>(() => {
    const latest = runtime?.getLatestTelemetry('caption') ?? null;
    if (!latest) return null;
    if (lectureId && latest.lectureId && latest.lectureId !== lectureId) return null;
    return latest;
  });

  useEffect(() => {
    if (!runtime) return;
    setCaptureTel(runtime.getLatestTelemetry('capture'));
    const unsubCapture = runtime.observeTelemetryKind('capture', (payload) => {
      setCaptureTel(payload);
    });
    const latestCaption = runtime.getLatestTelemetry('caption');
    if (
      latestCaption &&
      (!lectureId || !latestCaption.lectureId || latestCaption.lectureId === lectureId)
    ) {
      setCaptionTel(latestCaption);
    } else {
      setCaptionTel(null);
    }
    const unsubCaption = runtime.observeTelemetryKind('caption', (payload) => {
      if (lectureId && payload.lectureId && payload.lectureId !== lectureId) return;
      setCaptionTel(payload);
    });
    return () => {
      unsubCapture();
      unsubCaption();
    };
  }, [runtime, lectureId]);

  if (!visible) return null;

  const liveText = text !== undefined ? text : formatCaptionDisplay(captionTel);
  const display = liveText.trim().length > 0 ? liveText.trim() : 'Listening quietly...';
  const liveRmsDb = rmsDb !== undefined ? rmsDb : (captureTel?.rmsDb ?? -48);

  if (variant === 'pill') {
    return (
      <div
        aria-label="Live audio text"
        aria-live="polite"
        className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-full border px-3 backdrop-blur-lg"
        style={{
          backgroundColor: 'var(--bg-dock)',
          borderColor: 'var(--border-hairline)',
          boxShadow: 'var(--shadow-float)',
          color: 'var(--text-secondary)',
        }}
      >
        <FluidSoundVisualizer active={active} rmsDb={liveRmsDb} theme={theme} variant="inline" />
        <span
          data-testid="live-transcript-text"
          className="min-w-0 flex-1 truncate text-[12.5px] leading-none"
        >
          {display}
        </span>
      </div>
    );
  }

  return (
    <div
      aria-label="Live audio text"
      aria-live="polite"
      className="flex h-[44px] shrink-0 items-center gap-2.5 px-4"
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: 'var(--bg-sidebar)',
        borderTop: '1px solid var(--border-hairline)',
        color: 'var(--text-secondary)',
      }}
    >
      <FluidSoundVisualizer active={active} rmsDb={liveRmsDb} theme={theme} variant="inline" />
      <span
        data-testid="live-transcript-text"
        className="min-w-0 flex-1 truncate text-[13px] leading-none"
      >
        {display}
      </span>
    </div>
  );
}
