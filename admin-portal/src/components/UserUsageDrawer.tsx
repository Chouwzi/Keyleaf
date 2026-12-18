import { useState } from 'react';
import type {
  AdminUserRecord,
  UsageActionKind,
  UsageUserDetailResponse,
} from '../api/types';
import { AreaLineChart, type AreaSeriesConfig } from './charts/AreaLineChart';
import { HorizontalBarChart } from './charts/HorizontalBarChart';
import {
  Badge,
  CustomButton,
  Icon,
  QuotaMeterBar,
  SegmentedControl,
  SlideOverDrawer,
} from '../ui';
import {
  formatBytes,
  formatCompactNumber,
  formatDurationMs,
  formatNumber,
  formatTimestamp,
  formatUsd,
} from '../utils/format';

type UserChartMode = 'units' | 'requests' | 'spend';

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
];

export interface UserUsageDrawerProps {
  open: boolean;
  loading: boolean;
  detail: UsageUserDetailResponse | null;
  onClose: () => void;
  onEditQuotas: (user: AdminUserRecord) => void;
  onResetQuota: (user: AdminUserRecord) => void;
  onPurgeUserCache: (user: AdminUserRecord) => void;
}

export function UserUsageDrawer({
  open,
  loading,
  detail,
  onClose,
  onEditQuotas,
  onResetQuota,
  onPurgeUserCache,
}: UserUsageDrawerProps) {
  const [chartMode, setChartMode] = useState<UserChartMode>('units');

  const dates = detail?.timeline.map((p) => p.bucket) ?? [];
  const series: AreaSeriesConfig[] = detail
    ? chartMode === 'units'
      ? [
          {
            id: 'input',
            label: 'Input Units',
            color: 'var(--chart-1)',
            values: detail.timeline.map((p) => p.inputTokens),
            formatValue: (v) => `${formatCompactNumber(v)} in`,
            fillArea: true,
          },
          {
            id: 'output',
            label: 'Output Units',
            color: 'var(--chart-4)',
            values: detail.timeline.map((p) => p.outputTokens + p.thoughtTokens),
            formatValue: (v) => `${formatCompactNumber(v)} out`,
            fillArea: false,
          },
          {
            id: 'cached',
            label: 'Cached Units',
            color: 'var(--chart-2)',
            values: detail.timeline.map((p) => p.cachedInputTokens),
            formatValue: (v) => `${formatCompactNumber(v)} cached`,
            fillArea: false,
          },
        ]
      : chartMode === 'requests'
        ? [
            {
              id: 'requests',
              label: 'AI Requests',
              color: 'var(--chart-1)',
              values: detail.timeline.map((p) => p.aiRequests),
              formatValue: (v) => `${formatNumber(v)} req`,
              fillArea: true,
            },
            {
              id: 'hits',
              label: 'Cache Hits',
              color: 'var(--chart-2)',
              values: detail.timeline.map((p) => p.promptHits + p.serverHits),
              formatValue: (v) => `${formatNumber(v)} hits`,
              fillArea: false,
            },
          ]
        : [
            {
              id: 'netSpend',
              label: 'Est. Net Spend',
              color: 'var(--chart-1)',
              values: detail.timeline.map((p) => p.netCostUsd),
              formatValue: (v) => formatUsd(v),
              fillArea: true,
            },
            {
              id: 'saved',
              label: 'Cache Savings',
              color: 'var(--chart-2)',
              values: detail.timeline.map((p) => p.costSavedUsd),
              formatValue: (v) => `${formatUsd(v)} saved`,
              fillArea: false,
            },
          ]
    : [];

  return (
    <SlideOverDrawer
      open={open}
      onClose={onClose}
      title={detail?.user.displayName ?? 'Account Usage & Cache'}
      subtitle={detail ? `${detail.user.email} · ${detail.range}` : undefined}
      widthClass="max-w-[520px]"
      footer={
        detail ? (
          <>
            <CustomButton
              variant="danger-soft"
              disabled={detail.cacheFootprint.activeEntries === 0}
              onClick={() => onPurgeUserCache(detail.user)}
            >
              <Icon name="trash" size={14} />
              <span>Purge User Cache</span>
            </CustomButton>
            <CustomButton variant="outline" onClick={() => onResetQuota(detail.user)}>
              Reset Quota
            </CustomButton>
            <CustomButton variant="primary" onClick={() => onEditQuotas(detail.user)}>
              Edit Quotas
            </CustomButton>
          </>
        ) : null
      }
    >
      {loading || !detail ? (
        <div className="py-10 text-center text-[13px]" style={{ color: 'var(--text-secondary)' }}>
          Loading account usage and cache breakdown...
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={detail.user.status === 'active' ? 'success' : 'danger'} dot>
              {detail.user.status === 'active' ? 'Active' : 'Suspended'}
            </Badge>
            <Badge tone={detail.user.role === 'admin' ? 'accent' : 'neutral'}>
              {detail.user.role === 'admin' ? 'Administrator' : 'Standard User'}
            </Badge>
            <Badge tone="neutral">
              {detail.user.accessMode === 'hosted'
                ? 'Keyleaf Hosted'
                : detail.user.accessMode === 'byok'
                  ? 'Free Personal'
                  : 'Hybrid'}
            </Badge>
          </div>

          {/* 4-cell period summary */}
          <div
            className="grid grid-cols-2 gap-px overflow-hidden rounded-[10px]"
            style={{
              backgroundColor: 'var(--border-hairline)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
              <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                Total AI Units
              </div>
              <div className="mt-1 font-mono text-[16px] font-semibold tabular-nums">
                {formatCompactNumber(detail.period.totalTokens)}
              </div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                In {formatCompactNumber(detail.period.inputTokens)} · Out{' '}
                {formatCompactNumber(detail.period.outputTokens)} · Think{' '}
                {formatCompactNumber(detail.period.thoughtTokens)}
              </div>
            </div>
            <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
              <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                Cache Hit Rate
              </div>
              <div className="mt-1 font-mono text-[16px] font-semibold tabular-nums">
                {detail.period.cacheHitRatePct.toFixed(1)}%
              </div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {formatCompactNumber(detail.period.tokensSaved)} units saved
              </div>
            </div>
            <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
              <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                Est. Net Spend
              </div>
              <div className="mt-1 font-mono text-[16px] font-semibold tabular-nums">
                {formatUsd(detail.period.netCostUsd)}
              </div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--success-text)' }}>
                Gross {formatUsd(detail.period.grossCostUsd)} · Saved {formatUsd(detail.period.costSavedUsd)}
              </div>
            </div>
            <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
              <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                Server Cache
              </div>
              <div className="mt-1 font-mono text-[16px] font-semibold tabular-nums">
                {formatNumber(detail.cacheFootprint.activeEntries)} entries
              </div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {formatBytes(detail.cacheFootprint.totalBytes)} · {formatNumber(detail.cacheFootprint.totalHits)} hits
              </div>
            </div>
          </div>

          {/* Interactive timeline */}
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="m-0 text-[13.5px] font-semibold">Activity Timeline</h3>
              <SegmentedControl<UserChartMode>
                ariaLabel="Account chart metric"
                size="sm"
                value={chartMode}
                onChange={setChartMode}
                options={[
                  { value: 'units', label: 'AI Units' },
                  { value: 'requests', label: 'Requests' },
                  { value: 'spend', label: 'Spend' },
                ]}
              />
            </div>
            <div
              className="rounded-[9px] p-3"
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <AreaLineChart
                ariaLabel="Account AI units, cache, and spend timeline"
                dates={dates}
                series={series}
                height={176}
                yAxisFormat={(v) =>
                  chartMode === 'spend' ? formatUsd(v) : formatCompactNumber(v)
                }
              />
            </div>
          </div>

          {/* Platform load pills */}
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <Badge tone="neutral" mono>
              {formatNumber(detail.period.syncOps)} Sync Ops
            </Badge>
            <Badge tone="neutral" mono>
              {formatBytes(detail.period.audioUploadBytes)} Audio Uploaded
            </Badge>
            <Badge tone={detail.period.rateLimitedCount > 0 ? 'warning' : 'neutral'} mono>
              {formatNumber(detail.period.rateLimitedCount)} Rate-Limited
            </Badge>
            <Badge tone={detail.period.errorCount > 0 ? 'danger' : 'neutral'} mono>
              {formatNumber(detail.period.errorCount)} Errors
            </Badge>
          </div>

          {/* Model breakdown */}
          {detail.byModel.length > 0 ? (
            <div>
              <h3 className="m-0 mb-2 text-[13.5px] font-semibold">Usage by Model</h3>
              <HorizontalBarChart
                ariaLabel="Account AI units by model"
                items={detail.byModel.map((m, idx) => ({
                  id: m.modelId,
                  label: m.displayName,
                  value: m.totalTokens,
                  formattedValue: `${formatCompactNumber(m.totalTokens)} units`,
                  secondaryValue: `${formatUsd(m.netCostUsd)} · ${m.hitRatePct.toFixed(0)}% hit`,
                  color: CHART_COLORS[idx % CHART_COLORS.length]!,
                }))}
              />
            </div>
          ) : null}

          {/* Action breakdown */}
          {detail.byAction.length > 0 ? (
            <div>
              <h3 className="m-0 mb-2 text-[13.5px] font-semibold">Usage by Action</h3>
              <div
                className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-[9px]"
                style={{
                  backgroundColor: 'var(--bg-sidebar)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                {detail.byAction.map((row) => (
                  <div
                    key={row.action}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-[12.5px]"
                  >
                    <div className="min-w-0">
                      <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        {ACTION_LABELS[row.action]}
                      </div>
                      <div className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        {formatNumber(row.requests)} req · {row.hitRatePct.toFixed(1)}% hit
                      </div>
                    </div>
                    <div className="text-right font-mono text-[12px] tabular-nums">
                      <div>{formatCompactNumber(row.totalTokens)} units</div>
                      <div style={{ color: 'var(--text-secondary)' }}>{formatUsd(row.netCostUsd)}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* Monthly Quota Utilization */}
          <div>
            <h3 className="m-0 mb-2 text-[13.5px] font-semibold">Monthly Quota Utilization</h3>
            <div
              className="flex flex-col gap-3 rounded-[9px] p-3.5"
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <QuotaMeterBar
                label="Monthly Requests"
                used={detail.user.usage.monthlyRequestsUsed}
                limit={detail.user.quotas.monthlyRequestLimit}
                usedLabel={formatNumber(detail.user.usage.monthlyRequestsUsed)}
                limitLabel={formatNumber(detail.user.quotas.monthlyRequestLimit)}
              />
              <QuotaMeterBar
                label="Monthly AI Units"
                used={detail.user.usage.monthlyTokensUsed}
                limit={detail.user.quotas.monthlyTokenLimit}
                usedLabel={formatCompactNumber(detail.user.usage.monthlyTokensUsed)}
                limitLabel={formatCompactNumber(detail.user.quotas.monthlyTokenLimit)}
              />
              <QuotaMeterBar
                label="Audio Storage"
                used={detail.user.usage.r2StorageUsedBytes}
                limit={detail.user.quotas.r2StorageLimitBytes}
                usedLabel={formatBytes(detail.user.usage.r2StorageUsedBytes)}
                limitLabel={formatBytes(detail.user.quotas.r2StorageLimitBytes)}
              />
            </div>
          </div>

          {/* Recent Lectures */}
          {detail.recentLectures.length > 0 ? (
            <div>
              <h3 className="m-0 mb-2 text-[13.5px] font-semibold">Recent Lectures</h3>
              <div className="flex flex-col gap-2">
                {detail.recentLectures.slice(0, 4).map((lec) => (
                  <div
                    key={lec.id}
                    className="rounded-[8px] p-3 text-[12.5px]"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <div className="font-medium">{lec.title}</div>
                    <div
                      className="mt-0.5 flex items-center justify-between text-[11.5px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <span>{lec.courseTitle}</span>
                      <span className="font-mono tabular-nums">
                        {formatDurationMs(lec.durationMs)} · {formatTimestamp(lec.updatedAt)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </SlideOverDrawer>
  );
}
