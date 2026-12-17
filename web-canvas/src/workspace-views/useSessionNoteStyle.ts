import { useCallback, useEffect, useState } from 'react';
import type { HostRuntime, NoteSummaryStyle, StudioPreferences } from '../bridge-client';
import type { TranslationKey } from '../i18n';

interface FallbackSessionStyleEntry {
  style: NoteSummaryStyle;
  customPrompt: string;
  liveSwitchPending: boolean;
}

export interface SessionNoteStyleController {
  activeSessionStyle: NoteSummaryStyle;
  sessionCustomPrompt: string;
  liveSwitchPending: boolean;
  styleSwitching: boolean;
  lateRecoveryRefresh: { count: number; rangeLabel: string | null } | null;
  handleSwitchSessionStyle: (
    lectureId: string,
    style: NoteSummaryStyle,
    customPrompt?: string,
  ) => void;
  handleApplyLiveStyleNow: (lectureId: string) => void;
  handleRefreshCompressedStyle: (lectureId: string) => void;
}

export function useSessionNoteStyle(params: Readonly<{
  runtime: HostRuntime;
  activeLectureId: string | null;
  isCapturing: boolean;
  globalPreferences: StudioPreferences;
  pushToast: (toast: {
    kind: 'info' | 'success' | 'error';
    title: string;
    description?: string;
  }) => void;
  t: (key: TranslationKey, values?: Record<string, string | number>) => string;
}>): SessionNoteStyleController {
  const { runtime, activeLectureId, isCapturing, globalPreferences, pushToast, t } = params;
  const [, setStyleStateTick] = useState(0);
  const [styleSwitching, setStyleSwitching] = useState(false);
  const [fallbackOverrides, setFallbackOverrides] = useState<
    Record<string, FallbackSessionStyleEntry>
  >({});

  useEffect(() => {
    if (!runtime.subscribeLectureStyleState) return;
    return runtime.subscribeLectureStyleState(() => {
      setStyleStateTick((prev) => prev + 1);
    });
  }, [runtime]);

  const runtimeState =
    activeLectureId && runtime.getLectureStyleState
      ? runtime.getLectureStyleState(activeLectureId)
      : null;
  const fallbackEntry = activeLectureId ? fallbackOverrides[activeLectureId] : undefined;

  const activeSessionStyle: NoteSummaryStyle =
    runtimeState?.activeStyle ?? fallbackEntry?.style ?? globalPreferences.summaryStyle;
  const sessionCustomPrompt: string =
    runtimeState?.customPrompt ??
    fallbackEntry?.customPrompt ??
    globalPreferences.customSummaryPrompt;
  const liveSwitchPending: boolean =
    runtimeState?.liveSwitchPending ?? fallbackEntry?.liveSwitchPending ?? false;
  const lateRecoveryRefresh = runtimeState?.lateRecoveryRefresh ?? null;

  const handleSwitchSessionStyle = useCallback(
    (lectureId: string, style: NoteSummaryStyle, customPrompt?: string) => {
      if (runtime.switchLectureStyle) {
        setStyleSwitching(true);
        void runtime
          .switchLectureStyle(
            lectureId,
            style,
            customPrompt !== undefined ? { customPrompt } : undefined,
          )
          .then((res) => {
            if (!res.ok) {
              if (res.reason === 'cannot_expand_compressed_without_snapshot') {
                pushToast({
                  kind: 'info',
                  title: t('styleSwitch.expandBlockedTitle'),
                  description: t('styleSwitch.expandBlockedDesc'),
                });
              } else if (res.message) {
                pushToast({ kind: 'error', title: res.message });
              }
              return;
            }
            if ((res.preservedUserEditCount ?? 0) > 0) {
              pushToast({
                kind: 'info',
                title: t('styleSwitch.preservedUserEdits'),
              });
            }
          })
          .finally(() => {
            setStyleSwitching(false);
          });
        return;
      }

      // Fallback for non-browser hosts (e.g. InMemoryHostLink): still session-scoped,
      // NEVER overwriting global studioPreferences.summaryStyle!
      runtime.setCaptureStyleOverride?.(style);
      setFallbackOverrides((prev) => ({
        ...prev,
        [lectureId]: {
          style,
          customPrompt:
            customPrompt ??
            prev[lectureId]?.customPrompt ??
            globalPreferences.customSummaryPrompt,
          liveSwitchPending: isCapturing,
        },
      }));
    },
    [globalPreferences.customSummaryPrompt, isCapturing, pushToast, runtime, t],
  );

  const handleApplyLiveStyleNow = useCallback(
    (lectureId: string) => {
      if (runtime.applyLiveStyleNow) {
        setStyleSwitching(true);
        void runtime
          .applyLiveStyleNow(lectureId)
          .finally(() => {
            setStyleSwitching(false);
          });
        return;
      }
      setFallbackOverrides((prev) => {
        const cur = prev[lectureId];
        if (!cur) return prev;
        return {
          ...prev,
          [lectureId]: { ...cur, liveSwitchPending: false },
        };
      });
    },
    [runtime],
  );

  const handleRefreshCompressedStyle = useCallback(
    (lectureId: string) => {
      if (!runtime.refreshCompressedStyleFromSnapshot) return;
      setStyleSwitching(true);
      void runtime
        .refreshCompressedStyleFromSnapshot(lectureId)
        .then((res) => {
          if (!res.ok && res.message) {
            pushToast({ kind: 'error', title: res.message });
          } else if (res.ok && (res.preservedUserEditCount ?? 0) > 0) {
            pushToast({
              kind: 'info',
              title: t('styleSwitch.preservedUserEdits'),
            });
          }
        })
        .finally(() => {
          setStyleSwitching(false);
        });
    },
    [pushToast, runtime, t],
  );

  return {
    activeSessionStyle,
    sessionCustomPrompt,
    liveSwitchPending,
    styleSwitching,
    lateRecoveryRefresh,
    handleSwitchSessionStyle,
    handleApplyLiveStyleNow,
    handleRefreshCompressedStyle,
  };
}
