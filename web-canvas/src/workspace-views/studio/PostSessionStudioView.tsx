import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import type {
  AppTheme,
  BlockType,
  IntentReply,
  Lecture,
  NoteBlock,
  StudioArtifactsBridge,
} from '../../bridge-client';
import { useI18n } from '../../i18n';
import { RichInlineText, formatTimestampMs } from '../../living-editor';
import type { NoteLanguage } from '../../shared/noteLanguage';
import type {
  ArtifactSourceRef,
  MindmapNode,
  StudioActionItem,
  StudioScopeKind,
} from '../../shared/studioArtifactTypes';
import type { AiChatLaunchIntent, PostSessionTool } from '../../shared/workspaceIntents';
import { CustomButton, Icon, SegmentedControl, Tooltip } from '../../ui-primitives';
import { ActionHubView } from './ActionHubView';
import { useStudioArtifacts } from './useStudioArtifacts';

// Strictly lazy-loaded so @xyflow/react + @dagrejs/dagre add 0.0 KB to the initial bundle.
const LazyMindmapStudio = lazy(() => import('./mindmap/MindmapStudio'));

export type PostSessionStudioViewProps = Readonly<{
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  courseId: string | null;
  theme?: AppTheme;
  isCompact: boolean;
  tool: PostSessionTool;
  onChangeTool: (tool: PostSessionTool) => void;
  studioArtifacts?: StudioArtifactsBridge;
  activeLectureId: string | null;
  activeLectureBlocks: readonly NoteBlock[];
  lectures: readonly Lecture[];
  userName?: string | null;
  accountScopeKey?: string;
  noteLanguage?: NoteLanguage;
  headerSlot?: ReactNode;
  onEditBlock?: (input: {
    lectureId: string;
    blockId: string;
    contentMd: string;
  }) => Promise<IntentReply>;
  onCreateBlock?: (input: {
    lectureId: string;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
  }) => Promise<IntentReply>;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
  onJumpToNoteBlock?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (intent: AiChatLaunchIntent) => void;
}>;

export function PostSessionStudioView({
  scopeKind,
  scopeId,
  scopeTitle,
  courseId,
  theme = 'light',
  isCompact,
  tool,
  onChangeTool,
  studioArtifacts,
  activeLectureId,
  activeLectureBlocks,
  lectures,
  userName,
  accountScopeKey,
  noteLanguage,
  headerSlot,
  onEditBlock,
  onCreateBlock,
  onSeekAudio,
  onJumpToNoteBlock,
  onExploreInAi,
}: PostSessionStudioViewProps) {
  const { t } = useI18n();
  const [peekRef, setPeekRef] = useState<ArtifactSourceRef | null>(null);

  const scope = useMemo(() => ({ scopeKind, scopeId }), [scopeId, scopeKind]);

  const studio = useStudioArtifacts({
    studioArtifacts,
    scope,
    activeLectureId,
    activeLectureBlocks,
    lectures,
    userName,
    accountScopeKey,
    noteLanguage,
    onEditBlock,
    onCreateBlock,
  });

  const toolOptions = useMemo(
    () => [
      {
        value: 'mindmap' as const,
        label: t('studio.tabMindmap'),
        testId: 'studio-tool-tab-mindmap',
      },
      {
        value: 'tasks' as const,
        label: t('studio.tabTasks'),
        badge: studio.summary.openActionCount > 0 ? studio.summary.openActionCount : undefined,
        testId: 'studio-tool-tab-tasks',
      },
      {
        value: 'practice' as const,
        label: t('studio.tabPractice'),
        testId: 'studio-tool-tab-practice',
      },
      {
        value: 'report' as const,
        label: t('studio.tabReport'),
        testId: 'studio-tool-tab-report',
      },
    ],
    [studio.summary.openActionCount, t],
  );

  const handleSeekRef = (ref: ArtifactSourceRef) => {
    if (!onSeekAudio) return;
    if (typeof ref.audioStartMs === 'number') {
      onSeekAudio(ref.lectureId, ref.audioStartMs);
    }
  };

  const handlePeekSource = (ref: ArtifactSourceRef) => {
    if (isCompact) {
      onJumpToNoteBlock?.(ref);
      return;
    }
    setPeekRef(ref);
  };

  const buildAiIntent = (prefillPrompt?: string): AiChatLaunchIntent => {
    if (scopeKind === 'lecture' && courseId) {
      return {
        scope: { kind: 'lecture', courseId, lectureId: scopeId },
        prefillPrompt,
        returnTo: { view: 'lecture', courseId, lectureId: scopeId },
      };
    }
    if (courseId) {
      return {
        scope: { kind: 'course', courseId },
        prefillPrompt,
        returnTo: { view: 'course', courseId },
      };
    }
    return {
      scope: { kind: 'library' },
      prefillPrompt,
      returnTo: { view: 'home' },
    };
  };

  const handleAskAiForItem = (item: StudioActionItem) => {
    if (!onExploreInAi) return;
    onExploreInAi(
      buildAiIntent(`Help me break down next steps for: "${item.title}"`),
    );
  };

  const handleExploreNodeInAi = (node: MindmapNode) => {
    if (!onExploreInAi) return;
    const context = node.note ? ` (${node.note})` : '';
    onExploreInAi(
      buildAiIntent(`Explain and expand on the concept "${node.label}"${context} from my notes.`),
    );
  };

  const peekBlocks = useMemo(() => {
    if (!peekRef) return [];
    const blocks = studio.getPublicBlocksForLecture(peekRef.lectureId);
    if (!peekRef.blockId) return blocks.slice(0, 8);
    const idx = blocks.findIndex((b) => b.id === peekRef.blockId);
    if (idx < 0) return blocks.slice(0, 8);
    return blocks.slice(Math.max(0, idx - 2), Math.min(blocks.length, idx + 5));
  }, [peekRef, studio]);

  const excludedLabel =
    studio.privacy.excludedPrivateCount === 1
      ? t('studio.privateExcludedOne')
      : t('studio.privateExcludedMany', { count: studio.privacy.excludedPrivateCount });

  const renderUpcomingPlaceholder = (kind: 'practice' | 'report') => {
    const labelKey = kind === 'practice' ? 'studio.tabPractice' : 'studio.tabReport';
    const descKey = kind === 'practice' ? 'studio.upcomingPracticeDesc' : 'studio.upcomingReportDesc';
    const iconName = kind === 'practice' ? 'layers' : 'file-text';

    return (
      <section
        data-testid={`studio-upcoming-${kind}`}
        aria-label={t(labelKey)}
        className="mx-auto flex w-full max-w-[640px] flex-col items-center gap-3 rounded-[16px] border px-6 py-12 text-center"
        style={{
          backgroundColor: 'var(--bg-card)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <span
          className="inline-flex size-12 items-center justify-center rounded-[14px]"
          style={{
            backgroundColor: 'var(--accent-soft)',
            color: 'var(--accent-text)',
          }}
        >
          <Icon name={iconName} size={22} />
        </span>
        <span
          className="rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          {t('studio.badgeUpcoming')}
        </span>
        <h2
          className="m-0 text-[18px] font-semibold tracking-[-0.015em]"
          style={{ color: 'var(--text-primary)' }}
        >
          {t('studio.upcomingTitle', { tool: t(labelKey) })}
        </h2>
        <p
          className="m-0 max-w-[460px] text-[13.5px] leading-[1.55]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t(descKey)}
        </p>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <CustomButton
            variant="primary"
            visualSize="sm"
            onClick={() => onChangeTool('tasks')}
          >
            <Icon name="check-circle" size={14} />
            <span>{t('studio.goToActionHub')}</span>
          </CustomButton>
          {onExploreInAi ? (
            <CustomButton
              variant="secondary"
              visualSize="sm"
              onClick={() => onExploreInAi(buildAiIntent())}
            >
              <Icon name="sparkles" size={14} />
              <span>{t('studio.exploreInAi')}</span>
            </CustomButton>
          ) : null}
        </div>
      </section>
    );
  };

  return (
    <div
      data-testid="post-session-studio-view"
      data-studio-scope={scopeKind}
      data-studio-tool={tool}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          className={`kl-scroll-subtle flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain ${
            scopeKind === 'lecture'
              ? isCompact
                ? 'px-4 pt-3 pb-[max(96px,env(safe-area-inset-bottom))]'
                : 'px-8 pt-6 pb-20'
              : 'pt-1 pb-10'
          }`}
        >
          <div
            className={
              scopeKind === 'lecture'
                ? tool === 'mindmap'
                  ? 'mx-auto flex w-full max-w-[1280px] flex-1 flex-col gap-4'
                  : 'mx-auto flex w-full max-w-[840px] flex-col gap-4'
                : 'flex w-full flex-col gap-4'
            }
          >
            {headerSlot}

            {/* Calm Studio Sub-Bar */}
            <div
              data-testid="studio-tool-subbar"
              className="flex flex-wrap items-center justify-between gap-2.5 pb-3"
              style={{ borderBottom: '1px solid var(--border-hairline)' }}
            >
              <div className={isCompact ? 'kl-scroll-fade-x max-w-full overflow-x-auto' : undefined}>
                <SegmentedControl<PostSessionTool>
                  ariaLabel={t('studio.toolsAria')}
                  groupRole="tablist"
                  size="sm"
                  value={tool}
                  onChange={onChangeTool}
                  options={toolOptions}
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {studio.privacy.excludedPrivateCount > 0 ? (
                  <span
                    data-testid="studio-private-excluded-pill"
                    role="status"
                    className="inline-flex h-[28px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Icon name="lock" size={12} />
                    <span>{excludedLabel}</span>
                  </span>
                ) : null}

                {onExploreInAi ? (
                  <CustomButton
                    variant="secondary"
                    visualSize="sm"
                    data-testid="studio-explore-in-ai"
                    onClick={() => onExploreInAi(buildAiIntent())}
                  >
                    <Icon name="sparkles" size={13.5} />
                    <span>{t('studio.exploreInAi')}</span>
                  </CustomButton>
                ) : null}
              </div>
            </div>

            {/* Tool Content Stage */}
            {tool === 'mindmap' ? (
              <Suspense
                fallback={
                  <div
                    data-testid="mindmap-studio-loading"
                    className="flex min-h-[360px] flex-1 items-center justify-center rounded-[16px] border text-[13.5px]"
                    style={{
                      backgroundColor: 'var(--bg-card)',
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {t('studio.mindmap.loading')}
                  </div>
                }
              >
                <LazyMindmapStudio
                  scopeKind={scopeKind}
                  scopeId={scopeId}
                  scopeTitle={scopeTitle}
                  theme={theme}
                  isCompact={isCompact}
                  privacy={studio.privacy}
                  studioArtifacts={studioArtifacts}
                  noteLanguage={noteLanguage}
                  fallbackPublicBlocks={
                    scopeKind === 'lecture'
                      ? studio.getPublicBlocksForLecture(scopeId)
                      : undefined
                  }
                  onCreateBlock={onCreateBlock}
                  onSeekAudio={onSeekAudio ? handleSeekRef : undefined}
                  onPeekSource={handlePeekSource}
                  onExploreNodeInAi={onExploreInAi ? handleExploreNodeInAi : undefined}
                />
              </Suspense>
            ) : tool === 'tasks' ? (
              <ActionHubView
                scopeKind={scopeKind}
                scopeTitle={scopeTitle}
                isCompact={isCompact}
                items={studio.items}
                detectedParticipants={studio.detectedParticipants}
                privacy={studio.privacy}
                loading={studio.loading}
                extracting={studio.extracting}
                userName={userName}
                canAddToNotes={scopeKind === 'lecture' && Boolean(onCreateBlock)}
                onExtract={() => studio.extractFromNotes(true)}
                onAddManual={studio.addManualItem}
                onToggleStatus={studio.toggleItemStatus}
                onUpdateItem={studio.updateItem}
                onDeleteItem={studio.deleteItem}
                onRestoreItem={studio.restoreItem}
                onAddOpenTasksToNotes={
                  scopeKind === 'lecture'
                    ? () => studio.addOpenTasksToNotes(scopeId)
                    : undefined
                }
                onSeekAudio={onSeekAudio ? handleSeekRef : undefined}
                onPeekSource={handlePeekSource}
                onAskAiForItem={onExploreInAi ? handleAskAiForItem : undefined}
              />
            ) : (
              renderUpcomingPlaceholder(tool)
            )}
          </div>
        </div>

        {/* Non-blocking Desktop Source-Note Peek Drawer */}
        {!isCompact && peekRef ? (
          <aside
            data-testid="studio-source-peek-drawer"
            aria-label={t('studio.sourcePeekTitle')}
            className="flex h-full w-[340px] shrink-0 flex-col border-l"
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div
              className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="min-w-0">
                <p
                  className="m-0 truncate text-[13px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {peekRef.lectureTitle ?? t('studio.sourcePeekTitle')}
                </p>
                {typeof peekRef.audioStartMs === 'number' ? (
                  <span
                    className="font-mono text-[11.5px] tabular-nums"
                    style={{ color: 'var(--accent-text)' }}
                  >
                    {formatTimestampMs(peekRef.audioStartMs)}
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {onJumpToNoteBlock ? (
                  <CustomButton
                    variant="secondary"
                    visualSize="xs"
                    data-testid="studio-source-peek-open-notes"
                    onClick={() => {
                      const target = peekRef;
                      setPeekRef(null);
                      onJumpToNoteBlock(target);
                    }}
                  >
                    <span>{t('studio.openInNotes')}</span>
                  </CustomButton>
                ) : null}
                <Tooltip content={t('common.close')} placement="bottom">
                  <button
                    type="button"
                    aria-label={t('common.close')}
                    onClick={() => setPeekRef(null)}
                    className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                  >
                    <span
                      className="inline-flex size-[30px] items-center justify-center rounded-full hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <Icon name="x" size={16} />
                    </span>
                  </button>
                </Tooltip>
              </div>
            </div>

            <div className="kl-scroll-subtle flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3.5">
              {peekBlocks.length === 0 ? (
                <p className="m-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                  {t('studio.sourcePeekEmpty')}
                </p>
              ) : (
                peekBlocks.map((block) => {
                  const isTarget = Boolean(peekRef.blockId && block.id === peekRef.blockId);
                  return (
                    <div
                      key={block.id}
                      data-peek-highlighted={isTarget ? 'true' : undefined}
                      className="rounded-[10px] border p-2.5 text-[13px] leading-[1.5]"
                      style={{
                        backgroundColor: isTarget ? 'var(--accent-soft)' : 'var(--bg-card)',
                        borderColor: isTarget
                          ? 'var(--accent-surface-border)'
                          : 'var(--border-hairline)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span
                          className="font-mono text-[11px] tabular-nums"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {formatTimestampMs(block.audioStartMs)}
                        </span>
                        {onSeekAudio ? (
                          <button
                            type="button"
                            onClick={() => onSeekAudio(peekRef.lectureId, block.audioStartMs)}
                            className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-end border-0 bg-transparent p-0"
                            aria-label={`${t('playback.playSession')} ${formatTimestampMs(block.audioStartMs)}`}
                          >
                            <span
                              className="inline-flex h-[24px] items-center gap-1 rounded-full px-2 text-[11px] font-medium group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                              style={{
                                backgroundColor: 'var(--bg-subtle)',
                                color: 'var(--accent-text)',
                              }}
                            >
                              <Icon name="play" size={9.5} />
                            </span>
                          </button>
                        ) : null}
                      </div>
                      <RichInlineText text={block.contentMd} />
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
