import { useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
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
  upcoming?: boolean;
}

const STUDIO_TILES: readonly StudioTileConfig[] = [
  {
    tool: 'mindmap',
    icon: 'git-branch',
    labelKey: 'studio.tabMindmap',
    accentBg: 'var(--accent-soft)',
    accentInk: 'var(--accent-text)',
    upcoming: true,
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
    upcoming: true,
  },
  {
    tool: 'report',
    icon: 'file-text',
    labelKey: 'studio.tabReport',
    accentBg: 'var(--bg-subtle)',
    accentInk: 'var(--text-primary)',
    upcoming: true,
  },
];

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

  const resolveTileBadge = (tile: StudioTileConfig): string => {
    if (tile.tool === 'tasks') {
      return openActionCount > 0
        ? t('studio.badgeOpenCount', { count: openActionCount })
        : t('studio.badgeExtract');
    }
    return t('studio.badgeUpcoming');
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
          backgroundColor: open || isStudioOpen ? 'var(--accent-soft)' : 'var(--bg-card)',
          color: open || isStudioOpen ? 'var(--accent-text)' : 'var(--text-primary)',
          border: `1px solid ${open || isStudioOpen ? 'var(--accent-surface-border)' : 'var(--border-hairline)'}`,
        }}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon
            name="sparkles"
            size={14}
            className="shrink-0"
            style={{ color: open || isStudioOpen ? 'var(--accent-text)' : 'var(--text-secondary)' }}
          />
          <span className="truncate">{t('studio.launcherTitle')}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {openActionCount > 0 ? (
            <span
              className="rounded-full px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums"
              style={{
                backgroundColor: open || isStudioOpen ? 'var(--bg-elevated)' : 'var(--bg-subtle)',
                color: open || isStudioOpen ? 'var(--accent-text)' : 'var(--text-secondary)',
              }}
            >
              {openActionCount}
            </span>
          ) : null}
          <Icon
            name="chevron-down"
            size={14}
            className={`shrink-0 motion-safe:transition-transform motion-safe:duration-150 ${open ? 'rotate-180' : ''}`}
            style={{ color: open || isStudioOpen ? 'var(--accent-text)' : 'var(--text-secondary)' }}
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
            {STUDIO_TILES.map((tile) => {
              const isSelected = isStudioOpen && activeTool === tile.tool;
              return (
                <button
                  key={tile.tool}
                  type="button"
                  data-testid={`studio-launcher-tile-${tile.tool}`}
                  onClick={() => {
                    setOpen(false);
                    onSelectTool(tile.tool);
                  }}
                  className="flex min-h-[72px] cursor-pointer flex-col items-start justify-between gap-2 rounded-[11px] p-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: isSelected ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                    border: `1px solid ${isSelected ? 'var(--accent-surface-border)' : 'var(--border-hairline)'}`,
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
                      style={{
                        color:
                          tile.tool === 'tasks' && openActionCount > 0
                            ? 'var(--accent-text)'
                            : 'var(--text-secondary)',
                      }}
                    >
                      {resolveTileBadge(tile)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </Popover>
    </div>
  );
}
