import { useEffect, useState } from 'react';
import { useAdmin } from '../api/AdminContext';
import type { AdminRange, AdminRoutePath, OverviewResponse } from '../api/types';
import {
  AreaLineChart,
  type AreaSeriesConfig,
} from '../components/charts/AreaLineChart';
import { DonutRingChart } from '../components/charts/DonutRingChart';
import { HorizontalBarChart } from '../components/charts/HorizontalBarChart';
import { Sparkline } from '../components/charts/Sparkline';
import { StackedBarChart } from '../components/charts/StackedBarChart';
import { Badge, CustomButton, Icon, InfoTooltip, SegmentedControl } from '../ui';
import {
  formatBytes,
  formatCompactNumber,
  formatDelta,
  formatNumber,
  formatUsd,
} from '../utils/format';

type DailyMetricView = 'usage' | 'lectures' | 'sync';
type ModelMetricView = 'requests' | 'units' | 'cost';

export interface OverviewPageProps {
  onNavigate: (route: AdminRoutePath) => void;
  onDefaultsLoaded?: (fastModelId: string) => void;
}

export function OverviewPage({ onNavigate, onDefaultsLoaded }: OverviewPageProps) {
  const { client, refreshNonce } = useAdmin();
  const [range, setRange] = useState<AdminRange>('30d');
  const [dailyView, setDailyView] = useState<DailyMetricView>('usage');
  const [modelView, setModelView] = useState<ModelMetricView>('requests');
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void client
      .getOverview(range)
      .then((res) => {
        if (!active) return;
        setData(res);
        onDefaultsLoaded?.(res.activeDefaults.fastModelId);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load overview metrics.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, onDefaultsLoaded, range, refreshNonce]);

  if (loading && !data) {
    return (
      <div className="flex flex-col gap-4">
        <div
          className="h-[112px] rounded-[10px]"
          style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
        />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div
            className="h-[300px] rounded-[10px] lg:col-span-8"
            style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
          />
          <div
            className="h-[300px] rounded-[10px] lg:col-span-4"
            style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
          />
        </div>
      </div>
    );
  }

  if (error && !data) {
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
        {error}
      </div>
    );
  }

  if (!data) return null;

  const { kpis, series, activeDefaults, recentAlerts } = data;
  const totalModeUsers =
    series.modeShare.hostedUsers + series.modeShare.byokUsers + series.modeShare.hybridUsers;
  const hostedSharePct =
    totalModeUsers > 0
      ? Math.round(((series.modeShare.hostedUsers + series.modeShare.hybridUsers) / totalModeUsers) * 100)
      : 0;

  const dates = series.dailyUsage.map((d) => d.bucket);
  const dailySeries: AreaSeriesConfig[] =
    dailyView === 'usage'
      ? [
          {
            id: 'aiRequests',
            label: 'AI Requests',
            color: 'var(--chart-1)',
            values: series.dailyUsage.map((d) => d.aiRequests),
            formatValue: (v) => formatNumber(v),
            fillArea: true,
          },
          {
            id: 'activeUsers',
            label: 'Active Users (x10)',
            color: 'var(--chart-2)',
            values: series.dailyUsage.map((d) => d.activeUsers * 10),
            formatValue: (v) => `${formatNumber(v / 10)} users`,
            fillArea: false,
          },
        ]
      : dailyView === 'lectures'
        ? [
            {
              id: 'lectures',
              label: 'Lectures Recorded',
              color: 'var(--chart-2)',
              values: series.dailyUsage.map((d) => d.lecturesRecorded),
              formatValue: (v) => `${formatNumber(v)} lectures`,
              fillArea: true,
            },
            {
              id: 'audioMinutes',
              label: 'Audio Hours',
              color: 'var(--chart-4)',
              values: series.dailyUsage.map((d) => Math.round(d.audioMinutes / 60)),
              formatValue: (v) => `${formatNumber(v)} hrs`,
              fillArea: false,
            },
          ]
        : [
            {
              id: 'syncOps',
              label: 'Cloud Sync Operations',
              color: 'var(--chart-6)',
              values: series.dailyUsage.map((d) => d.syncOps),
              formatValue: (v) => formatNumber(v),
              fillArea: true,
            },
          ];

  const chartColors = [
    'var(--chart-1)',
    'var(--chart-2)',
    'var(--chart-3)',
    'var(--chart-4)',
    'var(--chart-5)',
    'var(--chart-6)',
  ];

  const modelBars = [...series.usageByModel]
    .sort((a, b) =>
      modelView === 'cost'
        ? b.estimatedCostUsd - a.estimatedCostUsd
        : modelView === 'units'
          ? b.totalTokens - a.totalTokens
          : b.requests - a.requests,
    )
    .map((m, idx) => ({
      id: m.modelId,
      label: m.displayName,
      value:
        modelView === 'cost'
          ? m.estimatedCostUsd
          : modelView === 'units'
            ? m.totalTokens
            : m.requests,
      formattedValue:
        modelView === 'cost'
          ? formatUsd(m.estimatedCostUsd)
          : modelView === 'units'
            ? `${formatCompactNumber(m.totalTokens)} units`
            : `${formatNumber(m.requests)} req`,
      secondaryValue:
        modelView === 'cost'
          ? `${formatCompactNumber(m.requests)} req`
          : formatUsd(m.estimatedCostUsd),
      color: chartColors[idx % chartColors.length]!,
      highlight:
        m.modelId === activeDefaults.fastModelId || m.modelId === activeDefaults.deepModelId,
    }));

  const modeTrend = series.modeShare.trend;
  const hostedShareDeltaPct = (() => {
    if (modeTrend.length < 2) return 0;
    const first = modeTrend[0]!;
    const last = modeTrend[modeTrend.length - 1]!;
    const firstTotal = first.hostedRequests + first.byokSessions;
    const lastTotal = last.hostedRequests + last.byokSessions;
    if (firstTotal <= 0 || lastTotal <= 0) return 0;
    const firstShare = (first.hostedRequests / firstTotal) * 100;
    const lastShare = (last.hostedRequests / lastTotal) * 100;
    return Number((lastShare - firstShare).toFixed(1));
  })();

  const kpiCells = [
    {
      label: 'Active / Total Users',
      value: `${formatNumber(kpis.activeUsers)}`,
      sub: `of ${formatNumber(kpis.totalUsers)} total`,
      delta: kpis.activeUsersDeltaPct,
      goodWhenPositive: true,
      spark: series.dailyUsage.slice(-14).map((d) => d.activeUsers),
      color: 'var(--chart-1)',
    },
    {
      label: 'Lectures Recorded',
      value: formatNumber(kpis.lecturesRecorded),
      sub: `in last ${range}`,
      delta: kpis.lecturesDeltaPct,
      goodWhenPositive: true,
      spark: series.dailyUsage.slice(-14).map((d) => d.lecturesRecorded),
      color: 'var(--chart-2)',
    },
    {
      label: 'AI Requests & Est. Spend',
      value: formatCompactNumber(kpis.aiRequests),
      sub: `${formatUsd(kpis.estimatedAiCostUsd)} est. spend`,
      delta: kpis.estimatedCostDeltaPct,
      goodWhenPositive: false,
      spark: series.dailyUsage.slice(-14).map((d) => d.aiRequests),
      color: 'var(--chart-4)',
    },
    {
      label: 'Audio Storage',
      tooltip: 'Stored lecture recordings in cloud object storage. Unreferenced files have no linked lecture.',
      value: formatBytes(kpis.r2StorageBytes),
      sub:
        kpis.orphanAudioCount > 0
          ? `${formatNumber(kpis.audioObjectCount)} files · ${kpis.orphanAudioCount} unreferenced`
          : `${formatNumber(kpis.audioObjectCount)} stored files`,
      delta: kpis.storageDeltaPct,
      goodWhenPositive: false,
      spark: series.storageGrowth.slice(-14).map((d) => d.cumulativeBytes),
      color: 'var(--chart-6)',
    },
    {
      label: 'Error & Limit Rate',
      tooltip: 'Share of failed or rate-limited calls and 95th-percentile server response time (P95).',
      value: `${kpis.errorRatePct.toFixed(2)}%`,
      sub: `P95 ${formatNumber(kpis.p95ResponseMs)} ms · ${formatNumber(kpis.rateLimitedCount)} limited`,
      delta: kpis.errorRateDeltaPct,
      goodWhenPositive: false,
      spark: series.errorBreakdown.timeline
        .slice(-14)
        .map((d) => d.rateLimited429 + d.server5xx + d.auth401),
      color: 'var(--chart-3)',
    },
    {
      label: 'Hosted vs Free Personal',
      tooltip: 'Active account share using Keyleaf Hosted synthesis versus their own personal service.',
      value: `${hostedSharePct}% Hosted`,
      sub: `${100 - hostedSharePct}% Free Personal Service`,
      delta: hostedShareDeltaPct,
      goodWhenPositive: true,
      spark: series.modeShare.trend.map((d) => d.hostedRequests),
      color: 'var(--chart-2)',
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      {/* Control bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
          <span style={{ color: 'var(--text-secondary)' }}>Active defaults:</span>
          <Badge tone="accent" mono>
            Fast: {activeDefaults.fastModelId}
          </Badge>
          <Badge tone="neutral" mono>
            Deep: {activeDefaults.deepModelId}
          </Badge>
          <Badge tone="success">
            {activeDefaults.enabledModelCount} models enabled
          </Badge>
        </div>

        <SegmentedControl<AdminRange>
          ariaLabel="Time range"
          value={range}
          onChange={setRange}
          options={[
            { value: '7d', label: '7 days' },
            { value: '30d', label: '30 days' },
            { value: '90d', label: '90 days' },
          ]}
        />
      </div>

      {/* Architectural 6-metric Hairline KPI Ledger Strip */}
      <section
        aria-label="Key operational metrics"
        className="grid grid-cols-1 gap-px overflow-hidden rounded-[10px] sm:grid-cols-2 xl:grid-cols-3"
        style={{
          backgroundColor: 'var(--border-hairline)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        {kpiCells.map((cell) => {
          const isPositive = cell.delta >= 0;
          const isGood = cell.goodWhenPositive ? isPositive : !isPositive;
          return (
            <div
              key={cell.label}
              className="flex flex-col justify-between gap-3 p-4"
              style={{
                backgroundColor: 'var(--bg-card)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span className="truncate">{cell.label}</span>
                  {'tooltip' in cell && cell.tooltip ? (
                    <InfoTooltip label={`About ${cell.label}`} content={cell.tooltip} />
                  ) : null}
                </span>
                <Badge tone={isGood ? 'success' : 'warning'} mono>
                  {formatDelta(cell.delta)}
                </Badge>
              </div>
              <div className="flex items-end justify-between gap-3">
                <div className="min-w-0">
                  <div
                    className="font-mono text-[24px] font-semibold leading-[1.15] tracking-[-0.02em] tabular-nums"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {cell.value}
                  </div>
                  <div
                    className="mt-1 truncate text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {cell.sub}
                  </div>
                </div>
                <Sparkline
                  values={cell.spark}
                  color={cell.color}
                  label={`${cell.label} recent trend`}
                />
              </div>
            </div>
          );
        })}
      </section>

      {/* Row 1: Daily Active Usage & AI Requests (8 cols) + Service Mode Share Donut (4 cols) */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <section
          className="flex flex-col rounded-[10px] p-4 lg:col-span-8"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="m-0 text-[15px] font-semibold leading-[1.3] text-balance">
                Daily Active Usage & AI Requests
              </h2>
              <InfoTooltip
                label="About daily usage scaling"
                content="Active Users series is scaled x10 so it reads clearly alongside daily AI request volume."
              />
            </div>
            <SegmentedControl<DailyMetricView>
              ariaLabel="Daily usage series"
              value={dailyView}
              onChange={setDailyView}
              options={[
                { value: 'usage', label: 'Requests & Users' },
                { value: 'lectures', label: 'Lectures' },
                { value: 'sync', label: 'Sync Ops' },
              ]}
            />
          </div>
          <AreaLineChart
            ariaLabel="Daily active usage and AI requests over time"
            dates={dates}
            series={dailySeries}
            yAxisFormat={(v) => formatCompactNumber(v)}
          />
        </section>

        <section
          className="flex flex-col justify-between rounded-[10px] p-4 lg:col-span-4"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-3 flex items-center gap-1.5">
            <h2 className="m-0 text-[15px] font-semibold leading-[1.3] text-balance">
              Hosted Server vs Free Personal Mode
            </h2>
            <InfoTooltip
              label="About service modes"
              content="Hosted runs on Keyleaf servers. Free Personal lets users attach their own access key. Hybrid uses both."
            />
          </div>

          <DonutRingChart
            ariaLabel="Hosted Server versus Free Personal Service account share"
            centerLabel="accounts"
            slices={[
              {
                id: 'hosted',
                label: 'Keyleaf Hosted',
                value: series.modeShare.hostedUsers,
                color: 'var(--chart-1)',
                detail: `${formatCompactNumber(series.modeShare.hostedRequests)} requests`,
              },
              {
                id: 'byok',
                label: 'Free Personal',
                value: series.modeShare.byokUsers,
                color: 'var(--chart-2)',
                detail: `${formatNumber(series.modeShare.byokReportedSessions)} sessions`,
              },
              {
                id: 'hybrid',
                label: 'Hybrid',
                value: series.modeShare.hybridUsers,
                color: 'var(--chart-4)',
                detail: 'Uses both modes',
              },
            ]}
          />

          <div
            className="mt-4 flex items-center justify-between pt-3 text-[12px]"
            style={{
              borderTop: '1px solid var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <span>Free personal service enabled</span>
            <CustomButton
              variant="ghost"
              visualSize="xs"
              onClick={() => onNavigate('/system')}
            >
              <span>Configure</span>
              <Icon name="chevron-right" size={14} />
            </CustomButton>
          </div>
        </section>
      </div>

      {/* Row 2: Requests & Cost by Model (7 cols) + Audio Storage Growth (5 cols) */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <section
          className="flex flex-col rounded-[10px] p-4 lg:col-span-7"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="m-0 text-[15px] font-semibold leading-[1.3] text-balance">
                Requests & Estimated Spend by Model
              </h2>
              <InfoTooltip
                label="About model usage units"
                content="Usage Units measure total input and output AI units processed by each model. Select a row to manage it."
              />
            </div>
            <SegmentedControl<ModelMetricView>
              ariaLabel="Model chart metric"
              value={modelView}
              onChange={setModelView}
              options={[
                { value: 'requests', label: 'Requests' },
                { value: 'units', label: 'Usage Units' },
                { value: 'cost', label: 'Est. Spend' },
              ]}
            />
          </div>

          <HorizontalBarChart
            ariaLabel="Requests and estimated spend by AI model"
            items={modelBars}
            onSelectItem={() => onNavigate('/models')}
          />
        </section>

        <section
          className="flex flex-col rounded-[10px] p-4 lg:col-span-5"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="m-0 text-[15px] font-semibold leading-[1.3] text-balance">
              Audio Storage Growth
            </h2>
            <CustomButton
              variant="ghost"
              visualSize="xs"
              onClick={() => onNavigate('/content')}
            >
              <span>Inspect</span>
              <Icon name="chevron-right" size={14} />
            </CustomButton>
          </div>

          <AreaLineChart
            ariaLabel="Audio storage growth over time"
            dates={series.storageGrowth.map((p) => p.bucket)}
            series={[
              {
                id: 'cumulativeBytes',
                label: 'Total Stored',
                color: 'var(--chart-6)',
                values: series.storageGrowth.map((p) => p.cumulativeBytes),
                formatValue: (v) => formatBytes(v),
                fillArea: true,
              },
            ]}
            barOverlay={{
              label: 'Daily Added',
              color: 'var(--chart-2)',
              values: series.storageGrowth.map((p) => p.addedBytes),
              formatValue: (v) => formatBytes(v),
            }}
            height={214}
            yAxisFormat={(v) => formatBytes(v)}
          />
        </section>
      </div>

      {/* Row 3: Request Outcomes & Error Breakdown (7 cols) + Operational Alerts Panel (5 cols) */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <section
          className="flex flex-col rounded-[10px] p-4 lg:col-span-7"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="m-0 text-[15px] font-semibold leading-[1.3] text-balance">
                Request Outcomes & Error Breakdown
              </h2>
              <InfoTooltip
                label="About outcome categories"
                content="Tracks rate-limited (429), invalid client (4xx), sign-in denied, and server (5xx) responses."
              />
            </div>
            <CustomButton
              variant="ghost"
              visualSize="xs"
              onClick={() => onNavigate('/system')}
            >
              <span>Error Feed</span>
              <Icon name="chevron-right" size={14} />
            </CustomButton>
          </div>

          <StackedBarChart
            ariaLabel="Daily request outcomes and error breakdown"
            series={[
              { id: 'rateLimited429', label: 'Rate Limited (429)', color: 'var(--chart-3)' },
              { id: 'client4xx', label: 'Invalid Request (4xx)', color: 'var(--chart-1)' },
              { id: 'auth401', label: 'Sign-in Denied', color: 'var(--chart-4)' },
              { id: 'server5xx', label: 'Service Error (5xx)', color: 'var(--danger)' },
            ]}
            points={series.errorBreakdown.timeline.map((p) => ({
              date: p.bucket,
              values: {
                rateLimited429: p.rateLimited429,
                client4xx: p.client4xx,
                auth401: p.auth401,
                server5xx: p.server5xx,
              },
            }))}
          />
        </section>

        <section
          aria-label="Operational alerts"
          className="flex flex-col rounded-[10px] p-4 lg:col-span-5"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="m-0 text-[15px] font-semibold leading-[1.3] text-balance">
              Operational Alerts
            </h2>
            <Badge tone={recentAlerts.length > 0 ? 'warning' : 'success'} mono>
              {recentAlerts.length}
            </Badge>
          </div>

          {recentAlerts.length === 0 ? (
            <div
              className="flex flex-1 flex-col items-center justify-center rounded-[8px] p-6 text-center"
              style={{ backgroundColor: 'var(--bg-subtle)' }}
            >
              <span style={{ color: 'var(--success-text)' }}>
                <Icon name="check-circle" size={24} />
              </span>
              <div className="mt-2 text-[13.5px] font-medium">All clear</div>
              <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                No active alerts.
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {recentAlerts.map((alert) => {
                const tone =
                  alert.severity === 'danger'
                    ? 'danger'
                    : alert.severity === 'warning'
                      ? 'warning'
                      : 'accent';
                return (
                  <button
                    key={alert.id}
                    type="button"
                    onClick={() => onNavigate(alert.route)}
                    className="flex min-h-[44px] w-full cursor-pointer items-start justify-between gap-3 rounded-[8px] p-3 text-left transition-colors hover:bg-[var(--bg-subtle)]"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <Badge tone={tone} dot>
                          {alert.severity === 'danger'
                            ? 'Action required'
                            : alert.severity === 'warning'
                              ? 'Attention'
                              : 'Advisory'}
                        </Badge>
                        {alert.metricLabel ? (
                          <span
                            className="font-mono text-[11.5px] tabular-nums"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {alert.metricLabel}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1.5 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                        {alert.title}
                      </div>
                      <div className="mt-0.5 text-[12px] leading-[1.4]" style={{ color: 'var(--text-secondary)' }}>
                        {alert.detail}
                      </div>
                    </div>
                    <span className="mt-1 shrink-0" style={{ color: 'var(--text-muted)' }}>
                      <Icon name="chevron-right" size={16} />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
