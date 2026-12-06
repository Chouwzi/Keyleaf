import { useEffect, useState } from 'react';
import type {
  AppSettings,
  AppTheme,
  PermissionKind,
  PermissionStatus,
  ThinkingEffortMode,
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
} from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';
import {
  type CapturePace,
  DEFAULT_STUDIO_PREFERENCES,
  type FinalReviewDepth,
  NOTE_STYLE_OPTIONS,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './useStudioPreferences';

export type SettingsDialogProps = Readonly<{
  open: boolean;
  settings: AppSettings;
  theme: AppTheme;
  permissions: PermissionStatus;
  studioPreferences?: StudioPreferences;
  testConnectionResult: TestConnectionResultPayload | null;
  onClose: () => void;
  onSave: (settings: AppSettings) => void;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  onTestConnection: (settings: AppSettings) => void;
  onSetTheme: (theme: AppTheme) => void;
  onRequestPermission: (kind: PermissionKind) => void;
}>;

export function SettingsDialog({
  open,
  settings,
  theme,
  permissions,
  studioPreferences = DEFAULT_STUDIO_PREFERENCES,
  testConnectionResult,
  onClose,
  onSave,
  onSaveStudioPreferences,
  onTestConnection,
  onSetTheme,
  onRequestPermission,
}: SettingsDialogProps) {
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [prefsDraft, setPrefsDraft] = useState<StudioPreferences>(studioPreferences);
  const [privateOpen, setPrivateOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [clearCfAccessSecret, setClearCfAccessSecret] = useState(false);
  const [vaultResetPending, setVaultResetPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft({
      ...settings,
      theme,
      clearApiKey: undefined,
      clearCfAccessSecret: undefined,
    });
    setPrefsDraft(studioPreferences);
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

  const buildOutboundSettings = (): AppSettings => {
    const next: AppSettings = {
      ...draft,
      theme,
    };
    delete next.clearApiKey;
    delete next.clearCfAccessSecret;
    if (clearApiKey && draft.apiKey.trim().length === 0) {
      next.clearApiKey = true;
    }
    if (clearCfAccessSecret && draft.cfAccessClientSecret.trim().length === 0) {
      next.clearCfAccessSecret = true;
    }
    return next;
  };

  const handleResetSavedKeys = () => {
    setVaultResetPending(true);
    setClearApiKey(false);
    setClearCfAccessSecret(false);
    const resetPayload: AppSettings = {
      ...draft,
      apiKey: '',
      cfAccessClientSecret: '',
      hasApiKey: false,
      hasCfAccess: false,
      vaultStatus: 'ok',
      clearApiKey: true,
      clearCfAccessSecret: true,
      theme,
    };
    setDraft({
      ...resetPayload,
      clearApiKey: undefined,
      clearCfAccessSecret: undefined,
    });
    onSave(resetPayload);
  };

  const handleTest = () => {
    setTesting(true);
    onTestConnection(buildOutboundSettings());
  };

  const handleSave = () => {
    onSaveStudioPreferences?.(prefsDraft);
    onSave(buildOutboundSettings());
    onClose();
  };

  const connectionStatusText = testing
    ? 'Checking...'
    : testConnectionResult
      ? testConnectionResult.ok
        ? `Connected (${(testConnectionResult.latencyMs / 1000).toFixed(1)}s)`
        : sanitizePlainError(testConnectionResult.error)
      : null;

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title="Settings"
      maxWidthClass="max-w-[500px]"
      footer={
        <>
          <CustomButton variant="secondary" onClick={onClose}>
            Cancel
          </CustomButton>
          <CustomButton variant="primary" onClick={handleSave}>
            Save
          </CustomButton>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {/* Audio & Microphone Sensitivity */}
        <section className="flex flex-col gap-3">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Audio
          </h3>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Microphone sensitivity
              </span>
              <span
                className="font-mono text-[12px] font-medium tabular-nums"
                style={{ color: 'var(--accent-text)' }}
              >
                {prefsDraft.micSensitivity}%
              </span>
            </div>
            <CustomSlider
              value={prefsDraft.micSensitivity}
              min={0}
              max={100}
              stepMs={5}
              largeStepMs={15}
              ariaLabel="Microphone sensitivity"
              ariaValueText={`${prefsDraft.micSensitivity} percent`}
              onChange={(val) =>
                setPrefsDraft((prev) => ({ ...prev, micSensitivity: val }))
              }
            />
            <div
              className="flex items-center justify-between px-1 text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>Low</span>
              <span>Auto</span>
              <span>High</span>
            </div>
          </div>

          <CustomSwitch
            id="settings-noise-suppression"
            label="Noise suppression"
            description="Filter classroom ambient noise"
            checked={prefsDraft.noiseSuppression}
            onCheckedChange={(checked) =>
              setPrefsDraft((prev) => ({ ...prev, noiseSuppression: checked }))
            }
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Capture pace
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Balanced reduces redundant updates during long talks
              </span>
            </div>
            <SegmentedControl<CapturePace>
              ariaLabel="Capture pace"
              value={prefsDraft.capturePace ?? 'balanced'}
              onChange={(pace) =>
                setPrefsDraft((prev) => ({ ...prev, capturePace: pace }))
              }
              options={[
                { value: 'balanced', label: 'Balanced' },
                { value: 'fast', label: 'Fast' },
              ]}
            />
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

        {/* Meeting Recording Preferences */}
        <section className="flex flex-col gap-3">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Meeting Recording
          </h3>

          <CustomSwitch
            id="settings-auto-record-meetings"
            label="Auto-record online meetings"
            description="Start capture when joining a call"
            checked={prefsDraft.autoRecordMeetings}
            onCheckedChange={(checked) =>
              setPrefsDraft((prev) => ({ ...prev, autoRecordMeetings: checked }))
            }
          />

          <CustomSwitch
            id="settings-save-local-backup"
            label="Save local audio backup"
            description="Keep offline copy on this device"
            checked={prefsDraft.saveLocalAudioBackup}
            onCheckedChange={(checked) =>
              setPrefsDraft((prev) => ({ ...prev, saveLocalAudioBackup: checked }))
            }
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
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
                size="sm"
                onClick={() => onRequestPermission('battery')}
              >
                Open Battery Settings
              </CustomButton>
            ) : null}
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

        {/* Note Summary & Final Review */}
        <section className="flex flex-col gap-3">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Note Summary
          </h3>

          <CustomSelect
            id="settings-note-style"
            label="Note style"
            value={prefsDraft.summaryStyle}
            options={NOTE_STYLE_OPTIONS}
            onChange={(val) =>
              setPrefsDraft((prev) => ({ ...prev, summaryStyle: val as NoteSummaryStyle }))
            }
          />

          {prefsDraft.summaryStyle === 'custom' ? (
            <CustomTextarea
              id="settings-custom-instructions"
              label="Your instructions"
              rows={3}
              helperText="Optional instructions in Vietnamese or English applied to live notes and final review"
              placeholder="Example: Keep questions, verified answers, and short explanations only..."
              value={prefsDraft.customSummaryPrompt}
              onChange={(e) =>
                setPrefsDraft((prev) => ({ ...prev, customSummaryPrompt: e.target.value }))
              }
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Final note review
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Review full session when recording ends
              </span>
            </div>
            <SegmentedControl<FinalReviewDepth>
              ariaLabel="Final note review"
              value={prefsDraft.finalReviewDepth}
              onChange={(depth) =>
                setPrefsDraft((prev) => ({ ...prev, finalReviewDepth: depth }))
              }
              options={[
                { value: 'thorough', label: 'Thorough' },
                { value: 'standard', label: 'Standard' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

        {/* Appearance */}
        <section className="flex flex-col gap-3">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Appearance
          </h3>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Display theme
              </span>
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Switch studio surface mode
              </span>
            </div>
            <SegmentedControl<AppTheme>
              ariaLabel="Display theme"
              value={theme}
              onChange={(nextTheme) => {
                setDraft((prev) => ({ ...prev, theme: nextTheme }));
                onSetTheme(nextTheme);
              }}
              options={[
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
              ]}
            />
          </div>
        </section>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

        {/* Note Server */}
        <section className="flex flex-col gap-3.5">
          <h3
            className="m-0 text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Note Server
          </h3>

          {isVaultCorrupted ? (
            <div
              role="alert"
              className="flex flex-col gap-2.5 rounded-lg p-3.5"
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                border: '1px solid var(--danger-text)',
              }}
            >
              <div className="flex flex-col gap-1">
                <span className="text-[14px] font-semibold" style={{ color: 'var(--danger-text)' }}>
                  Could not unlock saved keys
                </span>
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  Enter a new access key or reset saved keys to continue.
                </span>
              </div>
              <div>
                <CustomButton variant="secondary" size="sm" onClick={handleResetSavedKeys}>
                  Reset saved keys
                </CustomButton>
              </div>
            </div>
          ) : null}

          <CustomInput
            id="settings-server-address"
            label="Server Address"
            placeholder="http://127.0.0.1:8045/v1"
            monospace
            value={draft.baseUrl}
            onChange={(e) => setDraft((prev) => ({ ...prev, baseUrl: e.target.value }))}
          />

          <div className="flex flex-col gap-1.5">
            <CustomInput
              id="settings-access-key"
              label="Access Key"
              type="password"
              revealToggle
              monospace
              placeholder={
                hasSavedApiKey && !clearApiKey ? 'Saved securely on this device' : undefined
              }
              helperText={
                hasSavedApiKey
                  ? clearApiKey
                    ? 'Will be removed when you save'
                    : 'Leave blank to keep saved key'
                  : undefined
              }
              value={draft.apiKey}
              onChange={(e) => {
                const nextVal = e.target.value;
                if (nextVal.length > 0 && clearApiKey) {
                  setClearApiKey(false);
                }
                setDraft((prev) => ({ ...prev, apiKey: nextVal }));
              }}
            />
            {hasSavedApiKey && draft.apiKey.length === 0 ? (
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-[12px] font-medium"
                  style={{
                    color: clearApiKey ? 'var(--danger-text)' : 'var(--success-text)',
                  }}
                >
                  {clearApiKey ? 'Marked for removal' : 'Saved securely on this device'}
                </span>
                <CustomButton
                  variant="ghost"
                  size="sm"
                  aria-label={clearApiKey ? 'Keep saved access key' : 'Clear saved access key'}
                  onClick={() => setClearApiKey((prev) => !prev)}
                >
                  {clearApiKey ? 'Keep' : 'Clear'}
                </CustomButton>
              </div>
            ) : null}
          </div>

          <CustomInput
            id="settings-fast-mode"
            label="Fast Note Mode"
            helperText="Used for real-time notes during class"
            monospace
            value={draft.liveModel}
            onChange={(e) => setDraft((prev) => ({ ...prev, liveModel: e.target.value }))}
          />

          <CustomInput
            id="settings-deep-mode"
            label="Deep Summary Mode"
            helperText="Used to clean up notes during pauses"
            monospace
            value={draft.consolidatorModel}
            onChange={(e) => setDraft((prev) => ({ ...prev, consolidatorModel: e.target.value }))}
          />

          <CustomSelect
            id="settings-thinking-effort"
            label="AI thinking"
            value={draft.thinkingEffortMode ?? 'model-default'}
            options={[
              { value: 'model-default', label: 'Automatic' },
              { value: 'low', label: 'Fast (Low)' },
              { value: 'medium', label: 'Balanced (Medium)' },
              { value: 'high', label: 'Deep (High)' },
              { value: 'custom', label: 'Custom' },
            ]}
            onChange={(value) =>
              setDraft((prev) => ({
                ...prev,
                thinkingEffortMode: value as ThinkingEffortMode,
              }))
            }
          />
          <p className="m-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            Automatic lets the model choose. Fast responds sooner; Deep may take longer. Some
            models do not support every level.
          </p>
          {draft.thinkingEffortMode === 'custom' ? (
            <CustomInput
              id="settings-custom-thinking-effort"
              label="Custom thinking level"
              helperText="Enter a level your model supports, such as xhigh or minimal. For Gemini 2.5, enter a budget number."
              placeholder="xhigh"
              monospace
              maxLength={48}
              value={draft.customThinkingEffort ?? ''}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, customThinkingEffort: e.target.value }))
              }
            />
          ) : null}

          <div
            className="rounded-lg"
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <button
              type="button"
              aria-expanded={privateOpen}
              aria-controls="settings-private-access-panel"
              onClick={() => setPrivateOpen((prev) => !prev)}
              className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 text-left text-[14px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              <span>Private Access</span>
              <Icon name={privateOpen ? 'chevron-down' : 'chevron-right'} size={16} />
            </button>

            {privateOpen ? (
              <div
                id="settings-private-access-panel"
                className="flex flex-col gap-3 px-3.5 pb-3.5 pt-1"
              >
                <CustomInput
                  id="settings-service-id"
                  label="Service ID"
                  monospace
                  value={draft.cfAccessClientId}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, cfAccessClientId: e.target.value }))
                  }
                />
                <div className="flex flex-col gap-1.5">
                  <CustomInput
                    id="settings-service-secret"
                    label="Service Secret"
                    type="password"
                    revealToggle
                    monospace
                    placeholder={
                      hasSavedCfSecret && !clearCfAccessSecret
                        ? 'Saved securely on this device'
                        : undefined
                    }
                    helperText={
                      hasSavedCfSecret
                        ? clearCfAccessSecret
                          ? 'Will be removed when you save'
                          : 'Leave blank to keep saved secret'
                        : undefined
                    }
                    value={draft.cfAccessClientSecret}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      if (nextVal.length > 0 && clearCfAccessSecret) {
                        setClearCfAccessSecret(false);
                      }
                      setDraft((prev) => ({ ...prev, cfAccessClientSecret: nextVal }));
                    }}
                  />
                  {hasSavedCfSecret && draft.cfAccessClientSecret.length === 0 ? (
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
                          ? 'Marked for removal'
                          : 'Saved securely on this device'}
                      </span>
                      <CustomButton
                        variant="ghost"
                        size="sm"
                        aria-label={
                          clearCfAccessSecret
                            ? 'Keep saved service secret'
                            : 'Clear saved service secret'
                        }
                        onClick={() => setClearCfAccessSecret((prev) => !prev)}
                      >
                        {clearCfAccessSecret ? 'Keep' : 'Clear'}
                      </CustomButton>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <CustomButton variant="secondary" loading={testing} onClick={handleTest}>
              Test Connection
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

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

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
