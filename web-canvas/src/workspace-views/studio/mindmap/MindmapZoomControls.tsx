import { Panel, useReactFlow, useViewport } from '@xyflow/react';
import { useI18n } from '../../../i18n';
import { Icon, Tooltip } from '../../../ui-primitives';

export interface MindmapZoomControlsProps {
  isCompact: boolean;
  prefersReducedMotion: boolean;
  showMinimapToggle: boolean;
  minimapOpen: boolean;
  onToggleMinimap: () => void;
  onAutoTidy: () => void;
}

/**
 * Custom Keyleaf zoom controls replacing React Flow's default `<Controls />`
 * (Guardrail M6: zero native HTML `title=` attributes, full `44×44px` hit targets
 * with unlayered `kl-hit-target-btn`, concentric `:focus-visible` ring).
 */
export function MindmapZoomControls({
  isCompact,
  prefersReducedMotion,
  showMinimapToggle,
  minimapOpen,
  onToggleMinimap,
  onAutoTidy,
}: MindmapZoomControlsProps) {
  const { t } = useI18n();
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const { zoom } = useViewport();
  const duration = prefersReducedMotion ? 0 : 200;
  const zoomPct = Math.round(zoom * 100);

  return (
    <Panel position="bottom-left" className="!m-3">
      <div
        data-testid="mindmap-zoom-controls"
        role="group"
        aria-label={t('studio.mindmap.canvasAria')}
        className="kl-mindmap-floating-bar inline-flex items-center rounded-[12px] px-1"
      >
        <Tooltip content={t('studio.mindmap.zoomOut')} placement="top">
          <button
            type="button"
            data-testid="mindmap-zoom-out"
            aria-label={t('studio.mindmap.zoomOut')}
            onClick={() => void zoomOut({ duration })}
            className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            style={{ touchAction: 'manipulation' }}
          >
            <span
              className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Icon name="zoom-out" size={15} />
            </span>
          </button>
        </Tooltip>

        {!isCompact ? (
          <span
            data-testid="mindmap-zoom-percent"
            className="min-w-[42px] text-center font-mono text-[11.5px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {zoomPct}%
          </span>
        ) : null}

        <Tooltip content={t('studio.mindmap.zoomIn')} placement="top">
          <button
            type="button"
            data-testid="mindmap-zoom-in"
            aria-label={t('studio.mindmap.zoomIn')}
            onClick={() => void zoomIn({ duration })}
            className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            style={{ touchAction: 'manipulation' }}
          >
            <span
              className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Icon name="zoom-in" size={15} />
            </span>
          </button>
        </Tooltip>

        <span
          aria-hidden="true"
          className="mx-1 h-[18px] w-px"
          style={{ backgroundColor: 'var(--border-hairline)' }}
        />

        <Tooltip content={t('studio.mindmap.fitView')} placement="top">
          <button
            type="button"
            data-testid="mindmap-fit-view"
            aria-label={t('studio.mindmap.fitView')}
            onClick={() => void fitView({ padding: '10%', duration })}
            className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            style={{ touchAction: 'manipulation' }}
          >
            <span
              className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Icon name="maximize" size={14.5} />
            </span>
          </button>
        </Tooltip>

        {!isCompact ? (
          <Tooltip content={t('studio.mindmap.autoTidy')} placement="top">
            <button
              type="button"
              data-testid="mindmap-auto-tidy"
              aria-label={t('studio.mindmap.autoTidy')}
              onClick={onAutoTidy}
              className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ touchAction: 'manipulation' }}
            >
              <span
                className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <Icon name="rotate-cw" size={14.5} />
              </span>
            </button>
          </Tooltip>
        ) : null}

        {showMinimapToggle ? (
          <Tooltip content={t('studio.mindmap.toggleMinimap')} placement="top">
            <button
              type="button"
              data-testid="mindmap-toggle-minimap"
              aria-label={t('studio.mindmap.toggleMinimap')}
              aria-pressed={minimapOpen}
              onClick={onToggleMinimap}
              className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ touchAction: 'manipulation' }}
            >
              <span
                className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: minimapOpen ? 'var(--accent-soft)' : 'transparent',
                  color: minimapOpen ? 'var(--accent-text)' : 'var(--text-primary)',
                }}
              >
                <Icon name="layers" size={14.5} />
              </span>
            </button>
          </Tooltip>
        ) : null}
      </div>
    </Panel>
  );
}
