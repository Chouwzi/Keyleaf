import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type {
  AppSettings,
  AppTheme,
  PermissionKind,
  PermissionStatus,
  TestConnectionResultPayload,
} from '../bridge-client/types';
import {
  CustomButton,
  CustomDialog,
  CustomInput,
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
import { sanitizePlainError } from './plainErrors';
import {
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
  theme: AppTheme;
  permissions: PermissionStatus;
  studioPreferences?: StudioPreferences;
  testConnectionResult: TestConnectionResultPayload | null;
  userProfile?: UserProfile;
  onClose: () => void;
  onSave: (settings: AppSettings) => void;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  onTestConnection: (settings: AppSettings) => void;
  onSetTheme: (theme: AppTheme) => void;
  onRequestPermission: (kind: PermissionKind) => void;
  onOpenAccount?: () => void;
  onSignOut?: () => void;
}>;

export function SettingsDialog({
  open,
  settings,
  theme,
  permissions,
  studioPreferences = DEFAULT_STUDIO_PREFERENCES,
  testConnectionResult,
  userProfile = GUEST_USER_PROFILE,
  onClose,
  onSave,
  onSaveStudioPreferences,
  onTestConnection,
  onSetTheme,
  onRequestPermission,
  onOpenAccount,
  onSignOut,
}: SettingsDialogProps) {
  const { pushToast } = useToast();
  const { t, language, setLanguage } = useI18n();
  const [settingsForm, setSettingsForm] = useState<AppSettings>(settings);
  const [prefsForm, setPrefsForm] = useState<StudioPreferences>(studioPreferences);
  const [privateOpen, setPrivateOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [clearCfAccessSecret, setClearCfAccessSecret] = useState(false);
  const [vaultResetPending, setVaultResetPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSettingsForm({
      ...settings,
      theme,
      clearApiKey: undefined,
      clearCfAccessSecret: undefined,
    });
    setPrefsForm(studioPreferences);
    setTesting(false);
    setClearApiKey(false);
    setClearCfAccessSecret(false);
    setVaultResetPending(false);
  }, [open, settings, studioPreferences, theme]);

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

  const handleTest = () => {
    setTesting(true);
    onTestConnection(buildOutboundSettings());
  };

  const handleSave = () => {
    onSaveStudioPreferences?.(prefsForm);
    onSave(buildOutboundSettings());
    pushToast({
      kind: 'success',
      icon: 'check',
      title: t('settings.saved'),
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
        title: t('settings.localWorkspaceTitle'),
        description: t('settings.localWorkspaceDesc'),
      });
    }
  };

  const handleSignOutAction = () => {
    onSignOut?.();
    pushToast({
      kind: 'info',
      title: t('settings.signedOutTitle'),
      description: t('settings.signedOutDesc'),
    });
  };

  const noteStyleOptions = [
    { value: 'auto', label: t('settings.noteStyleAuto') },
    { value: 'study', label: t('settings.noteStyleStudy') },
    { value: 'meeting', label: t('settings.noteStyleMeeting') },
    { value: 'concise', label: t('settings.noteStyleConcise') },
    { value: 'custom', label: t('settings.noteStyleCustom') },
  ];

  const connectionStatusText = testing
    ? t('settings.checking')
    : testConnectionResult
      ? testConnectionResult.ok
        ? t('settings.connected', {
            seconds: (testConnectionResult.latencyMs / 1000).toFixed(1),
          })
        : sanitizePlainError(testConnectionResult.error)
      : null;

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title={t('settings.title')}
      maxWidthClass="max-w-[440px]"
      maxHeightStyle="min(736px, calc(var(--vn-viewport-height, 100dvh) * 0.92))"
      footer={
        <>
          <CustomButton variant="ghost" visualSize="sm" onClick={onClose}>
            {t('common.cancel')}
          </CustomButton>
          <CustomButton variant="primary" visualSize="sm" onClick={handleSave}>
            {t('common.save')}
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
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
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
        <section className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('settings.appearance')}
          </h3>

          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.displayTheme')}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {t('settings.displayThemeDesc')}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label={t('settings.displayTheme')}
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
                  <span>{t('settings.light')}</span>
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
                  <span>{t('settings.dark')}</span>
                </span>
              </button>
            </div>
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Language */}
        <section className="flex flex-col gap-2.5" data-testid="settings-language-section">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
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

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Account Management */}
        <section className="flex flex-col gap-2.5">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('settings.account')}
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
                    {isGuestProfile ? t('common.guest') : userProfile.plan}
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
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-subtle)' }} />

        {/* Note Server (Mounted in DOM for E2E & direct scroll access) */}
        <section className="flex flex-col gap-3.5">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('settings.noteServer')}
          </h3>

          {isVaultCorrupted ? (
            <div
              role="alert"
              className="flex flex-col gap-2.5 rounded-lg p-3.5"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--danger-text)',
              }}
            >
              <div className="flex flex-col gap-1">
                <span className="text-[14px] font-semibold" style={{ color: 'var(--danger-text)' }}>
                  {t('settings.vaultCorruptedTitle')}
                </span>
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  {t('settings.vaultCorruptedDesc')}
                </span>
              </div>
              <div>
                <CustomButton variant="secondary" visualSize="sm" onClick={handleResetSavedKeys}>
                  {t('settings.resetKeys')}
                </CustomButton>
              </div>
            </div>
          ) : null}

          <CustomInput
            id="settings-server-address"
            label={t('settings.serverAddress')}
            placeholder="http://127.0.0.1:8045/v1"
            monospace
            value={settingsForm.baseUrl}
            onChange={(e) => setSettingsForm((prev) => ({ ...prev, baseUrl: e.target.value }))}
          />

          <div className="flex flex-col gap-1.5">
            <CustomInput
              id="settings-access-key"
              label={t('settings.accessKey')}
              type="password"
              revealToggle
              monospace
              placeholder={
                hasSavedApiKey && !clearApiKey ? t('settings.savedSecurely') : undefined
              }
              helperText={
                hasSavedApiKey
                  ? clearApiKey
                    ? t('settings.willBeRemoved')
                    : t('settings.leaveBlankKey')
                  : undefined
              }
              value={settingsForm.apiKey}
              onChange={(e) => {
                const nextVal = e.target.value;
                if (nextVal.length > 0 && clearApiKey) {
                  setClearApiKey(false);
                }
                setSettingsForm((prev) => ({ ...prev, apiKey: nextVal }));
              }}
            />
            {hasSavedApiKey && settingsForm.apiKey.length === 0 ? (
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-[12px] font-medium"
                  style={{
                    color: clearApiKey ? 'var(--danger-text)' : 'var(--success-text)',
                  }}
                >
                  {clearApiKey ? t('settings.markedForRemoval') : t('settings.savedSecurely')}
                </span>
                <CustomButton
                  variant="ghost"
                  visualSize="xs"
                  aria-label={
                    clearApiKey ? t('settings.keepAccessKey') : t('settings.clearAccessKey')
                  }
                  onClick={() => setClearApiKey((prev) => !prev)}
                >
                  {clearApiKey ? t('common.keep') : t('common.clear')}
                </CustomButton>
              </div>
            ) : null}
          </div>

          <CustomInput
            id="settings-fast-mode"
            label={t('settings.fastNoteMode')}
            helperText={t('settings.fastNoteModeDesc')}
            monospace
            value={settingsForm.liveModel}
            onChange={(e) => setSettingsForm((prev) => ({ ...prev, liveModel: e.target.value }))}
          />

          <CustomInput
            id="settings-deep-mode"
            label={t('settings.deepSummaryMode')}
            helperText={t('settings.deepSummaryModeDesc')}
            monospace
            value={settingsForm.consolidatorModel}
            onChange={(e) =>
              setSettingsForm((prev) => ({ ...prev, consolidatorModel: e.target.value }))
            }
          />

          <div
            className="rounded-lg"
            style={{
              backgroundColor: 'var(--bg-rail)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <button
              type="button"
              aria-expanded={privateOpen}
              aria-controls="settings-private-access-panel"
              onClick={() => setPrivateOpen((prev) => !prev)}
              className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 px-3.5 text-left text-[13.5px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              <span>{t('settings.privateAccess')}</span>
              <Icon name={privateOpen ? 'chevron-down' : 'chevron-right'} size={16} />
            </button>

            {privateOpen ? (
              <div
                id="settings-private-access-panel"
                className="flex flex-col gap-3 px-3.5 pb-3.5 pt-1"
              >
                <CustomInput
                  id="settings-service-id"
                  label={t('settings.serviceId')}
                  monospace
                  value={settingsForm.cfAccessClientId}
                  onChange={(e) =>
                    setSettingsForm((prev) => ({ ...prev, cfAccessClientId: e.target.value }))
                  }
                />
                <div className="flex flex-col gap-1.5">
                  <CustomInput
                    id="settings-service-secret"
                    label={t('settings.serviceSecret')}
                    type="password"
                    revealToggle
                    monospace
                    placeholder={
                      hasSavedCfSecret && !clearCfAccessSecret
                        ? t('settings.savedSecurely')
                        : undefined
                    }
                    helperText={
                      hasSavedCfSecret
                        ? clearCfAccessSecret
                          ? t('settings.willBeRemoved')
                          : t('settings.leaveBlankSecret')
                        : undefined
                    }
                    value={settingsForm.cfAccessClientSecret}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      if (nextVal.length > 0 && clearCfAccessSecret) {
                        setClearCfAccessSecret(false);
                      }
                      setSettingsForm((prev) => ({ ...prev, cfAccessClientSecret: nextVal }));
                    }}
                  />
                  {hasSavedCfSecret && settingsForm.cfAccessClientSecret.length === 0 ? (
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="text-[12px] font-medium"
                        style={{
                          color: clearCfAccessSecret
                            ? 'var(--danger-text)'
                            : 'var(--success-text)',
                        }}
                      >
                        {clearCfAccessSecret
                          ? t('settings.markedForRemoval')
                          : t('settings.savedSecurely')}
                      </span>
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        aria-label={
                          clearCfAccessSecret
                            ? t('settings.keepServiceSecret')
                            : t('settings.clearServiceSecret')
                        }
                        onClick={() => setClearCfAccessSecret((prev) => !prev)}
                      >
                        {clearCfAccessSecret ? t('common.keep') : t('common.clear')}
                      </CustomButton>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <CustomButton variant="secondary" visualSize="sm" loading={testing} onClick={handleTest}>
              {t('settings.testConnection')}
            </CustomButton>
            {connectionStatusText ? (
              <span
                role="status"
                aria-live="polite"
                className="text-[13px] font-medium"
                style={{
                  color: testing
                    ? 'var(--text-secondary)'
                    : testConnectionResult?.ok
                      ? 'var(--success-text)'
                      : 'var(--danger-text)',
                }}
              >
                {connectionStatusText}
              </span>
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
                {permissions.batteryUnrestricted
                  ? t('settings.allowed')
                  : t('settings.needsPermission')}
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
