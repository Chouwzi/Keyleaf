import { useEffect, useState } from 'react';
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
  Icon,
  SegmentedControl,
} from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

export interface SettingsDialogProps {
  open: boolean;
  settings: AppSettings;
  theme: AppTheme;
  permissions: PermissionStatus;
  testConnectionResult: TestConnectionResultPayload | null;
  onClose: () => void;
  onSave: (settings: AppSettings) => void;
  onTestConnection: (settings: AppSettings) => void;
  onSetTheme: (theme: AppTheme) => void;
  onRequestPermission: (kind: PermissionKind) => void;
}

export function SettingsDialog({
  open,
  settings,
  theme,
  permissions,
  testConnectionResult,
  onClose,
  onSave,
  onTestConnection,
  onSetTheme,
  onRequestPermission,
}: SettingsDialogProps) {
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [privateOpen, setPrivateOpen] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft({ ...settings, theme });
    setTesting(false);
  }, [open, settings, theme]);

  useEffect(() => {
    if (testConnectionResult !== null) {
      setTesting(false);
    }
  }, [testConnectionResult]);

  const handleTest = () => {
    setTesting(true);
    onTestConnection({ ...draft, theme });
  };

  const handleSave = () => {
    onSave({ ...draft, theme });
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
      maxWidthClass="max-w-[540px]"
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
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-3.5">
          <h3 className="m-0 text-[15px] font-semibold">Note Server</h3>

          <CustomInput
            id="settings-server-address"
            label="Server Address"
            placeholder="http://127.0.0.1:8045/v1"
            monospace
            value={draft.baseUrl}
            onChange={(e) => setDraft((prev) => ({ ...prev, baseUrl: e.target.value }))}
          />

          <CustomInput
            id="settings-access-key"
            label="Access Key"
            type="password"
            revealToggle
            monospace
            value={draft.apiKey}
            onChange={(e) => setDraft((prev) => ({ ...prev, apiKey: e.target.value }))}
          />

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
                <CustomInput
                  id="settings-service-secret"
                  label="Service Secret"
                  type="password"
                  revealToggle
                  monospace
                  value={draft.cfAccessClientSecret}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, cfAccessClientSecret: e.target.value }))
                  }
                />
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

        <section className="flex flex-col gap-4">
          <h3 className="m-0 text-[15px] font-semibold">Appearance &amp; Tablet</h3>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[14px] font-medium">Appearance</span>
            <SegmentedControl<AppTheme>
              ariaLabel="Appearance"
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

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col">
              <span className="text-[14px] font-medium">Background Recording</span>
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
      </div>
    </CustomDialog>
  );
}
