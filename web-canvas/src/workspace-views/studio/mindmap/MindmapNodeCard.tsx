import { memo, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useI18n } from '../../../i18n';
import { formatTimestampMs, RichInlineText } from '../../../living-editor';
import {
  getMindmapDepthTier,
  MINDMAP_NODE_METRICS,
} from '../../../shared/mindmapLayout';
import { resolveMindmapNodePaint } from '../../../shared/mindmapTheme';
import { Icon, Tooltip } from '../../../ui-primitives';
import {
  sourceHandleId,
  targetHandleId,
  type MindmapRfNode,
} from './mindmapFlowTypes';

const ALL_HANDLES: ReadonlyArray<{ side: 'top' | 'right' | 'bottom' | 'left'; pos: Position }> = [
  { side: 'top', pos: Position.Top },
  { side: 'right', pos: Position.Right },
  { side: 'bottom', pos: Position.Bottom },
  { side: 'left', pos: Position.Left },
];

function resolveCardBorder(
  isRoot: boolean,
  isPrimary: boolean,
  l1Accent: string,
  stroke: string,
): string {
  if (isRoot) return '1px solid transparent';
  if (isPrimary && l1Accent === 'border') return `1.5px solid ${stroke}`;
  return `1px solid ${stroke}`;
}

function resolveCardRadius(isCapsule: boolean, isRoot: boolean, isPrimary: boolean): string {
  if (isCapsule) return '9999px';
  if (isRoot) return '14px';
  if (isPrimary) return '12px';
  return '9px';
}

function resolveCardShadow(isRoot: boolean, isPrimary: boolean): string {
  if (isRoot) return 'var(--shadow-float)';
  if (isPrimary) return 'var(--shadow-sm)';
  return 'none';
}

export const MindmapNodeCard = memo(function MindmapNodeCard({
  id,
  data,
  selected,
}: NodeProps<MindmapRfNode>) {
  const { t } = useI18n();
  const {
    node,
    depth,
    layout,
    theme,
    colorKey,
    hasChildren,
    hiddenCount,
    collapseSide,
    isEditing,
    isDropTarget,
    actions,
  } = data;

  const [draftLabel, setDraftLabel] = useState(node.label);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isEditing) return;
    setDraftLabel(node.label);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [isEditing, node.label]);

  const tier = getMindmapDepthTier(depth);
  const metrics = MINDMAP_NODE_METRICS[tier];
  const paint = resolveMindmapNodePaint(theme, depth, colorKey);
  const isRoot = depth === 0;
  const isPrimary = depth === 1;
  const isDecision = layout === 'flowchart' && node.nodeKind === 'decision';
  const isCapsule = isRoot && (layout === 'radial' || layout === 'logic-tree');
  const showTimeLabel = Boolean(node.timeLabel && (layout === 'timeline' || isPrimary));
  const hasTimestamp = typeof node.sourceRef?.audioStartMs === 'number';

  const commitEdit = () => {
    const trimmed = draftLabel.trim();
    if (trimmed && trimmed !== node.label) {
      actions.onCommitEdit(id, trimmed);
    } else {
      actions.onCancelEdit();
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      commitEdit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setDraftLabel(node.label);
      actions.onCancelEdit();
    }
  };

  const handleCardDoubleClick = (event: MouseEvent) => {
    event.stopPropagation();
    actions.onStartEdit(id);
  };

  const cardStyle: CSSProperties = isDecision
    ? {
        minWidth: `${metrics.minWidth + 24}px`,
        maxWidth: `${metrics.maxWidth}px`,
        padding: `${metrics.padY}px ${metrics.padX + 14}px`,
        color: paint.ink,
        backgroundColor: 'transparent',
        border: 'none',
        borderRadius: '10px',
      }
    : {
        minWidth: `${metrics.minWidth}px`,
        maxWidth: `${metrics.maxWidth}px`,
        padding: `${metrics.padY}px ${metrics.padX}px`,
        backgroundColor: paint.fill,
        color: paint.ink,
        border: resolveCardBorder(isRoot, isPrimary, theme.l1Accent, paint.stroke),
        borderRadius: resolveCardRadius(isCapsule, isRoot, isPrimary),
        boxShadow: resolveCardShadow(isRoot, isPrimary),
      };

  const showCollapseButton = !isRoot && hasChildren && (hiddenCount > 0 || selected);
  let collapsePosClass = 'left-full top-1/2 -translate-y-1/2 -ml-1.5';
  if (collapseSide === 'left') {
    collapsePosClass = 'right-full top-1/2 -translate-y-1/2 -mr-1.5';
  } else if (collapseSide === 'bottom') {
    collapsePosClass = 'top-full left-1/2 -translate-x-1/2 -mt-1.5';
  }

  return (
    <div
      className="relative"
      data-testid={`mindmap-node-${id}`}
      data-mindmap-depth={depth}
      data-mindmap-kind={node.nodeKind ?? 'topic'}
      data-mindmap-color={colorKey}
      onDoubleClick={handleCardDoubleClick}
    >
      {/* Hidden edge-anchored handles for all 4 directions */}
      {ALL_HANDLES.map(({ side, pos }) => (
        <span key={side}>
          <Handle id={sourceHandleId(side)} type="source" position={pos} isConnectable={false} />
          <Handle id={targetHandleId(side)} type="target" position={pos} isConnectable={false} />
        </span>
      ))}

      <div
        className="kl-mindmap-node-card"
        data-selected={selected ? 'true' : undefined}
        data-drop-target={isDropTarget ? 'true' : undefined}
        style={cardStyle}
      >
        {/* Chamfered hexagonal diamond silhouette for Flowchart Decision nodes */}
        {isDecision ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 size-full overflow-visible"
          >
            <polygon
              points="10,1 90,1 99,50 90,99 10,99 1,50"
              fill={paint.fill}
              stroke={paint.accent}
              strokeWidth={1.6}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          </svg>
        ) : null}

        {/* Apple Clean left color spine on Level 1 */}
        {!isDecision && isPrimary && theme.l1Accent === 'spine' ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-[6px] bottom-[6px] left-0 w-[3.5px] rounded-full"
            style={{ backgroundColor: paint.accent }}
          />
        ) : null}

        {/* Academic Editorial top accent rule on Level 1 */}
        {!isDecision && isPrimary && theme.l1Accent === 'top-rule' ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-0 right-[1px] left-[1px] h-[3px] rounded-t-[12px]"
            style={{ backgroundColor: paint.accent }}
          />
        ) : null}

        {/* Subtle branch dot cue on Level 2+ leaves in organic themes */}
        {!isDecision && depth >= 2 && theme.coloredConnectors ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-[-1px] h-[14px] w-[2.5px] -translate-y-1/2 rounded-full opacity-80"
            style={{ backgroundColor: paint.accent }}
          />
        ) : null}

        {/* Optional Timeline / Milestone phase tag */}
        {showTimeLabel ? (
          <span
            className={`relative z-10 text-[11px] font-semibold tracking-[0.02em] ${isRoot || isDecision ? 'text-center' : ''}`}
            style={{ color: isRoot ? paint.ink : theme.secondaryInk, opacity: isRoot ? 0.85 : 1 }}
          >
            {node.timeLabel}
          </span>
        ) : null}

        {/* Node Title Row */}
        <div
          className={`relative z-10 flex items-start gap-1.5 ${isRoot || isDecision ? 'justify-center text-center' : ''}`}
          style={{
            fontSize: `${metrics.fontSize}px`,
            lineHeight: `${metrics.lineHeight}px`,
            fontWeight: metrics.fontWeight,
            letterSpacing: isRoot ? '-0.015em' : undefined,
          }}
        >
          {isEditing ? (
            <input
              ref={inputRef}
              type="text"
              value={draftLabel}
              aria-label={t('studio.mindmap.editNode')}
              data-testid={`mindmap-node-input-${id}`}
              className="kl-mindmap-inline-input nodrag nopan nowheel"
              style={{ textAlign: isRoot || isDecision ? 'center' : 'left' }}
              onChange={(e) => setDraftLabel(e.target.value)}
              onKeyDown={handleInputKeyDown}
              onBlur={commitEdit}
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span className="min-w-0 [overflow-wrap:anywhere] break-words">
              <RichInlineText text={node.label} />
            </span>
          )}

          {!isEditing && node.note ? (
            <Tooltip content={node.note} placement="top">
              <span
                aria-label={t('studio.mindmap.hasNoteAria')}
                className="mt-[4px] inline-flex shrink-0 items-center justify-center opacity-75"
                style={{ color: isRoot ? paint.ink : theme.secondaryInk }}
              >
                <Icon name="file-text" size={11.5} />
              </span>
            </Tooltip>
          ) : null}
        </div>

        {/* Source [mm:ss] audio timestamp chip */}
        {!isEditing && hasTimestamp ? (
          <div className={`relative z-10 mt-1 flex items-center ${isRoot || isDecision ? 'justify-center' : 'justify-start'}`}>
            <button
              type="button"
              data-testid={`mindmap-node-ts-${id}`}
              aria-label={`${t('playback.playSession')} ${formatTimestampMs(node.sourceRef!.audioStartMs!)}`}
              className="kl-hit-target-btn nodrag nopan group -my-[11px] -mx-[6px] inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ touchAction: 'manipulation' }}
              onClick={(event) => {
                event.stopPropagation();
                if (node.sourceRef) actions.onSeekAudio?.(node.sourceRef);
              }}
            >
              <span
                className="inline-flex h-[20px] items-center gap-1 rounded-full px-2 font-mono text-[11px] font-medium tabular-nums transition-opacity group-hover:opacity-90 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: isRoot ? 'rgba(255,255,255,0.16)' : theme.pillFill,
                  color: isRoot ? paint.ink : theme.pillInk,
                }}
              >
                <Icon name="play" size={8.5} />
                <span>{formatTimestampMs(node.sourceRef!.audioStartMs!)}</span>
              </span>
            </button>
          </div>
        ) : null}
      </div>

      {/* Collapse / Expand +N Badge on outer branch edge */}
      {showCollapseButton ? (
        <Tooltip
          content={
            hiddenCount > 0
              ? t('studio.mindmap.expandHidden', { count: hiddenCount })
              : t('studio.mindmap.collapseBranch')
          }
          placement="top"
        >
          <button
            type="button"
            data-testid={`mindmap-collapse-${id}`}
            aria-expanded={hiddenCount === 0}
            aria-label={
              hiddenCount > 0
                ? t('studio.mindmap.expandHidden', { count: hiddenCount })
                : t('studio.mindmap.collapseBranch')
            }
            className={`kl-hit-target-btn nodrag nopan group absolute z-20 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0 ${collapsePosClass}`}
            style={{ touchAction: 'manipulation' }}
            onClick={(event) => {
              event.stopPropagation();
              actions.onToggleCollapse(id);
            }}
          >
            <span
              className="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-full border px-1.5 font-mono text-[11px] font-semibold tabular-nums transition-transform group-hover:scale-105 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{
                backgroundColor: theme.canvas,
                borderColor: paint.accent,
                color: theme.secondaryInk,
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              {hiddenCount > 0 ? `+${hiddenCount}` : <Icon name="minus" size={11} />}
            </span>
          </button>
        </Tooltip>
      ) : null}
    </div>
  );
});
