import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../../i18n';
import { formatTimestampMs, RichInlineText } from '../../../living-editor';
import {
  buildMindmapChildrenIndex,
  countMindmapDescendants,
  resolveMindmapBranchColor,
} from '../../../shared/mindmapDocument';
import type { MindmapTheme } from '../../../shared/mindmapTheme';
import type { ArtifactSourceRef, MindmapDocument, MindmapNode } from '../../../shared/studioArtifactTypes';
import { Icon, Tooltip } from '../../../ui-primitives';

export interface MindmapOutlineViewProps {
  doc: MindmapDocument;
  theme: MindmapTheme;
  isCompact: boolean;
  selectedId: string | null;
  editingId: string | null;
  onSelect: (nodeId: string) => void;
  onStartEdit: (nodeId: string) => void;
  onCommitEdit: (nodeId: string, label: string) => void;
  onCancelEdit: () => void;
  onToggleCollapse: (nodeId: string) => void;
  onAddChild: (nodeId: string) => void;
  onDelete: (nodeId: string) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
}

interface FlatOutlineRow {
  node: MindmapNode;
  depth: number;
  hasChildren: boolean;
  hiddenCount: number;
  dotColor: string;
}

export function MindmapOutlineView({
  doc,
  theme,
  isCompact,
  selectedId,
  editingId,
  onSelect,
  onStartEdit,
  onCommitEdit,
  onCancelEdit,
  onToggleCollapse,
  onAddChild,
  onDelete,
  onSeekAudio,
}: MindmapOutlineViewProps) {
  const { t } = useI18n();
  const [draftLabel, setDraftLabel] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editingId) return;
    const frame = requestAnimationFrame(() => {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [editingId]);

  const rows = useMemo<FlatOutlineRow[]>(() => {
    const index = buildMindmapChildrenIndex(doc);
    const out: FlatOutlineRow[] = [];
    const walk = (id: string, depth: number) => {
      const node = doc.nodes[id];
      if (!node) return;
      const kids = index.get(id) ?? [];
      const colorKey = resolveMindmapBranchColor(doc, id, index);
      const dotColor = depth === 0 ? theme.rootFill : theme.branches[colorKey].stroke;
      out.push({
        node,
        depth,
        hasChildren: kids.length > 0,
        hiddenCount: node.collapsed ? countMindmapDescendants(doc, id, index) : 0,
        dotColor,
      });
      if (node.collapsed && id !== doc.rootId) return;
      for (const kid of kids) walk(kid.id, depth + 1);
    };
    walk(doc.rootId, 0);
    return out;
  }, [doc, theme]);

  const startInlineEdit = (node: MindmapNode) => {
    setDraftLabel(node.label);
    onStartEdit(node.id);
  };

  return (
    <div
      data-testid="mindmap-outline-view"
      role="tree"
      aria-label={t('studio.mindmap.outlineAria')}
      className="kl-scroll-subtle flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-3 sm:p-4"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {rows.map(({ node, depth, hasChildren, hiddenCount, dotColor }) => {
        const isSelected = selectedId === node.id;
        const isEditing = editingId === node.id;
        const isRoot = depth === 0;
        const indentPx = isCompact ? Math.min(depth, 3) * 14 : Math.min(depth, 5) * 20;
        const hasTimestamp = typeof node.sourceRef?.audioStartMs === 'number' && Boolean(onSeekAudio);

        return (
          <div
            key={node.id}
            role="treeitem"
            tabIndex={0}
            aria-selected={isSelected}
            aria-expanded={hasChildren && !isRoot ? hiddenCount === 0 : undefined}
            aria-level={depth + 1}
            data-testid={`mindmap-outline-row-${node.id}`}
            onClick={() => onSelect(node.id)}
            onDoubleClick={() => startInlineEdit(node)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                onSelect(node.id);
              } else if (e.key === 'F2') {
                e.preventDefault();
                startInlineEdit(node);
              }
            }}
            className="flex min-h-[44px] items-start justify-between gap-2 rounded-[10px] border px-2.5 py-2 transition-colors"
            style={{
              marginLeft: `${indentPx}px`,
              backgroundColor: isSelected ? 'var(--accent-soft)' : 'var(--bg-card)',
              borderColor: isSelected ? 'var(--accent-surface-border)' : 'var(--border-hairline)',
            }}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              {!isRoot && hasChildren ? (
                <button
                  type="button"
                  aria-label={
                    hiddenCount > 0
                      ? t('studio.mindmap.expandHidden', { count: hiddenCount })
                      : t('studio.mindmap.collapseBranch')
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleCollapse(node.id);
                  }}
                  className="kl-hit-target-btn group -my-2 -ml-2 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                >
                  <span
                    className="inline-flex size-[24px] items-center justify-center rounded-[6px] group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <Icon name={hiddenCount > 0 ? 'chevron-right' : 'chevron-down'} size={14} />
                  </span>
                </button>
              ) : (
                <span
                  aria-hidden="true"
                  className="mt-[7px] ml-1 size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: dotColor }}
                />
              )}

              <div className="min-w-0 flex-1">
                {isEditing ? (
                  <input
                    ref={editInputRef}
                    type="text"
                    aria-label={t('studio.mindmap.editNode')}
                    className="kl-mindmap-inline-input w-full text-[14px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                    value={draftLabel}
                    onChange={(e) => setDraftLabel(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const trimmed = draftLabel.trim();
                        if (trimmed) onCommitEdit(node.id, trimmed);
                        else onCancelEdit();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        onCancelEdit();
                      }
                    }}
                    onBlur={() => {
                      const trimmed = draftLabel.trim();
                      if (trimmed && trimmed !== node.label) onCommitEdit(node.id, trimmed);
                      else onCancelEdit();
                    }}
                  />
                ) : (
                  <div
                    className={`leading-[1.45] [overflow-wrap:anywhere] break-words ${
                      isRoot
                        ? 'text-[15px] font-semibold'
                        : 'text-[13.5px]'
                    } ${!isRoot && depth === 1 ? 'text-[14px] font-semibold' : ''}`}
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <RichInlineText text={node.label} />
                    {hiddenCount > 0 ? (
                      <span
                        className="ml-2 inline-flex rounded-full px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums"
                        style={{
                          backgroundColor: 'var(--bg-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        +{hiddenCount}
                      </span>
                    ) : null}
                  </div>
                )}

                {node.note ? (
                  <div
                    data-testid={`mindmap-outline-note-${node.id}`}
                    className="mt-1 text-[12px] leading-[1.45] [overflow-wrap:anywhere] break-words"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <RichInlineText text={node.note} />
                  </div>
                ) : null}

                {hasTimestamp && isCompact ? (
                  <div className="mt-1 flex items-center">
                    <button
                      type="button"
                      aria-label={`${t('playback.playSession')} ${formatTimestampMs(node.sourceRef!.audioStartMs!)}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (node.sourceRef) onSeekAudio?.(node.sourceRef);
                      }}
                      className="kl-hit-target-btn group -my-2 -ml-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-start border-0 bg-transparent px-1.5"
                    >
                      <span
                        className="inline-flex h-[24px] items-center gap-1 rounded-full px-2 font-mono text-[11px] font-medium tabular-nums group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                        style={{
                          backgroundColor: 'var(--bg-subtle)',
                          color: 'var(--accent-text)',
                        }}
                      >
                        <Icon name="play" size={9} />
                        <span>{formatTimestampMs(node.sourceRef!.audioStartMs!)}</span>
                      </span>
                    </button>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-0">
              {hasTimestamp && !isCompact ? (
                <button
                  type="button"
                  aria-label={`${t('playback.playSession')} ${formatTimestampMs(node.sourceRef!.audioStartMs!)}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (node.sourceRef) onSeekAudio?.(node.sourceRef);
                  }}
                  className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                >
                  <span
                    className="inline-flex h-[24px] items-center gap-1 rounded-full px-2 font-mono text-[11px] font-medium tabular-nums group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      color: 'var(--accent-text)',
                    }}
                  >
                    <Icon name="play" size={9} />
                    <span>{formatTimestampMs(node.sourceRef!.audioStartMs!)}</span>
                  </span>
                </button>
              ) : null}

              <Tooltip content={t('studio.mindmap.addChild')} placement="top">
                <button
                  type="button"
                  aria-label={t('studio.mindmap.addChild')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onAddChild(node.id);
                  }}
                  className="kl-hit-target-btn group -my-2 -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                >
                  <span
                    className="inline-flex size-[28px] items-center justify-center rounded-[7px] group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <Icon name="plus" size={14} />
                  </span>
                </button>
              </Tooltip>

              {!isRoot ? (
                <Tooltip content={t('studio.mindmap.deleteBranch')} placement="top">
                  <button
                    type="button"
                    aria-label={t('studio.mindmap.deleteBranch')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(node.id);
                    }}
                    className="kl-hit-target-btn group -my-2 -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                  >
                    <span
                      className="inline-flex size-[28px] items-center justify-center rounded-[7px] group-hover:bg-[var(--danger-soft)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                      style={{ color: 'var(--danger-text)' }}
                    >
                      <Icon name="trash" size={13.5} />
                    </span>
                  </button>
                </Tooltip>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
