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

// Strictly lazy-loaded so heavy Studio modules add 0.0 KB to the initial bundle.
const LazyMindmapStudio = lazy(() => import('./mindmap/MindmapStudio'));
const LazyPracticeStudioView = lazy(() => import('./practice/PracticeStudioView'));
const LazyReportStudioView = lazy(() => import('./report/ReportStudioView'));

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

type StudioArtifactsState = ReturnType<typeof useStudioArtifacts>;

function buildStudioAiIntent(
  scopeKind: StudioScopeKind,
  scopeId: string,
  courseId: string | null,
  prefillPrompt?: string,
): AiChatLaunchIntent {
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
}

function resolveStudioContainerClasses(
  scopeKind: StudioScopeKind,
  tool: PostSessionTool,
  isCompact: boolean,
): { stageContainerClass: string; scrollPaddingClass: string } {
  if (scopeKind !== 'lecture') {
    return {
      stageContainerClass: 'flex w-full flex-col gap-4',
      scrollPaddingClass: 'pt-1 pb-10',
    };
  }
  let stageContainerClass = 'mx-auto flex w-full max-w-[840px] flex-col gap-4';
  if (tool === 'mindmap') {
    stageContainerClass = 'mx-auto flex w-full max-w-[1280px] flex-1 flex-col gap-4';
  } else if (tool === 'report') {
    stageContainerClass = 'mx-auto flex w-full max-w-[1120px] flex-col gap-4';
  }
  const scrollPaddingClass = isCompact
    ? 'px-4 pt-3 pb-[max(96px,env(safe-area-inset-bottom))]'
    : 'px-8 pt-6 pb-20';
  return { stageContainerClass, scrollPaddingClass };
}

function selectPeekBlocks(
  blocks: readonly NoteBlock[],
  blockId: string | null | undefined,
): readonly NoteBlock[] {
  if (!blockId) return blocks.slice(0, 8);
  const idx = blocks.findIndex((b) => b.id === blockId);
  if (idx < 0) return blocks.slice(0, 8);
  return blocks.slice(Math.max(0, idx - 2), Math.min(blocks.length, idx + 5));
}

function StudioToolLoadingFallback({ testId, label }: Readonly<{ testId: string; label: string }>) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-[360px] flex-1 items-center justify-center rounded-[16px] border text-[13.5px]"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
        color: 'var(--text-secondary)',
      }}
    >
      {label}
    </div>
  );
}

interface StudioToolStageProps {
  tool: PostSessionTool;
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  theme: AppTheme;
  isCompact: boolean;
  studio: StudioArtifactsState;
  studioArtifacts?: StudioArtifactsBridge;
  userName?: string | null;
  accountScopeKey?: string;
  noteLanguage?: NoteLanguage;
  onCreateBlock?: PostSessionStudioViewProps['onCreateBlock'];
  onSeekRef?: (ref: ArtifactSourceRef) => void;
  onPeekSource: (ref: ArtifactSourceRef) => void;
  onExplorePromptInAi?: (prompt: string) => void;
  onAskAiForItem?: (item: StudioActionItem) => void;
  onExploreNodeInAi?: (node: MindmapNode) => void;
  onSummaryChanged: () => void;
}

function StudioToolStage({
  tool,
  scopeKind,
  scopeId,
  scopeTitle,
  theme,
  isCompact,
  studio,
  studioArtifacts,
  userName,
  accountScopeKey,
  noteLanguage,
  onCreateBlock,
  onSeekRef,
  onPeekSource,
  onExplorePromptInAi,
  onAskAiForItem,
  onExploreNodeInAi,
  onSummaryChanged,
}: Readonly<StudioToolStageProps>) {
  const { t } = useI18n();
  const isLectureScope = scopeKind === 'lecture';

  if (tool === 'mindmap') {
    const fallbackBlocks = isLectureScope ? studio.getPublicBlocksForLecture(scopeId) : undefined;
    return (
      <Suspense
        fallback={
          <StudioToolLoadingFallback
            testId="mindmap-studio-loading"
            label={t('studio.mindmap.loading')}
          />
        }
      >
        <LazyMindmapStudio
          scopeKind={scopeKind}
          scopeId={scopeId}
          scopeTitle={scopeTitle}
          accountScopeKey={accountScopeKey}
          theme={theme}
          isCompact={isCompact}
          privacy={studio.privacy}
          studioArtifacts={studioArtifacts}
          noteLanguage={noteLanguage}
          fallbackPublicBlocks={fallbackBlocks}
          onCreateBlock={onCreateBlock}
          onSeekAudio={onSeekRef}
          onPeekSource={onPeekSource}
          onExploreNodeInAi={onExploreNodeInAi}
        />
      </Suspense>
    );
  }

  if (tool === 'tasks') {
    const addOpenTasks = isLectureScope ? () => studio.addOpenTasksToNotes(scopeId) : undefined;
    return (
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
        canAddToNotes={isLectureScope && Boolean(onCreateBlock)}
        onExtract={() => studio.extractFromNotes(true)}
        onAddManual={studio.addManualItem}
        onToggleStatus={studio.toggleItemStatus}
        onUpdateItem={studio.updateItem}
        onDeleteItem={studio.deleteItem}
        onRestoreItem={studio.restoreItem}
        onAddOpenTasksToNotes={addOpenTasks}
        onSeekAudio={onSeekRef}
        onPeekSource={onPeekSource}
        onAskAiForItem={onAskAiForItem}
      />
    );
  }

  if (tool === 'practice') {
    return (
      <Suspense
        fallback={
          <StudioToolLoadingFallback
            testId="practice-studio-loading"
            label={t('studio.practice.loading')}
          />
        }
      >
        <LazyPracticeStudioView
          scopeKind={scopeKind}
          scopeId={scopeId}
          scopeTitle={scopeTitle}
          accountScopeKey={accountScopeKey}
          isCompact={isCompact}
          privacy={studio.privacy}
          studioArtifacts={studioArtifacts}
          noteLanguage={noteLanguage}
          onSummaryChanged={onSummaryChanged}
          onSeekAudio={onSeekRef}
          onPeekSource={onPeekSource}
          onExploreInAi={onExplorePromptInAi}
        />
      </Suspense>
    );
  }

  return (
    <Suspense
      fallback={
        <StudioToolLoadingFallback
          testId="report-studio-loading"
          label={t('studio.report.loading')}
        />
      }
    >
      <LazyReportStudioView
        scopeKind={scopeKind}
        scopeId={scopeId}
        scopeTitle={scopeTitle}
        accountScopeKey={accountScopeKey}
        isCompact={isCompact}
        privacy={studio.privacy}
        studioArtifacts={studioArtifacts}
        noteLanguage={noteLanguage}
        onSummaryChanged={onSummaryChanged}
        onSeekAudio={onSeekRef}
        onPeekSource={onPeekSource}
        onExploreInAi={onExplorePromptInAi}
      />
    </Suspense>
  );
}

interface StudioSourcePeekBlockCardProps {
  block: NoteBlock;
  lectureId: string;
  isTarget: boolean;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
}

function StudioSourcePeekBlockCard({
  block,
  lectureId,
  isTarget,
  onSeekAudio,
}: Readonly<StudioSourcePeekBlockCardProps>) {
  const { t } = useI18n();
  const formattedTime = formatTimestampMs(block.audioStartMs);

  return (
    <div
      data-peek-highlighted={isTarget ? 'true' : undefined}
      className="rounded-[10px] border p-2.5 text-[13px] leading-[1.5]"
      style={{
        backgroundColor: isTarget ? 'var(--accent-soft)' : 'var(--bg-card)',
        borderColor: isTarget ? 'var(--accent-surface-border)' : 'var(--border-hairline)',
        color: 'var(--text-primary)',
      }}
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <span
          className="font-mono text-[11px] tabular-nums"
          style={{ color: 'var(--text-secondary)' }}
        >
          {formattedTime}
        </span>
        {onSeekAudio ? (
          <button
            type="button"
            onClick={() => onSeekAudio(lectureId, block.audioStartMs)}
            className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-end border-0 bg-transparent p-0"
            aria-label={`${t('playback.playSession')} ${formattedTime}`}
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
}

interface StudioSourcePeekDrawerProps {
  peekRef: ArtifactSourceRef;
  blocks: readonly NoteBlock[];
  onJumpToNoteBlock?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
  onClose: () => void;
}

function StudioSourcePeekDrawer({
  peekRef,
  blocks,
  onJumpToNoteBlock,
  onSeekAudio,
  onClose,
}: Readonly<StudioSourcePeekDrawerProps>) {
  const { t } = useI18n();
  const hasAudioTimestamp = typeof peekRef.audioStartMs === 'number';

  return (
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
          {hasAudioTimestamp ? (
            <span
              className="font-mono text-[11.5px] tabular-nums"
              style={{ color: 'var(--accent-text)' }}
            >
              {formatTimestampMs(peekRef.audioStartMs!)}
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
                onClose();
                onJumpToNoteBlock(peekRef);
              }}
            >
              <span>{t('studio.openInNotes')}</span>
            </CustomButton>
          ) : null}
          <Tooltip content={t('common.close')} placement="bottom">
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={onClose}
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
        {blocks.length === 0 ? (
          <p className="m-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
            {t('studio.sourcePeekEmpty')}
          </p>
        ) : (
          blocks.map((block) => (
            <StudioSourcePeekBlockCard
              key={block.id}
              block={block}
              lectureId={peekRef.lectureId}
              isTarget={Boolean(peekRef.blockId && block.id === peekRef.blockId)}
              onSeekAudio={onSeekAudio}
            />
          ))
        )}
      </div>
    </aside>
  );
}

interface StudioToolSubbarProps {
  tool: PostSessionTool;
  isCompact: boolean;
  openActionCount: number;
  dueFlashcardCount: number;
  excludedPrivateCount: number;
  onChangeTool: (tool: PostSessionTool) => void;
  onExploreInAi?: () => void;
}

function StudioToolSubbar({
  tool,
  isCompact,
  openActionCount,
  dueFlashcardCount,
  excludedPrivateCount,
  onChangeTool,
  onExploreInAi,
}: Readonly<StudioToolSubbarProps>) {
  const { t } = useI18n();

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
        badge: openActionCount > 0 ? openActionCount : undefined,
        testId: 'studio-tool-tab-tasks',
      },
      {
        value: 'practice' as const,
        label: t('studio.tabPractice'),
        badge: dueFlashcardCount > 0 ? dueFlashcardCount : undefined,
        testId: 'studio-tool-tab-practice',
      },
      {
        value: 'report' as const,
        label: t('studio.tabReport'),
        testId: 'studio-tool-tab-report',
      },
    ],
    [dueFlashcardCount, openActionCount, t],
  );

  const excludedLabel =
    excludedPrivateCount === 1
      ? t('studio.privateExcludedOne')
      : t('studio.privateExcludedMany', { count: excludedPrivateCount });

  return (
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
        {excludedPrivateCount > 0 ? (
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
            onClick={onExploreInAi}
          >
            <Icon name="sparkles" size={13.5} />
            <span>{t('studio.exploreInAi')}</span>
          </CustomButton>
        ) : null}
      </div>
    </div>
  );
}

function buildStudioAiHandlers(
  scopeKind: StudioScopeKind,
  scopeId: string,
  courseId: string | null,
  onExploreInAi?: (intent: AiChatLaunchIntent) => void,
) {
  if (!onExploreInAi) {
    return {
      onExploreDefault: undefined,
      onExplorePrompt: undefined,
      onAskAiForItem: undefined,
      onExploreNodeInAi: undefined,
    };
  }
  const launch = (prompt?: string) =>
    onExploreInAi(buildStudioAiIntent(scopeKind, scopeId, courseId, prompt));
  return {
    onExploreDefault: () => launch(),
    onExplorePrompt: (prompt: string) => launch(prompt),
    onAskAiForItem: (item: StudioActionItem) =>
      launch(`Help me break down next steps for: "${item.title}"`),
    onExploreNodeInAi: (node: MindmapNode) => {
      const context = node.note ? ` (${node.note})` : '';
      launch(`Explain and expand on the concept "${node.label}"${context} from my notes.`);
    },
  };
}

function buildSeekRefHandler(onSeekAudio?: (lectureId: string, positionMs: number) => void) {
  if (!onSeekAudio) return undefined;
  return (ref: ArtifactSourceRef) => {
    if (typeof ref.audioStartMs === 'number') {
      onSeekAudio(ref.lectureId, ref.audioStartMs);
    }
  };
}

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

  const handleSeekRef = buildSeekRefHandler(onSeekAudio);
  const aiHandlers = buildStudioAiHandlers(scopeKind, scopeId, courseId, onExploreInAi);

  const handlePeekSource = (ref: ArtifactSourceRef) => {
    if (isCompact) {
      onJumpToNoteBlock?.(ref);
      return;
    }
    setPeekRef(ref);
  };

  const peekBlocks = useMemo(() => {
    if (!peekRef) return [];
    return selectPeekBlocks(studio.getPublicBlocksForLecture(peekRef.lectureId), peekRef.blockId);
  }, [peekRef, studio]);

  const { stageContainerClass, scrollPaddingClass } = resolveStudioContainerClasses(
    scopeKind,
    tool,
    isCompact,
  );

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
          className={`kl-scroll-subtle flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain ${scrollPaddingClass}`}
        >
          <div className={stageContainerClass}>
            {headerSlot}

            <StudioToolSubbar
              tool={tool}
              isCompact={isCompact}
              openActionCount={studio.summary.openActionCount}
              dueFlashcardCount={studio.summary.dueFlashcardCount}
              excludedPrivateCount={studio.privacy.excludedPrivateCount}
              onChangeTool={onChangeTool}
              onExploreInAi={aiHandlers.onExploreDefault}
            />

            <StudioToolStage
              tool={tool}
              scopeKind={scopeKind}
              scopeId={scopeId}
              scopeTitle={scopeTitle}
              theme={theme}
              isCompact={isCompact}
              studio={studio}
              studioArtifacts={studioArtifacts}
              userName={userName}
              accountScopeKey={accountScopeKey}
              noteLanguage={noteLanguage}
              onCreateBlock={onCreateBlock}
              onSeekRef={handleSeekRef}
              onPeekSource={handlePeekSource}
              onExplorePromptInAi={aiHandlers.onExplorePrompt}
              onAskAiForItem={aiHandlers.onAskAiForItem}
              onExploreNodeInAi={aiHandlers.onExploreNodeInAi}
              onSummaryChanged={() => void studio.refreshSummary()}
            />
          </div>
        </div>

        {!isCompact && peekRef ? (
          <StudioSourcePeekDrawer
            peekRef={peekRef}
            blocks={peekBlocks}
            onJumpToNoteBlock={onJumpToNoteBlock}
            onSeekAudio={onSeekAudio}
            onClose={() => setPeekRef(null)}
          />
        ) : null}
      </div>
    </div>
  );
}
