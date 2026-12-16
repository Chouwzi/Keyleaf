import { useEffect, useState, type ReactNode, type Ref } from 'react';
import {
  useOptionalHostRuntime,
  type CaptureTelemetryPayload,
} from '../bridge-client';
import type { AudioStatusPayload } from '../bridge-client/types';
import { useI18n, type TranslationKey } from '../i18n';
import { FluidDropletOrb, Tooltip } from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';

export type RecorderPillProps = Readonly<{
  audioStatus: AudioStatusPayload;
  /** Course id used to start a new lecture; null disables the record button. */
  courseId: string | null;
  /** Whether an editable lecture is open (enables the pen). */
  canEdit: boolean;
  isEditing: boolean;
  canAskAi?: boolean;
  isAskAiOpen?: boolean;
  onStart: (courseId: string) => void;
  onPause: (lectureId: string) => void;
  onResume: (lectureId: string) => void;
  onRequestStop: (lectureId: string, requiresConfirm: boolean) => void;
  onToggleEdit: () => void;
  onOpenAskAi?: () => void;
  askAiButtonRef?: Ref<HTMLButtonElement>;
  rmsDb?: number;
  lifted?: boolean;
  shellRef?: Ref<HTMLDivElement>;
  transcriptSlot?: ReactNode;
  quickMarkSlot?: ReactNode;
  defaultOpen?: boolean;
  /** Controlled open state (optional). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 'vertical' is used when docked on the right edge next to the studio panel. */
  orientation?: 'horizontal' | 'vertical';
  theme?: 'light' | 'dark';
}>;

/* ---------- Inline SVG glyphs (24x24, stroke based) ---------- */

function Svg({ children, size = 20 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

const MicGlyph = () => (
  <Svg>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3M8.5 21h7" />
  </Svg>
);
const PauseGlyph = () => (
  <Svg>
    <rect x="6.5" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" />
    <rect x="13.9" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" />
  </Svg>
);
const PlayGlyph = () => (
  <Svg>
    <path d="M8 5.5v13l10.5-6.5Z" fill="currentColor" />
  </Svg>
);
const StopGlyph = () => (
  <Svg>
    <rect x="6" y="6" width="12" height="12" rx="2.4" fill="currentColor" />
  </Svg>
);
const PenGlyph = () => (
  <Svg>
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7.5 18.5 3 20l1.5-4.5Z" />
    <path d="m14.5 5.5 4 4" />
  </Svg>
);
const CloseGlyph = () => (
  <Svg>
    <path d="m7 7 10 10M17 7 7 17" />
  </Svg>
);
const SparklesGlyph = () => (
  <Svg>
    <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
    <path d="M20 3v4" />
    <path d="M22 5h-4" />
  </Svg>
);

/* ---------- Isolated live-telemetry orb (never re-renders parent buttons at 10-30Hz) ---------- */

function RecorderPillOrb({
  active,
  fallbackRmsDb,
  overrideRmsDb,
  theme,
}: {
  active: boolean;
  fallbackRmsDb: number;
  overrideRmsDb?: number;
  theme: 'light' | 'dark';
}) {
  const runtime = useOptionalHostRuntime();
  const [captureTel, setCaptureTel] = useState<CaptureTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('capture') ?? null,
  );

  useEffect(() => {
    if (!runtime) return;
    setCaptureTel(runtime.getLatestTelemetry('capture'));
    return runtime.observeTelemetryKind('capture', (payload) => {
      setCaptureTel(payload);
    });
  }, [runtime]);

  const liveRmsDb = overrideRmsDb ?? captureTel?.rmsDb ?? fallbackRmsDb ?? -54;

  return (
    <span
      className="kl-pill-orb"
      aria-hidden="true"
      data-audio-active={active ? 'true' : 'false'}
      data-rms-db={String(Math.round(liveRmsDb))}
    >
      <FluidDropletOrb size="sm" theme={theme} showRipples={false} bare active={active}>
        <FluidSoundVisualizer active={active} rmsDb={liveRmsDb} theme={theme} variant="pill" />
      </FluidDropletOrb>
    </span>
  );
}

/* ---------- Button with accessible Tooltip ---------- */

type PillBtnProps = Readonly<{
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  tone?: 'default' | 'accent' | 'danger';
  /** Renders the oversized droplet-orb button (record) instead of a plain icon button. */
  orb?: boolean;
  placement: 'top' | 'left';
  testId?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  children: ReactNode;
}>;

function PillBtn({
  label,
  onClick,
  disabled,
  pressed,
  tone = 'default',
  orb = false,
  placement,
  testId,
  buttonRef,
  children,
}: PillBtnProps) {
  return (
    <Tooltip content={label} placement={placement}>
      <button
        ref={buttonRef}
        type="button"
        data-testid={testId}
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        data-tone={tone}
        className={orb ? 'kl-pill-orbbtn' : 'kl-pill-btn'}
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  );
}

export function RecorderPill({
  audioStatus,
  courseId,
  canEdit,
  isEditing,
  canAskAi = false,
  isAskAiOpen = false,
  onStart,
  onPause,
  onResume,
  onRequestStop,
  onToggleEdit,
  onOpenAskAi,
  askAiButtonRef,
  rmsDb,
  lifted = false,
  shellRef,
  transcriptSlot,
  quickMarkSlot,
  defaultOpen = true,
  open: openProp,
  onOpenChange,
  orientation = 'horizontal',
  theme = 'light',
}: RecorderPillProps) {
  const { t } = useI18n();
  const [openState, setOpenState] = useState(defaultOpen);
  const open = openProp ?? openState;
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  const vertical = orientation === 'vertical';
  const tipPlacement = vertical ? 'left' : 'top';

  const lectureId = audioStatus.lectureId;
  const isRecording = audioStatus.captureState === 'RECORDING';
  const isPaused = audioStatus.captureState === 'PAUSED';
  const isCapturing = audioStatus.captureState !== 'IDLE';
  const liveActive = isRecording && !audioStatus.isSilenced;
  const label = (key: TranslationKey) => t(key);

  const pill = (
      <div
        role="toolbar"
        aria-label={label('recorderPill.label')}
        data-orient={orientation}
        data-open={open ? 'true' : 'false'}
        data-recording={isRecording ? 'true' : 'false'}
        className="kl-pill pointer-events-auto"
      >
        {/* Open / close */}
        <PillBtn
          label={label(open ? 'recorderPill.collapse' : 'recorderPill.expand')}
          pressed={open}
          placement={tipPlacement}
          onClick={() => setOpen(!open)}
        >
          <span className="kl-pill-toggle-icon" data-open={open ? 'true' : 'false'}>
            {open ? <CloseGlyph /> : <MicGlyph />}
          </span>
          {isRecording && !open ? <span className="kl-pill-live-dot kl-rec-pulse" /> : null}
        </PillBtn>

        {/* Collapsible tools - the pen lives at the end and is tucked in when collapsed */}
        <div className="kl-pill-tools" aria-hidden={!open} inert={!open}>
          <div className="kl-pill-tools-inner">
            <PillBtn
              label={label(isPaused ? 'recorderPill.resume' : 'recorderPill.pause')}
              placement={tipPlacement}
              disabled={!isCapturing || !lectureId}
              onClick={() => {
                if (!lectureId) return;
                if (isPaused) onResume(lectureId);
                else onPause(lectureId);
              }}
            >
              {isPaused ? <PlayGlyph /> : <PauseGlyph />}
            </PillBtn>
            <PillBtn
              testId="recorder-pill-orb"
              label={label('recorderPill.record')}
              tone="accent"
              orb
              placement={tipPlacement}
              disabled={isCapturing || courseId === null}
              onClick={() => courseId && onStart(courseId)}
            >
              <RecorderPillOrb
                active={liveActive}
                fallbackRmsDb={audioStatus.rmsDb}
                overrideRmsDb={rmsDb}
                theme={theme}
              />
            </PillBtn>
            <PillBtn
              label={label('recorderPill.end')}
              tone="danger"
              placement={tipPlacement}
              disabled={!isCapturing || !lectureId}
              onClick={() => lectureId && onRequestStop(lectureId, isRecording)}
            >
              <StopGlyph />
            </PillBtn>
            <span className="kl-pill-sep" aria-hidden="true" />
            {onOpenAskAi ? (
              <PillBtn
                testId="recorder-pill-ask-ai"
                buttonRef={askAiButtonRef}
                label={label('recorderPill.askAi')}
                pressed={isAskAiOpen}
                tone={isAskAiOpen ? 'accent' : 'default'}
                placement={tipPlacement}
                disabled={!canAskAi}
                onClick={onOpenAskAi}
              >
                <SparklesGlyph />
              </PillBtn>
            ) : null}
            <PillBtn
              label={label(isEditing ? 'recorderPill.closeTools' : 'recorderPill.openTools')}
              pressed={isEditing}
              placement={tipPlacement}
              disabled={!canEdit}
              onClick={onToggleEdit}
            >
              <PenGlyph />
            </PillBtn>
          </div>
        </div>
      </div>
  );

  if (vertical) return pill;
  return (
    <div
      ref={shellRef}
      data-lifted={lifted ? 'true' : 'false'}
      className="kl-pill-shell kl-mobile-pill-lift pointer-events-none"
    >
      {(transcriptSlot || quickMarkSlot) ? (
        <div className="mx-auto flex w-full max-w-[420px] items-center gap-2">
          {transcriptSlot ? (
            <div className="pointer-events-auto flex min-w-0 flex-1 items-center">
              {transcriptSlot}
            </div>
          ) : null}
          {quickMarkSlot ? (
            <div
              data-testid="mobile-quick-mark-controls"
              className="pointer-events-auto ml-auto flex shrink-0 items-center"
            >
              {quickMarkSlot}
            </div>
          ) : null}
        </div>
      ) : null}
      {pill}
    </div>
  );
}
