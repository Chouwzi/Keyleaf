import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAdmin } from '../api/AdminContext';
import { AdminApiError, isAbortError } from '../api/adminApiClient';
import {
  isValidModelIdentifier,
  type AdminModelRecord,
  type CreateModelInput,
  type ModelProvider,
  type ModelsListResponse,
  type ModelTestResult,
  type ModelTier,
  type OAuthProvidersMap,
  type ProviderHealthCheckResult,
  type ProviderStatusSummary,
} from '../api/types';
import { GeminiKeyPoolSection } from '../components/GeminiKeyPoolSection';
import { ProvidersSetupSection } from '../components/ProvidersSetupSection';
import {
  Badge,
  CustomAlertDialog,
  CustomButton,
  CustomDialog,
  CustomInput,
  CustomSelect,
  CustomSwitch,
  CustomTextarea,
  CustomTooltip,
  Icon,
  InfoTooltip,
  SegmentedControl,
  SlideOverDrawer,
  useToast,
} from '../ui';
import { formatCompactNumber, formatUsd } from '../utils/format';
import { useDebouncedValue } from '../utils/hooks';

const PROVIDER_LABELS: Record<ModelProvider, string> = {
  gemini: 'Google Gemini',
  openai_transcriptions: 'OpenAI Speech',
  openai_chat_input_audio: 'OpenAI Audio',
};

const TIER_LABELS: Record<ModelTier, string> = {
  fast: 'Fast',
  balanced: 'Balanced',
  deep: 'Deep',
};

interface ModelFormState {
  id: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  enabled: boolean;
  supportsAudio: boolean;
  supportsNativeOgg: boolean;
  supportsStreaming: boolean;
  priority: string;
  maxContextTokens: string;
  inputCostPer1mUsd: string;
  outputCostPer1mUsd: string;
  description: string;
  setAsDefaultFast: boolean;
  setAsDefaultDeep: boolean;
}

const EMPTY_FORM: ModelFormState = {
  id: '',
  displayName: '',
  provider: 'gemini',
  tier: 'fast',
  enabled: true,
  supportsAudio: true,
  supportsNativeOgg: true,
  supportsStreaming: true,
  priority: '25',
  maxContextTokens: '1000000',
  inputCostPer1mUsd: '0.10',
  outputCostPer1mUsd: '0.40',
  description: '',
  setAsDefaultFast: false,
  setAsDefaultDeep: false,
};

function toFormState(model: AdminModelRecord): ModelFormState {
  return {
    id: model.id,
    displayName: model.displayName,
    provider: model.provider,
    tier: model.tier,
    enabled: model.enabled,
    supportsAudio: model.supportsAudio,
    supportsNativeOgg: model.supportsNativeOgg,
    supportsStreaming: model.supportsStreaming,
    priority: String(model.priority),
    maxContextTokens: String(model.maxContextTokens ?? 256000),
    inputCostPer1mUsd: String(model.inputCostPer1mUsd),
    outputCostPer1mUsd: String(model.outputCostPer1mUsd),
    description: model.description,
    setAsDefaultFast: Boolean(model.isDefaultFast),
    setAsDefaultDeep: Boolean(model.isDefaultDeep),
  };
}

type ModelsTab = 'catalog' | 'keys';

function resolveModelsTab(raw?: string | null): ModelsTab {
  return raw === 'keys' ? 'keys' : 'catalog';
}

export interface ModelsPageProps {
  activeTab?: string | null;
  onTabChange?: (tab: ModelsTab) => void;
  onDefaultsChanged?: (fastModelId: string) => void;
}

export function ModelsPage({ activeTab, onTabChange, onDefaultsChanged }: ModelsPageProps) {
  const { client, refreshNonce } = useAdmin();
  const { pushToast } = useToast();

  const [tab, setTabState] = useState<ModelsTab>(() => resolveModelsTab(activeTab));

  useEffect(() => {
    if (activeTab !== undefined) {
      setTabState(resolveModelsTab(activeTab));
    }
  }, [activeTab]);

  const setTab = useCallback(
    (next: ModelsTab) => {
      setTabState(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );

  const [data, setData] = useState<ModelsListResponse | null>(null);
  const [allCatalogModels, setAllCatalogModels] = useState<AdminModelRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 250);
  const [statusFilter, setStatusFilter] = useState<'all' | 'true' | 'false'>('all');
  const [providerFilter, setProviderFilter] = useState('all');
  const [tierFilter, setTierFilter] = useState('all');
  const [togglingModelId, setTogglingModelId] = useState<string | null>(null);
  const [updatingDefaultSlot, setUpdatingDefaultSlot] = useState<'fast' | 'deep' | null>(null);

  // Unified Keys & Providers state
  const [providerList, setProviderList] = useState<ProviderStatusSummary[]>([]);
  const [oauthProviders, setOauthProviders] = useState<OAuthProvidersMap | null>(null);
  const [oauthUnavailable, setOauthUnavailable] = useState(false);
  const [geminiPoolCount, setGeminiPoolCount] = useState<number | undefined>(undefined);
  const [checkingProvider, setCheckingProvider] = useState<string | null>(null);
  const [providerResults, setProviderResults] = useState<Record<string, ProviderHealthCheckResult>>({});

  // Create / Edit modal state
  const [formOpen, setFormOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<AdminModelRecord | null>(null);
  const [form, setForm] = useState<ModelFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Set default dialog
  const [defaultTarget, setDefaultTarget] = useState<AdminModelRecord | null>(null);
  const [defaultSlot, setDefaultSlot] = useState<'fast' | 'deep' | 'both'>('both');
  const [settingDefault, setSettingDefault] = useState(false);

  // Test model drawer
  const [testTarget, setTestTarget] = useState<AdminModelRecord | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<AdminModelRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const modelsReqIdRef = useRef(0);

  const loadModels = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++modelsReqIdRef.current;
      setLoading(true);
      try {
        const res = await client.listModels(
          {
            search: debouncedSearch.trim() || undefined,
            enabled: statusFilter === 'all' ? undefined : statusFilter,
            provider: providerFilter === 'all' ? undefined : providerFilter,
            tier: tierFilter === 'all' ? undefined : tierFilter,
          },
          signal,
        );
        if (reqId !== modelsReqIdRef.current || signal?.aborted) return;
        setData(res);
        if (!debouncedSearch.trim() && statusFilter === 'all' && providerFilter === 'all' && tierFilter === 'all') {
          setAllCatalogModels(res.items);
        }
        onDefaultsChanged?.(res.defaultFastModelId);
      } catch (err) {
        if (reqId !== modelsReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load AI models',
          description: err instanceof Error ? err.message : 'Unexpected server error.',
        });
      } finally {
        if (reqId === modelsReqIdRef.current && !signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [client, debouncedSearch, onDefaultsChanged, providerFilter, pushToast, statusFilter, tierFilter],
  );

  const loadProvidersInfo = useCallback(
    async (signal?: AbortSignal) => {
      const [providersRes, configRes] = await Promise.allSettled([
        client.getProviders(signal),
        client.getSystemConfig(),
      ]);
      if (signal?.aborted) return;
      if (providersRes.status === 'fulfilled') {
        const list =
          providersRes.value.providers.length > 0
            ? providersRes.value.providers
            : configRes.status === 'fulfilled'
              ? configRes.value.providers
              : [];
        setProviderList(list);
        setOauthProviders(providersRes.value.oauth);
        setOauthUnavailable(providersRes.value.oauth === null);
        const gem = list.find((p) => p.id === 'gemini');
        if (typeof gem?.keyCount === 'number') setGeminiPoolCount(gem.keyCount);
      } else if (configRes.status === 'fulfilled') {
        setProviderList(configRes.value.providers);
        setOauthProviders(null);
        setOauthUnavailable(true);
        const gem = configRes.value.providers.find((p) => p.id === 'gemini');
        if (typeof gem?.keyCount === 'number') setGeminiPoolCount(gem.keyCount);
      }
    },
    [client],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadModels(controller.signal);
    return () => controller.abort();
  }, [loadModels, refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    void loadProvidersInfo(controller.signal);
    return () => controller.abort();
  }, [loadProvidersInfo, refreshNonce]);

  const handleQuickSetDefault = async (modelId: string, slot: 'fast' | 'deep') => {
    if (!modelId || updatingDefaultSlot) return;
    if (slot === 'fast' && modelId === data?.defaultFastModelId) return;
    if (slot === 'deep' && modelId === data?.defaultDeepModelId) return;
    setUpdatingDefaultSlot(slot);
    try {
      const res = await client.setDefaultModel(modelId, slot);
      onDefaultsChanged?.(res.defaultFastModelId);
      pushToast({
        kind: 'success',
        title: `Default ${slot === 'fast' ? 'Fast' : 'Deep'} model updated`,
        description: `${modelId} is now active for ${slot === 'fast' ? 'Fast Note' : 'Deep Summary'} mode.`,
      });
      await loadModels();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not update default model',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setUpdatingDefaultSlot(null);
    }
  };

  const handleProviderHealthCheck = async (providerId: 'gemini' | 'openai') => {
    setCheckingProvider(providerId);
    try {
      const result = await client.runProviderHealthCheck(providerId);
      setProviderResults((prev) => ({ ...prev, [providerId]: result }));
      pushToast({
        kind: result.ok ? 'success' : 'warning',
        title: `${providerId === 'gemini' ? 'Google Gemini' : 'OpenAI'} check ${
          result.ok ? 'passed' : 'needs attention'
        }`,
        description: `${result.summary} (${result.responseMs} ms)`,
      });
      await loadProvidersInfo();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Health check failed',
        description: err instanceof Error ? err.message : 'Unable to reach provider.',
      });
    } finally {
      setCheckingProvider(null);
    }
  };

  const openCreate = () => {
    setEditingModel(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (model: AdminModelRecord) => {
    setEditingModel(model);
    setForm(toFormState(model));
    setFormError(null);
    setFormOpen(true);
  };

  const handleSaveModel = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);

    const trimmedId = form.id.trim();
    if (!editingModel && !isValidModelIdentifier(trimmedId)) {
      setFormError(
        'Model identifier must start with a letter or digit, be at most 80 characters, and use only letters, digits, ., _, or -.',
      );
      return;
    }
    if (!form.displayName.trim()) {
      setFormError('Display name is required.');
      return;
    }

    const priority = Number(form.priority);
    const maxContextTokens = Number(form.maxContextTokens);
    const inputCostPer1mUsd = Number(form.inputCostPer1mUsd);
    const outputCostPer1mUsd = Number(form.outputCostPer1mUsd);

    if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
      setFormError('Priority must be a whole number between 0 and 10,000.');
      return;
    }
    if (!Number.isInteger(maxContextTokens) || maxContextTokens < 1024) {
      setFormError('Input Capacity must be a whole number of at least 1,024.');
      return;
    }
    if (
      !Number.isFinite(inputCostPer1mUsd) ||
      !Number.isFinite(outputCostPer1mUsd) ||
      inputCostPer1mUsd < 0 ||
      outputCostPer1mUsd < 0
    ) {
      setFormError('Enter valid non-negative numbers for pricing.');
      return;
    }

    setSaving(true);
    try {
      if (editingModel) {
        await client.updateModel(editingModel.id, {
          displayName: form.displayName.trim(),
          provider: form.provider,
          tier: form.tier,
          enabled: form.enabled,
          supportsAudio: form.supportsAudio,
          supportsNativeOgg: form.supportsNativeOgg,
          supportsStreaming: form.supportsStreaming,
          priority,
          maxContextTokens: Number.isFinite(maxContextTokens) ? maxContextTokens : undefined,
          inputCostPer1mUsd,
          outputCostPer1mUsd,
          description: form.description.trim(),
        });
        pushToast({
          kind: 'success',
          title: 'Model updated',
          description: `Saved changes to ${form.displayName.trim()}.`,
        });
      } else {
        const input: CreateModelInput = {
          id: trimmedId,
          displayName: form.displayName.trim(),
          provider: form.provider,
          tier: form.tier,
          enabled: form.enabled,
          supportsAudio: form.supportsAudio,
          supportsNativeOgg: form.supportsNativeOgg,
          supportsStreaming: form.supportsStreaming,
          priority,
          maxContextTokens: Number.isFinite(maxContextTokens) ? maxContextTokens : 256000,
          inputCostPer1mUsd,
          outputCostPer1mUsd,
          description: form.description.trim(),
          setAsDefaultFast: form.setAsDefaultFast,
          setAsDefaultDeep: form.setAsDefaultDeep,
        };
        await client.createModel(input);
        pushToast({
          kind: 'success',
          title: 'Model added to catalog',
          description: `${input.displayName} is now available.`,
        });
      }
      setFormOpen(false);
      await loadModels();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save model.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (model: AdminModelRecord, nextEnabled: boolean) => {
    if (togglingModelId === model.id) return;
    setTogglingModelId(model.id);
    try {
      await client.updateModel(model.id, { enabled: nextEnabled });
      pushToast({
        kind: 'success',
        title: nextEnabled ? 'Model enabled' : 'Model disabled',
        description: `${model.displayName} is now ${nextEnabled ? 'available to clients' : 'hidden from clients'}.`,
      });
      await loadModels();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Cannot change model status',
        description:
          err instanceof AdminApiError
            ? err.message
            : 'Reassign active defaults before disabling this model.',
      });
    } finally {
      setTogglingModelId((prev) => (prev === model.id ? null : prev));
    }
  };

  const handleConfirmSetDefault = async () => {
    if (!defaultTarget) return;
    setSettingDefault(true);
    try {
      const res = await client.setDefaultModel(defaultTarget.id, defaultSlot);
      onDefaultsChanged?.(res.defaultFastModelId);
      pushToast({
        kind: 'success',
        title: 'Default model updated',
        description: `${defaultTarget.id} is now default for ${
          defaultSlot === 'both' ? 'Fast & Deep modes' : `${defaultSlot} mode`
        }.`,
      });
      setDefaultTarget(null);
      await loadModels();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not assign default',
        description: err instanceof Error ? err.message : 'Unable to update default model.',
      });
    } finally {
      setSettingDefault(false);
    }
  };

  const handleRunTest = async (model: AdminModelRecord) => {
    setTestTarget(model);
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const result = await client.testModel(model.id);
      setTestResult(result);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Model check failed.');
    } finally {
      setTesting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await client.deleteModel(deleteTarget.id);
      pushToast({
        kind: 'success',
        title: 'Model removed',
        description: `Deleted ${deleteTarget.id} from catalog.`,
      });
      setDeleteTarget(null);
      await loadModels();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not delete model',
        description: err instanceof Error ? err.message : 'Reassign defaults first.',
      });
    } finally {
      setDeleting(false);
    }
  };

  const items = data?.items ?? [];
  const enabledDefaultOptions = useMemo(() => {
    const source = allCatalogModels.length > 0 ? allCatalogModels : items;
    const enabled = source
      .filter((m) => m.enabled)
      .map((m) => ({ value: m.id, label: `${m.displayName} (${m.id})` }));
    const ensureIncluded = (id?: string) => {
      if (id && !enabled.some((o) => o.value === id)) {
        enabled.unshift({ value: id, label: id });
      }
    };
    ensureIncluded(data?.defaultFastModelId);
    ensureIncluded(data?.defaultDeepModelId);
    return enabled;
  }, [allCatalogModels, data?.defaultDeepModelId, data?.defaultFastModelId, items]);

  const isEditingDefault = Boolean(
    editingModel &&
      (editingModel.id === data?.defaultFastModelId ||
        editingModel.id === data?.defaultDeepModelId ||
        editingModel.isDefaultFast ||
        editingModel.isDefaultDeep),
  );

  return (
    <div className="flex flex-col gap-5">
      {/* Unified AI & Keys Top Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<ModelsTab>
          ariaLabel="AI and Keys section"
          size="md"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'catalog', label: 'AI Models', badge: data?.total ?? items.length },
            { value: 'keys', label: 'Keys & Providers', badge: geminiPoolCount },
          ]}
        />

        {tab === 'catalog' ? (
          <CustomButton variant="primary" visualSize="md" onClick={openCreate}>
            <Icon name="plus" size={16} />
            <span>Add Model</span>
          </CustomButton>
        ) : null}
      </div>

      {tab === 'keys' ? (
        <div className="flex flex-col gap-6">
          <GeminiKeyPoolSection
            onPoolCountChange={setGeminiPoolCount}
            onPoolMutated={() => {
              void loadProvidersInfo();
            }}
          />
          <ProvidersSetupSection
            providers={providerList}
            oauth={oauthProviders}
            oauthUnavailable={oauthUnavailable}
            checkingProvider={checkingProvider}
            providerResults={providerResults}
            onRunHealthCheck={(providerId) => {
              void handleProviderHealthCheck(providerId);
            }}
            showGeminiCard={false}
          />
        </div>
      ) : (
        <>
          {/* Inline 1-Click Fast & Deep Default Selectors */}
          <section
            aria-label="Active default models"
            className="grid grid-cols-1 gap-4 rounded-[12px] p-4 sm:grid-cols-2"
            style={{
              backgroundColor: 'var(--bg-card)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Default Fast Note Mode
                </span>
                <Badge tone="accent">Fast Default</Badge>
              </div>
              <CustomSelect
                id="default-fast-model-select"
                ariaLabel="Default Fast Note Mode model"
                disabled={updatingDefaultSlot !== null || enabledDefaultOptions.length === 0}
                value={data?.defaultFastModelId ?? 'gemini-flash-lite-latest'}
                options={enabledDefaultOptions}
                onChange={(nextId) => {
                  void handleQuickSetDefault(nextId, 'fast');
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Default Deep Summary Mode
                </span>
                <Badge tone="success">Deep Default</Badge>
              </div>
              <CustomSelect
                id="default-deep-model-select"
                ariaLabel="Default Deep Summary Mode model"
                disabled={updatingDefaultSlot !== null || enabledDefaultOptions.length === 0}
                value={data?.defaultDeepModelId ?? 'gemini-flash-lite-latest'}
                options={enabledDefaultOptions}
                onChange={(nextId) => {
                  void handleQuickSetDefault(nextId, 'deep');
                }}
              />
            </div>
          </section>

      {/* Filters Toolbar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="w-full sm:max-w-[260px]">
            <CustomInput
              id="models-search"
              label="Search models"
              hideLabelVisually
              leadingIcon="search"
              placeholder="Search model name or ID..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <SegmentedControl<'all' | 'true' | 'false'>
            ariaLabel="Filter by enabled status"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'all', label: 'All' },
              { value: 'true', label: 'Enabled' },
              { value: 'false', label: 'Disabled' },
            ]}
          />

          <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
            <CustomSelect
              id="models-provider-filter"
              ariaLabel="Filter by provider"
              value={providerFilter}
              onChange={setProviderFilter}
              options={[
                { value: 'all', label: 'All providers' },
                { value: 'gemini', label: 'Google Gemini' },
                { value: 'openai_transcriptions', label: 'OpenAI Speech' },
                { value: 'openai_chat_input_audio', label: 'OpenAI Audio' },
              ]}
            />

            <CustomSelect
              id="models-tier-filter"
              ariaLabel="Filter by tier"
              value={tierFilter}
              onChange={setTierFilter}
              options={[
                { value: 'all', label: 'All tiers' },
                { value: 'fast', label: 'Fast' },
                { value: 'balanced', label: 'Balanced' },
                { value: 'deep', label: 'Deep' },
              ]}
            />
          </div>
        </div>

        <span className="font-mono text-[12px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
          {items.length} {items.length === 1 ? 'model' : 'models'}
        </span>
      </div>

      {/* Catalog Table (Desktop) + Stacked Cards (Mobile) */}
      <div
        className="overflow-hidden rounded-[10px]"
        style={{
          backgroundColor: 'var(--bg-card)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="kl-scroll-subtle hidden overflow-x-auto md:block">
          <table className="w-full min-w-[840px] border-collapse text-left text-[13px]">
            <thead>
              <tr
                style={{
                  backgroundColor: 'var(--bg-sidebar)',
                  borderBottom: '1px solid var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                <th className="px-4 py-3 font-medium whitespace-nowrap">
                  <span className="inline-flex items-center gap-1.5">
                    <span>Model & Priority</span>
                    <InfoTooltip
                      label="About priority order"
                      content="Lower priority numbers appear first in client model pickers."
                    />
                  </span>
                </th>
                <th className="px-3 py-3 font-medium whitespace-nowrap">Provider & Tier</th>
                <th className="px-3 py-3 font-medium whitespace-nowrap">
                  <span className="inline-flex items-center gap-1.5">
                    <span>Capabilities</span>
                    <InfoTooltip
                      label="About direct audio capability"
                      content="Direct Audio processes compressed mobile recordings without server conversion."
                    />
                  </span>
                </th>
                <th className="px-3 py-3 font-medium whitespace-nowrap">
                  <span className="inline-flex items-center gap-1.5">
                    <span>Pricing (per 1M)</span>
                    <InfoTooltip
                      label="About model pricing"
                      content="Estimated USD cost per 1 million input and output AI units."
                    />
                  </span>
                </th>
                <th className="px-3 py-3 font-medium whitespace-nowrap">30d Usage</th>
                <th className="px-3 py-3 font-medium whitespace-nowrap">Enabled</th>
                <th className="px-4 py-3 text-right font-medium whitespace-nowrap">Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center" style={{ color: 'var(--text-muted)' }}>
                    Loading model catalog...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center" style={{ color: 'var(--text-muted)' }}>
                    No models match the active filters.
                  </td>
                </tr>
              ) : (
                items.map((model) => {
                  const isDefaultFast = model.id === data?.defaultFastModelId || model.isDefaultFast;
                  const isDefaultDeep = model.id === data?.defaultDeepModelId || model.isDefaultDeep;
                  const isAnyDefault = Boolean(isDefaultFast || isDefaultDeep);
                  return (
                    <tr
                      key={model.id}
                      style={{ borderBottom: '1px solid var(--border-hairline)' }}
                    >
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {model.displayName}
                          </span>
                          {isDefaultFast ? <Badge tone="accent">Default Fast</Badge> : null}
                          {isDefaultDeep ? <Badge tone="success">Default Deep</Badge> : null}
                        </div>
                        <div
                          className="mt-0.5 inline-flex items-center gap-1.5 font-mono text-[12px] tabular-nums"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          <span>
                            {model.id} · P{model.priority}
                          </span>
                          {model.description ? (
                            <InfoTooltip label={`Notes for ${model.displayName}`} content={model.description} />
                          ) : null}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top">
                        <div className="flex flex-col items-start gap-1.5">
                          <Badge tone="neutral">{PROVIDER_LABELS[model.provider]}</Badge>
                          <Badge
                            tone={
                              model.tier === 'fast'
                                ? 'success'
                                : model.tier === 'balanced'
                                  ? 'accent'
                                  : 'warning'
                            }
                          >
                            {TIER_LABELS[model.tier]}
                          </Badge>
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top">
                        <div className="flex flex-wrap gap-1.5">
                          {model.supportsAudio ? <Badge tone="neutral">Audio</Badge> : null}
                          {model.supportsNativeOgg ? <Badge tone="neutral">Direct Audio</Badge> : null}
                          {model.supportsStreaming ? <Badge tone="neutral">Streaming</Badge> : null}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                        <div>In: {formatUsd(model.inputCostPer1mUsd)}</div>
                        <div style={{ color: 'var(--text-secondary)' }}>
                          Out: {formatUsd(model.outputCostPer1mUsd)}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                        <div>{formatCompactNumber(model.requests30d ?? 0)} req</div>
                        <div style={{ color: 'var(--text-secondary)' }}>
                          {formatUsd(model.estimatedCost30dUsd ?? 0)}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top">
                        <CustomSwitch
                          label={`Enable ${model.displayName}`}
                          hideLabel
                          checked={model.enabled}
                          disabled={(isAnyDefault && model.enabled) || togglingModelId === model.id}
                          onCheckedChange={(checked) => {
                            void handleToggleEnabled(model, checked);
                          }}
                        />
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-nowrap items-center justify-end gap-0.5">
                          <CustomButton
                            variant="outline"
                            visualSize="xs"
                            disabled={!model.enabled}
                            onClick={() => {
                              setDefaultTarget(model);
                              setDefaultSlot('both');
                            }}
                          >
                            Set Default
                          </CustomButton>
                          <CustomButton
                            variant="ghost"
                            visualSize="xs"
                            onClick={() => {
                              void handleRunTest(model);
                            }}
                          >
                            <Icon name="play" size={13} />
                            <span>Test</span>
                          </CustomButton>
                          <CustomTooltip content={`Edit ${model.displayName}`}>
                            <CustomButton
                              variant="icon"
                              visualSize="xs"
                              aria-label={`Edit ${model.displayName}`}
                              onClick={() => openEdit(model)}
                            >
                              <Icon name="edit" size={14} />
                            </CustomButton>
                          </CustomTooltip>
                          <CustomTooltip
                            content={
                              isAnyDefault
                                ? 'Reassign active default before deleting this model'
                                : `Delete ${model.displayName}`
                            }
                            tapToggle={isAnyDefault}
                          >
                            <CustomButton
                              variant="icon"
                              visualSize="xs"
                              disabled={isAnyDefault}
                              aria-label={`Delete ${model.displayName}`}
                              onClick={() => setDeleteTarget(model)}
                            >
                              <Icon name="trash" size={14} />
                            </CustomButton>
                          </CustomTooltip>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Stacked Cards (< 768px) */}
        <div className="md:hidden">
          {loading && items.length === 0 ? (
            <div className="px-4 py-10 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              Loading model catalog...
            </div>
          ) : items.length === 0 ? (
            <div className="px-4 py-10 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              No models match the active filters.
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-hairline)]">
              {items.map((model) => {
                const isDefaultFast = model.id === data?.defaultFastModelId || model.isDefaultFast;
                const isDefaultDeep = model.id === data?.defaultDeepModelId || model.isDefaultDeep;
                const isAnyDefault = Boolean(isDefaultFast || isDefaultDeep);
                return (
                  <div key={model.id} className="flex flex-col gap-3 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {model.displayName}
                          </span>
                          {model.description ? (
                            <InfoTooltip label={`Notes for ${model.displayName}`} content={model.description} />
                          ) : null}
                        </div>
                        <div
                          className="mt-0.5 break-all font-mono text-[11.5px] tabular-nums"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {model.id} · P{model.priority}
                        </div>
                      </div>
                      <CustomSwitch
                        label={`Enable ${model.displayName}`}
                        hideLabel
                        checked={model.enabled}
                        disabled={(isAnyDefault && model.enabled) || togglingModelId === model.id}
                        onCheckedChange={(checked) => {
                          void handleToggleEnabled(model, checked);
                        }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {isDefaultFast ? <Badge tone="accent">Default Fast</Badge> : null}
                      {isDefaultDeep ? <Badge tone="success">Default Deep</Badge> : null}
                      <Badge tone="neutral">{PROVIDER_LABELS[model.provider]}</Badge>
                      <Badge
                        tone={
                          model.tier === 'fast'
                            ? 'success'
                            : model.tier === 'balanced'
                              ? 'accent'
                              : 'warning'
                        }
                      >
                        {TIER_LABELS[model.tier]}
                      </Badge>
                      {model.supportsNativeOgg ? <Badge tone="neutral">Direct Audio</Badge> : null}
                    </div>

                    <div
                      className="grid grid-cols-2 gap-2 rounded-[8px] p-2.5 font-mono text-[12px] tabular-nums"
                      style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
                    >
                      <div>
                        <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          Pricing / 1M
                        </div>
                        <div>
                          {formatUsd(model.inputCostPer1mUsd)} / {formatUsd(model.outputCostPer1mUsd)}
                        </div>
                      </div>
                      <div>
                        <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          30d Usage
                        </div>
                        <div>
                          {formatCompactNumber(model.requests30d ?? 0)} · {formatUsd(model.estimatedCost30dUsd ?? 0)}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      <CustomButton
                        variant="outline"
                        visualSize="xs"
                        disabled={!model.enabled}
                        onClick={() => {
                          setDefaultTarget(model);
                          setDefaultSlot('both');
                        }}
                      >
                        Set Default
                      </CustomButton>
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        onClick={() => {
                          void handleRunTest(model);
                        }}
                      >
                        <Icon name="play" size={13} />
                        <span>Test</span>
                      </CustomButton>
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        aria-label={`Edit ${model.displayName}`}
                        onClick={() => openEdit(model)}
                      >
                        <Icon name="edit" size={13} />
                        <span>Edit</span>
                      </CustomButton>
                      <CustomTooltip
                        content={
                          isAnyDefault
                            ? 'Reassign active default before deleting this model'
                            : `Delete ${model.displayName}`
                        }
                        tapToggle={isAnyDefault}
                      >
                        <CustomButton
                          variant="icon"
                          visualSize="xs"
                          disabled={isAnyDefault}
                          aria-label={`Delete ${model.displayName}`}
                          onClick={() => setDeleteTarget(model)}
                        >
                          <Icon name="trash" size={14} />
                        </CustomButton>
                      </CustomTooltip>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
        </>
      )}

      {/* Create / Edit Model Dialog */}
      <CustomDialog
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editingModel ? `Edit ${editingModel.displayName}` : 'Add AI Model'}
        maxWidthClass="max-w-[580px]"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setFormOpen(false)} disabled={saving}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={saving}
              onClick={() => {
                const formEl = document.getElementById('model-editor-form') as HTMLFormElement | null;
                formEl?.requestSubmit();
              }}
            >
              {editingModel ? 'Save Changes' : 'Create Model'}
            </CustomButton>
          </>
        }
      >
        <form id="model-editor-form" noValidate onSubmit={handleSaveModel} className="flex flex-col gap-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <CustomInput
              id="model-form-id"
              label="Model Identifier"
              placeholder="gemini-flash-lite-latest"
              monospace
              disabled={Boolean(editingModel)}
              value={form.id}
              onChange={(e) => setForm((f) => ({ ...f, id: e.target.value }))}
            />
            <CustomInput
              id="model-form-name"
              label="Display Name"
              placeholder="Gemini Flash Lite"
              value={form.displayName}
              onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <CustomSelect
              id="model-form-provider"
              label="Provider"
              value={form.provider}
              onChange={(value) => setForm((f) => ({ ...f, provider: value as ModelProvider }))}
              options={[
                { value: 'gemini', label: 'Google Gemini' },
                { value: 'openai_transcriptions', label: 'OpenAI Speech' },
                { value: 'openai_chat_input_audio', label: 'OpenAI Audio' },
              ]}
            />
            <CustomSelect
              id="model-form-tier"
              label="Tier"
              value={form.tier}
              onChange={(value) => setForm((f) => ({ ...f, tier: value as ModelTier }))}
              options={[
                { value: 'fast', label: 'Fast (Real-time notes)' },
                { value: 'balanced', label: 'Balanced' },
                { value: 'deep', label: 'Deep (Post-lecture polish)' },
              ]}
            />
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <CustomInput
              id="model-form-priority"
              label="Priority"
              labelSuffix={
                <InfoTooltip
                  label="About priority"
                  content="Lower numbers sort earlier in client pickers (0-10000)."
                />
              }
              type="number"
              monospace
              value={form.priority}
              onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))}
            />
            <CustomInput
              id="model-form-context"
              label="Input Capacity"
              labelSuffix={
                <InfoTooltip
                  label="About input capacity"
                  content="Maximum AI input units accepted in a single request."
                />
              }
              type="number"
              monospace
              value={form.maxContextTokens}
              onChange={(e) => setForm((f) => ({ ...f, maxContextTokens: e.target.value }))}
            />
            <CustomInput
              id="model-form-in-cost"
              label="Input USD / 1M"
              type="number"
              step="0.001"
              monospace
              value={form.inputCostPer1mUsd}
              onChange={(e) => setForm((f) => ({ ...f, inputCostPer1mUsd: e.target.value }))}
            />
            <CustomInput
              id="model-form-out-cost"
              label="Output USD / 1M"
              type="number"
              step="0.001"
              monospace
              value={form.outputCostPer1mUsd}
              onChange={(e) => setForm((f) => ({ ...f, outputCostPer1mUsd: e.target.value }))}
            />
          </div>

          <CustomTextarea
            id="model-form-desc"
            label="Description"
            placeholder="Plain-language description shown to operators and clients."
            value={form.description}
            onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
          />

          <div
            className="flex flex-col gap-3 rounded-[8px] p-3.5"
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <CustomSwitch
              label="Enabled in public catalog"
              labelSuffix={
                isEditingDefault ? (
                  <InfoTooltip
                    label="About locked default status"
                    content="Active default models stay enabled until another default is assigned."
                  />
                ) : undefined
              }
              checked={form.enabled}
              disabled={isEditingDefault && form.enabled}
              onCheckedChange={(checked) => setForm((f) => ({ ...f, enabled: checked }))}
            />
            <CustomSwitch
              label="Supports audio capture"
              checked={form.supportsAudio}
              onCheckedChange={(checked) => setForm((f) => ({ ...f, supportsAudio: checked }))}
            />
            <CustomSwitch
              label="Direct compressed audio"
              labelSuffix={
                <InfoTooltip
                  label="About direct compressed audio"
                  content="Processes compressed mobile lecture recordings directly without server conversion."
                />
              }
              checked={form.supportsNativeOgg}
              onCheckedChange={(checked) => setForm((f) => ({ ...f, supportsNativeOgg: checked }))}
            />
            <CustomSwitch
              label="Supports live streaming"
              checked={form.supportsStreaming}
              onCheckedChange={(checked) => setForm((f) => ({ ...f, supportsStreaming: checked }))}
            />
            {!editingModel ? (
              <>
                <CustomSwitch
                  label="Set as Default Fast Note Mode"
                  checked={form.setAsDefaultFast}
                  onCheckedChange={(checked) => setForm((f) => ({ ...f, setAsDefaultFast: checked }))}
                />
                <CustomSwitch
                  label="Set as Default Deep Summary Mode"
                  checked={form.setAsDefaultDeep}
                  onCheckedChange={(checked) => setForm((f) => ({ ...f, setAsDefaultDeep: checked }))}
                />
              </>
            ) : null}
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-[8px] px-3 py-2 text-[12.5px]"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
            >
              {formError}
            </div>
          ) : null}
        </form>
      </CustomDialog>

      {/* Set Default Dialog */}
      <CustomDialog
        open={Boolean(defaultTarget)}
        onClose={() => setDefaultTarget(null)}
        title={defaultTarget ? `Set Default: ${defaultTarget.id}` : 'Assign Default'}
        maxWidthClass="max-w-[440px]"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setDefaultTarget(null)}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={settingDefault}
              onClick={() => {
                void handleConfirmSetDefault();
              }}
            >
              Apply Default
            </CustomButton>
          </>
        }
      >
        <SegmentedControl<'fast' | 'deep' | 'both'>
          ariaLabel="Default model slot"
          fullWidth
          value={defaultSlot}
          onChange={setDefaultSlot}
          options={[
            { value: 'fast', label: 'Fast Mode' },
            { value: 'deep', label: 'Deep Mode' },
            { value: 'both', label: 'Both Modes' },
          ]}
        />
      </CustomDialog>

      {/* Test Model Drawer */}
      <SlideOverDrawer
        open={Boolean(testTarget)}
        onClose={() => setTestTarget(null)}
        title={testTarget ? `Test ${testTarget.displayName}` : 'Model Check'}
        subtitle={testTarget?.id}
        footer={
          testTarget ? (
            <CustomButton
              variant="primary"
              loading={testing}
              onClick={() => {
                void handleRunTest(testTarget);
              }}
            >
              <Icon name="play" size={14} />
              <span>Run Check Again</span>
            </CustomButton>
          ) : null
        }
      >
        {testing ? (
          <div className="py-10 text-center text-[13.5px]" style={{ color: 'var(--text-secondary)' }}>
            Sending live probe to upstream provider...
          </div>
        ) : testError ? (
          <div
            role="alert"
            className="rounded-[8px] p-4 text-[13px]"
            style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
          >
            {testError}
          </div>
        ) : testResult ? (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <Badge tone={testResult.ok ? 'success' : 'danger'} dot>
                {testResult.ok ? 'Passed' : 'Failed'}
              </Badge>
              <span className="font-mono text-[12px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                Response time: {testResult.responseMs} ms
              </span>
            </div>

            <div
              className="grid grid-cols-2 gap-3 rounded-[8px] p-3.5 text-[12.5px]"
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <div>
                <div style={{ color: 'var(--text-secondary)' }}>Provider Status</div>
                <div className="mt-0.5 font-mono font-medium">{testResult.providerStatus}</div>
              </div>
              <div>
                <div style={{ color: 'var(--text-secondary)' }}>Sample Usage Units</div>
                <div className="mt-0.5 font-mono font-medium tabular-nums">
                  {testResult.sampleTotalUnits}
                  {testResult.sampleInputUnits !== undefined &&
                  testResult.sampleOutputUnits !== undefined ? (
                    <span
                      className="ml-1.5 text-[11px] font-normal"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      ({testResult.sampleInputUnits} in / {testResult.sampleOutputUnits} out)
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <div
              className="rounded-[8px] p-3.5 text-[13px] leading-[1.5]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              {testResult.summary}
            </div>
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Delete Confirmation */}
      <CustomAlertDialog
        open={Boolean(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
        loading={deleting}
        title="Delete AI model?"
        description={
          deleteTarget
            ? `Remove ${deleteTarget.displayName} (${deleteTarget.id}) from the server catalog. Existing lecture notes are not affected.`
            : ''
        }
        confirmLabel="Delete Model"
      />
    </div>
  );
}
