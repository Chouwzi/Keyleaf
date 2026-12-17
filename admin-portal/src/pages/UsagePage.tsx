import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAdmin } from '../api/AdminContext';
import { isAbortError } from '../api/adminApiClient';
import type {
  AdminSystemConfig,
  AdminUserRecord,
  CachePurgeScope,
  UsageActionKind,
  UsageQuotaStatusFilter,
  UsageRange,
  UsageSummaryResponse,
  UsageUserDetailResponse,
  UsageUserLeaderboardRow,
  UsageUsersListResponse,
  UsageUsersSort,
  UserAccessMode,
} from '../api/types';
import { AdminTable, type AdminTableColumn } from '../components/AdminTable';
import { UserUsageDrawer } from '../components/UserUsageDrawer';
import { AreaLineChart, type AreaSeriesConfig } from '../components/charts/AreaLineChart';
import { DonutRingChart } from '../components/charts/DonutRingChart';
import { HorizontalBarChart } from '../components/charts/HorizontalBarChart';
import { Sparkline } from '../components/charts/Sparkline';
import {
  Badge,
  CustomAlertDialog,
  CustomButton,
  CustomDialog,
  CustomInput,
  CustomSelect,
  CustomSwitch,
  CustomTooltip,
  Icon,
  InfoTooltip,
  QuotaMeterBar,
  SegmentedControl,
  useToast,
} from '../ui';
import {
  formatBytes,
  formatCompactNumber,
  formatNumber,
  formatTimestamp,
  formatUsd,
  shortId,
} from '../utils/format';
import { useDebouncedValue } from '../utils/hooks';

type UsageTab = 'overview' | 'users' | 'cache';
type TimelineMetric = 'units' | 'cache' | 'spend';
type ModelMetric = 'units' | 'cached' | 'spend';

const ACTION_LABELS: Record<UsageActionKind, string> = {
  chunk_synthesis: 'Live Synthesis',
  ask: 'Ask Notes',
  polish: 'Polish Notes',
  rebuild: 'Rebuild Notes',
  visual_grounding: 'Screen Capture',
};

const CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-4)',
  'var(--chart-3)',
  'var(--chart-6)',
  'var(--chart-5)',
];

const USER_LEADERBOARD_COLUMNS: readonly AdminTableColumn[] = [
  { key: 'account', label: 'Account & Mode' },
  {
    key: 'units',
    label: 'AI Units (In / Out / Cached)',
    tooltip: (
      <InfoTooltip
        label="About AI unit columns"
        content="Shows total AI units processed in the selected window alongside input, output, thinking, and prompt-cached volumes."
      />
    ),
  },
  { key: 'cache', label: 'Cache Hit & Saved' },
  { key: 'requests', label: 'Requests & Health' },
  { key: 'spend', label: 'Est. Net Spend' },
  { key: 'storage', label: 'Storage & Sync' },
  { key: 'quota', label: 'Monthly Quota' },
  { key: 'actions', label: 'Actions', className: 'text-right' },
];

function resolveUsageTab(raw?: string | null): UsageTab {
  if (raw === 'users' || raw === 'cache' || raw === 'overview') return raw;
  return 'overview';
}

function hitRatePct(hits: number, misses: number): string {
  const total = hits + misses;
  if (total <= 0) return '0.0%';
  return `${((hits / total) * 100).toFixed(1)}%`;
}

export interface UsagePageProps {
  activeTab?: string | null;
  onTabChange?: (tab: UsageTab) => void;
}

export function UsagePage({ activeTab, onTabChange }: UsagePageProps) {
  const { client, refreshNonce } = useAdmin();
  const { pushToast } = useToast();

  const [tab, setTabState] = useState<UsageTab>(() => resolveUsageTab(activeTab));
  const [range, setRange] = useState<UsageRange>('30d');
  const [timelineMetric, setTimelineMetric] = useState<TimelineMetric>('units');
  const [modelMetric, setModelMetric] = useState<ModelMetric>('units');

  useEffect(() => {
    if (activeTab !== undefined) {
      setTabState(resolveUsageTab(activeTab));
    }
  }, [activeTab]);

  const setTab = useCallback(
    (next: UsageTab) => {
      setTabState(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );

  // Summary & top users state
  const [summary, setSummary] = useState<UsageSummaryResponse | null>(null);
  const [topUsers, setTopUsers] = useState<UsageUserLeaderboardRow[]>([]);
  const [loadingSummary, setLoadingSummary] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // Per-user leaderboard state
  const [usersData, setUsersData] = useState<UsageUsersListResponse | null>(null);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const debouncedUserSearch = useDebouncedValue(userSearch, 250);
  const [modeFilter, setModeFilter] = useState('all');
  const [quotaFilter, setQuotaFilter] = useState<UsageQuotaStatusFilter>('all');
  const [sortBy, setSortBy] = useState<UsageUsersSort>('totalTokens');
  const [usersPage, setUsersPage] = useState(1);
  const [exportingCsv, setExportingCsv] = useState(false);

  // User inspector drawer
  const [inspectingUserId, setInspectingUserId] = useState<string | null>(null);
  const [userDetail, setUserDetail] = useState<UsageUserDetailResponse | null>(null);
  const [loadingUserDetail, setLoadingUserDetail] = useState(false);

  // Quick Quota & Access Mode edit dialog
  const [editTarget, setEditTarget] = useState<AdminUserRecord | null>(null);
  const [editAccessMode, setEditAccessMode] = useState<UserAccessMode>('hosted');
  const [editReqLimit, setEditReqLimit] = useState('');
  const [editUnitLimit, setEditUnitLimit] = useState('');
  const [editStorageGb, setEditStorageGb] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Quick Reset Quota dialog
  const [resetTarget, setResetTarget] = useState<AdminUserRecord | null>(null);
  const [resetScope, setResetScope] = useState<'requests' | 'tokens' | 'all'>('all');
  const [resetReason, setResetReason] = useState('');
  const [resetting, setResetting] = useState(false);

  // Server Cache settings & purge confirmation
  const [sysConfig, setSysConfig] = useState<AdminSystemConfig | null>(null);
  const [cacheEnabled, setCacheEnabled] = useState(true);
  const [cacheTtlSec, setCacheTtlSec] = useState('3600');
  const [cacheConfigError, setCacheConfigError] = useState<string | null>(null);
  const [savingCacheConfig, setSavingCacheConfig] = useState(false);
  const [purgeDialog, setPurgeDialog] = useState<{
    scope: CachePurgeScope;
    userId?: string;
    userEmail?: string;
  } | null>(null);
  const [purging, setPurging] = useState(false);

  const summaryReqIdRef = useRef(0);
  const usersReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);

  const loadSummaryAndConfig = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++summaryReqIdRef.current;
      setLoadingSummary(true);
      setSummaryError(null);
      try {
        const [summaryRes, topRes, configRes] = await Promise.all([
          client.getUsageSummary(range, signal),
          client.listUsageUsers({ range, sort: 'totalTokens', order: 'desc', page: 1, pageSize: 5 }, signal),
          client.getSystemConfig().catch(() => null),
        ]);
        if (reqId !== summaryReqIdRef.current || signal?.aborted) return;
        setSummary(summaryRes);
        setTopUsers(topRes.items);
        if (configRes) {
          setSysConfig(configRes);
          setCacheEnabled(configRes.features.responseCacheEnabled !== false);
          setCacheTtlSec(String(configRes.features.responseCacheTtlSec ?? 3600));
        } else {
          setCacheEnabled(summaryRes.cache.enabled);
          setCacheTtlSec(String(summaryRes.cache.ttlSec));
        }
      } catch (err) {
        if (reqId !== summaryReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        setSummaryError(err instanceof Error ? err.message : 'Unable to load usage and cache metrics.');
      } finally {
        if (reqId === summaryReqIdRef.current && !signal?.aborted) {
          setLoadingSummary(false);
        }
      }
    },
    [client, range],
  );

  const loadLeaderboard = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++usersReqIdRef.current;
      setLoadingUsers(true);
      try {
        const res = await client.listUsageUsers(
          {
            range,
            search: debouncedUserSearch.trim() || undefined,
            mode: modeFilter === 'all' ? undefined : modeFilter,
            quotaStatus: quotaFilter,
            sort: sortBy,
            order: 'desc',
            page: usersPage,
            pageSize: 20,
          },
          signal,
        );
        if (reqId !== usersReqIdRef.current || signal?.aborted) return;
        setUsersData(res);
      } catch (err) {
        if (reqId !== usersReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load account usage',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
      } finally {
        if (reqId === usersReqIdRef.current && !signal?.aborted) {
          setLoadingUsers(false);
        }
      }
    },
    [client, debouncedUserSearch, modeFilter, pushToast, quotaFilter, range, sortBy, usersPage],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadSummaryAndConfig(controller.signal);
    return () => controller.abort();
  }, [loadSummaryAndConfig, refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    void loadLeaderboard(controller.signal);
    return () => controller.abort();
  }, [loadLeaderboard, refreshNonce]);

  const openUserInspector = useCallback(
    async (userId: string) => {
      const reqId = ++detailReqIdRef.current;
      setInspectingUserId(userId);
      setLoadingUserDetail(true);
      setUserDetail(null);
      try {
        const detail = await client.getUsageUserDetail(userId, range);
        if (reqId !== detailReqIdRef.current) return;
        setUserDetail(detail);
      } catch (err) {
        if (reqId !== detailReqIdRef.current) return;
        pushToast({
          kind: 'error',
          title: 'Could not load account breakdown',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
        setInspectingUserId(null);
      } finally {
        if (reqId === detailReqIdRef.current) {
          setLoadingUserDetail(false);
        }
      }
    },
    [client, pushToast, range],
  );

  const openEditFromRecord = (user: AdminUserRecord) => {
    setEditTarget(user);
    setEditAccessMode(user.accessMode);
    setEditReqLimit(String(user.quotas.monthlyRequestLimit));
    setEditUnitLimit(String(user.quotas.monthlyTokenLimit));
    setEditStorageGb(String(Number((user.quotas.r2StorageLimitBytes / 1024 ** 3).toFixed(2))));
    setEditError(null);
  };

  const toUserRecord = (row: UsageUserLeaderboardRow): AdminUserRecord => ({
    id: row.userId,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    status: row.status,
    accessMode: row.accessMode,
    quotas: { ...row.quotas },
    usage: {
      monthlyRequestsUsed: row.monthlyUsage.requestsUsed,
      monthlyTokensUsed: row.monthlyUsage.tokensUsed,
      monthlyCachedTokensUsed: row.monthlyUsage.cachedTokensUsed,
      r2StorageUsedBytes: row.monthlyUsage.r2StorageUsedBytes,
      courseCount: 0,
      lectureCount: 0,
    },
    lastActiveAt: row.lastActiveAt,
    createdAt: Date.now(),
  });

  const handleSaveEditQuotas = async (event: FormEvent) => {
    event.preventDefault();
    if (!editTarget) return;
    setEditError(null);
    const req = Number(editReqLimit);
    const units = Number(editUnitLimit);
    const storageGb = Number(editStorageGb);
    if (!Number.isInteger(req) || req < 1) {
      setEditError('Monthly Requests must be a whole number of at least 1.');
      return;
    }
    if (!Number.isInteger(units) || units < 1000) {
      setEditError('Monthly AI Units must be a whole number of at least 1,000.');
      return;
    }
    if (!Number.isFinite(storageGb) || storageGb <= 0) {
      setEditError('Storage Cap (GB) must be greater than zero.');
      return;
    }
    setSavingEdit(true);
    try {
      await client.updateUser(editTarget.id, {
        accessMode: editAccessMode,
        quotas: {
          monthlyRequestLimit: req,
          monthlyTokenLimit: units,
          r2StorageLimitBytes: Math.round(storageGb * 1024 ** 3),
        },
      });
      pushToast({
        kind: 'success',
        title: 'Account quotas updated',
        description: `Saved limits and mode for ${editTarget.email}.`,
      });
      const editedId = editTarget.id;
      setEditTarget(null);
      await Promise.all([loadSummaryAndConfig(), loadLeaderboard()]);
      if (inspectingUserId === editedId) {
        await openUserInspector(editedId);
      }
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Unable to save account quotas.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmResetQuota = async () => {
    if (!resetTarget) return;
    setResetting(true);
    try {
      await client.resetUserQuota(resetTarget.id, resetScope, resetReason.trim() || undefined);
      pushToast({
        kind: 'success',
        title: 'Monthly quota reset',
        description: `Cleared usage counters for ${resetTarget.email}.`,
      });
      const resetId = resetTarget.id;
      setResetTarget(null);
      setResetReason('');
      await Promise.all([loadSummaryAndConfig(), loadLeaderboard()]);
      if (inspectingUserId === resetId) {
        await openUserInspector(resetId);
      }
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not reset quota',
        description: err instanceof Error ? err.message : 'Please retry.',
      });
    } finally {
      setResetting(false);
    }
  };

  const handleSaveCacheSettings = async (event: FormEvent) => {
    event.preventDefault();
    setCacheConfigError(null);
    const ttlNum = Number(cacheTtlSec);
    if (!Number.isInteger(ttlNum) || ttlNum < 60 || ttlNum > 86400) {
      setCacheConfigError('Default Cache TTL must be a whole number between 60 and 86,400 seconds.');
      return;
    }
    setSavingCacheConfig(true);
    try {
      const baseFeatures = sysConfig?.features ?? {
        hostedSynthesisEnabled: true,
        byokAllowed: true,
        registrationEnabled: true,
        maintenanceMode: false,
        maintenanceNotice: '',
      };
      const res = await client.updateSystemConfig({
        features: {
          ...baseFeatures,
          responseCacheEnabled: cacheEnabled,
          responseCacheTtlSec: ttlNum,
        },
      });
      setSysConfig(res.config);
      pushToast({
        kind: 'success',
        title: 'Cache settings saved',
        description: cacheEnabled
          ? `Server response cache active with ${formatNumber(ttlNum)}s TTL.`
          : 'Server response cache paused for new requests.',
      });
      await loadSummaryAndConfig();
    } catch (err) {
      setCacheConfigError(err instanceof Error ? err.message : 'Could not update cache settings.');
    } finally {
      setSavingCacheConfig(false);
    }
  };

  const handleConfirmPurge = async () => {
    if (!purgeDialog) return;
    setPurging(true);
    try {
      const res = await client.purgeCache(purgeDialog.scope, purgeDialog.userId);
      pushToast({
        kind: 'success',
        title:
          purgeDialog.scope === 'expired'
            ? 'Expired cache purged'
            : purgeDialog.scope === 'user'
              ? 'User cache purged'
              : 'Server cache purged',
        description: `Removed ${formatNumber(res.deletedEntries)} entries and freed ${formatBytes(res.freedBytes)}.`,
      });
      const purgedUserId = purgeDialog.userId;
      setPurgeDialog(null);
      await Promise.all([loadSummaryAndConfig(), loadLeaderboard()]);
      if (purgedUserId && inspectingUserId === purgedUserId) {
        await openUserInspector(purgedUserId);
      } else if (purgeDialog.scope === 'all' && inspectingUserId) {
        await openUserInspector(inspectingUserId);
      }
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Cache purge failed',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setPurging(false);
    }
  };

  const handleExportCsv = async () => {
    setExportingCsv(true);
    try {
      const csv = await client.exportUsageUsersCsv({
        range,
        search: debouncedUserSearch.trim() || undefined,
        mode: modeFilter === 'all' ? undefined : modeFilter,
        quotaStatus: quotaFilter,
        sort: sortBy,
        order: 'desc',
      });
      if (typeof window !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `keyleaf-usage-${range}.csv`;
        anchor.click();
        URL.revokeObjectURL(url);
      }
      pushToast({
        kind: 'success',
        title: 'CSV exported',
        description: `Downloaded account usage report for ${range}.`,
      });
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Export failed',
        description: err instanceof Error ? err.message : 'Could not export usage report.',
      });
    } finally {
      setExportingCsv(false);
    }
  };

  const isCacheSettingsDirty = useMemo(() => {
    const savedEnabled =
      sysConfig?.features.responseCacheEnabled !== undefined
        ? sysConfig.features.responseCacheEnabled
        : (summary?.cache.enabled ?? true);
    const savedTtl =
      sysConfig?.features.responseCacheTtlSec ?? summary?.cache.ttlSec ?? 3600;
    return cacheEnabled !== savedEnabled || String(savedTtl) !== cacheTtlSec.trim();
  }, [cacheEnabled, cacheTtlSec, summary?.cache.enabled, summary?.cache.ttlSec, sysConfig]);

  if (loadingSummary && !summary) {
    return (
      <div className="flex flex-col gap-4">
        <div
          className="h-[112px] rounded-[12px]"
          style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
        />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div
            className="h-[280px] rounded-[12px] lg:col-span-8"
            style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
          />
          <div
            className="h-[280px] rounded-[12px] lg:col-span-4"
            style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
          />
        </div>
      </div>
    );
  }

  if (summaryError && !summary) {
    return (
      <div
        role="alert"
        className="rounded-[10px] p-5 text-[14px]"
        style={{
          backgroundColor: 'var(--danger-soft)',
          color: 'var(--danger-text)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        {summaryError}
      </div>
    );
  }

  if (!summary) return null;

  const { totals, series, cache } = summary;
  const dates = series.timeline.map((p) => p.bucket);
  const timelineSeries: AreaSeriesConfig[] =
    timelineMetric === 'units'
      ? [
          {
            id: 'inputUnits',
            label: 'Input Units',
            color: 'var(--chart-1)',
            values: series.timeline.map((p) => p.inputTokens),
            formatValue: (v) => `${formatCompactNumber(v)} in`,
            fillArea: true,
          },
          {
            id: 'outputUnits',
            label: 'Output & Thinking',
            color: 'var(--chart-4)',
            values: series.timeline.map((p) => p.outputTokens + p.thoughtTokens),
            formatValue: (v) => `${formatCompactNumber(v)} out`,
            fillArea: false,
          },
          {
            id: 'cachedUnits',
            label: 'Cached Units',
            color: 'var(--chart-2)',
            values: series.timeline.map((p) => p.cachedInputTokens),
            formatValue: (v) => `${formatCompactNumber(v)} cached`,
            fillArea: false,
          },
        ]
      : timelineMetric === 'cache'
        ? [
            {
              id: 'hitRate',
              label: 'Cache Hit Rate',
              color: 'var(--chart-2)',
              values: series.timeline.map((p) => p.hitRatePct),
              formatValue: (v) => `${v.toFixed(1)}%`,
              fillArea: true,
            },
          ]
        : [
            {
              id: 'netCost',
              label: 'Est. Net Spend',
              color: 'var(--chart-1)',
              values: series.timeline.map((p) => p.netCostUsd),
              formatValue: (v) => formatUsd(v),
              fillArea: true,
            },
            {
              id: 'savedCost',
              label: 'Cache Savings',
              color: 'var(--chart-2)',
              values: series.timeline.map((p) => p.costSavedUsd),
              formatValue: (v) => `${formatUsd(v)} saved`,
              fillArea: false,
            },
          ];

  const modelBars = [...series.byModel]
    .sort((a, b) =>
      modelMetric === 'spend'
        ? b.netCostUsd - a.netCostUsd
        : modelMetric === 'cached'
          ? b.cachedInputTokens - a.cachedInputTokens
          : b.totalTokens - a.totalTokens,
    )
    .map((m, idx) => ({
      id: m.modelId,
      label: m.displayName,
      value:
        modelMetric === 'spend'
          ? m.netCostUsd
          : modelMetric === 'cached'
            ? m.cachedInputTokens
            : m.totalTokens,
      formattedValue:
        modelMetric === 'spend'
          ? formatUsd(m.netCostUsd)
          : modelMetric === 'cached'
            ? `${formatCompactNumber(m.cachedInputTokens)} cached`
            : `${formatCompactNumber(m.totalTokens)} units`,
      secondaryValue:
        modelMetric === 'spend'
          ? `Saved ${formatUsd(m.costSavedUsd)}`
          : `${m.hitRatePct.toFixed(1)}% hit · ${formatUsd(m.netCostUsd)}`,
      color: CHART_COLORS[idx % CHART_COLORS.length]!,
    }));

  const actionBars = series.byAction.map((a, idx) => ({
    id: a.action,
    label: ACTION_LABELS[a.action],
    value: a.totalTokens,
    formattedValue: `${formatCompactNumber(a.totalTokens)} units`,
    secondaryValue: `${formatNumber(a.requests)} req · ${a.hitRatePct.toFixed(1)}% hit · ${formatUsd(a.netCostUsd)}`,
    color: CHART_COLORS[idx % CHART_COLORS.length]!,
  }));

  const userRows = usersData?.items ?? [];

  return (
    <div className="flex flex-col gap-5">
      {/* Top Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<UsageTab>
          ariaLabel="Usage and Cache section"
          size="md"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'overview', label: 'Summary' },
            {
              value: 'users',
              label: 'By User',
              badge: usersData?.pagination.total ?? topUsers.length,
            },
            {
              value: 'cache',
              label: 'Server Cache',
              badge: cache.activeEntries,
            },
          ]}
        />

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<UsageRange>
            ariaLabel="Usage time range"
            size="sm"
            value={range}
            onChange={(next) => {
              setRange(next);
              setUsersPage(1);
            }}
            options={[
              { value: '7d', label: '7 days' },
              { value: '30d', label: '30 days' },
              { value: '90d', label: '90 days' },
            ]}
          />
          {tab === 'users' ? (
            <CustomButton
              variant="outline"
              visualSize="sm"
              loading={exportingCsv}
              onClick={() => {
                void handleExportCsv();
              }}
            >
              <Icon name="download" size={14} />
              <span>Export CSV</span>
            </CustomButton>
          ) : null}
        </div>
      </div>

      {/* Persistent 4-Cell Hairline Totals Ledger */}
      <section
        aria-label="Global AI units and cache totals"
        className="grid grid-cols-1 gap-px overflow-hidden rounded-[12px] sm:grid-cols-2 xl:grid-cols-4"
        style={{
          backgroundColor: 'var(--border-hairline)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex flex-col justify-between gap-3 p-4" style={{ backgroundColor: 'var(--bg-card)' }}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              <span>Total AI Units</span>
              <InfoTooltip
                label="About AI Units"
                content="AI Units measure input, output, thinking, and prompt-cached units processed across all accounts."
              />
            </span>
            <Badge tone="neutral" mono>
              {formatCompactNumber(totals.aiRequests)} req
            </Badge>
          </div>
          <div className="flex items-end justify-between gap-3">
            <div className="min-w-0">
              <div className="font-mono text-[23px] font-semibold leading-[1.15] tracking-[-0.02em] tabular-nums">
                {formatCompactNumber(totals.totalTokens)}
              </div>
              <div className="mt-1 truncate font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                In {formatCompactNumber(totals.inputTokens)} · Out {formatCompactNumber(totals.outputTokens)} · Think {formatCompactNumber(totals.thoughtTokens)}
              </div>
            </div>
            <Sparkline
              values={series.timeline.slice(-14).map((p) => p.totalTokens)}
              color="var(--chart-1)"
              label="Total AI units trend"
            />
          </div>
        </div>

        <div className="flex flex-col justify-between gap-3 p-4" style={{ backgroundColor: 'var(--bg-card)' }}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              <span>Cache Hit Rate</span>
              <InfoTooltip
                label="About Cache Hit Rate"
                content="Combined share of AI requests served by provider prompt cache or Keyleaf server response cache."
              />
            </span>
            <Badge tone={totals.cacheHits.hitRatePct >= 25 ? 'success' : 'neutral'}>
              <Icon name={totals.cacheHits.hitRatePct >= 25 ? 'check-circle' : 'info'} size={12} />
              <span>{totals.cacheHits.hitRatePct >= 25 ? 'Healthy' : 'Warming'}</span>
            </Badge>
          </div>
          <div className="flex items-end justify-between gap-3">
            <div className="min-w-0">
              <div className="font-mono text-[23px] font-semibold leading-[1.15] tracking-[-0.02em] tabular-nums">
                {totals.cacheHits.hitRatePct.toFixed(1)}%
              </div>
              <div className="mt-1 truncate font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                {formatCompactNumber(totals.tokensSaved)} units saved · {formatNumber(totals.cacheHits.serverHits)} server hits
              </div>
            </div>
            <Sparkline
              values={series.timeline.slice(-14).map((p) => p.hitRatePct)}
              color="var(--chart-2)"
              label="Cache hit rate trend"
            />
          </div>
        </div>

        <div className="flex flex-col justify-between gap-3 p-4" style={{ backgroundColor: 'var(--bg-card)' }}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              <span>Est. Net Spend</span>
              <InfoTooltip
                label="About Est. Net Spend"
                content="Estimated upstream spend after applying prompt-cache discounts and server cache hits."
              />
            </span>
            <Badge tone="success" mono>
              -{totals.savingsPct.toFixed(0)}% saved
            </Badge>
          </div>
          <div className="flex items-end justify-between gap-3">
            <div className="min-w-0">
              <div className="font-mono text-[23px] font-semibold leading-[1.15] tracking-[-0.02em] tabular-nums">
                {formatUsd(totals.netCostUsd)}
              </div>
              <div className="mt-1 truncate font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                Gross {formatUsd(totals.grossCostUsd)} · Saved {formatUsd(totals.costSavedUsd)}
              </div>
            </div>
            <Sparkline
              values={series.timeline.slice(-14).map((p) => p.netCostUsd)}
              color="var(--chart-4)"
              label="Estimated net spend trend"
            />
          </div>
        </div>

        <div className="flex flex-col justify-between gap-3 p-4" style={{ backgroundColor: 'var(--bg-card)' }}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              <span>Cache Footprint & Load</span>
              <InfoTooltip
                label="About Cache Footprint and Load"
                content="Active server response cache entries alongside cloud sync volume, audio storage, and rate-limited requests."
              />
            </span>
            <Badge tone={cache.enabled ? 'success' : 'warning'}>
              <Icon name={cache.enabled ? 'check-circle' : 'alert-triangle'} size={12} />
              <span>{cache.enabled ? 'Cache On' : 'Cache Off'}</span>
            </Badge>
          </div>
          <div className="min-w-0">
            <div className="font-mono text-[20px] font-semibold leading-[1.2] tracking-[-0.02em] tabular-nums">
              {formatNumber(cache.activeEntries)} entries · {formatBytes(cache.totalBytes)}
            </div>
            <div className="mt-1.5 truncate font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {formatCompactNumber(totals.syncOps)} sync · {formatBytes(totals.r2StorageBytes)} audio · {formatNumber(totals.rateLimitedCount)} limited
            </div>
          </div>
        </div>
      </section>

      {/* TAB 1: SUMMARY */}
      {tab === 'overview' ? (
        <div className="flex flex-col gap-5">
          {/* Row 1: Timeline (8 cols) + Cache Efficiency Donut (4 cols) */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <section
              className="flex flex-col rounded-[12px] p-4 sm:p-5 lg:col-span-8"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="m-0 text-[15px] font-semibold">AI Units & Cache Over Time</h2>
                <SegmentedControl<TimelineMetric>
                  ariaLabel="Usage timeline series"
                  value={timelineMetric}
                  onChange={setTimelineMetric}
                  options={[
                    { value: 'units', label: 'AI Units' },
                    { value: 'cache', label: 'Cache Hit %' },
                    { value: 'spend', label: 'Spend' },
                  ]}
                />
              </div>
              <AreaLineChart
                ariaLabel="AI units, cache hit rate, and spend over time"
                dates={dates}
                series={timelineSeries}
                yAxisFormat={(v) =>
                  timelineMetric === 'cache'
                    ? `${Math.round(v)}%`
                    : timelineMetric === 'spend'
                      ? formatUsd(v)
                      : formatCompactNumber(v)
                }
              />
            </section>

            <section
              className="flex flex-col justify-between rounded-[12px] p-4 sm:p-5 lg:col-span-4"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="m-0 text-[15px] font-semibold">Cache Efficiency</h2>
                <CustomButton variant="ghost" visualSize="xs" onClick={() => setTab('cache')}>
                  <span>Manage Cache</span>
                  <Icon name="chevron-right" size={14} />
                </CustomButton>
              </div>
              <DonutRingChart
                ariaLabel="Prompt cache, server cache, and uncached call distribution"
                centerLabel="calls"
                slices={[
                  {
                    id: 'prompt',
                    label: 'Prompt Cache',
                    value: totals.cacheHits.promptHits,
                    color: 'var(--chart-1)',
                    detail: `${formatCompactNumber(totals.cachedInputTokens)} cached units`,
                  },
                  {
                    id: 'server',
                    label: 'Server Cache',
                    value: totals.cacheHits.serverHits,
                    color: 'var(--chart-2)',
                    detail: `${formatCompactNumber(cache.totalTokensSaved)} units saved`,
                  },
                  {
                    id: 'miss',
                    label: 'Uncached Calls',
                    value: totals.cacheHits.misses,
                    color: 'var(--chart-3)',
                    detail: `P95 ${formatNumber(totals.p95ResponseMs)} ms`,
                  },
                ]}
              />
              <div
                className="mt-4 flex items-center justify-between pt-3 text-[12px]"
                style={{ borderTop: '1px solid var(--border-hairline)', color: 'var(--text-secondary)' }}
              >
                <span>Est. savings from cache</span>
                <span className="font-mono font-semibold tabular-nums" style={{ color: 'var(--success-text)' }}>
                  {formatUsd(totals.costSavedUsd)}
                </span>
              </div>
            </section>
          </div>

          {/* Row 2: Breakdown by Model (6 cols) + Breakdown by Action (6 cols) */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <section
              className="flex flex-col rounded-[12px] p-4 sm:p-5 lg:col-span-6"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="m-0 text-[15px] font-semibold">Usage by Model</h2>
                <SegmentedControl<ModelMetric>
                  ariaLabel="Model breakdown metric"
                  value={modelMetric}
                  onChange={setModelMetric}
                  options={[
                    { value: 'units', label: 'AI Units' },
                    { value: 'cached', label: 'Cached Units' },
                    { value: 'spend', label: 'Net Spend' },
                  ]}
                />
              </div>
              <HorizontalBarChart ariaLabel="Usage breakdown by AI model" items={modelBars} />
            </section>

            <section
              className="flex flex-col rounded-[12px] p-4 sm:p-5 lg:col-span-6"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <h2 className="m-0 text-[15px] font-semibold">Usage by Action</h2>
                  <InfoTooltip
                    label="About action breakdown"
                    content="Splits usage across Live Synthesis, Ask Notes, Polish Notes, and Rebuild Notes."
                  />
                </div>
                <span className="font-mono text-[12px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {formatNumber(totals.aiRequests)} total req
                </span>
              </div>
              <HorizontalBarChart ariaLabel="Usage breakdown by synthesis action" items={actionBars} />
            </section>
          </div>

          {/* Row 3: Top Accounts Preview */}
          <section
            aria-label="Top accounts by AI units"
            className="overflow-hidden rounded-[12px]"
            style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
          >
            <div
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 sm:px-5"
              style={{ borderBottom: '1px solid var(--border-hairline)' }}
            >
              <div>
                <h2 className="m-0 text-[15px] font-semibold">Top Accounts by Usage</h2>
                <p className="m-0 mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  Select any account to inspect timeline, cache footprint, and quotas.
                </p>
              </div>
              <CustomButton variant="outline" visualSize="xs" onClick={() => setTab('users')}>
                <span>View All Accounts</span>
                <Icon name="chevron-right" size={14} />
              </CustomButton>
            </div>
            <div className="divide-y divide-[var(--border-hairline)]">
              {topUsers.length === 0 ? (
                <div className="px-5 py-8 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
                  No account usage recorded for this period.
                </div>
              ) : (
                topUsers.map((row) => (
                  <button
                    key={row.userId}
                    type="button"
                    onClick={() => {
                      void openUserInspector(row.userId);
                    }}
                    className="flex min-h-[56px] w-full cursor-pointer flex-wrap items-center justify-between gap-3 border-0 bg-transparent px-4 py-3 text-left transition-colors hover:bg-[var(--bg-subtle)] sm:px-5"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[13.5px] font-semibold">{row.displayName}</span>
                        <Badge tone="neutral">
                          {row.accessMode === 'hosted'
                            ? 'Hosted'
                            : row.accessMode === 'byok'
                              ? 'Free Personal'
                              : 'Hybrid'}
                        </Badge>
                        {row.monthlyUsage.quotaPct >= 80 ? (
                          <Badge tone={row.monthlyUsage.quotaPct >= 100 ? 'danger' : 'warning'} mono>
                            {row.monthlyUsage.quotaPct}% quota
                          </Badge>
                        ) : null}
                      </div>
                      <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {row.email}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-5 font-mono text-[12px] tabular-nums">
                      <div className="text-right">
                        <div className="font-semibold">{formatCompactNumber(row.period.totalTokens)} units</div>
                        <div style={{ color: 'var(--text-muted)' }}>
                          {row.period.cacheHitRatePct.toFixed(1)}% hit
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="font-semibold">{formatUsd(row.period.netCostUsd)}</div>
                        <div style={{ color: 'var(--success-text)' }}>
                          -{formatUsd(row.period.costSavedUsd)}
                        </div>
                      </div>
                      <Icon name="chevron-right" size={15} />
                    </div>
                  </button>
                ))
              )}
            </div>
          </section>
        </div>
      ) : null}

      {/* TAB 2: BY USER LEADERBOARD */}
      {tab === 'users' ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="w-full sm:max-w-[260px]">
              <CustomInput
                id="usage-users-search"
                label="Search accounts"
                hideLabelVisually
                leadingIcon="search"
                placeholder="Search name, email, or ID..."
                value={userSearch}
                onChange={(e) => {
                  setUserSearch(e.target.value);
                  setUsersPage(1);
                }}
              />
            </div>
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
              <CustomSelect
                id="usage-users-mode"
                ariaLabel="Filter by access mode"
                value={modeFilter}
                onChange={(v) => {
                  setModeFilter(v);
                  setUsersPage(1);
                }}
                options={[
                  { value: 'all', label: 'All modes' },
                  { value: 'hosted', label: 'Keyleaf Hosted' },
                  { value: 'byok', label: 'Free Personal' },
                  { value: 'hybrid', label: 'Hybrid' },
                ]}
              />
              <CustomSelect
                id="usage-users-quota"
                ariaLabel="Filter by quota status"
                value={quotaFilter}
                onChange={(v) => {
                  setQuotaFilter(v as UsageQuotaStatusFilter);
                  setUsersPage(1);
                }}
                options={[
                  { value: 'all', label: 'All quota states' },
                  { value: 'near_quota', label: 'Near quota (>=80%)' },
                  { value: 'over_limit', label: 'Over limit (>=100%)' },
                ]}
              />
              <CustomSelect
                id="usage-users-sort"
                ariaLabel="Sort accounts by usage metric"
                value={sortBy}
                onChange={(v) => {
                  setSortBy(v as UsageUsersSort);
                  setUsersPage(1);
                }}
                options={[
                  { value: 'totalTokens', label: 'Sort: Total AI units' },
                  { value: 'cachedTokens', label: 'Sort: Cached units' },
                  { value: 'cacheHitRate', label: 'Sort: Cache hit rate' },
                  { value: 'cost', label: 'Sort: Est. net spend' },
                  { value: 'requests', label: 'Sort: Requests' },
                  { value: 'storage', label: 'Sort: Audio storage' },
                  { value: 'quotaPct', label: 'Sort: Quota %' },
                ]}
              />
            </div>
          </div>

          <AdminTable
            minWidthClass="min-w-[1040px]"
            columns={USER_LEADERBOARD_COLUMNS}
            isEmpty={!loadingUsers && userRows.length === 0}
            emptyMessage="No account usage records match your filters."
            pagination={usersData?.pagination}
            itemLabel="accounts"
            onPageChange={setUsersPage}
            mobileCards={userRows.map((row) => {
              const userRec = toUserRecord(row);
              return (
                <div key={row.userId} className="flex flex-col gap-3 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-semibold">{row.displayName}</div>
                      <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {row.email}
                      </div>
                    </div>
                    <Badge tone={row.monthlyUsage.quotaPct >= 100 ? 'danger' : row.monthlyUsage.quotaPct >= 80 ? 'warning' : 'success'} mono>
                      {row.monthlyUsage.quotaPct}% quota
                    </Badge>
                  </div>
                  <div
                    className="grid grid-cols-3 gap-2 rounded-[8px] p-2.5 font-mono text-[12px] tabular-nums"
                    style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
                  >
                    <div>
                      <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        AI Units
                      </div>
                      <div>{formatCompactNumber(row.period.totalTokens)}</div>
                    </div>
                    <div>
                      <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Cache Hit
                      </div>
                      <div>{row.period.cacheHitRatePct.toFixed(1)}%</div>
                    </div>
                    <div>
                      <div className="font-sans text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Net Spend
                      </div>
                      <div>{formatUsd(row.period.netCostUsd)}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <CustomButton
                      variant="outline"
                      visualSize="xs"
                      onClick={() => {
                        void openUserInspector(row.userId);
                      }}
                    >
                      Inspect
                    </CustomButton>
                    <CustomButton
                      variant="ghost"
                      visualSize="xs"
                      onClick={() => openEditFromRecord(userRec)}
                    >
                      Edit Quotas
                    </CustomButton>
                    <CustomButton
                      variant="ghost"
                      visualSize="xs"
                      onClick={() => {
                        setResetTarget(userRec);
                        setResetScope('all');
                      }}
                    >
                      Reset
                    </CustomButton>
                    <CustomButton
                      variant="ghost"
                      visualSize="xs"
                      disabled={row.cacheFootprint.activeEntries === 0}
                      onClick={() =>
                        setPurgeDialog({
                          scope: 'user',
                          userId: row.userId,
                          userEmail: row.email,
                        })
                      }
                    >
                      Purge Cache
                    </CustomButton>
                  </div>
                </div>
              );
            })}
          >
            {userRows.map((row) => {
              const userRec = toUserRecord(row);
              return (
                <tr key={row.userId} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                  <td className="max-w-[220px] px-4 py-3.5 align-top">
                    <button
                      type="button"
                      onClick={() => {
                        void openUserInspector(row.userId);
                      }}
                      className="max-w-full cursor-pointer border-0 bg-transparent p-0 text-left"
                    >
                      <div className="truncate font-semibold hover:underline" style={{ color: 'var(--text-primary)' }}>
                        {row.displayName}
                      </div>
                      <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {row.email}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5">
                        <Badge tone="neutral">
                          {row.accessMode === 'hosted'
                            ? 'Hosted'
                            : row.accessMode === 'byok'
                              ? 'Free Personal'
                              : 'Hybrid'}
                        </Badge>
                        <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {shortId(row.userId)}
                        </span>
                      </div>
                    </button>
                  </td>

                  <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                    <div className="font-semibold">{formatCompactNumber(row.period.totalTokens)}</div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      In {formatCompactNumber(row.period.inputTokens)} · Out {formatCompactNumber(row.period.outputTokens)}
                    </div>
                    <div style={{ color: 'var(--text-muted)' }}>
                      Cached {formatCompactNumber(row.period.cachedInputTokens)}
                    </div>
                  </td>

                  <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                    <div className="font-semibold">{row.period.cacheHitRatePct.toFixed(1)}%</div>
                    <div style={{ color: 'var(--success-text)' }}>
                      {formatCompactNumber(row.period.tokensSaved)} saved
                    </div>
                    <div style={{ color: 'var(--text-muted)' }}>
                      {row.cacheFootprint.activeEntries} cached ({formatBytes(row.cacheFootprint.totalBytes)})
                    </div>
                  </td>

                  <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                    <div>{formatNumber(row.period.aiRequests)} req</div>
                    <div style={{ color: row.period.rateLimitedCount > 0 ? 'var(--warning-text)' : 'var(--text-muted)' }}>
                      {formatNumber(row.period.rateLimitedCount)} limited · {formatNumber(row.period.errorCount)} err
                    </div>
                  </td>

                  <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                    <div className="font-semibold">{formatUsd(row.period.netCostUsd)}</div>
                    <div style={{ color: 'var(--success-text)' }}>
                      Saved {formatUsd(row.period.costSavedUsd)}
                    </div>
                  </td>

                  <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                    <div>{formatBytes(row.monthlyUsage.r2StorageUsedBytes)}</div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      {formatCompactNumber(row.period.syncOps)} sync
                    </div>
                  </td>

                  <td className="w-[180px] px-3 py-3.5 align-top">
                    <QuotaMeterBar
                      label="AI Units"
                      used={row.monthlyUsage.tokensUsed}
                      limit={row.quotas.monthlyTokenLimit}
                      usedLabel={formatCompactNumber(row.monthlyUsage.tokensUsed)}
                      limitLabel={formatCompactNumber(row.quotas.monthlyTokenLimit)}
                    />
                  </td>

                  <td className="px-4 py-3.5 align-top">
                    <div className="flex flex-nowrap items-center justify-end gap-0.5">
                      <CustomButton
                        variant="outline"
                        visualSize="xs"
                        className="mr-1"
                        onClick={() => {
                          void openUserInspector(row.userId);
                        }}
                      >
                        Inspect
                      </CustomButton>
                      <CustomTooltip content={`Edit quotas for ${row.displayName}`}>
                        <CustomButton
                          variant="icon"
                          visualSize="xs"
                          aria-label={`Edit quotas for ${row.email}`}
                          onClick={() => openEditFromRecord(userRec)}
                        >
                          <Icon name="sliders" size={14} />
                        </CustomButton>
                      </CustomTooltip>
                      <CustomTooltip content={`Reset monthly quota for ${row.email}`}>
                        <CustomButton
                          variant="icon"
                          visualSize="xs"
                          aria-label={`Reset quota for ${row.email}`}
                          onClick={() => {
                            setResetTarget(userRec);
                            setResetScope('all');
                          }}
                        >
                          <Icon name="rotate-ccw" size={14} />
                        </CustomButton>
                      </CustomTooltip>
                      <CustomTooltip
                        content={
                          row.cacheFootprint.activeEntries === 0
                            ? 'No cached responses for this account'
                            : `Purge cache for ${row.email}`
                        }
                        tapToggle={row.cacheFootprint.activeEntries === 0}
                      >
                        <CustomButton
                          variant="icon"
                          visualSize="xs"
                          disabled={row.cacheFootprint.activeEntries === 0}
                          aria-label={`Purge cache for ${row.email}`}
                          onClick={() =>
                            setPurgeDialog({
                              scope: 'user',
                              userId: row.userId,
                              userEmail: row.email,
                            })
                          }
                        >
                          <Icon name="trash" size={14} />
                        </CustomButton>
                      </CustomTooltip>
                    </div>
                  </td>
                </tr>
              );
            })}
          </AdminTable>
        </div>
      ) : null}

      {/* TAB 3: SERVER CACHE MANAGEMENT */}
      {tab === 'cache' ? (
        <div className="flex flex-col gap-5">
          {/* Cache Policy Form Card */}
          <form
            noValidate
            onSubmit={handleSaveCacheSettings}
            className="rounded-[12px] p-4 sm:p-5"
            style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1.5">
                <h2 className="m-0 text-[15.5px] font-semibold">Server Response Cache Policy</h2>
                <InfoTooltip
                  label="About server response cache"
                  content="Caches repeated text-only Ask, Polish, and Rebuild responses per account to lower spend and speed up replies."
                />
              </div>
              <div className="flex items-center gap-2">
                {isCacheSettingsDirty ? (
                  <>
                    <Badge tone="warning" dot>
                      Unsaved changes
                    </Badge>
                    <CustomButton
                      variant="outline"
                      visualSize="sm"
                      disabled={savingCacheConfig}
                      onClick={() => {
                        setCacheEnabled(sysConfig?.features.responseCacheEnabled !== false);
                        setCacheTtlSec(String(sysConfig?.features.responseCacheTtlSec ?? cache.ttlSec));
                        setCacheConfigError(null);
                      }}
                    >
                      Discard
                    </CustomButton>
                  </>
                ) : null}
                <CustomButton
                  type="submit"
                  variant="primary"
                  visualSize="sm"
                  loading={savingCacheConfig}
                  disabled={!isCacheSettingsDirty && !cacheConfigError}
                >
                  Save Cache Settings
                </CustomButton>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 md:items-end">
              <div
                className="rounded-[10px] p-3.5"
                style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
              >
                <CustomSwitch
                  label="Server Response Cache"
                  description="Serve identical per-user Ask, Polish, and Rebuild requests from cache."
                  checked={cacheEnabled}
                  onCheckedChange={setCacheEnabled}
                />
              </div>
              <CustomInput
                id="cache-ttl-sec"
                label="Default Cache TTL (seconds)"
                helperText="Valid range: 60 to 86,400 seconds (default 3,600s = 1 hour)."
                type="number"
                min={60}
                max={86400}
                monospace
                value={cacheTtlSec}
                onChange={(e) => setCacheTtlSec(e.target.value)}
              />
            </div>

            {cacheConfigError ? (
              <div
                role="alert"
                className="mt-3 rounded-[8px] px-3.5 py-2.5 text-[12.5px]"
                style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
              >
                {cacheConfigError}
              </div>
            ) : null}
          </form>

          {/* Cache Inventory + Runtime Caches */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <section
              className="rounded-[12px] p-4 sm:p-5 lg:col-span-7"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <h2 className="m-0 text-[15px] font-semibold">Runtime & Response Cache Health</h2>
              <div
                className="mt-4 divide-y divide-[var(--border-hairline)] overflow-hidden rounded-[10px]"
                style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold">Server Response Cache</span>
                      <Badge tone={cache.enabled ? 'success' : 'warning'} dot>
                        {cache.enabled ? 'Active' : 'Paused'}
                      </Badge>
                    </div>
                    <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      Tenant-isolated cached notes · TTL {formatNumber(cache.ttlSec)}s
                    </div>
                  </div>
                  <div className="text-right font-mono text-[12px] tabular-nums">
                    <div>
                      {formatNumber(cache.activeEntries)} active · {formatNumber(cache.expiredEntries)} expired
                    </div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      {formatBytes(cache.totalBytes)} · {formatNumber(cache.totalHits)} hits
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold">System Settings Cache</span>
                      <Badge tone="success">
                        {hitRatePct(
                          cache.runtime.systemConfigCache.hits,
                          cache.runtime.systemConfigCache.misses,
                        )}{' '}
                        hit
                      </Badge>
                    </div>
                    <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      Isolate-local config lookup cache (auto-invalidated on save)
                    </div>
                  </div>
                  <div className="text-right font-mono text-[12px] tabular-nums">
                    <div>{formatNumber(cache.runtime.systemConfigCache.hits)} hits</div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      {formatNumber(cache.runtime.systemConfigCache.misses)} misses
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold">Signing Key Cache</span>
                      <Badge tone="success">
                        {hitRatePct(cache.runtime.jwksCache.hits, cache.runtime.jwksCache.misses)}{' '}
                        hit
                      </Badge>
                    </div>
                    <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      In-memory verification keys for fast sign-in validation
                    </div>
                  </div>
                  <div className="text-right font-mono text-[12px] tabular-nums">
                    <div>{formatNumber(cache.runtime.jwksCache.hits)} hits</div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      {formatNumber(cache.runtime.jwksCache.misses)} misses
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <section
              className="flex flex-col justify-between rounded-[12px] p-4 sm:p-5 lg:col-span-5"
              style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
            >
              <div>
                <h2 className="m-0 text-[15px] font-semibold">Cache Maintenance</h2>
                <p className="m-0 mt-1 text-[12.5px] leading-[1.5]" style={{ color: 'var(--text-secondary)' }}>
                  Remove stale entries or clear the entire server response cache after prompt or model updates. Every purge is recorded in the audit log.
                </p>

                <div
                  className="mt-4 grid grid-cols-2 gap-3 rounded-[10px] p-3.5 font-mono text-[12px] tabular-nums"
                  style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
                >
                  <div>
                    <div className="font-sans text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                      Units Saved
                    </div>
                    <div className="mt-0.5 text-[15px] font-semibold">
                      {formatCompactNumber(cache.totalTokensSaved)}
                    </div>
                  </div>
                  <div>
                    <div className="font-sans text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                      Cost Saved
                    </div>
                    <div className="mt-0.5 text-[15px] font-semibold" style={{ color: 'var(--success-text)' }}>
                      {formatUsd(cache.totalCostSavedUsd)}
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
                <CustomButton
                  variant="outline"
                  disabled={cache.expiredEntries === 0}
                  onClick={() => setPurgeDialog({ scope: 'expired' })}
                >
                  <Icon name="rotate-ccw" size={14} />
                  <span>Purge Expired ({formatNumber(cache.expiredEntries)})</span>
                </CustomButton>
                <CustomButton
                  variant="danger-soft"
                  disabled={cache.activeEntries + cache.expiredEntries === 0}
                  onClick={() => setPurgeDialog({ scope: 'all' })}
                >
                  <Icon name="trash" size={14} />
                  <span>Purge All Cache</span>
                </CustomButton>
              </div>
            </section>
          </div>
        </div>
      ) : null}

      {/* Per-User Usage & Cache Inspector Drawer */}
      <UserUsageDrawer
        open={Boolean(inspectingUserId)}
        loading={loadingUserDetail}
        detail={userDetail}
        onClose={() => setInspectingUserId(null)}
        onEditQuotas={openEditFromRecord}
        onResetQuota={(user) => {
          setResetTarget(user);
          setResetScope('all');
        }}
        onPurgeUserCache={(user) =>
          setPurgeDialog({ scope: 'user', userId: user.id, userEmail: user.email })
        }
      />

      {/* Quick Edit Quotas & Mode Dialog */}
      <CustomDialog
        open={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        title={editTarget ? `Edit Quotas: ${editTarget.email}` : 'Edit Account Quotas'}
        maxWidthClass="max-w-[460px]"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setEditTarget(null)} disabled={savingEdit}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={savingEdit}
              onClick={() => {
                const formEl = document.getElementById('usage-edit-quotas-form') as HTMLFormElement | null;
                formEl?.requestSubmit();
              }}
            >
              Save Changes
            </CustomButton>
          </>
        }
      >
        <form id="usage-edit-quotas-form" noValidate onSubmit={handleSaveEditQuotas} className="flex flex-col gap-3.5">
          <CustomSelect
            id="usage-edit-access-mode"
            label="Access Mode"
            value={editAccessMode}
            onChange={(v) => setEditAccessMode(v as UserAccessMode)}
            options={[
              { value: 'hosted', label: 'Keyleaf Hosted' },
              { value: 'byok', label: 'Free Personal' },
              { value: 'hybrid', label: 'Hybrid' },
            ]}
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <CustomInput
              id="usage-edit-req"
              label="Monthly Requests"
              type="number"
              monospace
              value={editReqLimit}
              onChange={(e) => setEditReqLimit(e.target.value)}
            />
            <CustomInput
              id="usage-edit-units"
              label="Monthly AI Units"
              type="number"
              monospace
              value={editUnitLimit}
              onChange={(e) => setEditUnitLimit(e.target.value)}
            />
            <CustomInput
              id="usage-edit-storage"
              label="Storage Cap (GB)"
              type="number"
              step="0.5"
              monospace
              value={editStorageGb}
              onChange={(e) => setEditStorageGb(e.target.value)}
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

      {/* Quick Reset Quota Dialog */}
      <CustomDialog
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title={resetTarget ? `Reset Quota: ${resetTarget.email}` : 'Reset Monthly Usage'}
        maxWidthClass="max-w-[440px]"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setResetTarget(null)} disabled={resetting}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={resetting}
              onClick={() => {
                void handleConfirmResetQuota();
              }}
            >
              Reset Counters
            </CustomButton>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <SegmentedControl<'requests' | 'tokens' | 'all'>
            ariaLabel="Quota reset scope"
            fullWidth
            value={resetScope}
            onChange={setResetScope}
            options={[
              { value: 'requests', label: 'Requests' },
              { value: 'tokens', label: 'AI Units' },
              { value: 'all', label: 'All Usage' },
            ]}
          />
          <CustomInput
            id="usage-reset-reason"
            label="Audit Note (Optional)"
            placeholder="e.g. Monthly courtesy adjustment"
            value={resetReason}
            onChange={(e) => setResetReason(e.target.value)}
          />
        </div>
      </CustomDialog>

      {/* Confirmed Cache Purge Dialog */}
      <CustomAlertDialog
        open={Boolean(purgeDialog)}
        onCancel={() => setPurgeDialog(null)}
        onConfirm={() => {
          void handleConfirmPurge();
        }}
        loading={purging}
        confirmVariant={purgeDialog?.scope === 'expired' ? 'primary' : 'danger'}
        title={
          purgeDialog?.scope === 'expired'
            ? 'Purge expired cache entries?'
            : purgeDialog?.scope === 'user'
              ? 'Purge user response cache?'
              : 'Purge entire server response cache?'
        }
        description={
          purgeDialog?.scope === 'expired'
            ? `Remove ${formatNumber(cache.expiredEntries)} expired entries from server storage.`
            : purgeDialog?.scope === 'user'
              ? `Remove all cached AI responses for ${purgeDialog.userEmail ?? purgeDialog.userId ?? 'this account'}.`
              : `Clear ${formatNumber(cache.activeEntries + cache.expiredEntries)} cached entries (${formatBytes(cache.totalBytes)}) across all accounts. Future repeat requests will re-run upstream synthesis.`
        }
        confirmLabel={
          purgeDialog?.scope === 'expired'
            ? 'Purge Expired'
            : purgeDialog?.scope === 'user'
              ? 'Purge User Cache'
              : 'Purge All Cache'
        }
      />

      <div className="text-right font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
        Updated {formatTimestamp(summary.generatedAt)} UTC
      </div>
    </div>
  );
}
