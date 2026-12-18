import { useId, useRef, useState } from 'react';
import { useI18n, type TranslationKey } from '../../i18n';
import type { StudioScopeSummary } from '../../shared/studioArtifactTypes';
import type { PostSessionTool } from '../../shared/workspaceIntents';
import { Icon, Popover, type IconName } from '../../ui-primitives';

export type StudioLauncherPopoverProps = Readonly<{
  summary?: StudioScopeSummary | null;
  activeTool?: PostSessionTool | null;
  isStudioOpen?: boolean;
  onSelectTool: (tool: PostSessionTool) => void;
}>;

interface StudioTileConfig {
  tool: PostSessionTool;
  icon: IconName;
  labelKey: 'studio.tabMindmap' | 'studio.tabTasks' | 'studio.tabPractice' | 'studio.tabReport';
  accentBg: string;
  accentInk: string;
}

const STUDIO_TILES: readonly StudioTileConfig[] = [
  {
    tool: 'mindmap',
    icon: 'git-branch',
    labelKey: 'studio.tabMindmap',
    accentBg: 'var(--accent-soft)',
    accentInk: 'var(--accent-text)',
  },
  {
    tool: 'tasks',
    icon: 'check-circle',
    labelKey: 'studio.tabTasks',
    accentBg: 'var(--success-soft)',
    accentInk: 'var(--success-text)',
  },
  {
    tool: 'practice',
    icon: 'layers',
    labelKey: 'studio.tabPractice',
    accentBg: 'var(--warning-bg)',
    accentInk: 'var(--warning-text)',
  },
  {
    tool: 'report',
    icon: 'file-text',
    labelKey: 'studio.tabReport',
    accentBg: 'var(--bg-subtle)',
    accentInk: 'var(--text-primary)',
  },
];

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

function resolveTileBadge(
  tool: PostSessionTool,
  summary: StudioScopeSummary | null,
  t: TranslateFn,
): string {
  const mindmapCount = summary?.mindmapCount ?? 0;
  const openActionCount = summary?.openActionCount ?? 0;
  const dueFlashcardCount = summary?.dueFlashcardCount ?? 0;
  const quizCount = summary?.quizCount ?? 0;
  const reportCount = summary?.reportCount ?? 0;

  if (tool === 'mindmap') {
    if (mindmapCount > 0) return t('studio.badgeMapsCount', { count: mindmapCount });
    return t('studio.badgeCreate');
  }
  if (tool === 'tasks') {
    if (openActionCount > 0) return t('studio.badgeOpenCount', { count: openActionCount });
    return t('studio.badgeExtract');
  }
  if (tool === 'practice') {
    if (dueFlashcardCount > 0) return t('studio.badgeDueCount', { count: dueFlashcardCount });
    if (quizCount > 0) return t('studio.badgeQuizCount', { count: quizCount });
    return t('studio.badgeCreate');
  }
  if (reportCount > 0) return t('studio.badgeSavedCount', { count: reportCount });
  return t('studio.badgeCreate');
}

function hasActiveBadgeCount(tool: PostSessionTool, summary: StudioScopeSummary | null): boolean {
  if (!summary) return false;
  if (tool === 'mindmap') return summary.mindmapCount > 0;
  if (tool === 'tasks') return summary.openActionCount > 0;
  if (tool === 'practice') return summary.dueFlashcardCount > 0 || summary.quizCount > 0;
  return summary.reportCount > 0;
}

function resolveTriggerColors(highlighted: boolean) {
  if (highlighted) {
    return {
      bg: 'var(--accent-soft)',
      text: 'var(--accent-text)',
      border: 'var(--accent-surface-border)',
      icon: 'var(--accent-text)',
      pillBg: 'var(--bg-elevated)',
      pillText: 'var(--accent-text)',
    };
  }
  return {
    bg: 'var(--bg-card)',
    text: 'var(--text-primary)',
    border: 'var(--border-hairline)',
    icon: 'var(--text-secondary)',
    pillBg: 'var(--bg-subtle)',
    pillText: 'var(--text-secondary)',
  };
}

interface StudioLauncherTileProps {
  tile: StudioTileConfig;
  summary: StudioScopeSummary | null;
  isSelected: boolean;
  onSelect: (tool: PostSessionTool) => void;
}

function StudioLauncherTile({
  tile,
  summary,
  isSelected,
  onSelect,
}: Readonly<StudioLauncherTileProps>) {
  const { t } = useI18n();
  const badgeText = resolveTileBadge(tile.tool, summary, t);
  const badgeColor = hasActiveBadgeCount(tile.tool, summary)
    ? 'var(--accent-text)'
    : 'var(--text-secondary)';
  const tileBg = isSelected ? 'var(--accent-soft)' : 'var(--bg-canvas)';
  const tileBorder = isSelected ? 'var(--accent-surface-border)' : 'var(--border-hairline)';

  return (
    <button
      type="button"
      data-testid={`studio-launcher-tile-${tile.tool}`}
      onClick={() => onSelect(tile.tool)}
      className="flex min-h-[72px] cursor-pointer flex-col items-start justify-between gap-2 rounded-[11px] p-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
      style={{
        backgroundColor: tileBg,
        border: `1px solid ${tileBorder}`,
        color: 'var(--text-primary)',
      }}
    >
      <span
        className="inline-flex size-7 items-center justify-center rounded-[8px]"
        style={{
          backgroundColor: tile.accentBg,
          color: tile.accentInk,
        }}
      >
        <Icon name={tile.icon} size={15} />
      </span>
      <div className="flex w-full min-w-0 flex-col gap-0.5">
        <span className="truncate text-[12.5px] font-semibold leading-tight">
          {t(tile.labelKey)}
        </span>
        <span
          className="truncate text-[11px] font-medium tabular-nums"
          style={{ color: badgeColor }}
        >
          {badgeText}
        </span>
      </div>
    </button>
  );
}

/**
 * Single 44px sticky Note-Tool tile for DesktopStudioRail opening a serene 2x2
 * Study Studio Popover (preserving Card 2 >= 348px vertical height budget).
 */
export function StudioLauncherPopover({
  summary = null,
  activeTool = null,
  isStudioOpen = false,
  onSelectTool,
}: StudioLauncherPopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  const openActionCount = summary?.openActionCount ?? 0;
  const triggerColors = resolveTriggerColors(open || isStudioOpen);

  const handleSelectTile = (tool: PostSessionTool) => {
    setOpen(false);
    onSelectTool(tool);
  };

  return (
    <div className="min-w-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="studio-launcher-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-1.5 rounded-[12px] px-2.5 text-left text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: triggerColors.bg,
          color: triggerColors.text,
          border: `1px solid ${triggerColors.border}`,
        }}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon
            name="sparkles"
            size={14}
            className="shrink-0"
            style={{ color: triggerColors.icon }}
          />
          <span className="truncate">{t('studio.launcherTitle')}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {openActionCount > 0 ? (
            <span
              className="rounded-full px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums"
              style={{
                backgroundColor: triggerColors.pillBg,
                color: triggerColors.pillText,
              }}
            >
              {openActionCount}
            </span>
          ) : null}
          <Icon
            name="chevron-down"
            size={14}
            className={`shrink-0 motion-safe:transition-transform motion-safe:duration-150 ${open ? 'rotate-180' : ''}`}
            style={{ color: triggerColors.icon }}
          />
        </span>
      </button>

      <Popover
        id={popoverId}
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        ariaLabel={t('studio.launcherTitle')}
        align="end"
        placement="bottom"
        focusFirst
        className="w-[312px] p-3"
      >
        <div data-testid="studio-launcher-popover" className="flex flex-col gap-2.5">
          <div className="px-0.5">
            <p
              className="m-0 text-[13px] font-semibold tracking-[-0.01em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('studio.launcherTitle')}
            </p>
            <p
              className="m-0 mt-0.5 text-[12px] leading-[1.4]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('studio.launcherSubtitle')}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {STUDIO_TILES.map((tile) => (
              <StudioLauncherTile
                key={tile.tool}
                tile={tile}
                summary={summary}
                isSelected={isStudioOpen && activeTool === tile.tool}
                onSelect={handleSelectTile}
              />
            ))}
          </div>
        </div>
      </Popover>
    </div>
  );
}
