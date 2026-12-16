import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAdmin } from '../api/AdminContext';
import { isAbortError } from '../api/adminApiClient';
import type {
  AddGeminiKeyEntry,
  AdminProviderKeyRecord,
  GeminiKeyPoolResponse,
  GeminiKeyTestResult,
  KeyPoolStrategy,
} from '../api/types';
import {
  Badge,
  CustomAlertDialog,
  CustomButton,
  CustomDialog,
  CustomInput,
  CustomSwitch,
  CustomTextarea,
  CustomTooltip,
  Icon,
  InfoTooltip,
  SegmentedControl,
  useToast,
} from '../ui';
import { formatCompactNumber, formatNumber, formatTimestamp, parseDateInput } from '../utils/format';
import { AdminTable, type AdminTableColumn } from './AdminTable';

const MAX_BULK_KEYS = 50;

const SECRET_KEY_PATTERNS: readonly RegExp[] = [
  /AIza[0-9A-Za-z\-_]{10,}/,
  /\bAQ\.[0-9A-Za-z\-_]{16,}/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/i,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
];

export function looksLikeSecretKey(value: string): boolean {
  for (const pattern of SECRET_KEY_PATTERNS) {
    if (pattern.test(value)) return true;
  }
  return false;
}

export interface BulkGeminiKeyAnalysis {
  entries: AddGeminiKeyEntry[];
  totalParsedCount: number;
  exceededLimit: boolean;
  error: string | null;
}

export interface GeminiKeyPoolSectionProps {
  onPoolCountChange?: (count: number) => void;
  onPoolMutated?: () => void;
}

export function analyzeBulkGeminiKeys(
  rawText: string,
  defaultWeight: number,
  enabled: boolean,
): BulkGeminiKeyAnalysis {
  const entries: AddGeminiKeyEntry[] = [];
  let totalParsedCount = 0;
  let error: string | null = null;
  const lines = rawText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#')) continue;

    const segments = line
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (segments.length === 0) continue;

    if (segments.length === 1) {
      totalParsedCount += 1;
      if (entries.length < MAX_BULK_KEYS) {
        entries.push({ apiKey: segments[0]!, label: undefined, weight: defaultWeight, enabled });
      }
      continue;
    }

    // Standard comma-separated key list (e.g. `AIzaKey1, AIzaKey2, AIzaKey3`) -> split into separate unlabeled entries.
    if (segments.every((seg) => looksLikeSecretKey(seg))) {
      for (const seg of segments) {
        totalParsedCount += 1;
        if (entries.length < MAX_BULK_KEYS) {
          entries.push({ apiKey: seg, label: undefined, weight: defaultWeight, enabled });
        }
      }
      continue;
    }

    if (segments.length === 2) {
      const first = segments[0]!;
      const second = segments[1]!;
      if (looksLikeSecretKey(first)) {
        error ??= `Line ${lineNum} puts an access key before the label. Use "Label, Key" or paste one key per line.`;
        continue;
      }
      const lowerFirst = first.toLowerCase();
      const lowerSecond = second.toLowerCase();
      if (
        lowerFirst.includes(lowerSecond) ||
        (first.length >= 16 && lowerSecond.includes(lowerFirst))
      ) {
        error ??= `Line ${lineNum}: label cannot contain an access key or secret value.`;
        continue;
      }
      totalParsedCount += 1;
      if (entries.length < MAX_BULK_KEYS) {
        entries.push({ apiKey: second, label: first, weight: defaultWeight, enabled });
      }
      continue;
    }

    error ??= `Line ${lineNum} has multiple commas. Use "Label, Key" or comma-separated keys only.`;
  }

  const exceededLimit = totalParsedCount > MAX_BULK_KEYS;
  if (exceededLimit && !error) {
    error = `Found ${totalParsedCount} keys. Paste at most ${MAX_BULK_KEYS} keys per import.`;
  }

  return { entries, totalParsedCount, exceededLimit, error };
}

export function parseBulkGeminiKeys(
  rawText: string,
  defaultWeight: number,
  enabled: boolean,
): AddGeminiKeyEntry[] {
  return analyzeBulkGeminiKeys(rawText, defaultWeight, enabled).entries;
}

interface GeminiKeyActionButtonsProps {
  record: AdminProviderKeyRecord;
  needsReset: boolean;
  isEnv: boolean;
  testingKeyId: string | null;
  busyKeyId: string | null;
  resetTooltip?: boolean;
  onTest: (record: AdminProviderKeyRecord) => void;
  onResetHealth: (record: AdminProviderKeyRecord) => void;
  onEdit: (record: AdminProviderKeyRecord) => void;
  onDelete: (record: AdminProviderKeyRecord) => void;
}

function GeminiKeyActionButtons({
  record,
  needsReset,
  isEnv,
  testingKeyId,
  busyKeyId,
  resetTooltip = false,
  onTest,
  onResetHealth,
  onEdit,
  onDelete,
}: GeminiKeyActionButtonsProps) {
  const resetButton = (
    <CustomButton
      variant="ghost"
      visualSize="xs"
      loading={busyKeyId === record.id}
      onClick={() => onResetHealth(record)}
    >
      <Icon name="rotate-ccw" size={13} />
      <span>Reset</span>
    </CustomButton>
  );

  return (
    <>
      <CustomButton
        variant="outline"
        visualSize="xs"
        loading={testingKeyId === record.id}
        onClick={() => onTest(record)}
      >
        <Icon name="play" size={13} />
        <span>Test</span>
      </CustomButton>
      {needsReset ? (
        resetTooltip ? (
          <CustomTooltip content="Clear cooldown and error counter">{resetButton}</CustomTooltip>
        ) : (
          resetButton
        )
      ) : null}
      <CustomTooltip
        content={isEnv ? 'Managed in worker environment' : `Edit ${record.label}`}
        tapToggle={isEnv}
      >
        <CustomButton
          variant="icon"
          visualSize="xs"
          disabled={isEnv}
          aria-label={`Edit ${record.label}`}
          onClick={() => onEdit(record)}
        >
          <Icon name="edit" size={14} />
        </CustomButton>
      </CustomTooltip>
      <CustomTooltip
        content={isEnv ? 'Remove from worker secrets instead' : `Delete ${record.label}`}
        tapToggle={isEnv}
      >
        <CustomButton
          variant="icon"
          visualSize="xs"
          disabled={isEnv}
          aria-label={`Delete ${record.label}`}
          onClick={() => onDelete(record)}
        >
          <Icon name="trash" size={14} />
        </CustomButton>
      </CustomTooltip>
    </>
  );
}

function formatCooldownRemaining(cooldownUntil: number | string | null): string | null {
  const date = parseDateInput(cooldownUntil);
  if (!date) return null;
  const remainingSec = Math.ceil((date.getTime() - Date.now()) / 1000);
  if (remainingSec <= 0) return null;
  if (remainingSec >= 60) {
    const mins = Math.ceil(remainingSec / 60);
    return `${mins}m left`;
  }
  return `${remainingSec}s left`;
}

function statusBadgeProps(status: AdminProviderKeyRecord['status']): {
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  label: string;
} {
  switch (status) {
    case 'healthy':
      return { tone: 'success', label: 'Healthy' };
    case 'cooldown':
      return { tone: 'warning', label: 'Cooldown' };
    case 'invalid':
      return { tone: 'danger', label: 'Invalid' };
    case 'disabled':
      return { tone: 'neutral', label: 'Disabled' };
  }
}

export function GeminiKeyPoolSection({
  onPoolCountChange,
  onPoolMutated,
}: GeminiKeyPoolSectionProps) {
  const { client, refreshNonce } = useAdmin();
  const { pushToast } = useToast();

  const [pool, setPool] = useState<GeminiKeyPoolResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatingStrategy, setUpdatingStrategy] = useState(false);
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);
  const [testingKeyId, setTestingKeyId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, GeminiKeyTestResult>>({});

  // Add / Bulk Add modal — default to Single Key for effortless solo-admin onboarding
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<'single' | 'bulk'>('single');
  const [singleKey, setSingleKey] = useState('');
  const [singleLabel, setSingleLabel] = useState('');
  const [bulkText, setBulkText] = useState('');
  const [addWeight, setAddWeight] = useState('1');
  const [addEnabled, setAddEnabled] = useState(true);
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // Edit modal
  const [editTarget, setEditTarget] = useState<AdminProviderKeyRecord | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editWeight, setEditWeight] = useState('1');
  const [editEnabled, setEditEnabled] = useState(true);
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete dialog
  const [deleteTarget, setDeleteTarget] = useState<AdminProviderKeyRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const reqIdRef = useRef(0);

  const loadPool = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      try {
        const res = await client.listGeminiKeys(signal);
        if (reqId !== reqIdRef.current || signal?.aborted) return;
        setPool(res);
        onPoolCountChange?.(res.summary.total);
      } catch (err) {
        if (reqId !== reqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load Gemini key pool',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
      } finally {
        if (reqId === reqIdRef.current && !signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [client, onPoolCountChange, pushToast],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadPool(controller.signal);
    return () => controller.abort();
  }, [loadPool, refreshNonce]);

  const bulkAnalysis = useMemo(() => {
    const w = Math.max(1, Math.min(10, Math.round(Number(addWeight) || 1)));
    return analyzeBulkGeminiKeys(bulkText, w, addEnabled);
  }, [addEnabled, addWeight, bulkText]);

  const columns: readonly AdminTableColumn[] = useMemo(
    () => [
      {
        key: 'key',
        label: 'Key & Source',
        tooltip: (
          <InfoTooltip
            label="About key sources"
            content="Vault keys are encrypted on the server and editable here. Env keys come from worker secrets and are read-only."
          />
        ),
      },
      {
        key: 'status',
        label: 'Status',
        tooltip: (
          <InfoTooltip
            label="About health cooldown"
            content="429 and 5xx errors apply automatic cooldown backoff; rejected keys are quarantined until reset."
          />
        ),
      },
      {
        key: 'weight',
        label: 'Weight',
        tooltip: (
          <InfoTooltip
            label="About key weight"
            content="Relative traffic weight from 1 to 10. Higher weight handles a larger share of requests."
          />
        ),
      },
      { key: 'load', label: 'Load & Speed' },
      { key: 'enabled', label: 'Enabled' },
      { key: 'actions', label: 'Actions', className: 'text-right' },
    ],
    [],
  );

  const handleChangeStrategy = async (next: KeyPoolStrategy) => {
    if (!pool || pool.strategy === next || updatingStrategy) return;
    setUpdatingStrategy(true);
    try {
      const res = await client.updateGeminiKeyStrategy(next);
      setPool((prev) => (prev ? { ...prev, strategy: res.strategy } : prev));
      pushToast({
        kind: 'success',
        title: 'Rotation mode updated',
        description:
          res.strategy === 'smart'
            ? 'Smart health and speed routing active.'
            : res.strategy === 'round_robin'
              ? 'Weighted round-robin rotation active.'
              : 'Least-loaded routing active.',
      });
      onPoolMutated?.();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not update rotation mode',
        description: err instanceof Error ? err.message : 'Please retry.',
      });
    } finally {
      setUpdatingStrategy(false);
    }
  };

  const handleAddSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setAddError(null);
    const weightNum = Number(addWeight);
    if (!Number.isInteger(weightNum) || weightNum < 1 || weightNum > 10) {
      setAddError('Weight must be a whole number from 1 to 10.');
      return;
    }

    let entries: AddGeminiKeyEntry[] = [];
    if (addMode === 'single') {
      const secret = singleKey.trim();
      const trimmedLabel = singleLabel.trim();
      if (!secret) {
        setAddError('Enter a Gemini access key.');
        return;
      }
      if (
        trimmedLabel &&
        (looksLikeSecretKey(trimmedLabel) ||
          trimmedLabel.toLowerCase().includes(secret.toLowerCase()) ||
          (trimmedLabel.length >= 16 && secret.toLowerCase().includes(trimmedLabel.toLowerCase())))
      ) {
        setAddError('Label cannot contain an access key or secret value.');
        return;
      }
      entries = [
        {
          apiKey: secret,
          label: trimmedLabel || undefined,
          weight: weightNum,
          enabled: addEnabled,
        },
      ];
    } else {
      const analysis = analyzeBulkGeminiKeys(bulkText, weightNum, addEnabled);
      if (analysis.error) {
        setAddError(analysis.error);
        return;
      }
      entries = analysis.entries;
      if (entries.length === 0) {
        setAddError('Paste at least one access key (one per line).');
        return;
      }
    }

    setAdding(true);
    try {
      const res = await client.addGeminiKeys(entries);
      const count = res.created.length;
      const dupNote =
        res.skippedDuplicates > 0 ? ` (${res.skippedDuplicates} duplicate skipped)` : '';
      pushToast({
        kind: count > 0 ? 'success' : 'warning',
        title: count > 0 ? `Added ${count} ${count === 1 ? 'key' : 'keys'}` : 'No new keys added',
        description: count > 0 ? `Encrypted into server vault${dupNote}.` : `All pasted keys already exist.`,
      });
      setAddOpen(false);
      setSingleKey('');
      setSingleLabel('');
      setBulkText('');
      setAddWeight('1');
      setAddEnabled(true);
      await loadPool();
      onPoolMutated?.();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Unable to add keys.');
    } finally {
      setAdding(false);
    }
  };

  const handleToggleEnabled = async (record: AdminProviderKeyRecord, nextEnabled: boolean) => {
    if (record.source === 'env' || busyKeyId === record.id) return;
    setBusyKeyId(record.id);
    try {
      await client.updateGeminiKey(record.id, { enabled: nextEnabled });
      pushToast({
        kind: 'success',
        title: nextEnabled ? 'Key enabled' : 'Key disabled',
        description: `${record.label} (${record.maskedHint})`,
      });
      await loadPool();
      onPoolMutated?.();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not update key',
        description: err instanceof Error ? err.message : 'Please retry.',
      });
    } finally {
      setBusyKeyId((prev) => (prev === record.id ? null : prev));
    }
  };

  const handleResetHealth = async (record: AdminProviderKeyRecord) => {
    if (busyKeyId === record.id) return;
    setBusyKeyId(record.id);
    try {
      await client.updateGeminiKey(record.id, { resetHealth: true });
      pushToast({
        kind: 'success',
        title: 'Key health reset',
        description: `${record.label} returned to active pool.`,
      });
      await loadPool();
      onPoolMutated?.();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Health reset failed',
        description: err instanceof Error ? err.message : 'Please retry.',
      });
    } finally {
      setBusyKeyId((prev) => (prev === record.id ? null : prev));
    }
  };

  const handleTestKey = async (record: AdminProviderKeyRecord) => {
    if (testingKeyId === record.id) return;
    setTestingKeyId(record.id);
    try {
      const result = await client.testGeminiKey(record.id);
      setTestResults((prev) => ({ ...prev, [record.id]: result }));
      pushToast({
        kind: result.ok ? 'success' : 'warning',
        title: `${record.label}: ${result.ok ? 'Healthy' : 'Check failed'}`,
        description: `${result.summary} (${result.latencyMs} ms)`,
      });
      await loadPool();
      onPoolMutated?.();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Key check failed',
        description: err instanceof Error ? err.message : 'Unable to probe key.',
      });
    } finally {
      setTestingKeyId((prev) => (prev === record.id ? null : prev));
    }
  };

  const openEdit = (record: AdminProviderKeyRecord) => {
    setEditTarget(record);
    setEditLabel(record.label);
    setEditWeight(String(record.weight));
    setEditEnabled(record.enabled);
    setEditError(null);
  };

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editTarget) return;
    setEditError(null);
    const trimmedEditLabel = editLabel.trim();
    if (trimmedEditLabel && looksLikeSecretKey(trimmedEditLabel)) {
      setEditError('Label cannot contain an access key or secret value.');
      return;
    }
    const weightNum = Number(editWeight);
    if (!Number.isInteger(weightNum) || weightNum < 1 || weightNum > 10) {
      setEditError('Weight must be a whole number from 1 to 10.');
      return;
    }
    setSavingEdit(true);
    try {
      await client.updateGeminiKey(editTarget.id, {
        label: editLabel.trim() || editTarget.label,
        weight: weightNum,
        enabled: editEnabled,
      });
      pushToast({
        kind: 'success',
        title: 'Key updated',
        description: `Saved ${editLabel.trim() || editTarget.label}.`,
      });
      setEditTarget(null);
      await loadPool();
      onPoolMutated?.();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Unable to save key.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await client.deleteGeminiKey(deleteTarget.id);
      pushToast({
        kind: 'success',
        title: 'Key removed',
        description: `Deleted ${deleteTarget.label} (${deleteTarget.maskedHint}).`,
      });
      setDeleteTarget(null);
      await loadPool();
      onPoolMutated?.();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not remove key',
        description: err instanceof Error ? err.message : 'Please retry.',
      });
    } finally {
      setDeleting(false);
    }
  };

  const items = pool?.items ?? [];
  const summary = pool?.summary;
  const unhealthyCount = (summary?.cooldown ?? 0) + (summary?.invalid ?? 0);

  return (
    <div className="flex flex-col gap-4">
      {/* 4-stat hairline summary */}
      <section
        aria-label="Gemini key pool summary"
        className="grid grid-cols-2 gap-px overflow-hidden rounded-[10px] sm:grid-cols-4"
        style={{
          backgroundColor: 'var(--border-hairline)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        {[
          {
            label: 'Total Keys',
            value: formatNumber(summary?.total ?? 0),
            sub: `${formatNumber(summary?.active ?? 0)} active`,
          },
          {
            label: 'Healthy',
            value: formatNumber(summary?.healthy ?? 0),
            sub: `${formatCompactNumber(summary?.totalRequests ?? 0)} req`,
          },
          {
            label: 'Cooldown / Invalid',
            value: formatNumber(unhealthyCount),
            sub: `${formatNumber(summary?.totalErrors ?? 0)} err`,
          },
          {
            label: 'Avg Speed',
            value: summary?.avgLatencyMs != null ? `${formatNumber(summary.avgLatencyMs)} ms` : '—',
            sub: 'Average response',
            tooltip: 'Weighted average response time across active keys.',
          },
        ].map((stat) => (
          <div key={stat.label} className="px-4 py-3.5" style={{ backgroundColor: 'var(--bg-card)' }}>
            <div
              className="inline-flex items-center gap-1.5 text-[12px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>{stat.label}</span>
              {stat.tooltip ? (
                <InfoTooltip label={`About ${stat.label}`} content={stat.tooltip} />
              ) : null}
            </div>
            <div className="mt-1 font-mono text-[18px] font-semibold tabular-nums">{stat.value}</div>
            <div className="mt-0.5 font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {stat.sub}
            </div>
          </div>
        ))}
      </section>

      {/* Rotation mode + Add Keys control bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 text-[12.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>Rotation Mode</span>
            <InfoTooltip
              label="About rotation mode"
              content="Smart scores health, load per weight, and speed. Round Robin rotates by weight. Least Loaded picks the quietest key."
            />
          </span>
          <SegmentedControl<KeyPoolStrategy>
            ariaLabel="Gemini key rotation mode"
            value={pool?.strategy ?? 'smart'}
            onChange={(next) => {
              void handleChangeStrategy(next);
            }}
            options={[
              { value: 'smart', label: 'Smart' },
              { value: 'round_robin', label: 'Round Robin' },
              { value: 'least_loaded', label: 'Least Loaded' },
            ]}
          />
        </div>

        <CustomButton
          variant="primary"
          visualSize="md"
          className="w-full sm:w-auto"
          onClick={() => {
            setAddError(null);
            setAddOpen(true);
          }}
        >
          <Icon name="plus" size={16} />
          <span>Add Keys</span>
        </CustomButton>
      </div>

      {/* Keys Table (Desktop) + Cards (Mobile) */}
      <AdminTable
        minWidthClass="min-w-[880px]"
        columns={columns}
        isEmpty={!loading && items.length === 0}
        emptyMessage="No Gemini keys configured. Add one or more keys to enable hosted rotation."
        mobileCards={items.map((key) => {
          const badge = statusBadgeProps(key.status);
          const cooldownLeft = formatCooldownRemaining(key.cooldownUntil);
          const needsReset =
            key.status === 'cooldown' || key.status === 'invalid' || key.consecutiveErrors > 0;
          const isEnv = key.source === 'env';
          const lastCheck = testResults[key.id];
          return (
            <div key={key.id} className="flex flex-col gap-3 p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {key.label}
                    </span>
                    <Badge tone={isEnv ? 'neutral' : 'accent'}>
                      {isEnv ? 'Env' : 'Vault'}
                    </Badge>
                  </div>
                  <div className="mt-0.5 font-mono text-[12px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    {key.maskedHint}
                  </div>
                </div>
                <Badge tone={badge.tone} dot>
                  {cooldownLeft && key.status === 'cooldown' ? `${badge.label} (${cooldownLeft})` : badge.label}
                </Badge>
              </div>

              <div
                className="grid grid-cols-3 gap-2 rounded-[8px] p-2.5 font-mono text-[12px] tabular-nums"
                style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
              >
                <div>
                  <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Weight
                  </div>
                  <div>{key.weight}x</div>
                </div>
                <div>
                  <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Load
                  </div>
                  <div>{formatCompactNumber(key.totalRequests)} · {key.rpmWindowCount}/m</div>
                </div>
                <div>
                  <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Speed
                  </div>
                  <div>{key.ewmaLatencyMs != null ? `${Math.round(key.ewmaLatencyMs)} ms` : '—'}</div>
                </div>
              </div>

              {key.lastErrorCode || lastCheck ? (
                <div className="flex flex-wrap items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  {key.lastErrorCode ? (
                    <Badge tone="warning" mono>
                      {key.lastErrorCode} ({key.totalErrors} err)
                    </Badge>
                  ) : null}
                  {lastCheck ? (
                    <span className="font-mono tabular-nums">
                      Last check: {lastCheck.ok ? 'OK' : 'Failed'} · {lastCheck.latencyMs} ms
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <CustomSwitch
                  label={`Enable ${key.label}`}
                  hideLabel
                  checked={key.enabled}
                  disabled={isEnv || busyKeyId === key.id}
                  onCheckedChange={(checked) => {
                    void handleToggleEnabled(key, checked);
                  }}
                />
                <div className="flex flex-wrap items-center gap-1">
                  <GeminiKeyActionButtons
                    record={key}
                    needsReset={needsReset}
                    isEnv={isEnv}
                    testingKeyId={testingKeyId}
                    busyKeyId={busyKeyId}
                    onTest={(record) => {
                      void handleTestKey(record);
                    }}
                    onResetHealth={(record) => {
                      void handleResetHealth(record);
                    }}
                    onEdit={openEdit}
                    onDelete={setDeleteTarget}
                  />
                </div>
              </div>
            </div>
          );
        })}
      >
        {loading && items.length === 0 ? (
          <tr>
            <td colSpan={6} className="px-4 py-10 text-center" style={{ color: 'var(--text-muted)' }}>
              Loading Gemini key pool...
            </td>
          </tr>
        ) : (
          items.map((key) => {
            const badge = statusBadgeProps(key.status);
            const cooldownLeft = formatCooldownRemaining(key.cooldownUntil);
            const needsReset =
              key.status === 'cooldown' || key.status === 'invalid' || key.consecutiveErrors > 0;
            const isEnv = key.source === 'env';
            return (
              <tr key={key.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                <td className="px-4 py-3.5 align-top">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                      {key.label}
                    </span>
                    <Badge tone={isEnv ? 'neutral' : 'accent'}>
                      {isEnv ? 'Env' : 'Vault'}
                    </Badge>
                  </div>
                  <div
                    className="mt-0.5 font-mono text-[12px] tabular-nums"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {key.maskedHint}
                    {key.lastUsedAt ? ` · ${formatTimestamp(key.lastUsedAt)}` : ''}
                  </div>
                </td>

                <td className="px-3 py-3.5 align-top">
                  <div className="flex flex-col items-start gap-1">
                    <Badge tone={badge.tone} dot>
                      {cooldownLeft && key.status === 'cooldown'
                        ? `${badge.label} (${cooldownLeft})`
                        : badge.label}
                    </Badge>
                    {key.lastErrorCode ? (
                      <span
                        className="font-mono text-[11px] tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {key.lastErrorCode}
                      </span>
                    ) : null}
                  </div>
                </td>

                <td className="px-3 py-3.5 align-top font-mono text-[12.5px] whitespace-nowrap tabular-nums">
                  {key.weight}x
                </td>

                <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                  <div>
                    {formatCompactNumber(key.totalRequests)} req · {key.rpmWindowCount}/m
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>
                    {key.ewmaLatencyMs != null ? `${Math.round(key.ewmaLatencyMs)} ms` : '—'} ·{' '}
                    {formatNumber(key.totalErrors)} err
                  </div>
                </td>

                <td className="px-3 py-3.5 align-top">
                  <CustomTooltip
                    content={isEnv ? 'Controlled by worker environment' : undefined}
                    disabled={!isEnv}
                    tapToggle={isEnv}
                  >
                    <CustomSwitch
                      label={`Enable ${key.label}`}
                      hideLabel
                      checked={key.enabled}
                      disabled={isEnv || busyKeyId === key.id}
                      onCheckedChange={(checked) => {
                        void handleToggleEnabled(key, checked);
                      }}
                    />
                  </CustomTooltip>
                </td>

                <td className="px-4 py-3.5 align-top">
                  <div className="flex flex-nowrap items-center justify-end gap-0.5">
                    <GeminiKeyActionButtons
                      record={key}
                      needsReset={needsReset}
                      isEnv={isEnv}
                      testingKeyId={testingKeyId}
                      busyKeyId={busyKeyId}
                      resetTooltip
                      onTest={(record) => {
                        void handleTestKey(record);
                      }}
                      onResetHealth={(record) => {
                        void handleResetHealth(record);
                      }}
                      onEdit={openEdit}
                      onDelete={setDeleteTarget}
                    />
                  </div>
                </td>
              </tr>
            );
          })
        )}
      </AdminTable>

      {/* Add / Bulk Add Gemini Keys Modal */}
      <CustomDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add Gemini Keys"
        maxWidthClass="max-w-[520px]"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setAddOpen(false)} disabled={adding}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={adding}
              onClick={() => {
                const formEl = document.getElementById('add-gemini-keys-form') as HTMLFormElement | null;
                formEl?.requestSubmit();
              }}
            >
              {addMode === 'bulk'
                ? `Add ${bulkAnalysis.entries.length || ''} Keys`.trim()
                : 'Add Key'}
            </CustomButton>
          </>
        }
      >
        <form id="add-gemini-keys-form" noValidate onSubmit={handleAddSubmit} className="flex flex-col gap-3.5">
          <SegmentedControl<'single' | 'bulk'>
            ariaLabel="Add key mode"
            fullWidth
            value={addMode}
            onChange={(next) => {
              setAddMode(next);
              setAddError(null);
            }}
            options={[
              { value: 'single', label: 'Single Key' },
              { value: 'bulk', label: 'Bulk Paste' },
            ]}
          />

          {addMode === 'single' ? (
            <>
              <CustomInput
                id="gemini-single-key"
                label="Gemini Access Key"
                placeholder="AIza... or AQ..."
                autoComplete="off"
                spellCheck={false}
                revealToggle
                monospace
                value={singleKey}
                onChange={(e) => setSingleKey(e.target.value)}
              />
              <CustomInput
                id="gemini-single-label"
                label="Label (Optional)"
                placeholder="Primary Studio Key"
                value={singleLabel}
                onChange={(e) => setSingleLabel(e.target.value)}
              />
            </>
          ) : (
            <div className="flex flex-col gap-1.5">
              <CustomTextarea
                id="gemini-bulk-keys"
                label="Gemini Access Keys"
                labelSuffix={
                  <InfoTooltip
                    label="About bulk paste format"
                    content="One key per line, or Label, Key per line. Duplicates are skipped automatically (max 50)."
                  />
                }
                rows={6}
                monospace
                spellCheck={false}
                placeholder={'AIzaSy...\nVertex Pool, AQ...'}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
              />
              <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                <span
                  className="font-mono tabular-nums"
                  style={bulkAnalysis.exceededLimit ? { color: 'var(--danger-text)' } : undefined}
                >
                  {bulkAnalysis.totalParsedCount} / {MAX_BULK_KEYS} ready
                </span>
                <span>AES-256 encrypted in vault</span>
              </div>
              {bulkAnalysis.error && !addError ? (
                <div
                  role="alert"
                  className="rounded-[8px] px-3 py-2 text-[12px]"
                  style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
                >
                  {bulkAnalysis.error}
                </div>
              ) : null}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:items-end">
            <CustomInput
              id="gemini-key-weight"
              label="Weight (1-10)"
              labelSuffix={
                <InfoTooltip
                  label="About key weight"
                  content="Higher weight sends proportionally more traffic to this key."
                />
              }
              type="number"
              min={1}
              max={10}
              monospace
              value={addWeight}
              onChange={(e) => setAddWeight(e.target.value)}
            />
            <div
              className="rounded-[8px] px-3 py-2"
              style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
            >
              <CustomSwitch
                label="Enabled immediately"
                checked={addEnabled}
                onCheckedChange={setAddEnabled}
              />
            </div>
          </div>

          {addError ? (
            <div
              role="alert"
              className="rounded-[8px] px-3 py-2 text-[12.5px]"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
            >
              {addError}
            </div>
          ) : null}
        </form>
      </CustomDialog>

      {/* Edit Key Modal */}
      <CustomDialog
        open={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        title={editTarget ? `Edit ${editTarget.maskedHint}` : 'Edit Gemini Key'}
        maxWidthClass="max-w-[440px]"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setEditTarget(null)} disabled={savingEdit}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={savingEdit}
              onClick={() => {
                const formEl = document.getElementById('edit-gemini-key-form') as HTMLFormElement | null;
                formEl?.requestSubmit();
              }}
            >
              Save Changes
            </CustomButton>
          </>
        }
      >
        <form id="edit-gemini-key-form" noValidate onSubmit={handleSaveEdit} className="flex flex-col gap-3.5">
          <CustomInput
            id="edit-gemini-label"
            label="Label"
            value={editLabel}
            onChange={(e) => setEditLabel(e.target.value)}
          />
          <CustomInput
            id="edit-gemini-weight"
            label="Weight (1-10)"
            type="number"
            min={1}
            max={10}
            monospace
            value={editWeight}
            onChange={(e) => setEditWeight(e.target.value)}
          />
          <div
            className="rounded-[8px] px-3 py-2.5"
            style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
          >
            <CustomSwitch
              label="Enabled in rotation pool"
              checked={editEnabled}
              onCheckedChange={setEditEnabled}
            />
          </div>
          {editError ? (
            <div
              role="alert"
              className="rounded-[8px] px-3 py-2 text-[12.5px]"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
            >
              {editError}
            </div>
          ) : null}
        </form>
      </CustomDialog>

      {/* Delete Key Confirmation */}
      <CustomAlertDialog
        open={Boolean(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
        loading={deleting}
        title="Delete Gemini key?"
        description={
          deleteTarget
            ? `Remove ${deleteTarget.label} (${deleteTarget.maskedHint}) from the encrypted server vault.`
            : ''
        }
        confirmLabel="Delete Key"
      />
    </div>
  );
}
