import { useRef, useState } from 'react';
import type { MindmapBranchAction } from '../../../bridge-client';
import { useI18n, type TranslationKey } from '../../../i18n';
import { MINDMAP_LAYOUTS, MINDMAP_STYLE_PRESETS } from '../../../shared/mindmapDocument';
import { resolveMindmapTheme, type MindmapColorMode } from '../../../shared/mindmapTheme';
import type { MindmapLayout, MindmapStylePreset } from '../../../shared/studioArtifactTypes';
import { CustomButton, Icon, Popover, Tooltip } from '../../../ui-primitives';

const LAYOUT_LABEL_KEYS: Readonly<Record<MindmapLayout, TranslationKey>> = {
  radial: 'studio.mindmap.layoutRadial',
  'logic-tree': 'studio.mindmap.layoutLogic',
  'org-chart': 'studio.mindmap.layoutOrg',
  flowchart: 'studio.mindmap.layoutFlow',
  timeline: 'studio.mindmap.layoutTimeline',
};

const STYLE_LABEL_KEYS: Readonly<Record<MindmapStylePreset, TranslationKey>> = {
  'apple-minimal': 'studio.mindmap.styleMinimal',
  'color-branches': 'studio.mindmap.styleColor',
  'academic-structured': 'studio.mindmap.styleAcademic',
  'monochrome-print': 'studio.mindmap.stylePrint',
};

function renderLayoutGlyphPaths(layout: MindmapLayout) {
  switch (layout) {
    case 'radial':
      return (
        <>
          <rect x="7" y="8" width="6" height="4" rx="2" fill="currentColor" stroke="none" />
          <path d="M7 10C5 10 5 6 3 6M7 10C5 10 5 14 3 14M13 10C15 10 15 6 17 6M13 10C15 10 15 14 17 14" />
        </>
      );
    case 'logic-tree':
      return (
        <>
          <rect x="2" y="8" width="5" height="4" rx="1.5" fill="currentColor" stroke="none" />
          <path d="M7 10h3M10 5h7M10 10h7M10 15h7M10 5v10" />
        </>
      );
    case 'org-chart':
      return (
        <>
          <rect x="7" y="2.5" width="6" height="3.5" rx="1" fill="currentColor" stroke="none" />
          <path d="M10 6v4M4 10h12M4 10v4M10 10v4M16 10v4" />
          <rect x="2.5" y="14" width="3" height="3" rx="0.8" />
          <rect x="8.5" y="14" width="3" height="3" rx="0.8" />
          <rect x="14.5" y="14" width="3" height="3" rx="0.8" />
        </>
      );
    case 'flowchart':
      return (
        <>
          <rect x="6.5" y="2" width="7" height="3.5" rx="1" />
          <polygon points="10,7.5 14,10.5 10,13.5 6,10.5" />
          <path d="M10 5.5v2M10 13.5v4M14 10.5h3v5" />
        </>
      );
    default:
      return (
        <>
          <path d="M2 10h16" />
          <circle cx="5" cy="10" r="1.8" fill="currentColor" />
          <circle cx="10" cy="10" r="1.8" fill="currentColor" />
          <circle cx="15" cy="10" r="1.8" fill="currentColor" />
          <path d="M5 8V4.5M10 12v3.5M15 8V4.5" />
        </>
      );
  }
}

function LayoutGlyph({ layout }: Readonly<{ layout: MindmapLayout }>) {
  return (
    <svg width={18} height={18} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {renderLayoutGlyphPaths(layout)}
    </svg>
  );
}

export interface MindmapToolbarProps {
  layout: MindmapLayout;
  stylePreset: MindmapStylePreset;
  colorMode: MindmapColorMode;
  viewMode: 'canvas' | 'outline';
  isCompact: boolean;
  canUndo: boolean;
  undoLabel: string | null;
  canRedo: boolean;
  redoLabel: string | null;
  hasSelectedNode: boolean;
  hasPublicNotes: boolean;
  canInsertIntoNotes: boolean;
  busy: boolean;
  nodeCount: number;
  onChangeLayout: (layout: MindmapLayout) => void;
  onChangeStyle: (preset: MindmapStylePreset) => void;
  onToggleViewMode: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onRegenerateAi: () => void;
  onRebuildOutline: () => void;
  onRunBranchAction: (action: MindmapBranchAction) => void;
  onExportSvg: () => void;
  onExportPng: () => void;
  onExportOutline: () => void;
  onInsertIntoNotes?: () => void;
}

export function MindmapToolbar({
  layout,
  stylePreset,
  colorMode,
  viewMode,
  isCompact,
  canUndo,
  undoLabel,
  canRedo,
  redoLabel,
  hasSelectedNode,
  hasPublicNotes,
  canInsertIntoNotes,
  busy,
  nodeCount,
  onChangeLayout,
  onChangeStyle,
  onToggleViewMode,
  onUndo,
  onRedo,
  onRegenerateAi,
  onRebuildOutline,
  onRunBranchAction,
  onExportSvg,
  onExportPng,
  onExportOutline,
  onInsertIntoNotes,
}: MindmapToolbarProps) {
  const { t } = useI18n();
  const [openMenu, setOpenMenu] = useState<'layout' | 'style' | 'ai' | 'export' | null>(null);
  const layoutBtnRef = useRef<HTMLButtonElement>(null);
  const styleBtnRef = useRef<HTMLButtonElement>(null);
  const aiBtnRef = useRef<HTMLButtonElement>(null);
  const exportBtnRef = useRef<HTMLButtonElement>(null);

  const toggle = (menu: 'layout' | 'style' | 'ai' | 'export') =>
    setOpenMenu((prev) => (prev === menu ? null : menu));

  const undoTooltip = undoLabel
    ? t('studio.mindmap.undoAction', { action: undoLabel })
    : t('studio.mindmap.undo');
  const redoTooltip = redoLabel
    ? t('studio.mindmap.redoAction', { action: redoLabel })
    : t('studio.mindmap.redo');

  return (
    <div
      data-testid="mindmap-toolbar"
      className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border px-2.5 py-1"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Left group: Layout + Style + Undo/Redo */}
      <div className="flex flex-wrap items-center gap-1">
        <CustomButton
          ref={layoutBtnRef}
          variant="secondary"
          visualSize="sm"
          data-testid="mindmap-layout-trigger"
          aria-expanded={openMenu === 'layout'}
          aria-label={t('studio.mindmap.layoutAria')}
          onClick={() => toggle('layout')}
        >
          <LayoutGlyph layout={layout} />
          <span>{t(LAYOUT_LABEL_KEYS[layout])}</span>
          <Icon name="chevron-down" size={13} />
        </CustomButton>

        <CustomButton
          ref={styleBtnRef}
          variant="secondary"
          visualSize="sm"
          data-testid="mindmap-style-trigger"
          aria-expanded={openMenu === 'style'}
          aria-label={t('studio.mindmap.styleAria')}
          onClick={() => toggle('style')}
        >
          <Icon name="palette" size={14} />
          {!isCompact ? <span>{t(STYLE_LABEL_KEYS[stylePreset])}</span> : null}
          <Icon name="chevron-down" size={13} />
        </CustomButton>

        <span
          aria-hidden="true"
          className="mx-0.5 hidden h-[18px] w-px sm:inline-block"
          style={{ backgroundColor: 'var(--border-hairline)' }}
        />

        <Tooltip content={undoTooltip} placement="bottom">
          <button
            type="button"
            data-testid="mindmap-undo"
            disabled={!canUndo}
            aria-label={undoTooltip}
            onClick={onUndo}
            className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span
              className="inline-flex size-[32px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Icon name="undo" size={15} />
            </span>
          </button>
        </Tooltip>

        <Tooltip content={redoTooltip} placement="bottom">
          <button
            type="button"
            data-testid="mindmap-redo"
            disabled={!canRedo}
            aria-label={redoTooltip}
            onClick={onRedo}
            className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span
              className="inline-flex size-[32px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Icon name="redo" size={15} />
            </span>
          </button>
        </Tooltip>
      </div>

      {/* Right group: Node count + Outline toggle + AI + Export */}
      <div className="flex flex-wrap items-center gap-1">
        {!isCompact ? (
          <span
            data-testid="mindmap-node-count"
            className="mr-1 font-mono text-[11.5px] tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('studio.mindmap.nodeCount', { count: nodeCount })}
          </span>
        ) : null}

        <CustomButton
          variant={viewMode === 'outline' ? 'primary' : 'outline'}
          visualSize="sm"
          data-testid="mindmap-view-toggle"
          aria-pressed={viewMode === 'outline'}
          onClick={onToggleViewMode}
        >
          <Icon name={viewMode === 'outline' ? 'git-branch' : 'list'} size={14} />
          <span>
            {viewMode === 'outline' ? t('studio.mindmap.viewCanvas') : t('studio.mindmap.viewOutline')}
          </span>
        </CustomButton>

        <CustomButton
          ref={aiBtnRef}
          variant="secondary"
          visualSize="sm"
          loading={busy}
          data-testid="mindmap-ai-trigger"
          aria-expanded={openMenu === 'ai'}
          onClick={() => toggle('ai')}
        >
          <Icon name="sparkles" size={14} />
          <span>{t('studio.mindmap.aiMenu')}</span>
          <Icon name="chevron-down" size={12.5} />
        </CustomButton>

        <CustomButton
          ref={exportBtnRef}
          variant="outline"
          visualSize="sm"
          data-testid="mindmap-export-trigger"
          aria-expanded={openMenu === 'export'}
          onClick={() => toggle('export')}
        >
          <Icon name="export" size={14} />
          {!isCompact ? <span>{t('studio.mindmap.exportMenu')}</span> : null}
          <Icon name="chevron-down" size={12.5} />
        </CustomButton>
      </div>

      {/* Layout Popover */}
      <Popover
        open={openMenu === 'layout'}
        onClose={() => setOpenMenu(null)}
        anchorRef={layoutBtnRef}
        ariaLabel={t('studio.mindmap.layoutAria')}
        align="start"
        className="w-[228px] p-1.5"
      >
        <div className="flex flex-col gap-0.5">
          {MINDMAP_LAYOUTS.map((item) => {
            const active = item === layout;
            return (
              <button
                key={item}
                type="button"
                data-testid={`mindmap-layout-option-${item}`}
                aria-pressed={active}
                onClick={() => {
                  onChangeLayout(item);
                  setOpenMenu(null);
                }}
                className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left"
              >
                <span
                  className="flex h-[36px] w-full items-center justify-between gap-2.5 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : undefined,
                    color: active ? 'var(--accent-text)' : 'var(--text-primary)',
                  }}
                >
                  <span className="flex items-center gap-2">
                    <LayoutGlyph layout={item} />
                    <span>{t(LAYOUT_LABEL_KEYS[item])}</span>
                  </span>
                  {active ? <Icon name="check" size={14} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </Popover>

      {/* Style Preset Popover */}
      <Popover
        open={openMenu === 'style'}
        onClose={() => setOpenMenu(null)}
        anchorRef={styleBtnRef}
        ariaLabel={t('studio.mindmap.styleAria')}
        align="start"
        className="w-[244px] p-1.5"
      >
        <div className="flex flex-col gap-0.5">
          {MINDMAP_STYLE_PRESETS.map((preset) => {
            const active = preset === stylePreset;
            const preview = resolveMindmapTheme(preset, colorMode);
            return (
              <button
                key={preset}
                type="button"
                data-testid={`mindmap-style-option-${preset}`}
                aria-pressed={active}
                onClick={() => {
                  onChangeStyle(preset);
                  setOpenMenu(null);
                }}
                className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left"
              >
                <span
                  className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : undefined,
                    color: active ? 'var(--accent-text)' : 'var(--text-primary)',
                  }}
                >
                  <span className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-0.5" aria-hidden="true">
                      <span
                        className="size-2.5 rounded-full border"
                        style={{
                          backgroundColor: preview.rootFill,
                          borderColor: preview.cardStroke,
                        }}
                      />
                      <span
                        className="size-2.5 rounded-full"
                        style={{ backgroundColor: preview.branches.blue.stroke }}
                      />
                      <span
                        className="size-2.5 rounded-full"
                        style={{ backgroundColor: preview.branches.teal.stroke }}
                      />
                    </span>
                    <span>{t(STYLE_LABEL_KEYS[preset])}</span>
                  </span>
                  {active ? <Icon name="check" size={14} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </Popover>

      {/* AI Actions Popover */}
      <Popover
        open={openMenu === 'ai'}
        onClose={() => setOpenMenu(null)}
        anchorRef={aiBtnRef}
        ariaLabel={t('studio.mindmap.aiMenu')}
        align="end"
        className="w-[244px] p-1.5"
      >
        <div className="flex flex-col gap-0.5">
          {hasSelectedNode ? (
            <>
              {(
                [
                  ['expand', 'studio.mindmap.aiExpandBranch', 'plus'],
                  ['simplify', 'studio.mindmap.aiSimplifyBranch', 'scissors'],
                  ['flowchart', 'studio.mindmap.aiToFlowchart', 'git-branch'],
                ] as const
              ).map(([action, key, icon]) => (
                <button
                  key={action}
                  type="button"
                  disabled={busy}
                  data-testid={`mindmap-ai-${action}`}
                  onClick={() => {
                    setOpenMenu(null);
                    onRunBranchAction(action);
                  }}
                  className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left disabled:opacity-45"
                >
                  <span
                    className="flex h-[36px] w-full items-center gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <Icon name={icon} size={14} />
                    <span>{t(key)}</span>
                  </span>
                </button>
              ))}
              <div className="my-1 h-px" style={{ backgroundColor: 'var(--border-hairline)' }} />
            </>
          ) : null}

          <button
            type="button"
            disabled={busy || !hasPublicNotes}
            data-testid="mindmap-ai-regenerate"
            onClick={() => {
              setOpenMenu(null);
              onRegenerateAi();
            }}
            className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span
              className="flex h-[36px] w-full items-center gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Icon name="sparkles" size={14} />
              <span>{t('studio.mindmap.aiRegenerate')}</span>
            </span>
          </button>

          <button
            type="button"
            disabled={busy || !hasPublicNotes}
            data-testid="mindmap-rebuild-outline"
            onClick={() => {
              setOpenMenu(null);
              onRebuildOutline();
            }}
            className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span
              className="flex h-[36px] w-full items-center gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Icon name="list" size={14} />
              <span>{t('studio.mindmap.aiRebuildOutline')}</span>
            </span>
          </button>
        </div>
      </Popover>

      {/* Export Popover */}
      <Popover
        open={openMenu === 'export'}
        onClose={() => setOpenMenu(null)}
        anchorRef={exportBtnRef}
        ariaLabel={t('studio.mindmap.exportMenu')}
        align="end"
        className="w-[240px] p-1.5"
      >
        <div className="flex flex-col gap-0.5">
          {(
            [
              ['svg', 'studio.mindmap.exportSvg', 'download', onExportSvg],
              ['png', 'studio.mindmap.exportPng', 'download', onExportPng],
              ['outline', 'studio.mindmap.exportOutline', 'file-text', onExportOutline],
            ] as const
          ).map(([id, key, icon, handler]) => (
            <button
              key={id}
              type="button"
              data-testid={`mindmap-export-${id}`}
              onClick={() => {
                setOpenMenu(null);
                handler();
              }}
              className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left"
            >
              <span
                className="flex h-[36px] w-full items-center gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <Icon name={icon} size={14} />
                <span>{t(key)}</span>
              </span>
            </button>
          ))}

          {canInsertIntoNotes && onInsertIntoNotes ? (
            <>
              <div className="my-1 h-px" style={{ backgroundColor: 'var(--border-hairline)' }} />
              <button
                type="button"
                data-testid="mindmap-insert-notes"
                onClick={() => {
                  setOpenMenu(null);
                  onInsertIntoNotes();
                }}
                className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left"
              >
                <span
                  className="flex h-[36px] w-full items-center gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                  style={{ color: 'var(--accent-text)' }}
                >
                  <Icon name="plus" size={14} />
                  <span>{t('studio.mindmap.insertIntoNotes')}</span>
                </span>
              </button>
            </>
          ) : null}
        </div>
      </Popover>
    </div>
  );
}
