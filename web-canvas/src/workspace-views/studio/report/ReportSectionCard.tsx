import { useEffect, useId, useMemo, useState } from 'react';
import { useI18n } from '../../../i18n';
import { formatTimestampMs, RichInlineText } from '../../../living-editor';
import type { ArtifactSourceRef, ReportSection } from '../../../shared/studioArtifactTypes';
import {
  MAX_REPORT_SECTION_CHARS,
  parseReportMarkdownBlocks,
  type ReportRenderedBlock,
} from '../../../shared/studioReportEngine';
import { CustomButton, Icon, type IconName } from '../../../ui-primitives';

export type ReportSectionCardProps = Readonly<{
  section: ReportSection;
  index: number;
  totalCount: number;
  includeTimestamps: boolean;
  isCompact: boolean;
  regenerating: boolean;
  canRegenerate: boolean;
  onSaveEdit: (sectionId: string, heading: string, bodyMd: string) => void;
  onToggleLock: (sectionId: string) => void;
  onToggleEnabled: (sectionId: string) => void;
  onMove: (sectionId: string, direction: -1 | 1) => void;
  onRegenerate: (sectionId: string) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onAskAi?: (section: ReportSection) => void;
}>;

interface KeyedItem<T> {
  readonly item: T;
  readonly key: string;
}

function withStableKeys<T>(
  items: readonly T[],
  getSeed: (item: T) => string,
): KeyedItem<T>[] {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const seed = getSeed(item);
    const seen = (counts.get(seed) ?? 0) + 1;
    counts.set(seed, seen);
    return { item, key: `${seed}#${seen}` };
  });
}

function parseChecklistItem(item: string): { checked: boolean; label: string } | null {
  if (item.startsWith('[ ] ')) {
    return { checked: false, label: item.slice(4) };
  }
  if (item.startsWith('[x] ') || item.startsWith('[X] ')) {
    return { checked: true, label: item.slice(4) };
  }
  return null;
}

function blockKeySeed(block: ReportRenderedBlock): string {
  if (block.kind === 'subheading' || block.kind === 'paragraph') {
    return `${block.kind}:${block.text.slice(0, 64)}`;
  }
  if (block.kind === 'bullet_list' || block.kind === 'numbered_list') {
    return `${block.kind}:${block.items.slice(0, 2).join('|').slice(0, 64)}`;
  }
  return `table:${block.table.headers.join('|').slice(0, 64)}`;
}

interface ToolbarIconButtonProps {
  icon: IconName;
  ariaLabel: string;
  testId: string;
  active?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  spinning?: boolean;
  onClick: () => void;
}

function ToolbarIconButton({
  icon,
  ariaLabel,
  testId,
  active = false,
  pressed,
  disabled = false,
  spinning = false,
  onClick,
}: ToolbarIconButtonProps) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={ariaLabel}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className="kl-hit-target-btn group -my-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-40"
    >
      <span
        className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
        style={{
          backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
          color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
        }}
      >
        <Icon
          name={icon}
          size={14}
          className={spinning ? 'motion-safe:animate-spin' : undefined}
        />
      </span>
    </button>
  );
}

function BulletListItem({ text }: Readonly<{ text: string }>) {
  const parsed = parseChecklistItem(text);
  if (!parsed) {
    return (
      <li className="leading-[1.6]">
        <RichInlineText text={text} />
      </li>
    );
  }
  const boxStyle = {
    backgroundColor: parsed.checked ? 'var(--accent)' : 'transparent',
    borderColor: parsed.checked ? 'var(--accent)' : 'var(--border-strong)',
    color: 'var(--on-accent)',
  };
  return (
    <li className="-ml-4 flex list-none items-start gap-2 leading-[1.6]">
      <span
        aria-hidden="true"
        className="mt-[5px] inline-flex size-[15px] shrink-0 items-center justify-center rounded-[4px] border"
        style={boxStyle}
      >
        {parsed.checked ? <Icon name="check" size={10} strokeWidth={2.5} /> : null}
      </span>
      <span className={parsed.checked ? 'line-through opacity-70' : undefined}>
        <RichInlineText text={parsed.label} />
      </span>
    </li>
  );
}

function ReportTableBlock({
  table,
}: Readonly<{ table: Extract<ReportRenderedBlock, { kind: 'table' }>['table'] }>) {
  const keyedHeaders = withStableKeys(table.headers, (h) => `h:${h}`);
  const keyedRows = withStableKeys(table.rows, (r) => `r:${r.join('|').slice(0, 80)}`);

  return (
    <div
      className="my-1 max-w-full overflow-x-auto rounded-[10px] border"
      style={{ borderColor: 'var(--border-hairline)' }}
    >
      <table className="w-full border-collapse text-left text-[13.5px]">
        <thead>
          <tr style={{ backgroundColor: 'var(--bg-subtle)' }}>
            {keyedHeaders.map((hdr, colPos) => (
              <th
                key={hdr.key}
                className="border-b px-3 py-2 font-semibold"
                style={{
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                  textAlign: table.alignments[colPos] ?? 'left',
                }}
              >
                <RichInlineText text={hdr.item} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {keyedRows.map((rowEntry) => (
            <tr
              key={rowEntry.key}
              className="border-t first:border-t-0"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {keyedHeaders.map((hdr, colPos) => (
                <td
                  key={`${rowEntry.key}::${hdr.key}`}
                  className="px-3 py-2 align-top leading-[1.55]"
                  style={{
                    color: 'var(--text-primary)',
                    textAlign: table.alignments[colPos] ?? 'left',
                  }}
                >
                  <RichInlineText text={rowEntry.item[colPos] ?? ''} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ReportBodyBlockView({ block }: Readonly<{ block: ReportRenderedBlock }>) {
  if (block.kind === 'subheading') {
    return (
      <h4
        className="m-0 mt-3 text-[14px] font-semibold leading-snug"
        style={{ color: 'var(--text-primary)' }}
      >
        <RichInlineText text={block.text} />
      </h4>
    );
  }
  if (block.kind === 'paragraph') {
    return (
      <p
        className="m-0 text-[14.5px] leading-[1.68]"
        style={{ color: 'var(--text-primary)' }}
      >
        <RichInlineText text={block.text} />
      </p>
    );
  }
  if (block.kind === 'bullet_list') {
    const keyed = withStableKeys(block.items, (item) => `b:${item.slice(0, 64)}`);
    return (
      <ul
        className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-[14.5px]"
        style={{ color: 'var(--text-primary)' }}
      >
        {keyed.map((entry) => (
          <BulletListItem key={entry.key} text={entry.item} />
        ))}
      </ul>
    );
  }
  if (block.kind === 'numbered_list') {
    const keyed = withStableKeys(block.items, (item) => `n:${item.slice(0, 64)}`);
    return (
      <ol
        className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-[14.5px]"
        style={{ color: 'var(--text-primary)' }}
      >
        {keyed.map((entry) => (
          <li key={entry.key} className="leading-[1.6]">
            <RichInlineText text={entry.item} />
          </li>
        ))}
      </ol>
    );
  }
  return <ReportTableBlock table={block.table} />;
}

interface CitationPillItemProps {
  sectionId: string;
  position: number;
  sourceRef: ArtifactSourceRef;
  includeTimestamps: boolean;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
}

function CitationPillItem({
  sectionId,
  position,
  sourceRef,
  includeTimestamps,
  onPeekSource,
  onSeekAudio,
}: CitationPillItemProps) {
  const hasAudio = includeTimestamps && typeof sourceRef.audioStartMs === 'number';
  const timeStr = hasAudio ? formatTimestampMs(sourceRef.audioStartMs!) : null;
  const lectureName = sourceRef.lectureTitle?.trim() || '';
  const pillText = [lectureName, timeStr].filter(Boolean).join(' · ');
  if (!pillText) return null;

  const canPrimaryClick = Boolean(onPeekSource) || (hasAudio && Boolean(onSeekAudio));
  const handlePrimaryClick = () => {
    if (onPeekSource) {
      onPeekSource(sourceRef);
    } else if (hasAudio && onSeekAudio) {
      onSeekAudio(sourceRef);
    }
  };
  const showSeparateSeek = hasAudio && Boolean(onSeekAudio) && Boolean(onPeekSource);

  return (
    <div className="inline-flex items-center gap-1">
      <button
        type="button"
        data-testid={`report-citation-peek-${sectionId}-${position}`}
        onClick={handlePrimaryClick}
        disabled={!canPrimaryClick}
        className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0 disabled:cursor-default"
      >
        <span
          className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 font-mono text-[11.5px] font-medium tabular-nums transition-colors duration-150 hover:opacity-85 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <Icon name="file-text" size={11} />
          <span className="max-w-[180px] truncate">{pillText}</span>
        </span>
      </button>
      {showSeparateSeek ? (
        <button
          type="button"
          data-testid={`report-citation-seek-${sectionId}-${position}`}
          aria-label={timeStr ?? ''}
          onClick={() => onSeekAudio?.(sourceRef)}
          className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
        >
          <span
            className="inline-flex h-[26px] items-center gap-1 rounded-full px-2 font-mono text-[11px] font-medium tabular-nums transition-colors duration-150 hover:opacity-85 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-text)',
            }}
          >
            <Icon name="play" size={10} />
            <span>{timeStr}</span>
          </span>
        </button>
      ) : null}
    </div>
  );
}

interface CitationPillsProps {
  sectionId: string;
  citations: readonly ArtifactSourceRef[];
  includeTimestamps: boolean;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
}

function CitationPills({
  sectionId,
  citations,
  includeTimestamps,
  onPeekSource,
  onSeekAudio,
}: CitationPillsProps) {
  if (citations.length === 0) return null;
  const keyed = withStableKeys(
    citations,
    (ref) => `${ref.lectureId}|${ref.blockId ?? 'nb'}|${ref.audioStartMs ?? 'nt'}`,
  );

  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-1.5 border-t pt-2.5"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      {keyed.map((entry, position) => (
        <CitationPillItem
          key={entry.key}
          sectionId={sectionId}
          position={position}
          sourceRef={entry.item}
          includeTimestamps={includeTimestamps}
          onPeekSource={onPeekSource}
          onSeekAudio={onSeekAudio}
        />
      ))}
    </div>
  );
}

interface ReportSectionEditorProps {
  sectionId: string;
  sectionHeading: string;
  headingDraft: string;
  bodyDraft: string;
  isCompact: boolean;
  onChangeHeading: (value: string) => void;
  onChangeBody: (value: string) => void;
  onCommit: () => void;
}

function ReportSectionEditor({
  sectionId,
  sectionHeading,
  headingDraft,
  bodyDraft,
  isCompact,
  onChangeHeading,
  onChangeBody,
  onCommit,
}: ReportSectionEditorProps) {
  const { t } = useI18n();
  const headingInputId = useId();
  const bodyInputId = useId();
  const editorRows = Math.max(4, Math.min(16, bodyDraft.split('\n').length + 1));
  const bodyFontClass = isCompact ? 'text-[16px]' : 'text-[16px] min-[960px]:text-[14px]';

  return (
    <div className="mt-3 flex flex-col gap-2.5">
      <div>
        <label htmlFor={headingInputId} className="sr-only">
          {t('studio.report.sectionEdit')}
        </label>
        <input
          id={headingInputId}
          type="text"
          maxLength={160}
          data-testid={`report-section-heading-input-${sectionId}`}
          value={headingDraft}
          onChange={(e) => onChangeHeading(e.target.value)}
          className="min-h-[44px] w-full rounded-[10px] border px-3 py-2 text-[16px] font-semibold outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-text)] min-[960px]:text-[15px]"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-control)',
            color: 'var(--text-primary)',
          }}
        />
      </div>
      <div>
        <label htmlFor={bodyInputId} className="sr-only">
          {sectionHeading}
        </label>
        <textarea
          id={bodyInputId}
          data-testid={`report-section-body-input-${sectionId}`}
          rows={editorRows}
          maxLength={MAX_REPORT_SECTION_CHARS}
          value={bodyDraft}
          onChange={(e) => onChangeBody(e.target.value)}
          className={`w-full rounded-[10px] border px-3 py-2.5 leading-[1.6] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-text)] ${bodyFontClass}`}
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-control)',
            color: 'var(--text-primary)',
            fontFamily: 'var(--font-sans)',
          }}
        />
      </div>
      <div className="flex items-center justify-end gap-2">
        <CustomButton
          variant="primary"
          visualSize="sm"
          data-testid={`report-section-done-${sectionId}`}
          onClick={onCommit}
        >
          <Icon name="check" size={14} />
          <span>{t('studio.report.sectionDoneEditing')}</span>
        </CustomButton>
      </div>
    </div>
  );
}

interface ReportSectionReadBodyProps {
  section: ReportSection;
  includeTimestamps: boolean;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
}

function ReportSectionReadBody({
  section,
  includeTimestamps,
  onPeekSource,
  onSeekAudio,
}: ReportSectionReadBodyProps) {
  const { t } = useI18n();
  const parsedBlocks = useMemo(
    () => parseReportMarkdownBlocks(section.bodyMd),
    [section.bodyMd],
  );
  const keyedBlocks = useMemo(
    () => withStableKeys(parsedBlocks, blockKeySeed),
    [parsedBlocks],
  );

  return (
    <div className="mt-3 flex flex-col gap-2.5">
      {keyedBlocks.length > 0 ? (
        keyedBlocks.map((entry) => <ReportBodyBlockView key={entry.key} block={entry.item} />)
      ) : (
        <p className="m-0 text-[13.5px] italic" style={{ color: 'var(--text-muted)' }}>
          {t('studio.report.sectionEmptyBody')}
        </p>
      )}
      <CitationPills
        sectionId={section.id}
        citations={section.citations}
        includeTimestamps={includeTimestamps}
        onPeekSource={onPeekSource}
        onSeekAudio={onSeekAudio}
      />
    </div>
  );
}

interface SectionActionToolbarProps {
  section: ReportSection;
  index: number;
  totalCount: number;
  editing: boolean;
  regenerating: boolean;
  canRegenerate: boolean;
  onToggleEdit: () => void;
  onToggleLock: (sectionId: string) => void;
  onRegenerate: (sectionId: string) => void;
  onMove: (sectionId: string, direction: -1 | 1) => void;
  onToggleEnabled: (sectionId: string) => void;
  onAskAi?: (section: ReportSection) => void;
}

function SectionActionToolbar({
  section,
  index,
  totalCount,
  editing,
  regenerating,
  canRegenerate,
  onToggleEdit,
  onToggleLock,
  onRegenerate,
  onMove,
  onToggleEnabled,
  onAskAi,
}: SectionActionToolbarProps) {
  const { t } = useI18n();
  const lockLabel = section.lockedByUser
    ? t('studio.report.sectionUnlock')
    : t('studio.report.sectionLock');
  const regenLabel = regenerating
    ? t('studio.report.sectionRegenerating')
    : t('studio.report.sectionRegenerate');
  const visibilityLabel = section.enabled
    ? t('studio.report.sectionHide')
    : t('studio.report.sectionShow');
  const visibilityIcon: IconName = section.enabled ? 'eye' : 'eye-off';

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 sm:justify-end">
      <div className="inline-flex items-center">
        <ToolbarIconButton
          icon="pencil"
          ariaLabel={t('studio.report.sectionEdit')}
          testId={`report-section-edit-${section.id}`}
          active={editing}
          disabled={regenerating}
          onClick={onToggleEdit}
        />
        <ToolbarIconButton
          icon="lock"
          ariaLabel={lockLabel}
          testId={`report-section-lock-${section.id}`}
          active={section.lockedByUser}
          pressed={section.lockedByUser}
          onClick={() => onToggleLock(section.id)}
        />
        <ToolbarIconButton
          icon="refresh-cw"
          ariaLabel={regenLabel}
          testId={`report-section-regen-${section.id}`}
          disabled={!canRegenerate || regenerating || editing}
          spinning={regenerating}
          onClick={() => onRegenerate(section.id)}
        />
        {onAskAi ? (
          <ToolbarIconButton
            icon="message-square"
            ariaLabel={t('studio.report.sectionAskAi')}
            testId={`report-section-ask-${section.id}`}
            onClick={() => onAskAi(section)}
          />
        ) : null}
      </div>

      <div className="inline-flex items-center">
        <ToolbarIconButton
          icon="arrow-up"
          ariaLabel={t('studio.report.sectionMoveUp')}
          testId={`report-section-up-${section.id}`}
          disabled={index === 0}
          onClick={() => onMove(section.id, -1)}
        />
        <ToolbarIconButton
          icon="arrow-down"
          ariaLabel={t('studio.report.sectionMoveDown')}
          testId={`report-section-down-${section.id}`}
          disabled={index >= totalCount - 1}
          onClick={() => onMove(section.id, 1)}
        />
        <ToolbarIconButton
          icon={visibilityIcon}
          ariaLabel={visibilityLabel}
          testId={`report-section-visibility-${section.id}`}
          active={!section.enabled}
          pressed={!section.enabled}
          onClick={() => onToggleEnabled(section.id)}
        />
      </div>
    </div>
  );
}

function resolveCardVisuals(section: ReportSection) {
  return {
    cardStyle: {
      backgroundColor: section.enabled ? 'var(--bg-card)' : 'var(--bg-rail)',
      borderColor: section.lockedByUser ? 'var(--accent-surface-border)' : 'var(--border-hairline)',
      borderStyle: section.enabled ? ('solid' as const) : ('dashed' as const),
    },
    headingColor: section.enabled ? 'var(--text-primary)' : 'var(--text-secondary)',
    lockedAttr: section.lockedByUser ? 'true' : 'false',
    enabledAttr: section.enabled ? 'true' : 'false',
  };
}

export function ReportSectionCard({
  section,
  index,
  totalCount,
  includeTimestamps,
  isCompact,
  regenerating,
  canRegenerate,
  onSaveEdit,
  onToggleLock,
  onToggleEnabled,
  onMove,
  onRegenerate,
  onSeekAudio,
  onPeekSource,
  onAskAi,
}: ReportSectionCardProps) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [headingDraft, setHeadingDraft] = useState(section.heading);
  const [bodyDraft, setBodyDraft] = useState(section.bodyMd);

  useEffect(() => {
    if (regenerating) {
      setEditing(false);
    }
  }, [regenerating]);

  const toggleEditMode = () => {
    if (regenerating) return;
    if (editing) {
      const cleanHeading = headingDraft.trim() || section.heading;
      onSaveEdit(section.id, cleanHeading, bodyDraft.slice(0, MAX_REPORT_SECTION_CHARS));
      setEditing(false);
      return;
    }
    setHeadingDraft(section.heading);
    setBodyDraft(section.bodyMd.slice(0, MAX_REPORT_SECTION_CHARS));
    setEditing(true);
  };

  const showReadBody = !editing && section.enabled;
  const visuals = resolveCardVisuals(section);

  return (
    <article
      data-testid={`report-section-card-${section.id}`}
      data-section-kind={section.kind}
      data-section-locked={visuals.lockedAttr}
      data-section-enabled={visuals.enabledAttr}
      className="rounded-[14px] border p-3.5 transition-colors duration-150 sm:p-5"
      style={visuals.cardStyle}
    >
      <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <h3
            className="m-0 break-words text-[16px] font-semibold leading-snug tracking-[-0.015em]"
            style={{ color: visuals.headingColor }}
          >
            {section.heading}
          </h3>
          {section.lockedByUser ? (
            <span
              data-testid={`report-section-locked-badge-${section.id}`}
              className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-text)',
              }}
            >
              <Icon name="lock" size={10.5} />
              <span>{t('studio.report.sectionLockedBadge')}</span>
            </span>
          ) : null}
        </div>

        <SectionActionToolbar
          section={section}
          index={index}
          totalCount={totalCount}
          editing={editing}
          regenerating={regenerating}
          canRegenerate={canRegenerate}
          onToggleEdit={toggleEditMode}
          onToggleLock={onToggleLock}
          onRegenerate={onRegenerate}
          onMove={onMove}
          onToggleEnabled={onToggleEnabled}
          onAskAi={onAskAi}
        />
      </div>

      {editing ? (
        <ReportSectionEditor
          sectionId={section.id}
          sectionHeading={section.heading}
          headingDraft={headingDraft}
          bodyDraft={bodyDraft}
          isCompact={isCompact}
          onChangeHeading={setHeadingDraft}
          onChangeBody={setBodyDraft}
          onCommit={toggleEditMode}
        />
      ) : null}

      {showReadBody ? (
        <ReportSectionReadBody
          section={section}
          includeTimestamps={includeTimestamps}
          onPeekSource={onPeekSource}
          onSeekAudio={onSeekAudio}
        />
      ) : null}
    </article>
  );
}
