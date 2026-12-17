import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  resolveEffectiveServiceMode,
  saveStoredServiceMode,
  type AiServiceMode,
  type AppSettings,
  type AppTheme,
  type CloudModelCatalog,
  type HostCapabilities,
  type PermissionKind,
  type PermissionStatus,
  type ProbePersonalModelsResult,
  type SecretPersistenceBridge,
  type TestConnectionResultPayload,
} from '../bridge-client';
import {
  CustomButton,
  CustomDialog,
  CustomSelect,
  CustomSlider,
  CustomSwitch,
  CustomTextarea,
  Icon,
  KeyleafLogo,
  SegmentedControl,
  useToast,
} from '../ui-primitives';
import { useI18n, type Language } from '../i18n';
import { useNoteLanguage, type NoteLanguage } from '../shared/noteLanguage';
import { NoteLanguageSelector } from './NoteLanguageSelector';
import { NoteServerSettingsSection } from './NoteServerSettingsSection';
import { PwaSettingsInstallSection } from './PwaInstallControl';
import { useOptionalCloudSession } from './useCloudSession';
import {
  buildLocalizedNoteStyleOptions,
  type CapturePace,
  DEFAULT_STUDIO_PREFERENCES,
  type FinalReviewDepth,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './useStudioPreferences';
import { GUEST_USER_PROFILE, type UserProfile } from './useWorkspaceStorage';

export type SettingsDialogProps = Readonly<{
  open: boolean;
  settings: AppSettings;
  capabilities?: HostCapabilities;
  theme: AppTheme;
  permissions: PermissionStatus;
  studioPreferences?: StudioPreferences;
  testConnectionResult: TestConnectionResultPayload | null;
  userProfile?: UserProfile;
  onClose: () => void;
  onSave: (settings: AppSettings) => void | Promise<void>;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  onTestConnection: (settings: AppSettings) => void;
  onTestConnectionForMode?: (settings: AppSettings, serviceMode: AiServiceMode) => void;
  onSetTheme: (theme: AppTheme) => void;
  onRequestPermission: (kind: PermissionKind) => void;
  onOpenAccount?: () => void;
  onSignOut?: () => boolean | void;
  cloudBaseUrl?: string | null;
  hasCloudAuth?: boolean;
  serviceModeStorage?: Storage | null;
  fetchHostedCatalog?: (signal?: AbortSignal) => Promise<CloudModelCatalog>;
  probePersonalModels?: (
    settings: AppSettings,
    signal?: AbortSignal,
  ) => Promise<ProbePersonalModelsResult>;
  secretPersistence?: SecretPersistenceBridge;
  noteLanguage?: NoteLanguage;
  onChangeNoteLanguage?: (language: NoteLanguage) => void;
  onReplayOnboarding?: () => void;
}>;

type SettingsSectionId = 'audio' | 'general' | 'ai' | 'notes';

const SETTINGS_SECTIONS: readonly {
  id: SettingsSectionId;
  domId: string;
  labelKey: 'settings.navAudio' | 'settings.navGeneral' | 'settings.navAiKeys' | 'settings.navNotes';
}[] = [
  { id: 'audio', domId: 'settings-section-audio', labelKey: 'settings.navAudio' },
  { id: 'general', domId: 'settings-section-general', labelKey: 'settings.navGeneral' },
  { id: 'ai', domId: 'settings-section-ai', labelKey: 'settings.navAiKeys' },
  { id: 'notes', domId: 'settings-section-notes', labelKey: 'settings.navNotes' },
];

export function SettingsDialog({
  open,
  settings,
  capabilities,
  theme,
  permissions,
  studioPreferences = DEFAULT_STUDIO_PREFERENCES,
  testConnectionResult,
  userProfile = GUEST_USER_PROFILE,
  onClose,
  onSave,
  onSaveStudioPreferences,
  onTestConnection,
  onTestConnectionForMode,
  onSetTheme,
  onRequestPermission,
  onOpenAccount,
  onSignOut,
  cloudBaseUrl,
  hasCloudAuth,
  serviceModeStorage,
  fetchHostedCatalog,
  probePersonalModels,
  secretPersistence,
  noteLanguage: controlledNoteLanguage,
  onChangeNoteLanguage: controlledOnChangeNoteLanguage,
  onReplayOnboarding,
}: SettingsDialogProps) {
  const { pushToast } = useToast();
  const { t, language, setLanguage } = useI18n();
  const [storedNoteLanguage, setStoredNoteLanguage] = useNoteLanguage();
  const activeNoteLanguage = controlledNoteLanguage ?? storedNoteLanguage;
  const handleNoteLanguageChange = controlledOnChangeNoteLanguage ?? setStoredNoteLanguage;
  const [rememberKeysDraft, setRememberKeysDraft] = useState<boolean>(
    () => secretPersistence?.getRememberKeys() ?? true,
  );
  const [activeSection, setActiveSection] = useState<SettingsSectionId>('audio');
  const dialogBodyRef = useRef<HTMLDivElement | null>(null);
  const scrollLockRef = useRef<{ target: SettingsSectionId; expiresAt: number } | null>(null);
  const cloudCtx = useOptionalCloudSession();
  const effectiveCloudBaseUrl =
    cloudBaseUrl !== undefined ? cloudBaseUrl : (cloudCtx?.cloudBaseUrl ?? null);
  const effectiveHasCloudAuth =
    hasCloudAuth !== undefined ? hasCloudAuth : cloudCtx?.isAuthenticated;
  const syncStatus = cloudCtx?.syncStatus;
  const cloudSyncAvailable = capabilities?.cloudSync === true;
  const savedHasPersonalCredentials =
    settings.baseUrl.trim().length > 0 &&
    (settings.hasApiKey === true || settings.apiKey.trim().length > 0);
  const [settingsForm, setSettingsForm] = useState<AppSettings>(settings);
  const [draftServiceMode, setDraftServiceMode] = useState<AiServiceMode>(() =>
    resolveEffectiveServiceMode({
      cloudSyncAvailable,
      hasPersonalCredentials: savedHasPersonalCredentials,
      hasCloudAuth: effectiveHasCloudAuth,
      storage: serviceModeStorage,
    }),
  );
  const [prefsForm, setPrefsForm] = useState<StudioPreferences>(studioPreferences);
  const [testing, setTesting] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [clearCfAccessSecret, setClearCfAccessSecret] = useState(false);
  const [vaultResetPending, setVaultResetPending] = useState(false);
  const initialThemeRef = useRef<AppTheme>(theme);
  const wasOpenRef = useRef(false);

  const settingsFormRef = useRef<AppSettings>(settingsForm);
  settingsFormRef.current = settingsForm;
  const effectiveServiceMode: AiServiceMode = cloudSyncAvailable ? draftServiceMode : 'personal';
  const effectiveServiceModeRef = useRef<AiServiceMode>(effectiveServiceMode);
  effectiveServiceModeRef.current = effectiveServiceMode;

  const personalModelsRef = useRef<{ liveModel: string; consolidatorModel: string }>({
    liveModel: settings.liveModel,
    consolidatorModel: settings.consolidatorModel,
  });
  const hostedModelsRef = useRef<{ liveModel: string; consolidatorModel: string }>({
    liveModel: settings.liveModel,
    consolidatorModel: settings.consolidatorModel,
  });
  const personalModelsPinnedRef = useRef<boolean>(
    effectiveServiceMode === 'personal' || savedHasPersonalCredentials,
  );

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      initialThemeRef.current = theme;
    }
    wasOpenRef.current = open;
    if (!open) return;
    const nextSettings: AppSettings = {
      ...settings,
      theme,
      clearApiKey: undefined,
      clearCfAccessSecret: undefined,
    };
    const resolvedMode = resolveEffectiveServiceMode({
      cloudSyncAvailable,
      hasPersonalCredentials: savedHasPersonalCredentials,
      hasCloudAuth: effectiveHasCloudAuth,
      storage: serviceModeStorage,
    });
    settingsFormRef.current = nextSettings;
    setSettingsForm(nextSettings);
    setDraftServiceMode(resolvedMode);
    personalModelsRef.current = {
      liveModel: settings.liveModel,
      consolidatorModel: settings.consolidatorModel,
    };
    hostedModelsRef.current = {
      liveModel: settings.liveModel,
      consolidatorModel: settings.consolidatorModel,
    };
    personalModelsPinnedRef.current =
      resolvedMode === 'personal' || savedHasPersonalCredentials;
    setPrefsForm(studioPreferences);
    setTesting(false);
    setClearApiKey(false);
    setClearCfAccessSecret(false);
    setVaultResetPending(false);
    setRememberKeysDraft(secretPersistence?.getRememberKeys() ?? true);
    scrollLockRef.current = null;
    setActiveSection('audio');
  }, [
    open,
    settings,
    studioPreferences,
    theme,
    cloudSyncAvailable,
    savedHasPersonalCredentials,
    effectiveHasCloudAuth,
    serviceModeStorage,
    secretPersistence,
  ]);

  // Track active section while scrolling the Settings dialog body (never scrolls outer window)
  useEffect(() => {
    if (!open) return;
    const container = dialogBodyRef.current;
    if (!container) return;
    const clearLock = () => {
      scrollLockRef.current = null;
    };
    const handleScroll = () => {
      const lock = scrollLockRef.current;
      if (lock) {
        if (Date.now() < lock.expiresAt) {
          setActiveSection(lock.target);
          return;
        }
        scrollLockRef.current = null;
      }
      const hasOverflow = container.scrollHeight > container.clientHeight + 8;
      if (
        hasOverflow &&
        container.scrollTop + container.clientHeight >= container.scrollHeight - 8
      ) {
        setActiveSection('notes');
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const useGeometry = containerRect.height > 0;
      const scrollTop = container.scrollTop;
      let current: SettingsSectionId = 'audio';
      for (const sec of SETTINGS_SECTIONS) {
        const el = container.querySelector<HTMLElement>(`#${sec.domId}`);
        if (!el) continue;
        const passed = useGeometry
          ? el.getBoundingClientRect().top - containerRect.top <= 40
          : el.offsetTop - 24 <= scrollTop;
        if (passed) {
          current = sec.id;
        }
      }
      setActiveSection(current);
    };
    container.addEventListener('scroll', handleScroll, { passive: true });
    container.addEventListener('wheel', clearLock, { passive: true });
    container.addEventListener('touchstart', clearLock, { passive: true });
    container.addEventListener('pointerdown', clearLock, { passive: true });
    return () => {
      container.removeEventListener('scroll', handleScroll);
      container.removeEventListener('wheel', clearLock);
      container.removeEventListener('touchstart', clearLock);
      container.removeEventListener('pointerdown', clearLock);
    };
  }, [open]);

  const handleJumpToSection = useCallback((sectionId: SettingsSectionId, domId: string) => {
    setActiveSection(sectionId);
    const container = dialogBodyRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(`#${domId}`);
    if (!target) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const rawTop =
      containerRect.height > 0
        ? container.scrollTop + (targetRect.top - containerRect.top) - 8
        : target.offsetTop - 8;
    const maxScroll =
      container.scrollHeight > container.clientHeight
        ? container.scrollHeight - container.clientHeight
        : rawTop;
    const top = Math.max(0, Math.min(rawTop, maxScroll));
    // Hold the clicked section active while smooth scrolling settles or when clamped by bottom height
    scrollLockRef.current = {
      target: sectionId,
      expiresAt: Date.now() + (reducedMotion ? 150 : 750),
    };
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
    } else {
      container.scrollTop = top;
    }
  }, []);

  const handleCancel = () => {
    if (theme !== initialThemeRef.current) {
      onSetTheme(initialThemeRef.current);
    }
    onClose();
  };

  useEffect(() => {
    if (testConnectionResult !== null) {
      setTesting(false);
    }
  }, [testConnectionResult]);

  const isVaultCorrupted = !vaultResetPending && settings.vaultStatus === 'corrupted';
  const hasSavedApiKey =
    !isVaultCorrupted &&
    !vaultResetPending &&
    settings.hasApiKey === true &&
    settings.apiKey.length === 0;
  const hasSavedCfSecret =
    !isVaultCorrupted &&
    !vaultResetPending &&
    settings.hasCfAccess === true &&
    settings.cfAccessClientSecret.length === 0;

  const isGuestProfile = userProfile.provider === 'guest';

  const buildOutboundSettings = (): AppSettings => {
    const next: AppSettings = {
      ...settingsForm,
      theme,
    };
    delete next.clearApiKey;
    delete next.clearCfAccessSecret;
    if (clearApiKey && settingsForm.apiKey.trim().length === 0) {
      next.clearApiKey = true;
    }
    if (clearCfAccessSecret && settingsForm.cfAccessClientSecret.trim().length === 0) {
      next.clearCfAccessSecret = true;
    }
    return next;
  };

  const handleResetSavedKeys = () => {
    setVaultResetPending(true);
    setClearApiKey(false);
    setClearCfAccessSecret(false);
    const resetData: AppSettings = {
      ...settingsForm,
      apiKey: '',
      cfAccessClientSecret: '',
      hasApiKey: false,
      hasCfAccess: false,
      vaultStatus: 'ok',
      clearApiKey: true,
      clearCfAccessSecret: true,
      theme,
    };
    setSettingsForm({
      ...resetData,
      clearApiKey: undefined,
      clearCfAccessSecret: undefined,
    });
    onSave(resetData);
  };

  const handleChangeSettings = useCallback(
    (updater: (prev: AppSettings) => AppSettings) => {
      const prev = settingsFormRef.current;
      const next = updater(prev);
      settingsFormRef.current = next;
      setSettingsForm(next);

      if (next.liveModel !== prev.liveModel || next.consolidatorModel !== prev.consolidatorModel) {
        const pair = { liveModel: next.liveModel, consolidatorModel: next.consolidatorModel };
        if (effectiveServiceModeRef.current === 'hosted') {
          hostedModelsRef.current = pair;
          if (!personalModelsPinnedRef.current) {
            personalModelsRef.current = pair;
          }
        } else {
          personalModelsPinnedRef.current = true;
          personalModelsRef.current = pair;
        }
      }
    },
    [],
  );

  const handleHostedSelfHeal = useCallback((nextFast: string, nextDeep: string) => {
    const pair = { liveModel: nextFast, consolidatorModel: nextDeep };
    hostedModelsRef.current = pair;
    if (!personalModelsPinnedRef.current) {
      personalModelsRef.current = pair;
    }
    if (effectiveServiceModeRef.current === 'hosted') {
      const next: AppSettings = {
        ...settingsFormRef.current,
        liveModel: nextFast,
        consolidatorModel: nextDeep,
      };
      settingsFormRef.current = next;
      setSettingsForm(next);
    }
  }, []);

  const handleChangeServiceMode = useCallback((nextMode: AiServiceMode) => {
    const prevMode = effectiveServiceModeRef.current;
    if (nextMode === prevMode) return;
    const currentPair = {
      liveModel: settingsFormRef.current.liveModel,
      consolidatorModel: settingsFormRef.current.consolidatorModel,
    };
    if (prevMode === 'hosted') {
      hostedModelsRef.current = currentPair;
      if (!personalModelsPinnedRef.current) {
        personalModelsRef.current = currentPair;
      }
    } else {
      personalModelsRef.current = currentPair;
    }
    effectiveServiceModeRef.current = nextMode;
    setDraftServiceMode(nextMode);
    const targetPair =
      nextMode === 'personal' ? personalModelsRef.current : hostedModelsRef.current;
    const nextSettings: AppSettings = {
      ...settingsFormRef.current,
      liveModel: targetPair.liveModel,
      consolidatorModel: targetPair.consolidatorModel,
    };
    settingsFormRef.current = nextSettings;
    setSettingsForm(nextSettings);
  }, []);

  const handleTest = () => {
    setTesting(true);
    const outbound = buildOutboundSettings();
    if (onTestConnectionForMode) {
      onTestConnectionForMode(outbound, effectiveServiceMode);
    } else {
      onTestConnection(outbound);
    }
  };

  const handleSave = () => {
    if (cloudSyncAvailable) {
      saveStoredServiceMode(draftServiceMode, serviceModeStorage);
    }
    const rememberPromise =
      secretPersistence?.supported && rememberKeysDraft !== secretPersistence.getRememberKeys()
        ? secretPersistence.setRememberKeys(rememberKeysDraft)
        : undefined;
    onSaveStudioPreferences?.(prefsForm);
    const saveResult = onSave(buildOutboundSettings());
    pushToast({
      kind: 'success',
      icon: 'check',
      title: t('settings.saved'),
    });
    const pending: Promise<unknown>[] = [];
    if (rememberPromise) {
      pending.push(rememberPromise);
    }
    if (saveResult && typeof (saveResult as Promise<unknown>).then === 'function') {
      pending.push(saveResult as Promise<unknown>);
    }
    if (pending.length > 0) {
      void Promise.allSettled(pending).finally(() => {
        onClose();
      });
    } else {
      onClose();
    }
  };

  const handleThemeSelect = (nextTheme: AppTheme) => {
    setSettingsForm((prev) => ({ ...prev, theme: nextTheme }));
    onSetTheme(nextTheme);
  };

  const handleAccountAction = () => {
    if (onOpenAccount) {
      onOpenAccount();
    } else {
      pushToast({
        kind: 'info',
        title: t('settings.localWorkspaceTitle'),
        description: t('settings.localWorkspaceDesc'),
      });
    }
  };

  const handleSignOutAction = () => {
    if (onSignOut?.() === false) return;
    pushToast({
      kind: 'info',
      title: t('settings.signedOutTitle'),
      description: t('settings.signedOutDesc'),
    });
  };

  const noteStyleOptions = buildLocalizedNoteStyleOptions(t);

  return (
    <CustomDialog
      open={open}
      onClose={handleCancel}
      title={t('settings.title')}
      maxWidthClass="max-w-[520px]"
      maxHeightStyle="min(736px, calc(var(--vn-viewport-height, 100dvh) * 0.92))"
      bodyRef={dialogBodyRef}
      subheader={
        <nav aria-label={t('settings.sectionNavAria')} data-testid="settings-section-nav">
          <SegmentedControl<SettingsSectionId>
            ariaLabel={t('settings.sectionNavAria')}
            size="sm"
            fullWidth
            value={activeSection}
            onChange={(nextId) => {
              const target = SETTINGS_SECTIONS.find((sec) => sec.id === nextId);
              if (target) {
                handleJumpToSection(target.id, target.domId);
              }
            }}
            options={SETTINGS_SECTIONS.map((sec) => ({
              value: sec.id,
              label: t(sec.labelKey),
              testId: `settings-nav-${sec.id}`,
            }))}
          />
        </nav>
      }
      footer={
        <>
          <CustomButton variant="ghost" visualSize="sm" onClick={handleCancel}>
            {t('common.cancel')}
          </CustomButton>
          <CustomButton variant="primary" visualSize="sm" onClick={handleSave}>
            {t('common.save')}
          </CustomButton>
        </>
      }
    >
      <div className="relative flex flex-col gap-4">
        {/* Account & Cloud Sync (Top of Settings for immediate visibility) */}
        <section className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[13px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('settings.account')}
          </h3>

          <div
            data-testid="settings-account-card"
            className="flex flex-col gap-2.5 rounded-[12px] px-3.5 py-3"
            style={{
              backgroundColor: 'var(--bg-rail)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="inline-flex size-[34px] shrink-0 items-center justify-center rounded-full text-[12.5px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                  }}
                >
                  {userProfile.initials}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="truncate text-[13.5px] font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {userProfile.name}
                    </span>
                    {isGuestProfile ? (
                      <span
                        className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent-text)',
                        }}
                      >
                        {t('common.guest')}
                      </span>
                    ) : null}
                  </div>
                  <div
                    className="truncate text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {isGuestProfile && userProfile.email === 'Local device workspace'
                      ? t('settings.localDeviceWorkspace')
                      : userProfile.email}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {isGuestProfile ? (
                  <CustomButton variant="outline" visualSize="xs" onClick={handleAccountAction}>
                    {t('common.signIn')}
                  </CustomButton>
                ) : (
                  <>
                    <CustomButton variant="outline" visualSize="xs" onClick={handleAccountAction}>
                      {t('settings.manage')}
                    </CustomButton>
                    {onSignOut ? (
                      <CustomButton variant="ghost" visualSize="xs" onClick={handleSignOutAction}>
                        {t('common.signOut')}
                      </CustomButton>
                    ) : null}
                  </>
                )}
              </div>
            </div>

            {effectiveHasCloudAuth && syncStatus ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-2"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <span
                  className="inline-flex items-center gap-1.5 text-[12px] font-medium"
                  style={{
                    color:
                      syncStatus.status === 'error'
                        ? 'var(--danger-text)'
                        : syncStatus.status === 'synced'
                          ? 'var(--success-text)'
                          : 'var(--text-secondary)',
                  }}
                >
                  <Icon
                    name={
                      syncStatus.status === 'syncing'
                        ? 'refresh-cw'
                        : syncStatus.status === 'error'
                          ? 'alert-triangle'
                          : syncStatus.status === 'offline'
                            ? 'cloud-off'
                            : 'cloud'
                    }
                    size={13}
                    className={syncStatus.status === 'syncing' ? 'animate-spin' : undefined}
                  />
                  <span>
                    {syncStatus.status === 'syncing'
                      ? 'Syncing notes...'
                      : syncStatus.status === 'synced'
                        ? 'Cloud sync active'
                        : syncStatus.status === 'offline'
                          ? 'Offline - will sync when reconnected'
                          : syncStatus.status === 'error'
                            ? syncStatus.lastError ?? 'Sync needs attention'
                            : 'Local workspace'}
                  </span>
                </span>
                {cloudCtx?.syncNow ? (
                  <CustomButton
                    variant="ghost"
                    visualSize="xs"
                    loading={syncStatus.status === 'syncing'}
                    onClick={() => void cloudCtx.syncNow()}
                  >
                    Sync now
                  </CustomButton>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />
        {/* Audio & Microphone Sensitivity */}
        <section id="settings-section-audio" className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[13px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('settings.audio')}
          </h3>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.micSensitivity')}
              </span>
              <span
                className="font-mono text-[12px] font-medium tabular-nums"
                style={{ color: 'var(--accent-text)' }}
              >
                {prefsForm.micSensitivity}%
              </span>
            </div>
            <CustomSlider
              value={prefsForm.micSensitivity}
              min={0}
              max={100}
              stepMs={5}
              largeStepMs={15}
              ariaLabel={t('settings.micSensitivity')}
              ariaValueText={t('settings.micSensitivityValue', { value: prefsForm.micSensitivity })}
              className="-my-2.5"
              onChange={(val) =>
                setPrefsForm((prev) => ({ ...prev, micSensitivity: val }))
              }
            />
            <div
              className="flex items-center justify-between text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>{t('settings.low')}</span>
              <span>{t('settings.auto')}</span>
              <span>{t('settings.high')}</span>
            </div>
          </div>

          <CustomSwitch
            id="settings-noise-suppression"
            size="sm"
            label={t('settings.noiseSuppression')}
            description={t('settings.noiseSuppressionDesc')}
            checked={prefsForm.noiseSuppression}
            onCheckedChange={(checked) =>
              setPrefsForm((prev) => ({ ...prev, noiseSuppression: checked }))
            }
          />
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Meeting Recording Preferences */}
        <section className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[13px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('settings.meetingRecording')}
          </h3>

          <CustomSwitch
            id="settings-auto-record-meetings"
            size="sm"
            label={t('settings.offerRecord')}
            description={t('settings.offerRecordDesc')}
            checked={prefsForm.autoRecordMeetings}
            onCheckedChange={(checked) =>
              setPrefsForm((prev) => ({ ...prev, autoRecordMeetings: checked }))
            }
          />

          <CustomSwitch
            id="settings-save-local-backup"
            size="sm"
            label={t('settings.localBackup')}
            description={t('settings.localBackupDesc')}
            checked={prefsForm.saveLocalAudioBackup}
            onCheckedChange={(checked) =>
              setPrefsForm((prev) => ({ ...prev, saveLocalAudioBackup: checked }))
            }
          />
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Appearance */}
        <section id="settings-section-general" className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[13px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('settings.appearance')}
          </h3>

          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.displayTheme')}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {t('settings.displayThemeDesc')}
              </span>
            </div>
            <div className="w-[152px] shrink-0">
              <SegmentedControl<AppTheme>
                ariaLabel={t('settings.displayTheme')}
                size="sm"
                fullWidth
                value={theme}
                onChange={handleThemeSelect}
                options={[
                  { value: 'light', label: t('settings.light') },
                  { value: 'dark', label: t('settings.dark') },
                ]}
              />
            </div>
          </div>

          <PwaSettingsInstallSection />
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Language */}
        <section className="flex flex-col gap-2.5" data-testid="settings-language-section">
          <h3
            className="m-0 text-[13px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('settings.language')}
          </h3>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.language')}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {t('settings.languageDesc')}
              </span>
            </div>
            <SegmentedControl<Language>
              ariaLabel={t('settings.language')}
              size="sm"
              value={language}
              onChange={setLanguage}
              options={[
                { value: 'vi', label: t('settings.languageVi') },
                { value: 'en', label: t('settings.languageEn') },
              ]}
            />
          </div>
        </section>

        {onReplayOnboarding ? (
          <>
            <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

            {/* Interactive Guide Replay */}
            <section className="flex flex-col gap-2.5" data-testid="settings-onboarding-section">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-col">
                  <span
                    className="text-[13.5px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t('settings.replayGuide')}
                  </span>
                  <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {t('settings.replayGuideDesc')}
                  </span>
                </div>
                <CustomButton
                  variant="secondary"
                  visualSize="sm"
                  data-testid="settings-replay-onboarding"
                  onClick={() => {
                    handleCancel();
                    onReplayOnboarding();
                  }}
                >
                  <Icon name="help-circle" size={14} />
                  {t('settings.replayGuideAction')}
                </CustomButton>
              </div>
            </section>
          </>
        ) : null}

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Note Server (Mounted in DOM for E2E & direct scroll access) */}
        <div id="settings-section-ai">
          <NoteServerSettingsSection
            open={open}
            settingsForm={settingsForm}
            capabilities={capabilities}
            userProfile={userProfile}
            isVaultCorrupted={isVaultCorrupted}
            hasSavedApiKey={hasSavedApiKey}
            hasSavedCfSecret={hasSavedCfSecret}
            clearApiKey={clearApiKey}
            clearCfAccessSecret={clearCfAccessSecret}
            testing={testing}
            testConnectionResult={testConnectionResult}
            onChangeSettings={handleChangeSettings}
            onToggleClearApiKey={() => setClearApiKey((prev) => !prev)}
            onClearApiKeyFlag={() => setClearApiKey(false)}
            onToggleClearCfSecret={() => setClearCfAccessSecret((prev) => !prev)}
            onClearCfSecretFlag={() => setClearCfAccessSecret(false)}
            onResetSavedKeys={handleResetSavedKeys}
            onTestConnection={handleTest}
            onOpenAccount={onOpenAccount ? handleAccountAction : undefined}
            cloudBaseUrl={effectiveCloudBaseUrl}
            onChangeCloudBaseUrl={cloudCtx?.setCloudBaseUrl}
            hasCloudAuth={effectiveHasCloudAuth}
            serviceMode={draftServiceMode}
            onChangeServiceMode={handleChangeServiceMode}
            onHostedSelfHeal={handleHostedSelfHeal}
            buildProbeSettings={buildOutboundSettings}
            serviceModeStorage={serviceModeStorage}
            fetchHostedCatalog={fetchHostedCatalog}
            probePersonalModels={probePersonalModels}
            showRememberKeysToggle={Boolean(secretPersistence?.supported)}
            rememberKeysOnDevice={
              secretPersistence ? secretPersistence.supported && rememberKeysDraft : true
            }
            onChangeRememberKeysOnDevice={setRememberKeysDraft}
          />
        </div>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Note Summary & Capture Preferences */}
        <section id="settings-section-notes" className="flex flex-col gap-3">
          <h3
            className="m-0 text-[13px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('settings.noteSummary')}
          </h3>

          <CustomSelect
            id="settings-note-style"
            label={t('settings.noteStyle')}
            value={prefsForm.summaryStyle}
            options={noteStyleOptions}
            onChange={(val) =>
              setPrefsForm((prev) => ({ ...prev, summaryStyle: val as NoteSummaryStyle }))
            }
          />

          <div className="flex flex-col gap-1.5">
            <span
              className="text-[12.5px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('noteLanguage.label')}
            </span>
            <NoteLanguageSelector
              value={activeNoteLanguage}
              onChange={handleNoteLanguageChange}
              testIdPrefix="settings-note-language"
            />
          </div>

          {prefsForm.summaryStyle === 'custom' ? (
            <CustomTextarea
              id="settings-custom-instructions"
              label={t('settings.yourInstructions')}
              rows={3}
              helperText={t('settings.instructionsHelper')}
              placeholder={t('settings.instructionsPlaceholder')}
              value={prefsForm.customSummaryPrompt}
              onChange={(e) =>
                setPrefsForm((prev) => ({ ...prev, customSummaryPrompt: e.target.value }))
              }
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.finalReview')}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {t('settings.finalReviewDesc')}
              </span>
            </div>
            <SegmentedControl<FinalReviewDepth>
              ariaLabel={t('settings.finalReview')}
              size="sm"
              value={prefsForm.finalReviewDepth}
              onChange={(depth) =>
                setPrefsForm((prev) => ({ ...prev, finalReviewDepth: depth }))
              }
              options={[
                { value: 'thorough', label: t('settings.thorough') },
                { value: 'standard', label: t('settings.standard') },
                { value: 'off', label: t('settings.off') },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.capturePace')}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {t('settings.capturePaceDesc')}
              </span>
            </div>
            <SegmentedControl<CapturePace>
              ariaLabel={t('settings.capturePace')}
              size="sm"
              value={prefsForm.capturePace ?? 'balanced'}
              onChange={(pace) =>
                setPrefsForm((prev) => ({ ...prev, capturePace: pace }))
              }
              options={[
                { value: 'balanced', label: t('settings.balanced') },
                { value: 'fast', label: t('settings.fast') },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.backgroundRecording')}
              </span>
              <span
                className="text-[12px]"
                style={{
                  color: permissions.batteryUnrestricted
                    ? 'var(--success-text)'
                    : 'var(--text-secondary)',
                }}
              >
                {permissions.batteryUnrestricted ? t('settings.allowed') : t('settings.needsPermission')}
              </span>
            </div>
            {!permissions.batteryUnrestricted ? (
              <CustomButton
                variant="secondary"
                visualSize="sm"
                onClick={() => onRequestPermission('battery')}
              >
                {t('settings.openBatterySettings')}
              </CustomButton>
            ) : null}
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <KeyleafLogo size={18} />
          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            {t('settings.tagline')}
          </span>
        </div>
      </div>
    </CustomDialog>
  );
}
