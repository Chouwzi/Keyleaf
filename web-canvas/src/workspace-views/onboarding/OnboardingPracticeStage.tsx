import { useEffect, useState, type ReactElement } from 'react';
import type { AppTheme } from '../../bridge-client/types';
import { useI18n } from '../../i18n';
import { CustomButton, FluidDropletOrb, Icon, KeyleafLogo } from '../../ui-primitives';
import { FluidSoundVisualizer } from '../FluidSoundVisualizer';
import type { OnboardingStepId } from './onboardingTypes';
import type { PracticeStageState } from './useOnboardingGuide';

export type OnboardingPracticeStageProps = Readonly<{
  theme: AppTheme;
  isCompact: boolean;
  activeStepId: OnboardingStepId;
  practiceState: PracticeStageState;
  onTriggerStepAction: (stepId: OnboardingStepId) => void;
}>;

const MOCK_TICK_DELAY_MS = 650;

function useSimulatedClock(phase: PracticeStageState['mockRecordingPhase']): string {
  const [recordingSecond, setRecordingSecond] = useState<number>(1);

  useEffect(() => {
    if (phase !== 'recording') {
      setRecordingSecond(1);
      return;
    }
    setRecordingSecond(1);
    const timer = window.setTimeout(() => {
      setRecordingSecond(2);
    }, MOCK_TICK_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [phase]);

  if (phase === 'idle') {
    return '00:00';
  }
  if (phase === 'recording') {
    return `00:0${recordingSecond}`;
  }
  return '00:04';
}

export function OnboardingPracticeStage({
  theme,
  isCompact,
  activeStepId,
  practiceState,
  onTriggerStepAction,
}: OnboardingPracticeStageProps): ReactElement {
  const { t } = useI18n();
  const isMockRecording = practiceState.mockRecordingPhase === 'recording';
  const hasMockNotes = practiceState.mockRecordingPhase !== 'idle';
  const simulatedClock = useSimulatedClock(practiceState.mockRecordingPhase);
  let desktopAiTabBackground = 'transparent';
  if (practiceState.mockAiOpened) {
    desktopAiTabBackground = 'var(--bg-elevated)';
  } else if (activeStepId === 'studio-ai') {
    desktopAiTabBackground = 'var(--accent-soft)';
  }

  const renderSampleNotes = () => (
    <div className="flex flex-col gap-3.5" data-testid="practice-note-blocks">
      {isMockRecording ? (
        <div
          data-testid="practice-mock-recording-banner"
          className="flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5"
          style={{
            backgroundColor: 'var(--accent-soft)',
            border: '1px solid var(--accent-surface-border)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: 'var(--record-dot)' }}
              aria-hidden="true"
            />
            <span
              className="truncate text-[13px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('onboarding.practiceMockRecording')}
            </span>
          </div>
          <span
            data-testid="practice-mock-clock"
            className="shrink-0 text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--accent-text)', fontFamily: 'var(--font-mono)' }}
          >
            {simulatedClock}
          </span>
        </div>
      ) : null}

      <article
        data-testid="practice-note-block-1"
        className="flex flex-col gap-2 rounded-xl p-4"
        style={{
          backgroundColor: 'var(--bg-card)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2
            className="m-0 text-[15px] font-semibold tracking-[-0.01em]"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('onboarding.practiceNoteHeading')}
          </h2>
          <span
            data-testid="practice-timestamp-pill"
            className="inline-flex items-center rounded-md px-2 py-0.5 text-[11.5px] font-medium tabular-nums"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-text)',
              fontFamily: 'var(--font-mono)',
            }}
          >
            [00:04]
          </span>
        </div>
        <p
          className="m-0 text-[14px] leading-[1.6]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('onboarding.practiceNoteBody')}
        </p>
      </article>

      <article
        data-testid="practice-note-block-2"
        className="flex flex-col gap-1.5 rounded-xl p-4"
        style={{
          backgroundColor: 'var(--callout-def-bg)',
          border: '1px solid var(--callout-def-surface-border)',
          borderLeft: '3px solid var(--callout-def-border)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-[13.5px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('onboarding.practiceLectureTitle')}
          </span>
          <span
            className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium tabular-nums"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-secondary)',
              fontFamily: 'var(--font-mono)',
            }}
          >
            O(log n)
          </span>
        </div>
        <p
          className="m-0 text-[13px] leading-[1.55] tabular-nums"
          style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}
        >
          T(n) = T(n / 2) + O(1)
        </p>
      </article>
    </div>
  );

  const renderSampleAiPanel = () => (
    <div
      data-testid="practice-ai-panel"
      className="flex flex-col gap-3 rounded-xl p-3.5"
      style={{
        backgroundColor: 'var(--bg-card)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <div
        className="self-end rounded-xl px-3 py-2 text-[12.5px] leading-[1.45]"
        style={{
          backgroundColor: 'var(--bg-subtle)',
          color: 'var(--text-primary)',
        }}
      >
        {t('onboarding.practiceAiQuestion')}
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-1.5">
          <Icon name="sparkles" size={14} style={{ color: 'var(--accent-text)' }} />
          <span className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('desktopStudioRail.askAi')}
          </span>
        </div>
        <p
          className="m-0 text-[12.5px] leading-[1.55]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('onboarding.practiceAiAnswer')}
        </p>
        <div className="flex items-center gap-1.5">
          <span
            data-testid="practice-ai-citation"
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium tabular-nums"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-text)',
              border: '1px solid var(--accent-surface-border)',
              fontFamily: 'var(--font-mono)',
            }}
          >
            [00:04]
          </span>
        </div>
      </div>
    </div>
  );

  if (isCompact) {
    return (
      <div
        data-testid="onboarding-practice-stage"
        data-layout="compact"
        data-theme={theme}
        className="fixed inset-0 isolate flex flex-col overflow-hidden"
        style={{
          zIndex: 1,
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-primary)',
          fontFamily: 'var(--font-sans)',
        }}
      >
        {/* Compact Mobile Glass Header */}
        <header
          className="kl-mobile-glass-header flex shrink-0 items-center justify-between gap-2 px-3 py-3"
          style={{
            minHeight: 'calc(68px + env(safe-area-inset-top))',
            paddingTop: 'max(12px, env(safe-area-inset-top))',
            borderBottom: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <KeyleafLogo size={20} showWordmark={!practiceState.sampleCourseCreated} />
            {practiceState.sampleCourseCreated ? (
              <span
                data-testid="practice-course-chip"
                className="inline-flex max-w-[128px] items-center gap-1.5 truncate rounded-full px-2.5 py-1 text-[12px] font-semibold"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-text)',
                  border: '1px solid var(--accent-surface-border)',
                }}
              >
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: 'var(--accent)' }}
                  aria-hidden="true"
                />
                <span className="truncate">{t('onboarding.practiceCourseTitle')}</span>
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              data-testid="onboarding-practice-badge"
              className="max-w-[136px] truncate rounded-full px-2.5 py-1 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              {t('onboarding.practiceBadge')}
            </span>
            <CustomButton
              variant="icon"
              visualSize="sm"
              data-onboarding-target="practice-open-settings"
              aria-label={t('settings.title')}
              aria-disabled={activeStepId !== 'open-settings' ? true : undefined}
              tabIndex={activeStepId === 'open-settings' ? 0 : -1}
              className={activeStepId === 'open-settings' ? undefined : 'pointer-events-none'}
              onClick={() => onTriggerStepAction('open-settings')}
            >
              <Icon name="settings" size={18} />
            </CustomButton>
          </div>
        </header>

        {/* Compact Mobile Single-Column Lecture Canvas */}
        <main className="flex-1 overflow-y-auto px-4 pt-4 pb-28">
          <div className="mx-auto flex w-full max-w-[520px] flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <CustomButton
                variant={activeStepId === 'create-course' ? 'primary' : 'secondary'}
                visualSize="sm"
                data-onboarding-target="practice-create-course"
                aria-disabled={activeStepId !== 'create-course' ? true : undefined}
                tabIndex={activeStepId === 'create-course' ? 0 : -1}
                className={activeStepId === 'create-course' ? undefined : 'pointer-events-none'}
                onClick={() => onTriggerStepAction('create-course')}
              >
                <Icon name="plus" size={14} />
                {t('topCourseStrip.newCourse')}
              </CustomButton>
              {hasMockNotes ? (
                <span
                  className="text-[12px] font-medium tabular-nums"
                  style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}
                >
                  {simulatedClock}
                </span>
              ) : null}
            </div>

            {!practiceState.sampleCourseCreated && !hasMockNotes ? (
              <div
                className="flex flex-col items-center gap-3 rounded-2xl px-5 py-8 text-center"
                style={{
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <FluidDropletOrb size="sm" theme={theme} active={false} />
                <h1
                  className="m-0 text-[17px] font-semibold tracking-[-0.015em]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('home.emptyTitle')}
                </h1>
                <p
                  className="m-0 max-w-[300px] text-[13.5px] leading-[1.5]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('home.emptyDesc')}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-3.5">
                <div className="flex flex-col gap-1">
                  <h1
                    className="m-0 text-[20px] font-semibold tracking-[-0.02em]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t('onboarding.practiceLectureTitle')}
                  </h1>
                </div>
                {hasMockNotes ? renderSampleNotes() : null}
                {practiceState.mockAiOpened ? renderSampleAiPanel() : null}
              </div>
            )}
          </div>
        </main>

        {/* Compact Mobile Floating Recorder Bar */}
        <div
          className="kl-floating-dock kl-glass-surface absolute left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full px-3 py-1.5"
          style={{
            bottom: 'max(16px, env(safe-area-inset-bottom))',
          }}
        >
          <button
            type="button"
            data-onboarding-target="practice-start-lecture"
            aria-label={t('recorderPill.record')}
            aria-disabled={activeStepId !== 'start-lecture' ? true : undefined}
            tabIndex={activeStepId === 'start-lecture' ? 0 : -1}
            onClick={() => onTriggerStepAction('start-lecture')}
            className={`inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 transition-transform duration-150 ease-out active:scale-95 ${
              activeStepId === 'start-lecture' ? '' : 'pointer-events-none'
            }`}
          >
            <FluidDropletOrb
              size="sm"
              theme={theme}
              showRipples={false}
              bare
              active={isMockRecording}
            >
              <FluidSoundVisualizer
                active={isMockRecording}
                rmsDb={isMockRecording ? -18 : -54}
                theme={theme}
                variant="pill"
              />
            </FluidDropletOrb>
          </button>

          <CustomButton
            variant={
              practiceState.mockAiOpened || activeStepId === 'studio-ai' ? 'primary' : 'secondary'
            }
            visualSize="sm"
            pillClassName="rounded-full"
            data-onboarding-target="practice-studio-ai"
            aria-disabled={activeStepId !== 'studio-ai' ? true : undefined}
            tabIndex={activeStepId === 'studio-ai' ? 0 : -1}
            className={activeStepId === 'studio-ai' ? undefined : 'pointer-events-none'}
            onClick={() => onTriggerStepAction('studio-ai')}
          >
            <Icon name="sparkles" size={14} />
            {t('recorderPill.askAi')}
          </CustomButton>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="onboarding-practice-stage"
      data-layout="desktop"
      data-theme={theme}
      className="fixed inset-0 isolate flex flex-col overflow-hidden"
      style={{
        zIndex: 1,
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
        fontFamily: 'var(--font-sans)',
      }}
    >
      {/* Desktop Top Studio Strip */}
      <header
        className="flex h-[68px] shrink-0 items-center justify-between gap-3 px-4"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <KeyleafLogo size={22} />
          <span
            className="h-4 w-px shrink-0"
            style={{ backgroundColor: 'var(--border-hairline)' }}
            aria-hidden="true"
          />
          {practiceState.sampleCourseCreated ? (
            <span
              data-testid="practice-course-chip"
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] font-semibold"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-text)',
                border: '1px solid var(--accent-surface-border)',
              }}
            >
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: 'var(--accent)' }}
                aria-hidden="true"
              />
              {t('onboarding.practiceCourseTitle')}
            </span>
          ) : null}

          <CustomButton
            variant={activeStepId === 'create-course' ? 'primary' : 'secondary'}
            visualSize="sm"
            data-onboarding-target="practice-create-course"
            aria-disabled={activeStepId !== 'create-course' ? true : undefined}
            tabIndex={activeStepId === 'create-course' ? 0 : -1}
            className={activeStepId === 'create-course' ? undefined : 'pointer-events-none'}
            onClick={() => onTriggerStepAction('create-course')}
          >
            <Icon name="plus" size={14} />
            {t('topCourseStrip.newCourse')}
          </CustomButton>
        </div>

        <span
          data-testid="onboarding-practice-badge"
          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-medium"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          {t('onboarding.practiceBadge')}
        </span>

        <div className="flex shrink-0 items-center gap-1">
          <span
            className="inline-flex size-9 items-center justify-center rounded-lg"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-secondary)',
            }}
            aria-hidden="true"
          >
            <Icon name="panel-right" size={17} />
          </span>
          <CustomButton
            variant="icon"
            visualSize="sm"
            data-onboarding-target="practice-open-settings"
            aria-label={t('settings.title')}
            aria-disabled={activeStepId !== 'open-settings' ? true : undefined}
            tabIndex={activeStepId === 'open-settings' ? 0 : -1}
            className={activeStepId === 'open-settings' ? undefined : 'pointer-events-none'}
            onClick={() => onTriggerStepAction('open-settings')}
          >
            <Icon name="settings" size={18} />
          </CustomButton>
        </div>
      </header>

      {/* Desktop Split Studio: Centered Lecture Canvas + Right Studio Rail */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <main className="flex flex-1 justify-center overflow-y-auto px-8 py-8">
          <div className="flex w-full max-w-[760px] flex-col gap-6">
            {!practiceState.sampleCourseCreated && !hasMockNotes ? (
              <div
                className="my-auto flex flex-col items-center gap-3.5 rounded-2xl px-8 py-12 text-center"
                style={{
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <FluidDropletOrb size="md" theme={theme} active={false} />
                <h1
                  className="m-0 text-[20px] font-semibold tracking-[-0.02em]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('home.emptyTitle')}
                </h1>
                <p
                  className="m-0 max-w-[420px] text-[14px] leading-[1.55]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('home.emptyDesc')}
                </p>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent-text)',
                      }}
                    >
                      {t('onboarding.practiceCourseTitle')}
                    </span>
                    <span
                      className="text-[12px] font-medium tabular-nums"
                      style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}
                    >
                      {simulatedClock}
                    </span>
                  </div>
                  <h1
                    className="m-0 text-[26px] font-semibold tracking-[-0.024em]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t('onboarding.practiceLectureTitle')}
                  </h1>
                </div>

                {hasMockNotes ? (
                  renderSampleNotes()
                ) : (
                  <div
                    className="flex flex-col gap-2 rounded-xl p-5"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <div
                      className="h-3 w-2/5 rounded-full"
                      style={{ backgroundColor: 'var(--border-hairline)' }}
                    />
                    <div
                      className="h-2.5 w-4/5 rounded-full"
                      style={{ backgroundColor: 'var(--border-hairline)' }}
                    />
                    <div
                      className="h-2.5 w-3/5 rounded-full"
                      style={{ backgroundColor: 'var(--border-hairline)' }}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        </main>

        {/* Desktop Right Studio Rail */}
        <aside
          aria-label={t('desktopStudioRail.outlineAndAiAssistant')}
          className="flex w-[304px] shrink-0 flex-col gap-4 overflow-y-auto p-4"
          style={{
            backgroundColor: 'var(--bg-rail)',
            borderLeft: '1px solid var(--border-hairline)',
          }}
        >
          {/* Voice Monitor Card */}
          <div
            className="flex flex-col items-center gap-3 rounded-2xl p-4"
            style={{
              backgroundColor: 'var(--bg-card)',
              border: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            <FluidDropletOrb
              size="md"
              theme={theme}
              active={isMockRecording}
              showRipples={isMockRecording}
            >
              <FluidSoundVisualizer
                active={isMockRecording}
                rmsDb={isMockRecording ? -18 : -54}
                theme={theme}
                variant="panel"
              />
            </FluidDropletOrb>

            <div className="flex items-center gap-2">
              {isMockRecording ? (
                <span
                  className="size-2 rounded-full"
                  style={{ backgroundColor: 'var(--record-dot)' }}
                  aria-hidden="true"
                />
              ) : null}
              <span
                className="text-[13px] font-medium tabular-nums"
                style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}
              >
                {simulatedClock}
              </span>
            </div>

            <CustomButton
              variant="primary"
              visualSize="md"
              className={`w-full ${activeStepId === 'start-lecture' ? '' : 'pointer-events-none'}`}
              data-onboarding-target="practice-start-lecture"
              aria-disabled={activeStepId !== 'start-lecture' ? true : undefined}
              tabIndex={activeStepId === 'start-lecture' ? 0 : -1}
              onClick={() => onTriggerStepAction('start-lecture')}
            >
              <Icon name="mic" size={15} />
              {isMockRecording
                ? t('onboarding.practiceMockRecording')
                : t('desktopStudioRail.startLecture')}
            </CustomButton>
          </div>

          {/* Studio Inspector Tabs: Outline & Ask AI */}
          <div className="flex flex-1 flex-col gap-3">
            <div
              className="grid grid-cols-2 gap-1 rounded-xl p-1"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <span
                aria-hidden="true"
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-lg border-0 px-2.5 text-[12.5px] font-medium transition-colors"
                style={{
                  backgroundColor: !practiceState.mockAiOpened
                    ? 'var(--bg-elevated)'
                    : 'transparent',
                  color: !practiceState.mockAiOpened
                    ? 'var(--text-primary)'
                    : 'var(--text-secondary)',
                  boxShadow: !practiceState.mockAiOpened ? 'var(--shadow-sm)' : 'none',
                }}
              >
                <Icon name="list" size={14} />
                {t('desktopStudioRail.outline')}
              </span>

              <button
                type="button"
                data-onboarding-target="practice-studio-ai"
                aria-disabled={activeStepId !== 'studio-ai' ? true : undefined}
                tabIndex={activeStepId === 'studio-ai' ? 0 : -1}
                onClick={() => onTriggerStepAction('studio-ai')}
                className={`inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border-0 px-2.5 text-[12.5px] font-medium transition-colors ${
                  activeStepId === 'studio-ai' ? '' : 'pointer-events-none'
                }`}
                style={{
                  backgroundColor: desktopAiTabBackground,
                  color:
                    practiceState.mockAiOpened || activeStepId === 'studio-ai'
                      ? 'var(--accent-text)'
                      : 'var(--text-secondary)',
                  boxShadow: practiceState.mockAiOpened ? 'var(--shadow-sm)' : 'none',
                }}
              >
                <Icon name="sparkles" size={14} />
                {t('desktopStudioRail.askAi')}
              </button>
            </div>

            {practiceState.mockAiOpened ? (
              renderSampleAiPanel()
            ) : (
              <div
                className="flex flex-col gap-2 rounded-xl p-3.5"
                style={{
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <span
                  className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('desktopStudioRail.sectionOutline')}
                </span>
                {hasMockNotes ? (
                  <div className="flex items-center justify-between gap-2 text-[12.5px]">
                    <span style={{ color: 'var(--text-primary)' }}>
                      {t('onboarding.practiceNoteHeading')}
                    </span>
                    <span
                      className="tabular-nums"
                      style={{ color: 'var(--accent-text)', fontFamily: 'var(--font-mono)' }}
                    >
                      [00:04]
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2 py-1">
                    <div
                      className="h-2.5 w-3/4 rounded-full"
                      style={{ backgroundColor: 'var(--bg-subtle)' }}
                    />
                    <div
                      className="h-2.5 w-1/2 rounded-full"
                      style={{ backgroundColor: 'var(--bg-subtle)' }}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
