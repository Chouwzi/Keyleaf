import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import {
  applyPwaUpdate,
  consumePwaLaunchAction,
  createScreenKeepAwakeController,
  dismissPwaInstallPrompt,
  getPwaInstallState,
  isPwaUpdateAvailable,
  promptPwaInstall,
  subscribePwaInstallState,
  subscribePwaLaunchActions,
  subscribePwaUpdate,
  type PwaInstallState,
  type PwaLaunchAction,
  type PwaWindowLike,
  type ScreenKeepAwakeController,
} from '../shared/pwaLifecycle';
import { CustomButton, CustomDialog, Icon, useToast } from '../ui-primitives';

const PWA_UPDATE_TOAST_ID = 'pwa-update-available';

function usePwaInstallState(): PwaInstallState {
  const [state, setState] = useState<PwaInstallState>(() => getPwaInstallState());

  useEffect(() => subscribePwaInstallState(setState), []);

  return state;
}

function IosShareIcon() {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3v12" />
      <path d="m8 7 4-4 4 4" />
      <path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
    </svg>
  );
}

function AddToHomeScreenIcon() {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="4" y="4" width="16" height="16" rx="3.5" />
      <path d="M12 8.5v7" />
      <path d="M8.5 12h7" />
    </svg>
  );
}

export type IosInstallGuideDialogProps = Readonly<{
  open: boolean;
  onClose: () => void;
}>;

export function IosInstallGuideDialog({ open, onClose }: IosInstallGuideDialogProps) {
  const { t } = useI18n();

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title={t('pwa.iosGuideTitle')}
      description={t('pwa.iosGuideSubtitle')}
      maxWidthClass="max-w-[420px]"
      footer={
        <CustomButton
          variant="primary"
          visualSize="sm"
          data-testid="pwa-ios-guide-done"
          onClick={onClose}
        >
          {t('pwa.iosGuideDone')}
        </CustomButton>
      }
    >
      <ol
        data-testid="pwa-ios-install-steps"
        className="m-0 flex list-none flex-col gap-3 p-0"
      >
        <li
          className="flex items-start gap-3 rounded-[12px] p-3.5"
          style={{
            backgroundColor: 'var(--bg-rail)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <span
            aria-hidden="true"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px]"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-text)',
            }}
          >
            <IosShareIcon />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className="text-[16px] font-semibold leading-snug md:text-[14px]"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('pwa.iosGuideStep1Title')}
            </span>
            <span
              className="text-[16px] leading-[1.45] md:text-[12.5px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('pwa.iosGuideStep1Desc')}
            </span>
          </div>
        </li>

        <li
          className="flex items-start gap-3 rounded-[12px] p-3.5"
          style={{
            backgroundColor: 'var(--bg-rail)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <span
            aria-hidden="true"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px]"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-text)',
            }}
          >
            <AddToHomeScreenIcon />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className="text-[16px] font-semibold leading-snug md:text-[14px]"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('pwa.iosGuideStep2Title')}
            </span>
            <span
              className="text-[16px] leading-[1.45] md:text-[12.5px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('pwa.iosGuideStep2Desc')}
            </span>
          </div>
        </li>
      </ol>
    </CustomDialog>
  );
}

export function PwaSettingsInstallSection() {
  const { t } = useI18n();
  const installState = usePwaInstallState();
  const [installing, setInstalling] = useState(false);
  const [iosGuideOpen, setIosGuideOpen] = useState(false);

  if (!installState.enabled) {
    return null;
  }

  const handleInstallClick = () => {
    if (installState.canPromptInstall) {
      setInstalling(true);
      void promptPwaInstall().finally(() => {
        setInstalling(false);
      });
      return;
    }
    if (installState.isIosInstallable) {
      setIosGuideOpen(true);
    }
  };

  const isChromiumPlatform =
    installState.platform === 'chromium-android' ||
    installState.platform === 'chromium-windows' ||
    installState.platform === 'chromium-other';

  let descriptionText = t('pwa.settingsUnsupportedDesc');
  if (installState.isInstalled) {
    descriptionText = t('pwa.settingsInstalledDesc');
  } else if (installState.canPromptInstall) {
    descriptionText = t('pwa.settingsAvailableDesc');
  } else if (installState.isIosInstallable) {
    descriptionText = t('pwa.settingsIosDesc');
  } else if (isChromiumPlatform) {
    descriptionText = t('pwa.settingsChromiumHintDesc');
  }

  const showInstallButton =
    !installState.isInstalled &&
    (installState.canPromptInstall || installState.isIosInstallable);

  return (
    <>
      <div
        data-testid="pwa-settings-install-section"
        className="flex flex-wrap items-center justify-between gap-3 border-t pt-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            className="text-[16px] font-medium md:text-[13.5px]"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('pwa.settingsTitle')}
          </span>
          <span
            className="text-[16px] leading-[1.45] md:text-[12px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {descriptionText}
          </span>
        </div>

        {installState.isInstalled ? (
          <span
            data-testid="pwa-installed-badge"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[13px] font-semibold md:text-[12px]"
            style={{
              backgroundColor: 'var(--success-soft)',
              color: 'var(--success-text)',
            }}
          >
            <Icon name="check-circle" size={14} />
            <span>{t('pwa.installedBadge')}</span>
          </span>
        ) : showInstallButton ? (
          <CustomButton
            variant="secondary"
            visualSize="sm"
            data-testid="pwa-settings-install-btn"
            loading={installing}
            onClick={handleInstallClick}
          >
            <Icon name="download" size={14} />
            <span>{t('pwa.installAction')}</span>
          </CustomButton>
        ) : null}
      </div>

      <IosInstallGuideDialog open={iosGuideOpen} onClose={() => setIosGuideOpen(false)} />
    </>
  );
}

export function PwaInstallBanner() {
  const { t } = useI18n();
  const installState = usePwaInstallState();
  const [installing, setInstalling] = useState(false);
  const [iosGuideOpen, setIosGuideOpen] = useState(false);

  const canDisplayBanner =
    installState.enabled &&
    !installState.isInstalled &&
    !installState.dismissed &&
    (installState.canPromptInstall || installState.isIosInstallable);

  if (!canDisplayBanner) {
    return null;
  }

  const handleInstallClick = () => {
    if (installState.canPromptInstall) {
      setInstalling(true);
      void promptPwaInstall().finally(() => {
        setInstalling(false);
      });
      return;
    }
    if (installState.isIosInstallable) {
      setIosGuideOpen(true);
    }
  };

  return (
    <>
      <div
        role="region"
        aria-label={t('pwa.bannerRegionAria')}
        data-testid="pwa-install-banner"
        className="shrink-0 px-4 py-2.5"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderTop: '1px solid var(--border-hairline)',
        }}
      >
        <div
          className="mx-auto flex w-full max-w-[960px] flex-wrap items-center justify-between gap-3 rounded-[12px] px-3.5 py-2.5"
          style={{
            backgroundColor: 'var(--bg-rail)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span
              aria-hidden="true"
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px]"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-text)',
              }}
            >
              <Icon name="download" size={16} />
            </span>
            <div className="flex min-w-0 flex-1 flex-col">
              <span
                className="text-[16px] font-semibold leading-snug md:text-[13.5px]"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('pwa.bannerTitle')}
              </span>
              <span
                className="text-[16px] leading-[1.4] md:text-[12px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {installState.canPromptInstall ? t('pwa.bannerDesc') : t('pwa.bannerIosDesc')}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <CustomButton
              variant="primary"
              visualSize="sm"
              data-testid="pwa-banner-install-btn"
              loading={installing}
              onClick={handleInstallClick}
            >
              {t('pwa.installAction')}
            </CustomButton>
            <CustomButton
              variant="ghost"
              visualSize="xs"
              data-testid="pwa-banner-dismiss-btn"
              aria-label={t('pwa.dismissAction')}
              onClick={() => dismissPwaInstallPrompt()}
            >
              <Icon name="x" size={14} />
            </CustomButton>
          </div>
        </div>
      </div>

      <IosInstallGuideDialog open={iosGuideOpen} onClose={() => setIosGuideOpen(false)} />
    </>
  );
}

export interface UsePwaWorkspaceEffectsOptions {
  readonly isRecording: boolean;
  readonly isCaptureBusy: boolean;
  readonly isNativeHost: boolean;
  readonly hydrated: boolean;
  readonly authBlocked: boolean;
  readonly defaultCourseId: string | null;
  readonly onOpenLibrary: () => void;
  readonly onOpenNewLecture: (courseId: string) => void;
  readonly onCreateCourse: () => void;
  readonly targetWindow?: PwaWindowLike | null;
}

export function usePwaWorkspaceEffects({
  isRecording,
  isCaptureBusy,
  isNativeHost,
  hydrated,
  authBlocked,
  defaultCourseId,
  onOpenLibrary,
  onOpenNewLecture,
  onCreateCourse,
  targetWindow,
}: UsePwaWorkspaceEffectsOptions): void {
  const { t } = useI18n();
  const { pushToast, dismissToast } = useToast();
  const [updateAvailable, setUpdateAvailable] = useState<boolean>(() => isPwaUpdateAvailable());
  const isCaptureBusyRef = useRef(isCaptureBusy);
  isCaptureBusyRef.current = isCaptureBusy;
  const updateToastShownRef = useRef(false);
  const keepAwakeRef = useRef<ScreenKeepAwakeController | null>(null);
  const launchActionConsumedRef = useRef(false);
  const pendingLaunchActionRef = useRef<PwaLaunchAction | null>(null);
  const [launchActionTick, setLaunchActionTick] = useState(0);
  const callbacksRef = useRef({ onOpenLibrary, onOpenNewLecture, onCreateCourse });
  callbacksRef.current = { onOpenLibrary, onOpenNewLecture, onCreateCourse };

  useEffect(() => subscribePwaUpdate(setUpdateAvailable), []);

  // Surface SW update prompt only while idle so an active recording is never interrupted or reloaded.
  useEffect(() => {
    if (!updateAvailable) return;
    if (isCaptureBusy) {
      if (updateToastShownRef.current) {
        dismissToast(PWA_UPDATE_TOAST_ID);
        updateToastShownRef.current = false;
      }
      return;
    }
    if (updateToastShownRef.current) return;
    updateToastShownRef.current = true;
    pushToast({
      id: PWA_UPDATE_TOAST_ID,
      kind: 'info',
      title: t('pwa.updateAvailableTitle'),
      description: t('pwa.updateAvailableDesc'),
      durationMs: 0,
      action: {
        label: t('pwa.updateAction'),
        onClick: () => {
          if (isCaptureBusyRef.current) return;
          applyPwaUpdate();
        },
      },
    });
  }, [dismissToast, isCaptureBusy, pushToast, t, updateAvailable]);

  // Keep screen awake during active browser/PWA recording; release cleanly on pause/stop/unmount.
  useEffect(() => {
    if (isNativeHost) return;
    const controller = createScreenKeepAwakeController(targetWindow);
    keepAwakeRef.current = controller;
    return () => {
      controller.dispose();
      if (keepAwakeRef.current === controller) {
        keepAwakeRef.current = null;
      }
    };
  }, [isNativeHost, targetWindow]);

  useEffect(() => {
    if (isNativeHost) return;
    const controller = keepAwakeRef.current;
    if (!controller) return;
    if (isRecording) {
      void controller.acquire();
    } else {
      void controller.release();
    }
  }, [isNativeHost, isRecording, targetWindow]);

  // Consume cold shortcut ?action= first (populates cold-launch dedupe before launchQueue attaches),
  // then dispatch cold/warm shortcut actions once hydrated and signed in.
  useEffect(() => {
    if (isNativeHost) return;
    if (!launchActionConsumedRef.current) {
      launchActionConsumedRef.current = true;
      const coldAction = consumePwaLaunchAction(targetWindow);
      if (coldAction !== null) {
        pendingLaunchActionRef.current = coldAction;
      }
    }
    if (!hydrated || authBlocked || pendingLaunchActionRef.current === null) {
      return;
    }
    const action = pendingLaunchActionRef.current;
    pendingLaunchActionRef.current = null;
    if (action === 'library') {
      callbacksRef.current.onOpenLibrary();
      return;
    }
    if (action === 'new-lecture') {
      if (isCaptureBusyRef.current) return;
      if (defaultCourseId) {
        callbacksRef.current.onOpenNewLecture(defaultCourseId);
      } else {
        callbacksRef.current.onCreateCourse();
      }
    }
  }, [authBlocked, defaultCourseId, hydrated, isNativeHost, launchActionTick, targetWindow]);

  // Subscribe to warm shortcut launches delivered via window.launchQueue (focus-existing).
  useEffect(() => {
    if (isNativeHost) return;
    return subscribePwaLaunchActions((action) => {
      pendingLaunchActionRef.current = action;
      setLaunchActionTick((n) => n + 1);
    }, targetWindow);
  }, [isNativeHost, targetWindow]);
}
