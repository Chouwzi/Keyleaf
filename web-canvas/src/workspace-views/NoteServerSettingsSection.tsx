import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_CONSOLIDATOR_MODEL,
  DEFAULT_LIVE_MODEL,
  fetchHostedModelCatalog,
  probePersonalServerModels,
  resolveEffectiveServiceMode,
  type AiServiceMode,
  type AppSettings,
  type CloudModelCatalog,
  type CloudServerModel,
  type HostCapabilities,
  type PersonalDiscoveredModel,
  type ProbePersonalModelsResult,
  type TestConnectionResultPayload,
  type ThinkingEffortMode,
} from '../bridge-client';
import {
  CustomButton,
  CustomInput,
  CustomSelect,
  CustomSwitch,
  Icon,
  SegmentedControl,
  type SelectOption,
} from '../ui-primitives';
import { useI18n } from '../i18n';
import { sanitizePlainError } from './plainErrors';
import { GUEST_USER_PROFILE, type UserProfile } from './useWorkspaceStorage';

const CUSTOM_MODE_SENTINEL = '__custom_mode__';

const DEFAULT_CAPABILITIES: HostCapabilities = {
  cloudSync: false,
  byokMode: true,
  assistantAvailable: true,
};

export type NoteServerSettingsSectionProps = Readonly<{
  open: boolean;
  settingsForm: AppSettings;
  capabilities?: HostCapabilities;
  userProfile?: UserProfile;
  isVaultCorrupted: boolean;
  hasSavedApiKey: boolean;
  hasSavedCfSecret: boolean;
  clearApiKey: boolean;
  clearCfAccessSecret: boolean;
  testing: boolean;
  testConnectionResult: TestConnectionResultPayload | null;
  onChangeSettings: (updater: (prev: AppSettings) => AppSettings) => void;
  onToggleClearApiKey: () => void;
  onClearApiKeyFlag: () => void;
  onToggleClearCfSecret: () => void;
  onClearCfSecretFlag: () => void;
  onResetSavedKeys: () => void;
  onTestConnection: () => void;
  onOpenAccount?: () => void;
  cloudBaseUrl?: string | null;
  onChangeCloudBaseUrl?: (nextUrl: string | null) => void;
  hasCloudAuth?: boolean;
  serviceMode?: AiServiceMode;
  onChangeServiceMode?: (mode: AiServiceMode) => void;
  onHostedSelfHeal?: (nextFast: string, nextDeep: string) => void;
  buildProbeSettings?: () => AppSettings;
  serviceModeStorage?: Storage | null;
  fetchHostedCatalog?: (signal?: AbortSignal) => Promise<CloudModelCatalog>;
  probePersonalModels?: (
    settings: AppSettings,
    signal?: AbortSignal,
  ) => Promise<ProbePersonalModelsResult>;
  onServiceModeChange?: (mode: AiServiceMode) => void;
  showRememberKeysToggle?: boolean;
  rememberKeysOnDevice?: boolean;
  onChangeRememberKeysOnDevice?: (remember: boolean) => void;
}>;

function formatHostedOptionLabel(model: CloudServerModel, isDefault: boolean): string {
  return isDefault ? `${model.displayName} (Default)` : model.displayName;
}

export function NoteServerSettingsSection({
  open,
  settingsForm,
  capabilities = DEFAULT_CAPABILITIES,
  userProfile = GUEST_USER_PROFILE,
  isVaultCorrupted,
  hasSavedApiKey,
  hasSavedCfSecret,
  clearApiKey,
  clearCfAccessSecret,
  testing,
  testConnectionResult,
  onChangeSettings,
  onToggleClearApiKey,
  onClearApiKeyFlag,
  onToggleClearCfSecret,
  onClearCfSecretFlag,
  onResetSavedKeys,
  onTestConnection,
  onOpenAccount,
  cloudBaseUrl,
  onChangeCloudBaseUrl,
  hasCloudAuth,
  serviceMode: controlledServiceMode,
  onChangeServiceMode,
  onHostedSelfHeal,
  buildProbeSettings,
  serviceModeStorage,
  fetchHostedCatalog,
  probePersonalModels,
  onServiceModeChange,
  showRememberKeysToggle = false,
  rememberKeysOnDevice = true,
  onChangeRememberKeysOnDevice,
}: NoteServerSettingsSectionProps) {
  const { t } = useI18n();
  const savedKeyStatusText = rememberKeysOnDevice
    ? t('settings.savedOnDevice')
    : t('settings.savedThisTabOnly');
  const cloudSyncAvailable = capabilities.cloudSync === true;
  const showModeSwitcher = cloudSyncAvailable && capabilities.byokMode === true;
  const hasPersonalCredentials =
    settingsForm.baseUrl.trim().length > 0 &&
    (settingsForm.hasApiKey === true || settingsForm.apiKey.trim().length > 0);

  const [uncontrolledServiceMode, setUncontrolledServiceMode] = useState<AiServiceMode>(() =>
    resolveEffectiveServiceMode({
      cloudSyncAvailable,
      hasPersonalCredentials,
      hasCloudAuth,
      storage: serviceModeStorage,
    }),
  );
  const serviceMode = controlledServiceMode ?? uncontrolledServiceMode;
  const [privateOpen, setPrivateOpen] = useState(false);
  const [cloudUrlOpen, setCloudUrlOpen] = useState(false);
  const [cloudUrlInput, setCloudUrlInput] = useState(cloudBaseUrl ?? '');
  const [cloudUrlMessage, setCloudUrlMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // Hosted catalog state
  const [catalog, setCatalog] = useState<CloudModelCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selfHealNotice, setSelfHealNotice] = useState<string | null>(null);

  // Personal service model discovery state
  const [personalModels, setPersonalModels] = useState<PersonalDiscoveredModel[]>([]);
  const [personalProbeLoading, setPersonalProbeLoading] = useState(false);
  const [personalProbeStatus, setPersonalProbeStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [customFastOpen, setCustomFastOpen] = useState(false);
  const [customDeepOpen, setCustomDeepOpen] = useState(false);

  const settingsRef = useRef(settingsForm);
  settingsRef.current = settingsForm;

  const effectiveMode: AiServiceMode = cloudSyncAvailable ? serviceMode : 'personal';
  const effectiveModeRef = useRef<AiServiceMode>(effectiveMode);
  effectiveModeRef.current = effectiveMode;

  const catalogAbortRef = useRef<AbortController | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) {
      catalogAbortRef.current?.abort();
      probeAbortRef.current?.abort();
      return;
    }
    if (controlledServiceMode === undefined) {
      const resolved = resolveEffectiveServiceMode({
        cloudSyncAvailable,
        hasPersonalCredentials,
        hasCloudAuth,
        storage: serviceModeStorage,
      });
      setUncontrolledServiceMode(resolved);
    }
    setSelfHealNotice(null);
    setPersonalProbeStatus(null);
    setCloudUrlInput(cloudBaseUrl ?? '');
    setCloudUrlMessage(null);
  }, [open, cloudSyncAvailable, hasCloudAuth, serviceModeStorage, controlledServiceMode, cloudBaseUrl]);

  const loadHostedCatalog = useCallback(async () => {
    if (!cloudSyncAvailable) return;
    catalogAbortRef.current?.abort();
    const controller = new AbortController();
    catalogAbortRef.current = controller;

    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const result = fetchHostedCatalog
        ? await fetchHostedCatalog(controller.signal)
        : await fetchHostedModelCatalog({
            baseUrl: cloudBaseUrl,
            signal: controller.signal,
          });
      if (controller.signal.aborted) return;

      setCatalog(result);

      // Self-heal saved Fast / Deep modes if previously chosen model is no longer enabled
      const enabledModels = result.models;
      if (enabledModels.length > 0) {
        const fastPool = enabledModels.filter(
          (m) => m.roles.includes('fast') && m.supportsAudio,
        );
        const fastCandidates = fastPool.length > 0 ? fastPool : enabledModels;
        const deepPool = enabledModels.filter((m) => m.roles.includes('deep'));
        const deepCandidates = deepPool.length > 0 ? deepPool : enabledModels;

        const current = settingsRef.current;
        const currentFast = current.liveModel.trim();
        const currentDeep = current.consolidatorModel.trim();
        const fastValid = fastCandidates.some((m) => m.id === currentFast);
        const deepValid = deepCandidates.some((m) => m.id === currentDeep);

        const nextFast = fastValid
          ? currentFast
          : result.defaultFastModel || fastCandidates[0]?.id || DEFAULT_LIVE_MODEL;
        const nextDeep = deepValid
          ? currentDeep
          : result.defaultDeepModel || deepCandidates[0]?.id || DEFAULT_CONSOLIDATOR_MODEL;

        if ((!fastValid || !deepValid) && effectiveModeRef.current === 'hosted') {
          if (onHostedSelfHeal) {
            onHostedSelfHeal(nextFast, nextDeep);
          } else {
            onChangeSettings((prev) => ({
              ...prev,
              liveModel: nextFast,
              consolidatorModel: nextDeep,
            }));
          }
          if (currentFast.length > 0 || currentDeep.length > 0) {
            setSelfHealNotice(
              'Your previous mode was unavailable and was switched to the server default.',
            );
          }
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const rawMessage = err instanceof Error ? err.message : '';
      setCatalogError(
        sanitizePlainError(rawMessage, 'Could not load server modes. Please try again.'),
      );
    } finally {
      if (!controller.signal.aborted) {
        setCatalogLoading(false);
      }
    }
  }, [cloudSyncAvailable, cloudBaseUrl, fetchHostedCatalog, onChangeSettings, onHostedSelfHeal]);

  useEffect(() => {
    if (!open || effectiveMode !== 'hosted') return;
    void loadHostedCatalog();
    return () => {
      catalogAbortRef.current?.abort();
    };
  }, [open, effectiveMode, loadHostedCatalog]);

  const handleModeChange = (nextMode: AiServiceMode) => {
    if (onChangeServiceMode) {
      onChangeServiceMode(nextMode);
    } else {
      setUncontrolledServiceMode(nextMode);
    }
    setSelfHealNotice(null);
    onServiceModeChange?.(nextMode);
  };

  const handleProbePersonalModels = async () => {
    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;

    setPersonalProbeLoading(true);
    setPersonalProbeStatus(null);
    const probeSettings = buildProbeSettings ? buildProbeSettings() : settingsForm;
    try {
      const result = probePersonalModels
        ? await probePersonalModels(probeSettings, controller.signal)
        : await probePersonalServerModels(probeSettings, { signal: controller.signal });
      if (controller.signal.aborted) return;

      if (result.ok && result.models.length > 0) {
        setPersonalModels(result.models);
        const fastKnown = result.models.some((m) => m.id === settingsForm.liveModel.trim());
        const deepKnown = result.models.some((m) => m.id === settingsForm.consolidatorModel.trim());
        setCustomFastOpen(!fastKnown && settingsForm.liveModel.trim().length > 0);
        setCustomDeepOpen(!deepKnown && settingsForm.consolidatorModel.trim().length > 0);
        setPersonalProbeStatus({
          ok: true,
          message:
            result.models.length === 1
              ? 'Loaded 1 mode from your server.'
              : `Loaded ${result.models.length} modes from your server.`,
        });
      } else {
        setPersonalModels([]);
        setPersonalProbeStatus({
          ok: false,
          message: sanitizePlainError(
            result.error,
            'Could not load mode list. Enter a mode name directly.',
          ),
        });
      }
    } finally {
      if (!controller.signal.aborted) {
        setPersonalProbeLoading(false);
      }
    }
  };

  const hostedFastOptions: SelectOption[] = useMemo(() => {
    if (!catalog || catalog.models.length === 0) {
      const current = settingsForm.liveModel.trim() || DEFAULT_LIVE_MODEL;
      return [{ value: current, label: current }];
    }
    const fastPool = catalog.models.filter((m) => m.roles.includes('fast') && m.supportsAudio);
    const list = fastPool.length > 0 ? fastPool : catalog.models;
    return list.map((m) => ({
      value: m.id,
      label: formatHostedOptionLabel(m, m.isDefaultFast || m.id === catalog.defaultFastModel),
    }));
  }, [catalog, settingsForm.liveModel]);

  const hostedDeepOptions: SelectOption[] = useMemo(() => {
    if (!catalog || catalog.models.length === 0) {
      const current = settingsForm.consolidatorModel.trim() || DEFAULT_CONSOLIDATOR_MODEL;
      return [{ value: current, label: current }];
    }
    const deepPool = catalog.models.filter((m) => m.roles.includes('deep'));
    const list = deepPool.length > 0 ? deepPool : catalog.models;
    return list.map((m) => ({
      value: m.id,
      label: formatHostedOptionLabel(m, m.isDefaultDeep || m.id === catalog.defaultDeepModel),
    }));
  }, [catalog, settingsForm.consolidatorModel]);

  const personalSelectOptions: SelectOption[] = useMemo(() => {
    if (personalModels.length === 0) return [];
    return [
      ...personalModels.map((m) => ({ value: m.id, label: m.displayName })),
      { value: CUSTOM_MODE_SENTINEL, label: 'Custom mode name' },
    ];
  }, [personalModels]);

  const thinkingEffortOptions: SelectOption[] = useMemo(
    () => [
      { value: 'model-default', label: t('noteServer.thinkingAuto') },
      { value: 'low', label: t('noteServer.thinkingLow') },
      { value: 'medium', label: t('noteServer.thinkingMedium') },
      { value: 'high', label: t('noteServer.thinkingHigh') },
      { value: 'custom', label: t('noteServer.thinkingCustom') },
    ],
    [t],
  );

  const isGuestProfile = userProfile.provider === 'guest';

  let connectionStatusText: string | null = null;
  if (testing) {
    connectionStatusText = t('noteServer.checking');
  } else if (testConnectionResult) {
    connectionStatusText = testConnectionResult.ok
      ? t('settings.connected', { seconds: (testConnectionResult.latencyMs / 1000).toFixed(1) })
      : sanitizePlainError(testConnectionResult.error);
  }

  let catalogStatusLabel = t('noteServer.availableModes');
  if (catalogLoading) {
    catalogStatusLabel = t('noteServer.loadingModes');
  } else if (catalog && catalog.models.length === 0) {
    catalogStatusLabel = t('noteServer.noModesEnabled');
  }

  let accessKeyHelper: string | undefined;
  if (hasSavedApiKey) {
    accessKeyHelper = clearApiKey
      ? t('noteServer.willRemoveOnSave')
      : t('noteServer.leaveBlankKey');
  }

  let cfSecretHelper: string | undefined;
  if (hasSavedCfSecret) {
    cfSecretHelper = clearCfAccessSecret
      ? t('noteServer.willRemoveOnSave')
      : t('noteServer.leaveBlankSecret');
  }

  const fastSelectedInPersonal =
    personalModels.length > 0 &&
    !customFastOpen &&
    personalModels.some((m) => m.id === settingsForm.liveModel.trim());
  const deepSelectedInPersonal =
    personalModels.length > 0 &&
    !customDeepOpen &&
    personalModels.some((m) => m.id === settingsForm.consolidatorModel.trim());

  return (
    <section className="flex flex-col gap-3.5">
      <h3
        className="m-0 text-[13px] font-semibold"
        style={{ color: 'var(--text-primary)' }}
      >
        {t('noteServer.title')}
      </h3>

      {showModeSwitcher ? (
        <div className="flex flex-col gap-2">
          <SegmentedControl<AiServiceMode>
            ariaLabel={t('noteServer.serviceModeAria')}
            fullWidth
            size="md"
            value={effectiveMode}
            onChange={handleModeChange}
            options={[
              { value: 'hosted', label: t('noteServer.hostedMode') },
              { value: 'personal', label: t('noteServer.personalMode') },
            ]}
          />
          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            {effectiveMode === 'hosted'
              ? t('noteServer.hostedDesc')
              : t('noteServer.personalDesc')}
          </span>
        </div>
      ) : null}

      {effectiveMode === 'hosted' ? (
        <div className="flex flex-col gap-3.5" data-testid="note-server-hosted-panel">
          {isGuestProfile ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg px-3.5 py-2.5"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <span className="text-[12.5px]" style={{ color: 'var(--text-primary)' }}>
                {t('noteServer.signInBanner')}
              </span>
              {onOpenAccount ? (
                <CustomButton variant="outline" visualSize="xs" onClick={onOpenAccount}>
                  {t('common.signIn')}
                </CustomButton>
              ) : null}
            </div>
          ) : hasCloudAuth ? (
            <div
              data-testid="note-server-connected-pill"
              className="flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-[12.5px] font-medium"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--success-text)',
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <Icon name="check" size={14} />
                <span>Connected to Keyleaf Server</span>
              </span>
            </div>
          ) : null}

          {catalog && catalog.serverModeAvailable === false ? (
            <div
              role="alert"
              data-testid="note-server-unavailable-alert"
              className="rounded-lg px-3 py-2.5 text-[12.5px] leading-[1.45]"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--warning)',
                color: 'var(--text-primary)',
              }}
            >
              {catalog.serverModeReason === 'no_provider_keys'
                ? 'Keyleaf Server is connected, but no AI service keys are configured on this server yet. Switch to Personal Service or ask your administrator to add a key.'
                : 'Keyleaf Server is temporarily unavailable. Switch to Personal Service or try again later.'}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              {catalogStatusLabel}
            </span>
            <CustomButton
              variant="ghost"
              visualSize="xs"
              loading={catalogLoading}
              onClick={() => void loadHostedCatalog()}
            >
              {t('noteServer.refreshModes')}
            </CustomButton>
          </div>

          {catalogError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-[12.5px]"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--danger-text)',
                color: 'var(--danger-text)',
              }}
            >
              <span>{catalogError}</span>
            </div>
          ) : null}

          {selfHealNotice ? (
            <div
              role="status"
              className="rounded-lg px-3 py-2 text-[12.5px]"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              {selfHealNotice}
            </div>
          ) : null}

          <CustomSelect
            id="settings-fast-mode"
            label={t('noteServer.fastMode')}
            helperText={t('noteServer.fastModeHelper')}
            value={settingsForm.liveModel.trim() || catalog?.defaultFastModel || DEFAULT_LIVE_MODEL}
            options={hostedFastOptions}
            disabled={catalogLoading && !catalog}
            onChange={(val) =>
              onChangeSettings((prev) => ({
                ...prev,
                liveModel: val,
              }))
            }
          />

          <CustomSelect
            id="settings-deep-mode"
            label={t('noteServer.deepMode')}
            helperText={t('noteServer.deepModeHelper')}
            value={
              settingsForm.consolidatorModel.trim() ||
              catalog?.defaultDeepModel ||
              DEFAULT_CONSOLIDATOR_MODEL
            }
            options={hostedDeepOptions}
            disabled={catalogLoading && !catalog}
            onChange={(val) =>
              onChangeSettings((prev) => ({
                ...prev,
                consolidatorModel: val,
              }))
            }
          />
        </div>
      ) : (
        <div className="flex flex-col gap-3.5" data-testid="note-server-personal-panel">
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
                  {t('noteServer.vaultCorruptedTitle')}
                </span>
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  {t('noteServer.vaultCorruptedDesc')}
                </span>
              </div>
              <div>
                <CustomButton variant="secondary" visualSize="sm" onClick={onResetSavedKeys}>
                  {t('noteServer.resetSavedKeys')}
                </CustomButton>
              </div>
            </div>
          ) : null}

          <CustomInput
            id="settings-server-address"
            label={t('noteServer.serverAddress')}
            placeholder="http://127.0.0.1:8045/v1"
            monospace
            spellCheck={false}
            value={settingsForm.baseUrl}
            onChange={(e) =>
              onChangeSettings((prev) => ({ ...prev, baseUrl: e.target.value }))
            }
          />

          <div className="flex flex-col gap-1.5">
            <CustomInput
              id="settings-access-key"
              label={t('noteServer.accessKey')}
              type="password"
              revealToggle
              monospace
              spellCheck={false}
              placeholder={
                hasSavedApiKey && !clearApiKey ? savedKeyStatusText : undefined
              }
              helperText={accessKeyHelper}
              value={settingsForm.apiKey}
              onChange={(e) => {
                const nextVal = e.target.value;
                if (nextVal.length > 0 && clearApiKey) {
                  onClearApiKeyFlag();
                }
                onChangeSettings((prev) => ({ ...prev, apiKey: nextVal }));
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
                  {clearApiKey ? t('settings.markedForRemoval') : savedKeyStatusText}
                </span>
                <CustomButton
                  variant="ghost"
                  visualSize="xs"
                  aria-label={clearApiKey ? 'Keep saved access key' : 'Clear saved access key'}
                  onClick={onToggleClearApiKey}
                >
                  {clearApiKey ? t('noteServer.keep') : t('noteServer.clear')}
                </CustomButton>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <CustomButton
              variant="ghost"
              visualSize="xs"
              loading={personalProbeLoading}
              disabled={settingsForm.baseUrl.trim().length === 0}
              onClick={() => void handleProbePersonalModels()}
            >
              {personalProbeLoading ? t('noteServer.checkingModes') : t('noteServer.checkModes')}
            </CustomButton>
            {personalProbeStatus ? (
              <span
                role="status"
                className="text-[12px]"
                style={{
                  color: personalProbeStatus.ok
                    ? 'var(--success-text)'
                    : 'var(--text-secondary)',
                }}
              >
                {personalProbeStatus.message}
              </span>
            ) : null}
          </div>

          {personalSelectOptions.length > 0 ? (
            <div className="flex flex-col gap-2">
              <CustomSelect
                id={fastSelectedInPersonal ? 'settings-fast-mode' : 'settings-fast-mode-picker'}
                label={t('noteServer.fastMode')}
                helperText={fastSelectedInPersonal ? t('noteServer.fastModeHelper') : undefined}
                value={
                  fastSelectedInPersonal
                    ? settingsForm.liveModel.trim()
                    : CUSTOM_MODE_SENTINEL
                }
                options={personalSelectOptions}
                onChange={(val) => {
                  if (val === CUSTOM_MODE_SENTINEL) {
                    setCustomFastOpen(true);
                  } else {
                    setCustomFastOpen(false);
                    onChangeSettings((prev) => ({ ...prev, liveModel: val }));
                  }
                }}
              />
              {!fastSelectedInPersonal ? (
                <CustomInput
                  id="settings-fast-mode"
                  label="Custom fast mode name"
                  helperText={t('noteServer.fastModeHelper')}
                  placeholder="Enter a custom mode name"
                  monospace
                  spellCheck={false}
                  value={settingsForm.liveModel}
                  onChange={(e) =>
                    onChangeSettings((prev) => ({ ...prev, liveModel: e.target.value }))
                  }
                />
              ) : null}
            </div>
          ) : (
            <CustomInput
              id="settings-fast-mode"
              label={t('noteServer.fastMode')}
              helperText={t('noteServer.fastModeHelper')}
              monospace
              spellCheck={false}
              value={settingsForm.liveModel}
              onChange={(e) =>
                onChangeSettings((prev) => ({ ...prev, liveModel: e.target.value }))
              }
            />
          )}

          {personalSelectOptions.length > 0 ? (
            <div className="flex flex-col gap-2">
              <CustomSelect
                id={deepSelectedInPersonal ? 'settings-deep-mode' : 'settings-deep-mode-picker'}
                label={t('noteServer.deepMode')}
                helperText={deepSelectedInPersonal ? t('noteServer.deepModeHelper') : undefined}
                value={
                  deepSelectedInPersonal
                    ? settingsForm.consolidatorModel.trim()
                    : CUSTOM_MODE_SENTINEL
                }
                options={personalSelectOptions}
                onChange={(val) => {
                  if (val === CUSTOM_MODE_SENTINEL) {
                    setCustomDeepOpen(true);
                  } else {
                    setCustomDeepOpen(false);
                    onChangeSettings((prev) => ({ ...prev, consolidatorModel: val }));
                  }
                }}
              />
              {!deepSelectedInPersonal ? (
                <CustomInput
                  id="settings-deep-mode"
                  label="Custom deep mode name"
                  helperText={t('noteServer.deepModeHelper')}
                  placeholder="Enter a custom mode name"
                  monospace
                  spellCheck={false}
                  value={settingsForm.consolidatorModel}
                  onChange={(e) =>
                    onChangeSettings((prev) => ({
                      ...prev,
                      consolidatorModel: e.target.value,
                    }))
                  }
                />
              ) : null}
            </div>
          ) : (
            <CustomInput
              id="settings-deep-mode"
              label={t('noteServer.deepMode')}
              helperText={t('noteServer.deepModeHelper')}
              monospace
              spellCheck={false}
              value={settingsForm.consolidatorModel}
              onChange={(e) =>
                onChangeSettings((prev) => ({ ...prev, consolidatorModel: e.target.value }))
              }
            />
          )}

          <CustomSelect
            id="settings-thinking-effort"
            label={t('noteServer.aiThinking')}
            value={settingsForm.thinkingEffortMode ?? 'model-default'}
            options={thinkingEffortOptions}
            onChange={(val) =>
              onChangeSettings((prev) => ({
                ...prev,
                thinkingEffortMode: val as ThinkingEffortMode,
              }))
            }
          />
          <p className="m-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            {t('noteServer.thinkingDesc')}
          </p>
          {settingsForm.thinkingEffortMode === 'custom' ? (
            <CustomInput
              id="settings-custom-thinking-effort"
              label="Custom thinking level"
              helperText="Enter a level your model supports, such as xhigh or minimal. For Gemini 2.5, enter a budget number."
              placeholder="xhigh"
              monospace
              maxLength={48}
              value={settingsForm.customThinkingEffort ?? ''}
              onChange={(e) =>
                onChangeSettings((prev) => ({ ...prev, customThinkingEffort: e.target.value }))
              }
            />
          ) : null}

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
              aria-controls={privateOpen ? 'settings-private-access-panel' : undefined}
              onClick={() => setPrivateOpen((prev) => !prev)}
              className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 px-3.5 text-left text-[13.5px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              <span>{t('noteServer.privateAccess')}</span>
              <Icon name={privateOpen ? 'chevron-down' : 'chevron-right'} size={16} />
            </button>

            {privateOpen ? (
              <div
                id="settings-private-access-panel"
                className="flex flex-col gap-3 px-3.5 pb-3.5 pt-1"
              >
                <CustomInput
                  id="settings-service-id"
                  label={t('noteServer.serviceId')}
                  monospace
                  spellCheck={false}
                  value={settingsForm.cfAccessClientId}
                  onChange={(e) =>
                    onChangeSettings((prev) => ({
                      ...prev,
                      cfAccessClientId: e.target.value,
                    }))
                  }
                />
                <div className="flex flex-col gap-1.5">
                  <CustomInput
                    id="settings-service-secret"
                    label={t('noteServer.serviceSecret')}
                    type="password"
                    revealToggle
                    monospace
                    spellCheck={false}
                    placeholder={
                      hasSavedCfSecret && !clearCfAccessSecret
                        ? savedKeyStatusText
                        : undefined
                    }
                    helperText={cfSecretHelper}
                    value={settingsForm.cfAccessClientSecret}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      if (nextVal.length > 0 && clearCfAccessSecret) {
                        onClearCfSecretFlag();
                      }
                      onChangeSettings((prev) => ({
                        ...prev,
                        cfAccessClientSecret: nextVal,
                      }));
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
                          : savedKeyStatusText}
                      </span>
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        aria-label={
                          clearCfAccessSecret
                            ? 'Keep saved service secret'
                            : 'Clear saved service secret'
                        }
                        onClick={onToggleClearCfSecret}
                      >
                        {clearCfAccessSecret ? t('noteServer.keep') : t('noteServer.clear')}
                      </CustomButton>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {showRememberKeysToggle && onChangeRememberKeysOnDevice ? (
            <CustomSwitch
              id="settings-remember-keys-switch"
              size="sm"
              label={t('settings.rememberKeys')}
              description={t('settings.rememberKeysDesc')}
              checked={rememberKeysOnDevice}
              onCheckedChange={onChangeRememberKeysOnDevice}
            />
          ) : null}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <CustomButton variant="secondary" visualSize="sm" loading={testing} onClick={onTestConnection}>
          {t('noteServer.testConnection')}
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

      {onChangeCloudBaseUrl ? (
        <div className="pt-1">
          <CustomButton
            variant="ghost"
            visualSize="xs"
            aria-expanded={cloudUrlOpen}
            onClick={() => setCloudUrlOpen((prev) => !prev)}
          >
            <Icon name={cloudUrlOpen ? 'chevron-down' : 'chevron-right'} size={14} />
            <span>Custom Keyleaf Server</span>
          </CustomButton>

          {cloudUrlOpen ? (
            <div
              className="mt-2 flex flex-col gap-2.5 rounded-lg p-3"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <CustomInput
                id="settings-cloud-server-address"
                label="Keyleaf Server Address"
                placeholder="https://api.example.com"
                monospace
                spellCheck={false}
                helperText="Connect to a self-hosted Keyleaf Server for account sync and hosted notes."
                value={cloudUrlInput}
                onChange={(e) => {
                  setCloudUrlInput(e.target.value);
                  setCloudUrlMessage(null);
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <CustomButton
                  variant="secondary"
                  visualSize="xs"
                  onClick={() => {
                    const trimmed = cloudUrlInput.trim();
                    if (trimmed.length === 0) {
                      onChangeCloudBaseUrl(null);
                      setCloudUrlMessage({ ok: true, text: 'Cleared custom server address.' });
                      return;
                    }
                    try {
                      const parsed = new URL(trimmed);
                      const isLocal =
                        parsed.protocol === 'http:' &&
                        (parsed.hostname === '127.0.0.1' ||
                          parsed.hostname === 'localhost' ||
                          parsed.hostname === '::1' ||
                          parsed.hostname === '[::1]');
                      if (parsed.protocol !== 'https:' && !isLocal) {
                        setCloudUrlMessage({
                          ok: false,
                          text: 'Use an https:// address (or localhost for local testing).',
                        });
                        return;
                      }
                      onChangeCloudBaseUrl(trimmed);
                      setCloudUrlMessage({ ok: true, text: 'Keyleaf Server address updated.' });
                    } catch {
                      setCloudUrlMessage({
                        ok: false,
                        text: 'Enter a valid server address starting with https://.',
                      });
                    }
                  }}
                >
                  Apply address
                </CustomButton>
                {cloudBaseUrl ? (
                  <CustomButton
                    variant="ghost"
                    visualSize="xs"
                    onClick={() => {
                      setCloudUrlInput('');
                      onChangeCloudBaseUrl(null);
                      setCloudUrlMessage({ ok: true, text: 'Reset to default server.' });
                    }}
                  >
                    Reset
                  </CustomButton>
                ) : null}
              </div>
              {cloudUrlMessage ? (
                <span
                  role="status"
                  className="text-[12px] font-medium"
                  style={{
                    color: cloudUrlMessage.ok ? 'var(--success-text)' : 'var(--danger-text)',
                  }}
                >
                  {cloudUrlMessage.text}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
