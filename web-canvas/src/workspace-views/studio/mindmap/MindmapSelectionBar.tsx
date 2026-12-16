import { useRef, useState } from 'react';
import type { MindmapBranchAction } from '../../../bridge-client';
import { useI18n, type TranslationKey } from '../../../i18n';
import { formatTimestampMs } from '../../../living-editor';
import {
  BRANCH_COLOR_SEQUENCE,
  listMindmapReparentTargets,
  type MindmapNodePatch,
} from '../../../shared/mindmapDocument';
import type { MindmapTheme } from '../../../shared/mindmapTheme';
import type {
  ArtifactSourceRef,
  BranchColorKey,
  MindmapDocument,
  MindmapNode,
  MindmapNodeKind,
} from '../../../shared/studioArtifactTypes';
import {
  CustomButton,
  CustomInput,
  CustomTextarea,
  Icon,
  Popover,
  Tooltip,
} from '../../../ui-primitives';

const ALL_BRANCH_COLORS: readonly BranchColorKey[] = [...BRANCH_COLOR_SEQUENCE, 'neutral'];

const COLOR_LABEL_KEYS: Readonly<Record<BranchColorKey, TranslationKey>> = {
  blue: 'studio.mindmap.colorBlue',
  teal: 'studio.mindmap.colorTeal',
  amber: 'studio.mindmap.colorAmber',
  purple: 'studio.mindmap.colorPurple',
  rose: 'studio.mindmap.colorRose',
  sky: 'studio.mindmap.colorSky',
  neutral: 'studio.mindmap.colorNeutral',
};

const NODE_KINDS: ReadonlyArray<{ kind: MindmapNodeKind; key: TranslationKey }> = [
  { kind: 'topic', key: 'studio.mindmap.kindTopic' },
  { kind: 'step', key: 'studio.mindmap.kindStep' },
  { kind: 'decision', key: 'studio.mindmap.kindDecision' },
  { kind: 'milestone', key: 'studio.mindmap.kindMilestone' },
  { kind: 'concept', key: 'studio.mindmap.kindConcept' },
];

export interface MindmapSelectionBarProps {
  doc: MindmapDocument;
  node: MindmapNode;
  theme: MindmapTheme;
  isCompact: boolean;
  busy: boolean;
  onStartEdit: (nodeId: string) => void;
  onAddChild: (nodeId: string) => void;
  onAddSibling: (nodeId: string) => void;
  onUpdateNode: (nodeId: string, patch: MindmapNodePatch) => void;
  onReparent: (nodeId: string, newParentId: string) => void;
  onMoveSibling: (nodeId: string, delta: number) => void;
  onDelete: (nodeId: string) => void;
  onRunBranchAction: (action: MindmapBranchAction) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onExploreNodeInAi?: (node: MindmapNode) => void;
}

export function MindmapSelectionBar({
  doc,
  node,
  theme,
  isCompact,
  busy,
  onStartEdit,
  onAddChild,
  onAddSibling,
  onUpdateNode,
  onReparent,
  onMoveSibling,
  onDelete,
  onRunBranchAction,
  onSeekAudio,
  onPeekSource,
  onExploreNodeInAi,
}: MindmapSelectionBarProps) {
  const { t } = useI18n();
  const [openPopover, setOpenPopover] = useState<'style' | 'move' | 'ai' | null>(null);
  const styleBtnRef = useRef<HTMLButtonElement>(null);
  const moveBtnRef = useRef<HTMLButtonElement>(null);
  const aiBtnRef = useRef<HTMLButtonElement>(null);

  const isRoot = node.id === doc.rootId;
  const reparentTargets = isRoot ? [] : listMindmapReparentTargets(doc, node.id);
  const hasTimestamp = typeof node.sourceRef?.audioStartMs === 'number';

  const toggle = (name: 'style' | 'move' | 'ai') =>
    setOpenPopover((prev) => (prev === name ? null : name));

  return (
    <div
      data-testid="mindmap-selection-bar"
      role="toolbar"
      aria-label={t('studio.mindmap.selectionBarAria')}
      className={
        isCompact
          ? 'kl-mindmap-floating-bar flex w-full items-center gap-1 overflow-x-auto rounded-[14px] px-2 py-1 pb-[max(4px,env(safe-area-inset-bottom))]'
          : 'kl-mindmap-floating-bar inline-flex max-w-[calc(100%-24px)] flex-wrap items-center justify-center gap-1 rounded-[14px] px-2 py-0.5'
      }
    >
      <CustomButton
        variant="ghost"
        visualSize="xs"
        data-testid="mindmap-sel-edit"
        onClick={() => onStartEdit(node.id)}
      >
        <Icon name="pencil" size={13} />
        <span>{t('studio.mindmap.editNode')}</span>
      </CustomButton>

      <CustomButton
        variant="secondary"
        visualSize="xs"
        data-testid="mindmap-sel-add-child"
        onClick={() => onAddChild(node.id)}
      >
        <Icon name="plus" size={13} />
        <span>{t('studio.mindmap.addChild')}</span>
      </CustomButton>

      {!isRoot ? (
        <CustomButton
          variant="ghost"
          visualSize="xs"
          data-testid="mindmap-sel-add-sibling"
          onClick={() => onAddSibling(node.id)}
        >
          <Icon name="plus" size={13} />
          <span>{t('studio.mindmap.addSibling')}</span>
        </CustomButton>
      ) : null}

      <CustomButton
        ref={styleBtnRef}
        variant="ghost"
        visualSize="xs"
        data-testid="mindmap-sel-style"
        aria-expanded={openPopover === 'style'}
        onClick={() => toggle('style')}
      >
        <Icon name="palette" size={13} />
        {!isCompact ? <span>{t('studio.mindmap.nodeStyle')}</span> : null}
      </CustomButton>

      {!isRoot ? (
        <CustomButton
          ref={moveBtnRef}
          variant="ghost"
          visualSize="xs"
          data-testid="mindmap-sel-move"
          aria-expanded={openPopover === 'move'}
          onClick={() => toggle('move')}
        >
          <Icon name="arrow-right" size={13} />
          {!isCompact ? <span>{t('studio.mindmap.moveUnder')}</span> : null}
        </CustomButton>
      ) : null}

      <CustomButton
        ref={aiBtnRef}
        variant="ghost"
        visualSize="xs"
        loading={busy}
        data-testid="mindmap-sel-ai"
        aria-expanded={openPopover === 'ai'}
        onClick={() => toggle('ai')}
      >
        <Icon name="sparkles" size={13} />
        <span>{t('studio.mindmap.aiMenu')}</span>
      </CustomButton>

      {hasTimestamp && onSeekAudio ? (
        <CustomButton
          variant="ghost"
          visualSize="xs"
          data-testid="mindmap-sel-audio"
          onClick={() => node.sourceRef && onSeekAudio(node.sourceRef)}
        >
          <Icon name="play" size={11} />
          <span className="font-mono tabular-nums">
            {formatTimestampMs(node.sourceRef!.audioStartMs!)}
          </span>
        </CustomButton>
      ) : null}

      {node.sourceRef && onPeekSource ? (
        <Tooltip content={t('studio.viewInNote')} placement="top">
          <button
            type="button"
            data-testid="mindmap-sel-peek"
            aria-label={t('studio.viewInNote')}
            onClick={() => node.sourceRef && onPeekSource(node.sourceRef)}
            className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
          >
            <span
              className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name="file-text" size={14} />
            </span>
          </button>
        </Tooltip>
      ) : null}

      {!isRoot ? (
        <Tooltip content={t('studio.mindmap.deleteBranch')} placement="top">
          <button
            type="button"
            data-testid="mindmap-sel-delete"
            aria-label={t('studio.mindmap.deleteBranch')}
            onClick={() => onDelete(node.id)}
            className="kl-hit-target-btn group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
          >
            <span
              className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors group-hover:bg-[var(--danger-soft)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--danger-text)' }}
            >
              <Icon name="trash" size={14} />
            </span>
          </button>
        </Tooltip>
      ) : null}

      {/* Style, Shape & Note Popover */}
      <Popover
        open={openPopover === 'style'}
        onClose={() => setOpenPopover(null)}
        anchorRef={styleBtnRef}
        ariaLabel={t('studio.mindmap.nodeStyle')}
        placement="top"
        align="center"
        className="w-[296px] p-3"
      >
        <div className="flex flex-col gap-3">
          {!isRoot ? (
            <div>
              <p
                className="m-0 mb-1.5 text-[12px] font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('studio.mindmap.branchColorLabel')}
              </p>
              <div className="flex flex-wrap items-center gap-0.5">
                {ALL_BRANCH_COLORS.map((colorKey) => {
                  const swatch = theme.branches[colorKey];
                  const active = node.branchColor === colorKey;
                  const label = t(COLOR_LABEL_KEYS[colorKey]);
                  return (
                    <Tooltip key={colorKey} content={label} placement="top">
                      <button
                        type="button"
                        data-testid={`mindmap-color-${colorKey}`}
                        aria-label={label}
                        aria-pressed={active}
                        onClick={() => onUpdateNode(node.id, { branchColor: colorKey })}
                        className="kl-hit-target-btn group -m-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                      >
                        <span
                          className="inline-flex size-[24px] items-center justify-center rounded-full border-2 transition-transform group-hover:scale-110 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                          style={{
                            backgroundColor: swatch.stroke,
                            borderColor: active ? 'var(--text-primary)' : 'transparent',
                            color: '#ffffff',
                          }}
                        >
                          {active ? <Icon name="check" size={12} /> : null}
                        </span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          ) : null}

          {!isRoot ? (
            <div>
              <p
                className="m-0 mb-1.5 text-[12px] font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('studio.mindmap.nodeKindLabel')}
              </p>
              <div className="flex flex-wrap gap-1">
                {NODE_KINDS.map(({ kind, key }) => {
                  const active = (node.nodeKind ?? 'topic') === kind;
                  return (
                    <CustomButton
                      key={kind}
                      variant={active ? 'primary' : 'secondary'}
                      visualSize="xs"
                      data-testid={`mindmap-kind-${kind}`}
                      aria-pressed={active}
                      onClick={() => onUpdateNode(node.id, { nodeKind: kind })}
                    >
                      <span>{t(key)}</span>
                    </CustomButton>
                  );
                })}
              </div>
            </div>
          ) : null}

          <CustomTextarea
            id={`mindmap-note-${node.id}`}
            label={t('studio.mindmap.noteLabel')}
            placeholder={t('studio.mindmap.notePlaceholder')}
            rows={2}
            className="kl-mindmap-popover-input"
            value={node.note ?? ''}
            onChange={(e) => onUpdateNode(node.id, { note: e.target.value })}
          />

          <div className="grid grid-cols-2 gap-2">
            <CustomInput
              id={`mindmap-time-${node.id}`}
              label={t('studio.mindmap.timeLabel')}
              placeholder={t('studio.mindmap.timePlaceholder')}
              className="kl-mindmap-popover-input"
              value={node.timeLabel ?? ''}
              onChange={(e) => onUpdateNode(node.id, { timeLabel: e.target.value })}
            />
            {!isRoot ? (
              <CustomInput
                id={`mindmap-edge-label-${node.id}`}
                label={t('studio.mindmap.edgeLabel')}
                placeholder={t('studio.mindmap.edgePlaceholder')}
                className="kl-mindmap-popover-input"
                value={node.edgeLabel ?? ''}
                onChange={(e) => onUpdateNode(node.id, { edgeLabel: e.target.value })}
              />
            ) : null}
          </div>
        </div>
      </Popover>

      {/* Accessible Move Under... + Reorder Popover */}
      <Popover
        open={openPopover === 'move'}
        onClose={() => setOpenPopover(null)}
        anchorRef={moveBtnRef}
        ariaLabel={t('studio.mindmap.moveUnderTitle')}
        placement="top"
        align="center"
        className="w-[260px] p-2"
      >
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1">
            <CustomButton
              variant="secondary"
              visualSize="xs"
              data-testid="mindmap-move-up"
              className="flex-1"
              onClick={() => onMoveSibling(node.id, -1)}
            >
              <Icon name="arrow-up" size={13} />
              <span>{t('studio.mindmap.moveUp')}</span>
            </CustomButton>
            <CustomButton
              variant="secondary"
              visualSize="xs"
              data-testid="mindmap-move-down"
              className="flex-1"
              onClick={() => onMoveSibling(node.id, 1)}
            >
              <Icon name="arrow-down" size={13} />
              <span>{t('studio.mindmap.moveDown')}</span>
            </CustomButton>
          </div>

          {reparentTargets.length > 0 ? (
            <>
              <div className="h-px" style={{ backgroundColor: 'var(--border-hairline)' }} />
              <p
                className="m-0 px-1 text-[11.5px] font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('studio.mindmap.moveUnderTitle')}
              </p>
              <div className="kl-scroll-subtle flex max-h-[200px] flex-col gap-0.5 overflow-y-auto">
                {reparentTargets.map((target) => (
                  <button
                    key={target.id}
                    type="button"
                    data-testid={`mindmap-reparent-target-${target.id}`}
                    onClick={() => {
                      onReparent(node.id, target.id);
                      setOpenPopover(null);
                    }}
                    className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left"
                  >
                    <span
                      className="flex h-[34px] w-full items-center truncate rounded-[8px] px-2 text-[12.5px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {target.label}
                    </span>
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </div>
      </Popover>

      {/* Node AI Actions Popover */}
      <Popover
        open={openPopover === 'ai'}
        onClose={() => setOpenPopover(null)}
        anchorRef={aiBtnRef}
        ariaLabel={t('studio.mindmap.aiMenu')}
        placement="top"
        align="end"
        className="w-[236px] p-1.5"
      >
        <div className="flex flex-col gap-0.5">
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
              data-testid={`mindmap-sel-ai-${action}`}
              onClick={() => {
                setOpenPopover(null);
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

          {onExploreNodeInAi ? (
            <>
              <div className="my-1 h-px" style={{ backgroundColor: 'var(--border-hairline)' }} />
              <button
                type="button"
                data-testid="mindmap-sel-explore-ai"
                onClick={() => {
                  setOpenPopover(null);
                  onExploreNodeInAi(node);
                }}
                className="kl-hit-target-btn group flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left"
              >
                <span
                  className="flex h-[36px] w-full items-center gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                  style={{ color: 'var(--accent-text)' }}
                >
                  <Icon name="message-square" size={14} />
                  <span>{t('studio.exploreInAi')}</span>
                </span>
              </button>
            </>
          ) : null}
        </div>
      </Popover>
    </div>
  );
}
