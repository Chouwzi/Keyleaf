import { useMemo, useState } from 'react';
import type { QaCitation } from '../bridge-client/transport';
import type { Lecture, NoteBlock } from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor/types';
import {
  hasStudyRecapContent,
  parseStudyRecapFromBlocks,
  STUDY_RECAP_SECTION_TITLES,
  type StudyRecapLine,
} from '../shared/noteFormatting';
import { CustomButton, Icon } from '../ui-primitives';

/**
 * The prompt the panel sends to build the recap. Exported so the assistant
 * mount point can recognise it and swap in the study-recap directive instead
 * of treating it as a normal question.
 */
export const STUDY_RECAP_PROMPT = '[STUDY_RECAP]';

export function isStudyRecapPrompt(question: string): boolean {
  return question.trim() === STUDY_RECAP_PROMPT;
}

function StudyRecapLineItem({
  line,
  onListen,
}: {
  line: StudyRecapLine;
  onListen?: (citation: QaCitation) => void;
}) {
  return (
    <li className="flex items-start justify-between gap-2 text-[12.5px] leading-[1.5]">
      <span className="min-w-0 flex-1" style={{ color: 'var(--text-primary)' }}>
        {line.text}
      </span>
      {line.startMs !== null && onListen ? (
        <CustomButton
          variant="ghost"
          size="sm"
          aria-label={`Listen from ${formatTimestampMs(line.startMs)}`}
          className="shrink-0"
          onClick={() => onListen({ label: formatTimestampMs(line.startMs!), blockId: null, audioStartMs: line.startMs })}
        >
          <Icon name="play" size={12} />
          <span className="font-mono tabular-nums">{formatTimestampMs(line.startMs!)}</span>
        </CustomButton>
      ) : null}
    </li>
  );
}

function StudyRecapSection({
  title,
  lines,
  emptyText,
  onListen,
}: {
  title: string;
  lines: readonly StudyRecapLine[];
  emptyText: string;
  onListen?: (citation: QaCitation) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <h4 className="m-0 text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
        {title}
      </h4>
      {lines.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 pl-0">
          {lines.map((line, idx) => (
            <StudyRecapLineItem key={`${line.text}-${idx}`} line={line} onListen={onListen} />
          ))}
        </ul>
      ) : (
        <p className="m-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
          {emptyText}
        </p>
      )}
    </div>
  );
}

/**
 * The post-lecture recap (issue #53): what was missed explained in 2-3
 * sentences with a listen-back timestamp, the points likely to appear on the
 * exam, and questions to ask the lecturer. It appears only once a study
 * session is finished, and offers one tap to build the recap with the model
 * that already knows the note and course vocabulary.
 */
export function StudyRecapPanel({
  lecture,
  blocks,
  isBuilding,
  onBuild,
  onSelectCitation,
}: {
  lecture: Lecture | null;
  blocks: readonly NoteBlock[];
  isBuilding: boolean;
  onBuild?: () => void;
  onSelectCitation?: (citation: QaCitation) => void;
}) {
  const [showMarks, setShowMarks] = useState(false);
  const recap = useMemo(() => parseStudyRecapFromBlocks(blocks), [blocks]);

  if (!lecture || lecture.status !== 'COMPLETED') return null;

  const ready = hasStudyRecapContent(recap);

  return (
    <section
      className="flex flex-col gap-2 rounded-lg p-3"
      data-testid="study-recap"
      aria-label="Study recap"
      style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
    >
      <div className="flex items-center gap-2">
        <span style={{ color: 'var(--accent-text)' }}>
          <Icon name="sparkles" size={15} />
        </span>
        <h3 className="m-0 flex-1 text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          {STUDY_RECAP_SECTION_TITLES.root}
        </h3>
        {!ready ? (
          <CustomButton
            variant="secondary"
            size="sm"
            loading={isBuilding}
            disabled={isBuilding || !onBuild}
            onClick={onBuild}
          >
            {isBuilding ? 'Building...' : 'Build recap'}
          </CustomButton>
        ) : (
          <CustomButton
            variant="ghost"
            size="sm"
            loading={isBuilding}
            disabled={isBuilding || !onBuild}
            onClick={onBuild}
          >
            {isBuilding ? 'Updating...' : 'Rebuild'}
          </CustomButton>
        )}
      </div>

      {ready ? (
        <>
          <StudyRecapSection
            title={STUDY_RECAP_SECTION_TITLES.missed}
            lines={recap.missed}
            emptyText="No part of this session was marked as unclear."
            onListen={onSelectCitation}
          />
          <StudyRecapSection
            title={STUDY_RECAP_SECTION_TITLES.exam}
            lines={recap.exam}
            emptyText="The lecturer did not stress any exam points in this session."
            onListen={onSelectCitation}
          />
          <StudyRecapSection
            title={STUDY_RECAP_SECTION_TITLES.questions}
            lines={recap.questions}
            emptyText="No questions to ask yet."
          />
        </>
      ) : (
        <p className="m-0 text-[12px] leading-[1.5]" style={{ color: 'var(--text-secondary)' }}>
          {isBuilding
            ? 'Reading the session and writing three short parts: what you missed, what is likely on the exam, and questions to ask.'
            : 'Build a short recap of this session: what you missed, what is likely on the exam, and questions to ask the lecturer.'}
        </p>
      )}

      {recap.bookmarks.length > 0 && !ready ? (
        <div className="flex flex-col gap-1">
          <CustomButton
            variant="ghost"
            size="sm"
            className="self-start"
            aria-expanded={showMarks}
            onClick={() => setShowMarks((prev) => !prev)}
          >
            <Icon name={showMarks ? 'chevron-down' : 'chevron-right'} size={12} />
            <span>{showMarks ? 'Hide marks' : `Marks you dropped (${recap.bookmarks.length})`}</span>
          </CustomButton>
          {showMarks ? (
            <ul className="m-0 flex list-none flex-col gap-1 pl-0">
              {recap.bookmarks.map((mark) => (
                <StudyRecapLineItem
                  key={mark.blockId}
                  line={{ text: mark.label, startMs: mark.audioStartMs }}
                  onListen={onSelectCitation}
                />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
