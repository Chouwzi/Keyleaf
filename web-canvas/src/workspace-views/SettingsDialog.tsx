import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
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
import { NoteServerSettingsSection } from './NoteServerSettingsSection';
import {
  type CapturePace,
  DEFAULT_STUDIO_PREFERENCES,
  type FinalReviewDepth,
  NOTE_STYLE_OPTIONS,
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
  onSave: (settings: AppSettings) => void;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  onTestConnection: (settings: AppSettings) => void;
  onTestConnectionForMode?: (settings: AppSettings, serviceMode: AiServiceMode) => void;
  onSetTheme: (theme: AppTheme) => void;
  onRequestPermission: (kind: PermissionKind) => void;
  onOpenAccount?: () => void;
  onSignOut?: () => void;
  cloudBaseUrl?: string | null;
  hasCloudAuth?: boolean;
  serviceModeStorage?: Storage | null;
  fetchHostedCatalog?: (signal?: AbortSignal) => Promise<CloudModelCatalog>;
  probePersonalModels?: (
    settings: AppSettings,
    signal?: AbortSignal,
  ) => Promise<ProbePersonalModelsResult>;
}>;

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
}: SettingsDialogProps) {
  const { pushToast } = useToast();
  const cloudSyncAvailable = capabilities?.cloudSync === true;
  const savedHasPersonalCredentials =
    settings.baseUrl.trim().length > 0 &&
    (settings.hasApiKey === true || settings.apiKey.trim().length > 0);
  const [settingsForm, setSettingsForm] = useState<AppSettings>(settings);
  const [draftServiceMode, setDraftServiceMode] = useState<AiServiceMode>(() =>
    resolveEffectiveServiceMode({
      cloudSyncAvailable,
      hasPersonalCredentials: savedHasPersonalCredentials,
      hasCloudAuth,
      storage: serviceModeStorage,
    }),
  );
  const [prefsForm, setPrefsForm] = useState<StudioPreferences>(studioPreferences);
  const [testing, setTesting] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [clearCfAccessSecret, setClearCfAccessSecret] = useState(false);
  const [vaultResetPending, setVaultResetPending] = useState(false);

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
      hasCloudAuth,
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
  }, [
    open,
    settings,
    studioPreferences,
    theme,
    cloudSyncAvailable,
    savedHasPersonalCredentials,
    hasCloudAuth,
    serviceModeStorage,
  ]);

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
    onSaveStudioPreferences?.(prefsForm);
    onSave(buildOutboundSettings());
    pushToast({
      kind: 'success',
      icon: 'check',
      title: 'Settings saved',
    });
    onClose();
  };

  const handleThemeSelect = (nextTheme: AppTheme) => {
    setSettingsForm((prev) => ({ ...prev, theme: nextTheme }));
    onSetTheme(nextTheme);
  };

  const handleThemeKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown'
    ) {
      event.preventDefault();
      handleThemeSelect(theme === 'light' ? 'dark' : 'light');
    }
  };

  const handleAccountAction = () => {
    if (onOpenAccount) {
      onOpenAccount();
    } else {
      pushToast({
        kind: 'info',
        title: 'Local workspace active',
        description: 'Your notes and audio stay saved on this device.',
      });
    }
  };

  const handleSignOutAction = () => {
    onSignOut?.();
    pushToast({
      kind: 'info',
      title: 'Signed out',
      description: 'Switched back to local workspace mode.',
    });
  };

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title="Settings"
      maxWidthClass="max-w-[440px]"
      maxHeightStyle="min(736px, calc(var(--vn-viewport-height, 100dvh) * 0.92))"
      footer={
        <>
          <CustomButton variant="ghost" visualSize="sm" onClick={onClose}>
            Cancel
          </CustomButton>
          <CustomButton variant="primary" visualSize="sm" onClick={handleSave}>
            Save
          </CustomButton>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {/* Audio & Microphone Sensitivity */}
        <section className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Audio
          </h3>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Microphone sensitivity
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
              ariaLabel="Microphone sensitivity"
              ariaValueText={`${prefsForm.micSensitivity} percent`}
              className="-my-2.5"
              onChange={(val) =>
                setPrefsForm((prev) => ({ ...prev, micSensitivity: val }))
              }
            />
            <div
              className="flex items-center justify-between text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>Low</span>
              <span>Auto</span>
              <span>High</span>
            </div>
          </div>

          <CustomSwitch
            id="settings-noise-suppression"
            size="sm"
            label="Noise suppression"
            description="Filter classroom ambient noise"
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
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Meeting Recording
          </h3>

          <CustomSwitch
            id="settings-auto-record-meetings"
            size="sm"
            label="Offer to record online meetings"
            description="Show a Record button when you join a call"
            checked={prefsForm.autoRecordMeetings}
            onCheckedChange={(checked) =>
              setPrefsForm((prev) => ({ ...prev, autoRecordMeetings: checked }))
            }
          />

          <CustomSwitch
            id="settings-save-local-backup"
            size="sm"
            label="Save local audio backup"
            description="Keep new recordings on this device after processing"
            checked={prefsForm.saveLocalAudioBackup}
            onCheckedChange={(checked) =>
              setPrefsForm((prev) => ({ ...prev, saveLocalAudioBackup: checked }))
            }
          />
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Appearance */}
        <section className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Appearance
          </h3>

          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Display theme
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Switch studio surface mode
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label="Display theme"
              className="grid w-[160px] shrink-0 grid-cols-2 gap-1 rounded-[9px] p-[3px]"
              style={{ backgroundColor: 'var(--bg-subtle)' }}
            >
              <button
                type="button"
                role="radio"
                aria-checked={theme === 'light'}
                onClick={() => handleThemeSelect('light')}
                onKeyDown={handleThemeKeyDown}
                className="-my-[7px] inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center bg-transparent p-0"
              >
                <span
                  className="inline-flex h-[30px] w-full items-center justify-center gap-1.5 rounded-[7px] px-2.5 text-[12.5px] font-medium transition-colors duration-150"
                  style={{
                    backgroundColor: theme === 'light' ? 'var(--bg-card)' : 'transparent',
                    color: theme === 'light' ? 'var(--text-primary)' : 'var(--text-secondary)',
                    boxShadow:
                      theme === 'light' ? '0 1px 2px rgba(15, 23, 42, 0.08)' : 'none',
                  }}
                >
                  <Icon name="sun" size={14} />
                  <span>Light</span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={theme === 'dark'}
                onClick={() => handleThemeSelect('dark')}
                onKeyDown={handleThemeKeyDown}
                className="-my-[7px] inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center bg-transparent p-0"
              >
                <span
                  className="inline-flex h-[30px] w-full items-center justify-center gap-1.5 rounded-[7px] px-2.5 text-[12.5px] font-medium transition-colors duration-150"
                  style={{
                    backgroundColor: theme === 'dark' ? 'var(--bg-card)' : 'transparent',
                    color: theme === 'dark' ? 'var(--text-primary)' : 'var(--text-secondary)',
                    boxShadow:
                      theme === 'dark' ? '0 1px 2px rgba(15, 23, 42, 0.08)' : 'none',
                  }}
                >
                  <Icon name="moon" size={14} />
                  <span>Dark</span>
                </span>
              </button>
            </div>
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Account Management */}
        <section className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Account
          </h3>

          <div
            data-testid="settings-account-card"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] px-3.5 py-3"
            style={{
              backgroundColor: 'var(--bg-rail)',
              border: '1px solid var(--border-hairline)',
            }}
          >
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
                  <span
                    className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent-text)',
                    }}
                  >
                    {isGuestProfile ? 'Guest' : userProfile.plan}
                  </span>
                </div>
                <div
                  className="truncate text-[12px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {userProfile.email}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {isGuestProfile ? (
                <CustomButton variant="outline" visualSize="xs" onClick={handleAccountAction}>
                  Sign in
                </CustomButton>
              ) : (
                <>
                  <CustomButton variant="outline" visualSize="xs" onClick={handleAccountAction}>
                    Manage
                  </CustomButton>
                  {onSignOut ? (
                    <CustomButton variant="ghost" visualSize="xs" onClick={handleSignOutAction}>
                      Sign out
                    </CustomButton>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Note Server (Mounted in DOM for E2E & direct scroll access) */}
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
          cloudBaseUrl={cloudBaseUrl}
          hasCloudAuth={hasCloudAuth}
          serviceMode={draftServiceMode}
          onChangeServiceMode={handleChangeServiceMode}
          onHostedSelfHeal={handleHostedSelfHeal}
          buildProbeSettings={buildOutboundSettings}
          serviceModeStorage={serviceModeStorage}
          fetchHostedCatalog={fetchHostedCatalog}
          probePersonalModels={probePersonalModels}
        />

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Note Summary & Capture Preferences */}
        <section className="flex flex-col gap-3">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Note Summary
          </h3>

          <CustomSelect
            id="settings-note-style"
            label="Note style"
            value={prefsForm.summaryStyle}
            options={NOTE_STYLE_OPTIONS}
            onChange={(val) =>
              setPrefsForm((prev) => ({ ...prev, summaryStyle: val as NoteSummaryStyle }))
            }
          />

          {prefsForm.summaryStyle === 'custom' ? (
            <CustomTextarea
              id="settings-custom-instructions"
              label="Your instructions"
              rows={3}
              helperText="Optional instructions in Vietnamese or English applied to live notes and final review"
              placeholder="Example: Keep questions, verified answers, and short explanations only..."
              value={prefsForm.customSummaryPrompt}
              onChange={(e) =>
                setPrefsForm((prev) => ({ ...prev, customSummaryPrompt: e.target.value }))
              }
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Final note review
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Review full session when recording ends
              </span>
            </div>
            <SegmentedControl<FinalReviewDepth>
              ariaLabel="Final note review"
              size="sm"
              value={prefsForm.finalReviewDepth}
              onChange={(depth) =>
                setPrefsForm((prev) => ({ ...prev, finalReviewDepth: depth }))
              }
              options={[
                { value: 'thorough', label: 'Thorough' },
                { value: 'standard', label: 'Standard' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Capture pace
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Balanced reduces redundant updates during long talks
              </span>
            </div>
            <SegmentedControl<CapturePace>
              ariaLabel="Capture pace"
              size="sm"
              value={prefsForm.capturePace ?? 'balanced'}
              onChange={(pace) =>
                setPrefsForm((prev) => ({ ...prev, capturePace: pace }))
              }
              options={[
                { value: 'balanced', label: 'Balanced' },
                { value: 'fast', label: 'Fast' },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Background Recording
              </span>
              <span
                className="text-[12px]"
                style={{
                  color: permissions.batteryUnrestricted
                    ? 'var(--success-text)'
                    : 'var(--text-secondary)',
                }}
              >
                {permissions.batteryUnrestricted ? 'Allowed' : 'Needs permission'}
              </span>
            </div>
            {!permissions.batteryUnrestricted ? (
              <CustomButton
                variant="secondary"
                visualSize="sm"
                onClick={() => onRequestPermission('battery')}
              >
                Open Battery Settings
              </CustomButton>
            ) : null}
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Note Summary & Capture Preferences */}
        <section className="flex flex-col gap-3">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Note Summary
          </h3>

          <CustomSelect
            id="settings-note-style"
            label="Note style"
            value={prefsForm.summaryStyle}
            options={NOTE_STYLE_OPTIONS}
            onChange={(val) =>
              setPrefsForm((prev) => ({ ...prev, summaryStyle: val as NoteSummaryStyle }))
            }
          />

          {prefsForm.summaryStyle === 'custom' ? (
            <CustomTextarea
              id="settings-custom-instructions"
              label="Your instructions"
              rows={3}
              helperText="Optional instructions in Vietnamese or English applied to live notes and final review"
              placeholder="Example: Keep questions, verified answers, and short explanations only..."
              value={prefsForm.customSummaryPrompt}
              onChange={(e) =>
                setPrefsForm((prev) => ({ ...prev, customSummaryPrompt: e.target.value }))
              }
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Final note review
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Review full session when recording ends
              </span>
            </div>
            <SegmentedControl<FinalReviewDepth>
              ariaLabel="Final note review"
              size="sm"
              value={prefsForm.finalReviewDepth}
              onChange={(depth) =>
                setPrefsForm((prev) => ({ ...prev, finalReviewDepth: depth }))
              }
              options={[
                { value: 'thorough', label: 'Thorough' },
                { value: 'standard', label: 'Standard' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Capture pace
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Balanced reduces redundant updates during long talks
              </span>
            </div>
            <SegmentedControl<CapturePace>
              ariaLabel="Capture pace"
              size="sm"
              value={prefsForm.capturePace ?? 'balanced'}
              onChange={(pace) =>
                setPrefsForm((prev) => ({ ...prev, capturePace: pace }))
              }
              options={[
                { value: 'balanced', label: 'Balanced' },
                { value: 'fast', label: 'Fast' },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Background Recording
              </span>
              <span
                className="text-[12px]"
                style={{
                  color: permissions.batteryUnrestricted
                    ? 'var(--success-text)'
                    : 'var(--text-secondary)',
                }}
              >
                {permissions.batteryUnrestricted ? 'Allowed' : 'Needs permission'}
              </span>
            </div>
            {!permissions.batteryUnrestricted ? (
              <CustomButton
                variant="secondary"
                visualSize="sm"
                onClick={() => onRequestPermission('battery')}
              >
                Open Battery Settings
              </CustomButton>
            ) : null}
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <KeyleafLogo size={18} />
          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            Spoken flow, living clarity.
          </span>
        </div>
      </div>
    </CustomDialog>
  );
}
