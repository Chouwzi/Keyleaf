import { useI18n } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Course, Lecture } from '../bridge-client/types';
import { CustomButton, Icon, Popover } from '../ui-primitives';
import { formatLectureShortMeta } from './lectureDisplay';

const SIDEBAR_WIDTH = 288;
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
const SLIDE_MS = 200;

export type SessionSidebarProps = Readonly<{
  open: boolean;
  course: Course | null;
  lectures: readonly Lecture[];
  activeLectureId: string | null;
  starredLectureIds?: ReadonlySet<string>;
  onToggle: () => void;
  onSelectLecture: (lectureId: string) => void;
  onRenameLecture: (lectureId: string, title: string) => void;
  onDeleteLecture: (lecture: Lecture) => void;
  onDeleteLectures: (lectures: readonly Lecture[]) => void;
}>;

/**
 * Left-hand session list. Floats with a small gap from the window edges,
 * slides in/out like Claude's sidebar, and every row has a "..." menu with
 * Rename / Delete / Select multiple.
 */
export function SessionSidebar({
  open,
  course,
  lectures,
  activeLectureId,
  starredLectureIds,
  onToggle,
  onSelectLecture,
  onRenameLecture,
  onDeleteLecture,
  onDeleteLectures,
}: SessionSidebarProps) {
  const { t } = useI18n();
  const [menuLectureId, setMenuLectureId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const openButtonRef = useRef<HTMLButtonElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  // `inert` keeps the collapsed sidebar's controls out of the tab order.
  useEffect(() => {
    wrapperRef.current?.toggleAttribute('inert', !open);
  }, [open]);

  const courseLectures = useMemo(
    () => (course ? lectures.filter((l) => l.courseId === course.id) : []),
    [course, lectures],
  );
  const menuLecture = courseLectures.find((l) => l.id === menuLectureId) ?? null;
  const deletable = useMemo(
    () => courseLectures.filter((l) => l.status === 'COMPLETED'),
    [courseLectures],
  );

  // Drop selections for sessions that no longer exist (e.g. after a delete).
  useEffect(() => {
    setSelectedIds((prev) => {
      const alive = new Set(courseLectures.map((l) => l.id));
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [courseLectures]);

  // Leave multi-select when the course changes or the sidebar closes.
  useEffect(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setRenamingId(null);
    setMenuLectureId(null);
  }, [course?.id, open]);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const commitRename = () => {
    if (!renamingId) return;
    const target = courseLectures.find((l) => l.id === renamingId);
    const nextTitle = renameDraft.replace(/\s+/g, ' ').trim();
    setRenamingId(null);
    if (target && nextTitle.length > 0 && nextTitle !== target.title) {
      onRenameLecture(target.id, nextTitle);
    }
  };

  const allSelected = deletable.length > 0 && deletable.every((l) => selectedIds.has(l.id));

  return (
    <>
      {/* Wrapper animates width so the main content glides over as it opens/closes. */}
      <div
        data-testid="session-sidebar-wrapper"
        className="relative h-full shrink-0 motion-reduce:!transition-none"
        style={{
          width: open ? SIDEBAR_WIDTH : 0,
          transition: `width ${SLIDE_MS}ms ${EASE}`,
          willChange: 'width',
          overflow: 'hidden',
        }}
        aria-hidden={!open}
        ref={wrapperRef}
      >
        <aside
          aria-label={t('sessionSidebar.sessions')}
          data-testid="session-sidebar"
          className="absolute flex flex-col overflow-hidden rounded-[18px] motion-reduce:!transition-none"
          style={{
            top: 12,
            bottom: 12,
            left: 12,
            width: SIDEBAR_WIDTH - 24,
            backgroundColor: 'var(--bg-rail)',
            border: '1px solid var(--border-hairline)',
            boxShadow: 'var(--shadow-float)',
            transform: open ? 'translateX(0)' : `translateX(-${SIDEBAR_WIDTH}px)`,
            opacity: open ? 1 : 0,
            transition: `transform ${SLIDE_MS}ms ${EASE}, opacity ${SLIDE_MS}ms ${EASE}`,
            willChange: 'transform, opacity',
          }}
        >
          <div
            className="flex h-[52px] shrink-0 items-center justify-between gap-2 px-3"
            style={{ borderBottom: '1px solid var(--border-hairline)' }}
          >
            {selectMode ? (
              <>
                <span
                  className="truncate text-[13.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('sessionSidebar.selectedCount', { count: selectedIds.size })}
                </span>
                <CustomButton variant="ghost" size="sm" onClick={exitSelectMode}>
                  {t('sessionSidebar.cancel')}
                </CustomButton>
              </>
            ) : (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  {course ? (
                    <span
                      aria-hidden="true"
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: course.colorHex }}
                    />
                  ) : null}
                  <span
                    className="truncate text-[14px] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {course?.title ?? t('sessionSidebar.sessions')}
                  </span>
                </span>
                <CustomButton
                  variant="icon"
                  aria-label={t('sessionSidebar.closeSidebar')}
                  className="cursor-pointer hover:!bg-[var(--bg-hover)]"
                  onClick={onToggle}
                >
                  <Icon name="sidebar-toggle" size={18} />
                </CustomButton>
              </>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-2">
            {courseLectures.length === 0 ? (
              <p
                className="m-0 px-3 py-6 text-center text-[13px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('sessionSidebar.noSessionsYet')}
              </p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {courseLectures.map((lecture) => {
                  const isActive = lecture.id === activeLectureId;
                  const isStarred = Boolean(starredLectureIds?.has(lecture.id));
                  const isRenaming = renamingId === lecture.id;
                  const canSelect = lecture.status === 'COMPLETED';
                  const isChecked = selectedIds.has(lecture.id);
                  return (
                    <li
                      key={lecture.id}
                      className={[
                        'group flex min-h-[48px] origin-left items-center gap-1 rounded-xl pl-2.5 pr-1',
                        'transition-[transform,background-color] duration-200 ease-out',
                        'hover:scale-[1.025] hover:bg-[var(--bg-hover)]',
                        'motion-reduce:transition-none motion-reduce:hover:scale-100',
                      ].join(' ')}
                      style={{
                        backgroundColor: isChecked
                          ? 'var(--accent-soft)'
                          : isActive
                            ? 'var(--bg-subtle)'
                            : undefined,
                        border: isActive
                          ? '1px solid var(--border-hairline)'
                          : '1px solid transparent',
                      }}
                    >
                      {selectMode ? (
                        <CustomButton
                          variant="icon"
                          visualSize="xs"
                          role="checkbox"
                          aria-checked={isChecked}
                          aria-label={t('sessionSidebar.selectLecture', { title: lecture.title })}
                          disabled={!canSelect}
                          onClick={() => toggleSelected(lecture.id)}
                          className="mr-1"
                        >
                          {isChecked ? (
                            <Icon name="check" size={14} />
                          ) : (
                            <span
                              aria-hidden="true"
                              className="block size-3.5 rounded-[4px]"
                              style={{ border: '1.5px solid var(--border-hairline)' }}
                            />
                          )}
                        </CustomButton>
                      ) : null}

                      {isRenaming ? (
                        <input
                          ref={renameInputRef}
                          aria-label={t('sessionSidebar.sessionName')}
                          value={renameDraft}
                          maxLength={120}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={commitRename}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitRename();
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              e.stopPropagation();
                              setRenamingId(null);
                            }
                          }}
                          className="my-1 min-h-[44px] min-w-0 flex-1 rounded-lg px-2 text-[16px] outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent-text)] focus-visible:outline-offset-2"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            color: 'var(--text-primary)',
                            border: '1px solid var(--accent)',
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          aria-current={isActive ? 'true' : undefined}
                          onClick={() => {
                            if (selectMode) {
                              if (canSelect) toggleSelected(lecture.id);
                              return;
                            }
                            onSelectLecture(lecture.id);
                          }}
                          className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer flex-col justify-center py-1 text-left"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className="truncate text-[13.5px] font-medium"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {lecture.title}
                            </span>
                            {isStarred ? (
                              <span
                                aria-label={t('sessionSidebar.starred')}
                                className="inline-flex shrink-0 items-center"
                                style={{ color: 'var(--warning)' }}
                              >
                                <Icon name="star" size={12} filled />
                              </span>
                            ) : null}
                          </span>
                          {lecture.status === 'RECORDING' ? (
                            <span className="mt-0.5 inline-flex items-center gap-1.5 text-[12px] font-medium">
                              <span
                                aria-hidden="true"
                                className="size-2 rounded-full"
                                style={{ backgroundColor: 'var(--record-dot)' }}
                              />
                              <span style={{ color: 'var(--text-secondary)' }}>{t('sessionSidebar.recording')}</span>
                            </span>
                          ) : lecture.status === 'PAUSED' ? (
                            <span
                              className="mt-0.5 text-[12px] font-medium"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {t('sessionSidebar.paused')}
                            </span>
                          ) : (
                            <span
                              className="mt-0.5 text-[12px] tabular-nums"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {formatLectureShortMeta(lecture)}
                            </span>
                          )}
                        </button>
                      )}

                      {!selectMode && !isRenaming ? (
                        <CustomButton
                          variant="icon"
                          aria-label={t('sessionSidebar.lectureOptions', { title: lecture.title })}
                          aria-haspopup="menu"
                          className="cursor-pointer hover:!bg-[var(--bg-subtle)]"
                          aria-expanded={menuLectureId === lecture.id}
                          onClick={(e) => {
                            menuAnchorRef.current = e.currentTarget;
                            setMenuLectureId(lecture.id);
                          }}
                        >
                          <Icon name="more-horizontal" size={16} />
                        </CustomButton>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {selectMode ? (
            <div
              className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5"
              style={{ borderTop: '1px solid var(--border-hairline)' }}
            >
              <CustomButton
                variant="ghost"
                size="sm"
                disabled={deletable.length === 0}
                onClick={() =>
                  setSelectedIds(allSelected ? new Set() : new Set(deletable.map((l) => l.id)))
                }
              >
                {allSelected ? t('sessionSidebar.clearAll') : t('sessionSidebar.selectAll')}
              </CustomButton>
              <CustomButton
                variant="danger"
                size="sm"
                disabled={selectedIds.size === 0}
                onClick={() => {
                  const targets = courseLectures.filter((l) => selectedIds.has(l.id));
                  if (targets.length > 0) onDeleteLectures(targets);
                }}
              >
                <Icon name="trash" size={16} />
                <span>{t('sessionSidebar.delete')}{selectedIds.size > 0 ? ` (${selectedIds.size})` : ''}</span>
              </CustomButton>
            </div>
          ) : null}

          <Popover
            open={menuLecture !== null}
            onClose={() => setMenuLectureId(null)}
            anchorRef={menuAnchorRef}
            ariaLabel={t('sessionSidebar.sessionOptions')}
            align="start"
            className="w-[200px]"
          >
            {menuLecture ? (
              <div className="flex flex-col gap-1" role="menu">
                <CustomButton
                  variant="ghost"
                  role="menuitem"
                  className="w-full justify-start hover:!bg-[var(--bg-hover)]"
                  onClick={() => {
                    setRenameDraft(menuLecture.title);
                    setRenamingId(menuLecture.id);
                    setMenuLectureId(null);
                  }}
                >
                  <Icon name="pencil" size={16} />
                  <span>{t('sessionSidebar.rename')}</span>
                </CustomButton>
                <CustomButton
                  variant="ghost"
                  role="menuitem"
                  className="w-full justify-start hover:!bg-[var(--bg-hover)]"
                  onClick={() => {
                    const id = menuLecture.id;
                    setMenuLectureId(null);
                    setSelectMode(true);
                    setSelectedIds(menuLecture.status === 'COMPLETED' ? new Set([id]) : new Set());
                  }}
                >
                  <Icon name="check" size={16} />
                  <span>{t('sessionSidebar.selectMultiple')}</span>
                </CustomButton>
                <CustomButton
                  variant="ghost"
                  role="menuitem"
                  className="w-full justify-start hover:!bg-[var(--bg-hover)]"
                  disabled={menuLecture.status !== 'COMPLETED'}
                  style={{ color: 'var(--danger-text)' }}
                  onClick={() => {
                    const target = menuLecture;
                    setMenuLectureId(null);
                    onDeleteLecture(target);
                  }}
                >
                  <Icon name="trash" size={16} />
                  <span>{t('sessionSidebar.delete')}</span>
                </CustomButton>
                {menuLecture.status !== 'COMPLETED' ? (
                  <span
                    className="px-3 pb-1 text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t('sessionSidebar.stopRecordingBeforeDeleting')}
                  </span>
                ) : null}
              </div>
            ) : null}
          </Popover>
        </aside>
      </div>

      {/* Reopen button, only visible while the sidebar is collapsed. */}
      <button
        ref={openButtonRef}
        type="button"
        aria-label={t('sessionSidebar.openSidebar')}
        data-testid="session-sidebar-open"
        tabIndex={open ? -1 : 0}
        onClick={onToggle}
        className="absolute z-[var(--z-sticky)] inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-xl transition-[opacity,transform,background-color] duration-200 hover:scale-105 hover:bg-[var(--bg-hover)] motion-reduce:transition-none"
        style={{
          top: 12,
          left: 12,
          color: 'var(--text-secondary)',
          backgroundColor: 'var(--bg-rail)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-float)',
          opacity: open ? 0 : 1,
          pointerEvents: open ? 'none' : 'auto',
          transform: open ? 'translateX(-8px)' : 'translateX(0)',
        }}
      >
        <Icon name="sidebar-toggle" size={18} />
      </button>
    </>
  );
}
