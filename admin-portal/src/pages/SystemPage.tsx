import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useAdmin } from '../api/AdminContext';
import { isAbortError } from '../api/adminApiClient';
import type {
  AdminAuditLogRow,
  AdminErrorLogRow,
  AdminSystemConfig,
  ErrorSeverity,
  PaginationMeta,
  ProviderHealthCheckResult,
} from '../api/types';
import { AdminTable, type AdminTableColumn } from '../components/AdminTable';
import {
  Badge,
  CustomAlertDialog,
  CustomButton,
  CustomInput,
  CustomSelect,
  CustomSwitch,
  Icon,
  SegmentedControl,
  SlideOverDrawer,
  useToast,
} from '../ui';
import { formatTimestamp } from '../utils/format';
import { useDebouncedValue } from '../utils/hooks';
import { isPrivateOrBlockedHost, normalizeWebOrigin } from '../utils/url';

type SystemTab = 'settings' | 'providers' | 'audit' | 'errors';

const MAX_RATE_LIMIT = 1_000_000;
const MIN_UPLOAD_CAP_BYTES = 1024;
const MAX_UPLOAD_CAP_BYTES = 268_435_456;

const AUDIT_COLUMNS: readonly AdminTableColumn[] = [
  { key: 'time', label: 'Timestamp (UTC)' },
  { key: 'actor', label: 'Actor' },
  { key: 'action', label: 'Action & Target' },
  { key: 'outcome', label: 'Outcome' },
  { key: 'summary', label: 'Summary' },
  { key: 'diff', label: 'State Diff', className: 'text-right' },
];

const ERROR_COLUMNS: readonly AdminTableColumn[] = [
  { key: 'time', label: 'Timestamp' },
  { key: 'route', label: 'Request & Route' },
  { key: 'code', label: 'Code & Status' },
  { key: 'model', label: 'Model' },
  { key: 'response', label: 'Response Time' },
  { key: 'summary', label: 'Summary' },
];

function parseNumericField(raw: string): number {
  if (raw.trim() === '') return Number.NaN;
  return Number(raw);
}

export function validateSystemConfigBeforeSave(working: AdminSystemConfig): string | null {
  if (working.corsAllowedOrigins.some((o) => normalizeWebOrigin(o) === null)) {
    return 'One or more Allowed Web Origins are not valid.';
  }
  if (working.allowedUpstreamHosts.length === 0) {
    return 'At least one Allowed Upstream Host is required.';
  }
  if (working.allowedUpstreamHosts.some((h) => isPrivateOrBlockedHost(h))) {
    return 'Allowed Upstream Hosts must be public domain names without private or local addresses.';
  }

  const rateEntries: Array<[string, number]> = [
    ['Synthesis / min / user', working.rateLimits.synthesisPerMin],
    ['Synthesis / day / user', working.rateLimits.synthesisPerDay],
    ['Sync ops / min / user', working.rateLimits.syncOpsPerMin],
    ['Audio uploads / hr / user', working.rateLimits.audioUploadsPerHour],
    ['Sign-in attempts / min', working.rateLimits.authPerMin],
    ['Admin requests / min', working.rateLimits.adminPerMin],
    ['Global requests / min', working.rateLimits.globalPerMin],
  ];
  for (const [label, value] of rateEntries) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_RATE_LIMIT) {
      return `${label} must be a whole number between 1 and ${MAX_RATE_LIMIT.toLocaleString()}.`;
    }
  }

  const dq = working.defaultUserQuotas;
  if (!Number.isInteger(dq.monthlyRequestLimit) || dq.monthlyRequestLimit < 1) {
    return 'Default Monthly Requests must be a whole number of at least 1.';
  }
  if (!Number.isInteger(dq.monthlyTokenLimit) || dq.monthlyTokenLimit < 1000) {
    return 'Default Monthly AI Units must be a whole number of at least 1,000.';
  }
  if (!Number.isFinite(dq.r2StorageLimitBytes) || dq.r2StorageLimitBytes < MIN_UPLOAD_CAP_BYTES) {
    return 'Default Storage Cap must be greater than zero.';
  }

  const capEntries: Array<[string, number]> = [
    ['Max Audio Upload', working.uploadCaps.maxAudioUploadBytes],
    ['Max Synthesis Audio', working.uploadCaps.maxSynthesisBodyBytes],
    ['Max Sync Request', working.uploadCaps.maxJsonBodyBytes],
  ];
  for (const [label, bytes] of capEntries) {
    if (!Number.isFinite(bytes) || bytes < MIN_UPLOAD_CAP_BYTES || bytes > MAX_UPLOAD_CAP_BYTES) {
      return `${label} must be between 1 KB and 256 MB.`;
    }
  }

  if (working.features.maintenanceNotice.trim().length > 300) {
    return 'Maintenance Notice must be 300 characters or fewer.';
  }

  return null;
}

export function collectHighImpactChanges(
  saved: AdminSystemConfig | null,
  working: AdminSystemConfig,
): string[] {
  if (!saved) return [];
  const warnings: string[] = [];

  if (!saved.features.maintenanceMode && working.features.maintenanceMode) {
    warnings.push('Enable Maintenance Mode (pauses hosted note synthesis for all users).');
  }
  if (saved.features.hostedSynthesisEnabled && !working.features.hostedSynthesisEnabled) {
    warnings.push('Disable Hosted Server Mode (stops hosted note generation across clients).');
  }

  const removedOrigins = saved.corsAllowedOrigins.filter(
    (origin) => !working.corsAllowedOrigins.includes(origin),
  );
  if (working.corsAllowedOrigins.length === 0 && saved.corsAllowedOrigins.length > 0) {
    warnings.push('Remove all Allowed Web Origins (blocks browser clients from connecting).');
  } else if (removedOrigins.length > 0) {
    warnings.push(
      `Remove ${removedOrigins.length} Allowed Web Origin${removedOrigins.length === 1 ? '' : 's'} (${removedOrigins.join(', ')}).`,
    );
  }

  const removedHosts = saved.allowedUpstreamHosts.filter(
    (host) => !working.allowedUpstreamHosts.includes(host),
  );
  if (removedHosts.length > 0) {
    warnings.push(`Remove Allowed Upstream Host(s): ${removedHosts.join(', ')}.`);
  }

  return warnings;
}

export function SystemPage() {
  const { client, refreshNonce } = useAdmin();
  const { pushToast } = useToast();

  const [tab, setTab] = useState<SystemTab>('settings');
  const [config, setConfig] = useState<AdminSystemConfig | null>(null);
  const [workingConfig, setWorkingConfig] = useState<AdminSystemConfig | null>(null);
  const [newOrigin, setNewOrigin] = useState('');
  const [newHost, setNewHost] = useState('');
  const [configError, setConfigError] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [pendingImpactSummary, setPendingImpactSummary] = useState<string[] | null>(null);

  // Provider health check state
  const [checkingProvider, setCheckingProvider] = useState<string | null>(null);
  const [providerResults, setProviderResults] = useState<
    Record<string, ProviderHealthCheckResult>
  >({});

  // Audit logs state
  const [auditLogs, setAuditLogs] = useState<AdminAuditLogRow[]>([]);
  const [auditPagination, setAuditPagination] = useState<PaginationMeta | null>(null);
  const [auditSearch, setAuditSearch] = useState('');
  const debouncedAuditSearch = useDebouncedValue(auditSearch, 250);
  const [auditTargetFilter, setAuditTargetFilter] = useState('all');
  const [auditOutcomeFilter, setAuditOutcomeFilter] = useState('all');
  const [auditPage, setAuditPage] = useState(1);
  const [selectedAudit, setSelectedAudit] = useState<AdminAuditLogRow | null>(null);

  // Error feed state
  const [errorLogs, setErrorLogs] = useState<AdminErrorLogRow[]>([]);
  const [errorPagination, setErrorPagination] = useState<PaginationMeta | null>(null);
  const [errorCodeFilter, setErrorCodeFilter] = useState('all');
  const [errorSeverityFilter, setErrorSeverityFilter] = useState<'all' | ErrorSeverity>('all');
  const [errorPage, setErrorPage] = useState(1);

  const configReqIdRef = useRef(0);
  const auditReqIdRef = useRef(0);
  const errorReqIdRef = useRef(0);

  const loadConfig = useCallback(async () => {
    const reqId = ++configReqIdRef.current;
    try {
      const res = await client.getSystemConfig();
      if (reqId !== configReqIdRef.current) return;
      setConfig(res);
      setWorkingConfig(structuredClone(res));
    } catch (err) {
      if (reqId !== configReqIdRef.current || isAbortError(err)) return;
      pushToast({
        kind: 'error',
        title: 'Could not load system settings',
        description: err instanceof Error ? err.message : 'Please retry.',
      });
    }
  }, [client, pushToast]);

  const loadAuditLogs = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++auditReqIdRef.current;
      try {
        const res = await client.listAuditLogs(
          {
            search: debouncedAuditSearch.trim() || undefined,
            targetType: auditTargetFilter === 'all' ? undefined : auditTargetFilter,
            outcome: auditOutcomeFilter === 'all' ? undefined : auditOutcomeFilter,
            page: auditPage,
            pageSize: 25,
          },
          signal,
        );
        if (reqId !== auditReqIdRef.current || signal?.aborted) return;
        setAuditLogs(res.items);
        setAuditPagination(res.pagination);
      } catch (err) {
        if (reqId !== auditReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load audit log',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
      }
    },
    [auditOutcomeFilter, auditPage, auditTargetFilter, client, debouncedAuditSearch, pushToast],
  );

  const loadErrors = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++errorReqIdRef.current;
      try {
        const res = await client.listErrorLogs(
          {
            code: errorCodeFilter === 'all' ? undefined : errorCodeFilter,
            severity: errorSeverityFilter === 'all' ? undefined : errorSeverityFilter,
            page: errorPage,
            pageSize: 25,
          },
          signal,
        );
        if (reqId !== errorReqIdRef.current || signal?.aborted) return;
        setErrorLogs(res.items);
        setErrorPagination(res.pagination);
      } catch (err) {
        if (reqId !== errorReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load error feed',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
      }
    },
    [client, errorCodeFilter, errorPage, errorSeverityFilter, pushToast],
  );

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    void loadAuditLogs(controller.signal);
    return () => controller.abort();
  }, [loadAuditLogs, refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    void loadErrors(controller.signal);
    return () => controller.abort();
  }, [loadErrors, refreshNonce]);

  const handleAddOrigin = () => {
    if (!workingConfig) return;
    setConfigError(null);
    const normalized = normalizeWebOrigin(newOrigin);
    if (!normalized) {
      setConfigError(
        'Enter an explicit https:// origin (or http://localhost / http://127.0.0.1) without paths, credentials, queries, or wildcards.',
      );
      return;
    }
    if (!workingConfig.corsAllowedOrigins.includes(normalized)) {
      setWorkingConfig({
        ...workingConfig,
        corsAllowedOrigins: [...workingConfig.corsAllowedOrigins, normalized],
      });
    }
    setNewOrigin('');
  };

  const handleRemoveOrigin = (origin: string) => {
    if (!workingConfig) return;
    setConfigError(null);
    setWorkingConfig({
      ...workingConfig,
      corsAllowedOrigins: workingConfig.corsAllowedOrigins.filter((o) => o !== origin),
    });
  };

  const handleAddHost = () => {
    if (!workingConfig) return;
    setConfigError(null);
    const trimmed = newHost.trim().toLowerCase();
    if (isPrivateOrBlockedHost(trimmed)) {
      setConfigError(
        'Enter a valid public domain name. Local, private, numeric IP, port, wildcard, and metadata hosts are blocked.',
      );
      return;
    }
    if (!workingConfig.allowedUpstreamHosts.includes(trimmed)) {
      setWorkingConfig({
        ...workingConfig,
        allowedUpstreamHosts: [...workingConfig.allowedUpstreamHosts, trimmed],
      });
    }
    setNewHost('');
  };

  const handleRemoveHost = (host: string) => {
    if (!workingConfig) return;
    if (workingConfig.allowedUpstreamHosts.length <= 1) {
      setConfigError('At least one Allowed Upstream Host must remain configured.');
      return;
    }
    setConfigError(null);
    setWorkingConfig({
      ...workingConfig,
      allowedUpstreamHosts: workingConfig.allowedUpstreamHosts.filter((h) => h !== host),
    });
  };

  const commitSaveConfig = async () => {
    if (!workingConfig) return;
    setPendingImpactSummary(null);
    setSavingConfig(true);
    setConfigError(null);
    try {
      const normalizedOrigins = workingConfig.corsAllowedOrigins
        .map((o) => normalizeWebOrigin(o))
        .filter((o): o is string => o !== null);
      const res = await client.updateSystemConfig({
        corsAllowedOrigins: normalizedOrigins,
        allowedUpstreamHosts: workingConfig.allowedUpstreamHosts.map((h) => h.trim().toLowerCase()),
        rateLimits: workingConfig.rateLimits,
        defaultUserQuotas: workingConfig.defaultUserQuotas,
        uploadCaps: workingConfig.uploadCaps,
        features: workingConfig.features,
      });
      setConfig(res.config);
      setWorkingConfig(structuredClone(res.config));
      pushToast({
        kind: 'success',
        title: 'System settings saved',
        description: 'Updated limits and service feature flags.',
      });
      await loadAuditLogs();
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : 'Unable to save system settings.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveConfig = async (event: FormEvent) => {
    event.preventDefault();
    if (!workingConfig) return;
    setConfigError(null);
    const validationErr = validateSystemConfigBeforeSave(workingConfig);
    if (validationErr) {
      setConfigError(validationErr);
      return;
    }
    const impacts = collectHighImpactChanges(config, workingConfig);
    if (impacts.length > 0) {
      setPendingImpactSummary(impacts);
      return;
    }
    await commitSaveConfig();
  };

  const handleHealthCheck = async (providerId: 'gemini' | 'openai') => {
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
      await loadConfig();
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

  const diffKeys = selectedAudit
    ? Array.from(
        new Set([
          ...Object.keys(selectedAudit.beforeState ?? {}),
          ...Object.keys(selectedAudit.afterState ?? {}),
        ]),
      )
    : [];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<SystemTab>
          ariaLabel="System administration tabs"
          size="md"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'settings', label: 'Service Settings' },
            {
              value: 'providers',
              label: 'Provider Health',
              badge: config?.providers.length ?? 2,
            },
            {
              value: 'audit',
              label: 'Audit Log',
              badge: auditPagination?.total ?? auditLogs.length,
            },
            {
              value: 'errors',
              label: 'Error Feed',
              badge: errorPagination?.total ?? errorLogs.length,
            },
          ]}
        />

        {config ? (
          <span className="font-mono text-[12px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
            Last saved {formatTimestamp(config.updatedAt)} UTC
          </span>
        ) : null}
      </div>

      {/* TAB 1: SERVICE SETTINGS */}
      {tab === 'settings' && workingConfig ? (
        <form noValidate onSubmit={handleSaveConfig} className="flex flex-col gap-5">
          {/* Feature Toggles */}
          <section
            className="rounded-[10px] p-5"
            style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
          >
            <h2 className="m-0 text-[15px] font-semibold">Service Modes & Maintenance</h2>
            <p className="m-0 mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
              Control Keyleaf Hosted synthesis and Free Personal Service access across clients.
            </p>
            <div className="mt-4 flex flex-col gap-3.5">
              <CustomSwitch
                label="Hosted Server Mode"
                description="Allow accounts to synthesize lecture notes using Keyleaf server-managed models."
                checked={workingConfig.features.hostedSynthesisEnabled}
                onCheckedChange={(checked) =>
                  setWorkingConfig({
                    ...workingConfig,
                    features: { ...workingConfig.features, hostedSynthesisEnabled: checked },
                  })
                }
              />
              <CustomSwitch
                label="Free Personal Service Mode"
                description="Allow users to attach their own Server Address and Access Key with zero hosted fees."
                checked={workingConfig.features.byokAllowed}
                onCheckedChange={(checked) =>
                  setWorkingConfig({
                    ...workingConfig,
                    features: { ...workingConfig.features, byokAllowed: checked },
                  })
                }
              />
              <CustomSwitch
                label="New Account Registration"
                description="Allow new users to create accounts on this Keyleaf server."
                checked={workingConfig.features.registrationEnabled}
                onCheckedChange={(checked) =>
                  setWorkingConfig({
                    ...workingConfig,
                    features: { ...workingConfig.features, registrationEnabled: checked },
                  })
                }
              />
              <CustomSwitch
                label="Maintenance Mode"
                description="Temporarily pause hosted note synthesis and display a notice banner."
                checked={workingConfig.features.maintenanceMode}
                onCheckedChange={(checked) =>
                  setWorkingConfig({
                    ...workingConfig,
                    features: { ...workingConfig.features, maintenanceMode: checked },
                  })
                }
              />
              {workingConfig.features.maintenanceMode ? (
                <CustomInput
                  id="maintenance-notice"
                  label="Maintenance Notice"
                  placeholder="Scheduled maintenance in progress. Please try again in 15 minutes."
                  value={workingConfig.features.maintenanceNotice}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      features: { ...workingConfig.features, maintenanceNotice: e.target.value },
                    })
                  }
                />
              ) : null}
            </div>
          </section>

          {/* Rate Limits & Upload Caps */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <section
              className="rounded-[10px] p-5"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <h2 className="m-0 text-[15px] font-semibold">Rate Limits by Route Group</h2>
              <p className="m-0 mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                Per-user and global request pacing limits enforced at the server edge.
              </p>
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <CustomInput
                  id="rl-synth-min"
                  label="Synthesis / min / user"
                  type="number"
                  min={1}
                  max={MAX_RATE_LIMIT}
                  monospace
                  value={Number.isFinite(workingConfig.rateLimits.synthesisPerMin) ? String(workingConfig.rateLimits.synthesisPerMin) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      rateLimits: {
                        ...workingConfig.rateLimits,
                        synthesisPerMin: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="rl-synth-day"
                  label="Synthesis / day / user"
                  type="number"
                  min={1}
                  max={MAX_RATE_LIMIT}
                  monospace
                  value={Number.isFinite(workingConfig.rateLimits.synthesisPerDay) ? String(workingConfig.rateLimits.synthesisPerDay) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      rateLimits: {
                        ...workingConfig.rateLimits,
                        synthesisPerDay: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="rl-sync-min"
                  label="Sync ops / min / user"
                  type="number"
                  min={1}
                  max={MAX_RATE_LIMIT}
                  monospace
                  value={Number.isFinite(workingConfig.rateLimits.syncOpsPerMin) ? String(workingConfig.rateLimits.syncOpsPerMin) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      rateLimits: {
                        ...workingConfig.rateLimits,
                        syncOpsPerMin: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="rl-audio-hr"
                  label="Audio uploads / hr / user"
                  type="number"
                  min={1}
                  max={MAX_RATE_LIMIT}
                  monospace
                  value={Number.isFinite(workingConfig.rateLimits.audioUploadsPerHour) ? String(workingConfig.rateLimits.audioUploadsPerHour) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      rateLimits: {
                        ...workingConfig.rateLimits,
                        audioUploadsPerHour: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="rl-auth-min"
                  label="Sign-in attempts / min"
                  type="number"
                  min={1}
                  max={MAX_RATE_LIMIT}
                  monospace
                  value={Number.isFinite(workingConfig.rateLimits.authPerMin) ? String(workingConfig.rateLimits.authPerMin) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      rateLimits: {
                        ...workingConfig.rateLimits,
                        authPerMin: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="rl-admin-min"
                  label="Admin requests / min"
                  type="number"
                  min={1}
                  max={MAX_RATE_LIMIT}
                  monospace
                  value={Number.isFinite(workingConfig.rateLimits.adminPerMin) ? String(workingConfig.rateLimits.adminPerMin) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      rateLimits: {
                        ...workingConfig.rateLimits,
                        adminPerMin: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="rl-global-min"
                  label="Global requests / min"
                  type="number"
                  min={1}
                  max={MAX_RATE_LIMIT}
                  monospace
                  value={Number.isFinite(workingConfig.rateLimits.globalPerMin) ? String(workingConfig.rateLimits.globalPerMin) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      rateLimits: {
                        ...workingConfig.rateLimits,
                        globalPerMin: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
              </div>
            </section>

            <section
              className="rounded-[10px] p-5"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <h2 className="m-0 text-[15px] font-semibold">Default User Quotas & Upload Caps</h2>
              <p className="m-0 mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                Applied automatically to newly registered hosted accounts.
              </p>
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <CustomInput
                  id="dq-req"
                  label="Default Monthly Requests"
                  type="number"
                  min={1}
                  monospace
                  value={Number.isFinite(workingConfig.defaultUserQuotas.monthlyRequestLimit) ? String(workingConfig.defaultUserQuotas.monthlyRequestLimit) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      defaultUserQuotas: {
                        ...workingConfig.defaultUserQuotas,
                        monthlyRequestLimit: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="dq-units"
                  label="Default Monthly AI Units"
                  type="number"
                  min={1000}
                  monospace
                  value={Number.isFinite(workingConfig.defaultUserQuotas.monthlyTokenLimit) ? String(workingConfig.defaultUserQuotas.monthlyTokenLimit) : ''}
                  onChange={(e) =>
                    setWorkingConfig({
                      ...workingConfig,
                      defaultUserQuotas: {
                        ...workingConfig.defaultUserQuotas,
                        monthlyTokenLimit: parseNumericField(e.target.value),
                      },
                    })
                  }
                />
                <CustomInput
                  id="dq-storage"
                  label="Default Storage Cap (GB)"
                  type="number"
                  min={0.5}
                  step="0.5"
                  monospace
                  value={
                    Number.isFinite(workingConfig.defaultUserQuotas.r2StorageLimitBytes)
                      ? String(Number((workingConfig.defaultUserQuotas.r2StorageLimitBytes / 1024 ** 3).toFixed(2)))
                      : ''
                  }
                  onChange={(e) => {
                    const gb = parseNumericField(e.target.value);
                    setWorkingConfig({
                      ...workingConfig,
                      defaultUserQuotas: {
                        ...workingConfig.defaultUserQuotas,
                        r2StorageLimitBytes: Number.isFinite(gb) ? Math.round(gb * 1024 ** 3) : Number.NaN,
                      },
                    });
                  }}
                />
                <CustomInput
                  id="cap-audio-mb"
                  label="Max Audio Upload (MB)"
                  type="number"
                  min={1}
                  max={256}
                  monospace
                  value={
                    Number.isFinite(workingConfig.uploadCaps.maxAudioUploadBytes)
                      ? String(Number((workingConfig.uploadCaps.maxAudioUploadBytes / (1024 * 1024)).toFixed(1)))
                      : ''
                  }
                  onChange={(e) => {
                    const mb = parseNumericField(e.target.value);
                    setWorkingConfig({
                      ...workingConfig,
                      uploadCaps: {
                        ...workingConfig.uploadCaps,
                        maxAudioUploadBytes: Number.isFinite(mb) ? Math.round(mb * 1024 * 1024) : Number.NaN,
                      },
                    });
                  }}
                />
                <CustomInput
                  id="cap-synth-mb"
                  label="Max Synthesis Audio (MB)"
                  type="number"
                  min={1}
                  max={256}
                  monospace
                  value={
                    Number.isFinite(workingConfig.uploadCaps.maxSynthesisBodyBytes)
                      ? String(Number((workingConfig.uploadCaps.maxSynthesisBodyBytes / (1024 * 1024)).toFixed(1)))
                      : ''
                  }
                  onChange={(e) => {
                    const mb = parseNumericField(e.target.value);
                    setWorkingConfig({
                      ...workingConfig,
                      uploadCaps: {
                        ...workingConfig.uploadCaps,
                        maxSynthesisBodyBytes: Number.isFinite(mb) ? Math.round(mb * 1024 * 1024) : Number.NaN,
                      },
                    });
                  }}
                />
                <CustomInput
                  id="cap-sync-size"
                  label="Max Sync Request (MB)"
                  type="number"
                  min={0.5}
                  max={256}
                  step="0.5"
                  monospace
                  value={
                    Number.isFinite(workingConfig.uploadCaps.maxJsonBodyBytes)
                      ? String(Number((workingConfig.uploadCaps.maxJsonBodyBytes / (1024 * 1024)).toFixed(2)))
                      : ''
                  }
                  onChange={(e) => {
                    const mb = parseNumericField(e.target.value);
                    setWorkingConfig({
                      ...workingConfig,
                      uploadCaps: {
                        ...workingConfig.uploadCaps,
                        maxJsonBodyBytes: Number.isFinite(mb) ? Math.round(mb * 1024 * 1024) : Number.NaN,
                      },
                    });
                  }}
                />
              </div>
            </section>
          </div>

          {/* Allowed Origins & Upstream Hosts */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <section
              className="rounded-[10px] p-5"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <h2 className="m-0 text-[15px] font-semibold">Allowed Web Origins</h2>
              <p className="m-0 mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                Strict allowlist for browser clients. Wildcards are rejected.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {workingConfig.corsAllowedOrigins.map((origin) => (
                  <span
                    key={origin}
                    className="inline-flex items-center gap-1.5 rounded-[7px] px-2.5 py-1 font-mono text-[12px]"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <span>{origin}</span>
                    <button
                      type="button"
                      aria-label={`Remove origin ${origin}`}
                      onClick={() => handleRemoveOrigin(origin)}
                      className="cursor-pointer border-0 bg-transparent p-0.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <Icon name="x" size={13} />
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-3 flex items-end gap-2">
                <CustomInput
                  id="add-web-origin"
                  label="Add Web Origin"
                  placeholder="https://studio.keyleaf.dev"
                  monospace
                  value={newOrigin}
                  onChange={(e) => setNewOrigin(e.target.value)}
                />
                <CustomButton variant="outline" onClick={handleAddOrigin}>
                  Add
                </CustomButton>
              </div>
            </section>

            <section
              className="rounded-[10px] p-5"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <h2 className="m-0 text-[15px] font-semibold">Allowed Upstream Hosts</h2>
              <p className="m-0 mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                Pinned public AI provider hosts permitted for outbound server synthesis.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {workingConfig.allowedUpstreamHosts.map((host) => (
                  <span
                    key={host}
                    className="inline-flex items-center gap-1.5 rounded-[7px] px-2.5 py-1 font-mono text-[12px]"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <span>{host}</span>
                    <button
                      type="button"
                      aria-label={`Remove host ${host}`}
                      disabled={workingConfig.allowedUpstreamHosts.length <= 1}
                      onClick={() => handleRemoveHost(host)}
                      className="cursor-pointer border-0 bg-transparent p-0.5 disabled:cursor-not-allowed disabled:opacity-40"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <Icon name="x" size={13} />
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-3 flex items-end gap-2">
                <CustomInput
                  id="add-upstream-host"
                  label="Add Upstream Host"
                  placeholder="generativelanguage.googleapis.com"
                  monospace
                  value={newHost}
                  onChange={(e) => setNewHost(e.target.value)}
                />
                <CustomButton variant="outline" onClick={handleAddHost}>
                  Add
                </CustomButton>
              </div>
            </section>
          </div>

          {configError ? (
            <div
              role="alert"
              className="rounded-[8px] px-4 py-3 text-[13px]"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
            >
              {configError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <CustomButton
              variant="outline"
              onClick={() => {
                if (config) setWorkingConfig(structuredClone(config));
                setConfigError(null);
              }}
            >
              Reset Changes
            </CustomButton>
            <CustomButton type="submit" variant="primary" loading={savingConfig}>
              Save Settings
            </CustomButton>
          </div>
        </form>
      ) : null}

      {/* TAB 2: PROVIDER HEALTH */}
      {tab === 'providers' && config ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {config.providers.map((provider) => {
            const liveCheck = providerResults[provider.id];
            return (
              <section
                key={provider.id}
                className="flex flex-col justify-between gap-4 rounded-[10px] p-5"
                style={{
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="m-0 text-[15.5px] font-semibold">{provider.displayName}</h2>
                      <Badge
                        tone={
                          provider.status === 'healthy'
                            ? 'success'
                            : provider.status === 'degraded'
                              ? 'warning'
                              : 'danger'
                        }
                        dot
                      >
                        {provider.status === 'healthy'
                          ? 'Healthy'
                          : provider.status === 'degraded'
                            ? 'Degraded'
                            : 'Unconfigured'}
                      </Badge>
                    </div>
                    <div
                      className="mt-1 font-mono text-[12px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {provider.pinnedHost} · {provider.enabledModelCount} enabled{' '}
                      {provider.enabledModelCount === 1 ? 'model' : 'models'}
                    </div>
                  </div>
                  <CustomButton
                    variant="outline"
                    visualSize="sm"
                    loading={checkingProvider === provider.id}
                    onClick={() => {
                      void handleHealthCheck(provider.id);
                    }}
                  >
                    <Icon name="activity" size={14} />
                    <span>Run Health Check</span>
                  </CustomButton>
                </div>

                <div
                  className="grid grid-cols-2 gap-3 rounded-[8px] p-3.5 text-[12.5px]"
                  style={{
                    backgroundColor: 'var(--bg-sidebar)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div>
                    <div style={{ color: 'var(--text-secondary)' }}>Provider Secret</div>
                    <div className="mt-1 flex items-center gap-2">
                      <Badge tone={provider.secretConfigured ? 'success' : 'danger'}>
                        {provider.secretConfigured ? 'Configured' : 'Not configured'}
                      </Badge>
                      {provider.secretHint ? (
                        <span className="font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          {provider.secretHint}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--text-secondary)' }}>Last Health Check</div>
                    <div className="mt-1 font-mono font-medium tabular-nums">
                      {liveCheck ? `${liveCheck.responseMs} ms` : 'Run check to measure'}
                    </div>
                  </div>
                </div>

                {liveCheck ? (
                  <div
                    className="rounded-[8px] px-3 py-2 text-[12.5px]"
                    style={{
                      backgroundColor: liveCheck.ok ? 'var(--success-soft)' : 'var(--warning-soft)',
                      color: liveCheck.ok ? 'var(--success-text)' : 'var(--warning-text)',
                    }}
                  >
                    {liveCheck.summary}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : null}

      {/* TAB 3: AUDIT LOG */}
      {tab === 'audit' ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="w-full min-w-[220px] max-w-[300px]">
              <CustomInput
                id="audit-search"
                label="Search audit log"
                hideLabelVisually
                leadingIcon="search"
                placeholder="Search actor, action, or summary..."
                value={auditSearch}
                onChange={(e) => {
                  setAuditSearch(e.target.value);
                  setAuditPage(1);
                }}
              />
            </div>
            <CustomSelect
              id="audit-target-filter"
              ariaLabel="Filter by target area"
              value={auditTargetFilter}
              onChange={(v) => {
                setAuditTargetFilter(v);
                setAuditPage(1);
              }}
              options={[
                { value: 'all', label: 'All targets' },
                { value: 'ai_model', label: 'AI Models' },
                { value: 'user', label: 'Users' },
                { value: 'course', label: 'Courses' },
                { value: 'lecture', label: 'Lectures' },
                { value: 'audio_object', label: 'Audio Files' },
                { value: 'audio_storage', label: 'Audio Storage' },
                { value: 'system_config', label: 'System Settings' },
                { value: 'provider', label: 'Providers' },
              ]}
            />
            <CustomSelect
              id="audit-outcome-filter"
              ariaLabel="Filter by outcome"
              value={auditOutcomeFilter}
              onChange={(v) => {
                setAuditOutcomeFilter(v);
                setAuditPage(1);
              }}
              options={[
                { value: 'all', label: 'All outcomes' },
                { value: 'success', label: 'Success' },
                { value: 'denied', label: 'Denied' },
                { value: 'error', label: 'Error' },
              ]}
            />
          </div>

          <AdminTable
            columns={AUDIT_COLUMNS}
            isEmpty={auditLogs.length === 0}
            emptyMessage="No audit records match your filters."
            pagination={auditPagination}
            itemLabel="audit records"
            onPageChange={setAuditPage}
          >
            {auditLogs.map((row) => (
              <tr key={row.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                <td
                  className="px-4 py-3 font-mono text-[12px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {formatTimestamp(row.createdAt)}
                </td>
                <td className="px-3 py-3">
                  <div className="font-medium">{row.actorEmail}</div>
                  <div className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {row.sourceIp}
                  </div>
                </td>
                <td className="px-3 py-3">
                  <Badge tone="neutral" mono>
                    {row.action}
                  </Badge>
                  <div
                    className="mt-1 font-mono text-[11.5px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {row.targetType}:{row.targetId}
                  </div>
                </td>
                <td className="px-3 py-3">
                  <Badge
                    tone={
                      row.outcome === 'success'
                        ? 'success'
                        : row.outcome === 'denied'
                          ? 'warning'
                          : 'danger'
                    }
                    dot
                  >
                    {row.outcome}
                  </Badge>
                </td>
                <td className="max-w-[300px] px-3 py-3 text-[12.5px]">{row.summary}</td>
                <td className="px-4 py-3 text-right">
                  <CustomButton
                    variant="outline"
                    visualSize="xs"
                    onClick={() => setSelectedAudit(row)}
                  >
                    View Diff
                  </CustomButton>
                </td>
              </tr>
            ))}
          </AdminTable>
        </div>
      ) : null}

      {/* TAB 4: ERROR FEED */}
      {tab === 'errors' ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <CustomSelect
              id="errors-code-filter"
              ariaLabel="Filter by error code"
              value={errorCodeFilter}
              onChange={(v) => {
                setErrorCodeFilter(v);
                setErrorPage(1);
              }}
              options={[
                { value: 'all', label: 'All error codes' },
                { value: 'RATE_LIMITED', label: 'Rate Limited' },
                { value: 'QUOTA_EXCEEDED', label: 'Quota Exceeded' },
                { value: 'SYNTHESIS_UNAVAILABLE', label: 'Synthesis Unavailable' },
                { value: 'ADMIN_FORBIDDEN', label: 'Admin Forbidden' },
              ]}
            />
            <CustomSelect
              id="errors-severity-filter"
              ariaLabel="Filter by severity"
              value={errorSeverityFilter}
              onChange={(v) => {
                setErrorSeverityFilter(v as 'all' | ErrorSeverity);
                setErrorPage(1);
              }}
              options={[
                { value: 'all', label: 'All severities' },
                { value: 'error', label: 'Error' },
                { value: 'warn', label: 'Warning' },
                { value: 'info', label: 'Info' },
              ]}
            />
          </div>

          <AdminTable
            columns={ERROR_COLUMNS}
            isEmpty={errorLogs.length === 0}
            emptyMessage="No recent error events recorded."
            pagination={errorPagination}
            itemLabel="error events"
            onPageChange={setErrorPage}
          >
            {errorLogs.map((row) => (
              <tr key={row.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                <td
                  className="px-4 py-3 font-mono text-[12px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {formatTimestamp(row.createdAt)}
                </td>
                <td className="px-3 py-3 font-mono text-[12px]">
                  <div>{row.route}</div>
                  <div style={{ color: 'var(--text-muted)' }}>{row.requestId}</div>
                </td>
                <td className="px-3 py-3">
                  <div className="flex items-center gap-1.5">
                    <Badge
                      tone={
                        row.severity === 'error'
                          ? 'danger'
                          : row.severity === 'warn'
                            ? 'warning'
                            : 'neutral'
                      }
                      mono
                    >
                      {row.errorCode}
                    </Badge>
                    <span
                      className="font-mono text-[12px] tabular-nums"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {row.statusCode}
                    </span>
                  </div>
                </td>
                <td
                  className="px-3 py-3 font-mono text-[12px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {row.modelId ?? '—'}
                </td>
                <td className="px-3 py-3 font-mono text-[12px] tabular-nums">
                  {row.latencyMs} ms
                </td>
                <td className="px-4 py-3 text-[12.5px]">{row.summary}</td>
              </tr>
            ))}
          </AdminTable>
        </div>
      ) : null}

      {/* High-Impact System Change Confirmation */}
      <CustomAlertDialog
        open={Boolean(pendingImpactSummary && pendingImpactSummary.length > 0)}
        onCancel={() => setPendingImpactSummary(null)}
        onConfirm={() => {
          void commitSaveConfig();
        }}
        loading={savingConfig}
        title="Confirm high-impact system changes?"
        description="These updates take effect immediately across live Keyleaf clients."
        extraContent={
          pendingImpactSummary ? (
            <ul
              className="m-0 flex flex-col gap-1.5 rounded-[8px] py-3 pr-3 pl-6 text-[12.5px] leading-[1.45]"
              style={{
                backgroundColor: 'var(--danger-soft)',
                color: 'var(--danger-text)',
              }}
            >
              {pendingImpactSummary.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : null
        }
        confirmLabel="Apply Changes"
      />

      {/* Audit Before / After Diff Drawer */}
      <SlideOverDrawer
        open={Boolean(selectedAudit)}
        onClose={() => setSelectedAudit(null)}
        title="Audit State Snapshot"
        subtitle={selectedAudit ? `${selectedAudit.action} · ${selectedAudit.id}` : undefined}
      >
        {selectedAudit ? (
          <div className="flex flex-col gap-4">
            <div
              className="rounded-[8px] p-3.5 text-[12.5px]"
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <div className="font-medium">{selectedAudit.summary}</div>
              <div
                className="mt-1.5 flex flex-wrap gap-3 font-mono text-[11.5px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span>Actor: {selectedAudit.actorEmail}</span>
                <span>Target: {selectedAudit.targetType}:{selectedAudit.targetId}</span>
                <span>Time: {formatTimestamp(selectedAudit.createdAt)} UTC</span>
              </div>
            </div>

            {diffKeys.length === 0 ? (
              <div className="text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                No state fields recorded for this event.
              </div>
            ) : (
              <div
                className="overflow-hidden rounded-[8px]"
                style={{ border: '1px solid var(--border-hairline)' }}
              >
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead>
                    <tr
                      style={{
                        backgroundColor: 'var(--bg-sidebar)',
                        borderBottom: '1px solid var(--border-hairline)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <th className="px-3 py-2 font-medium">Field</th>
                      <th className="px-3 py-2 font-medium">Before</th>
                      <th className="px-3 py-2 font-medium">After</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diffKeys.map((key) => {
                      const beforeVal = selectedAudit.beforeState?.[key];
                      const afterVal = selectedAudit.afterState?.[key];
                      const formatVal = (v: unknown) =>
                        v === undefined
                          ? '—'
                          : typeof v === 'object' && v !== null
                            ? JSON.stringify(v)
                            : String(v);
                      return (
                        <tr key={key} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                          <td className="px-3 py-2 font-mono font-medium">{key}</td>
                          <td
                            className="px-3 py-2 font-mono break-all"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {formatVal(beforeVal)}
                          </td>
                          <td
                            className="px-3 py-2 font-mono break-all"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {formatVal(afterVal)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : null}
      </SlideOverDrawer>
    </div>
  );
}
