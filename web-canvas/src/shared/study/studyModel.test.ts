import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../../bridge-client/types';
import {
  MAX_STUDY_CARDS,
  buildPracticeQuestions,
  buildRecallPrompts,
  buildStudyCards,
  buildStudyCardsFromSeeds,
  checkPracticeAnswer,
  foldForMatch,
  formatCourseCitationLabel,
  formatStudyTimestamp,
  isReviewDue,
  nextReviewIntervalDays,
  splitIntoSections,
  toAnkiText,
  toPlainLine,
} from './studyModel';

let seq = 0;

function block(
  type: NoteBlock['type'],
  contentMd: string,
  audioStartMs: number,
  extra: Partial<NoteBlock> = {},
): NoteBlock {
  seq += 1;
  return {
    id: `b_${seq}`,
    lectureId: 'lec_1',
    sortKey: String(seq).padStart(4, '0'),
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs,
    audioEndMs: audioStartMs + 5_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
    ...extra,
  };
}

const LECTURE_BLOCKS: NoteBlock[] = [
  block('h1', 'Balanced Search Trees', 0),
  block(
    'paragraph',
    'An AVL tree is a self-balancing binary search tree where the heights of the two child subtrees differ by at most one.',
    15_000,
  ),
  block('h2', 'Rotations', 90_000),
  block(
    'paragraph',
    'A rotation changes the shape of the tree without changing the in-order sequence of the nodes.',
    95_000,
  ),
  block(
    'bullet',
    '- Left rotation fixes a right-heavy imbalance.\n- Right rotation fixes a left-heavy imbalance.',
    120_000,
  ),
  block('callout', 'A node is unbalanced when its balance factor is outside -1, 0, and 1.', 150_000, {
    calloutKind: 'definition',
  }),
  block('math', 'Balance factor = height(left) - height(right)', 180_000),
  block('h2', 'Real use', 210_000),
  block(
    'paragraph',
    'Databases use balanced trees to keep index lookups logarithmic even after many inserts.',
    215_000,
  ),
];

describe('toPlainLine', () => {
  it('strips markup but keeps Vietnamese text', () => {
    expect(toPlainLine('**Cây** cân bằng [liên kết](http://x)')).toBe('Cây cân bằng liên kết');
  });

  it('drops control and bidi characters', () => {
    expect(toPlainLine(`ab\u202ecd`)).toBe('abcd');
    expect(toPlainLine(`ab\u0007cd`)).toBe('abcd');
  });

  it('leaves comparison expressions intact instead of eating them as tags', () => {
    // The old `<[^>]+>` swallowed everything between two inequality signs.
    expect(toPlainLine('valid when x < 5 and y > 3 holds')).toBe('valid when x < 5 and y 3 holds');
    expect(toPlainLine('if a < b and c > d then stop')).toContain('and c');
  });

  it('still strips real markup tags', () => {
    expect(toPlainLine('Speed <strong>matters</strong> here')).toBe('Speed matters here');
    expect(toPlainLine('keep<br/>this')).toBe('keep this');
  });

  it('stays linear on a long unterminated fragment', () => {
    const start = Date.now();
    const hoard = `[unclosed ${'x'.repeat(20_000)}`;
    const nested = `<a ${'-'.repeat(20_000)}`;
    expect(toPlainLine(hoard).length).toBeGreaterThan(0);
    expect(toPlainLine(nested).length).toBeGreaterThan(0);
    expect(Date.now() - start).toBeLessThan(1_500);
  });
});

describe('foldForMatch', () => {
  it('folds Vietnamese diacritics', () => {
    expect(foldForMatch('Cây Cân Bằng')).toBe('cay can bang');
  });

  it('removes punctuation and collapses spaces', () => {
    expect(foldForMatch('AVL:  self-balancing!!')).toBe('avl self balancing');
  });
});

describe('splitIntoSections', () => {
  it('groups blocks under their headings', () => {
    const sections = splitIntoSections(LECTURE_BLOCKS);
    const titles = sections.map((section) => section.title);
    expect(titles).toContain('Rotations');
    expect(titles).toContain('Real use');
  });

  it('ignores dividers, bookmarks and retracted blocks', () => {
    const noisy: NoteBlock[] = [
      block('h1', 'Only section', 0),
      block('divider', '---', 1_000),
      block('audio_bookmark', 'marker', 2_000),
      block('paragraph', 'Hidden idea', 3_000, { status: 'retracted' }),
      block('paragraph', 'Visible idea that is long enough to count.', 4_000),
    ];
    const sections = splitIntoSections(noisy);
    expect(sections).toHaveLength(1);
    expect(sections[0]!.blocks.map((item) => item.contentMd)).toEqual([
      'Visible idea that is long enough to count.',
    ]);
  });

  it('returns nothing for an empty lecture', () => {
    expect(splitIntoSections([])).toEqual([]);
  });
});

describe('buildRecallPrompts', () => {
  it('covers each section with a hidden answer and a timestamp', () => {
    const prompts = buildRecallPrompts(LECTURE_BLOCKS);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    for (const prompt of prompts) {
      expect(prompt.prompt.length).toBeGreaterThan(0);
      expect(prompt.answer.length).toBeGreaterThan(0);
      expect(prompt.startMs).toBeGreaterThanOrEqual(0);
    }
    expect(prompts.some((prompt) => prompt.sectionTitle === 'Rotations')).toBe(true);
  });

  it('is empty when the session has no notes', () => {
    expect(buildRecallPrompts([])).toEqual([]);
  });
});

describe('buildStudyCards', () => {
  it('builds a bounded deck that never exceeds the cap', () => {
    const many: NoteBlock[] = [block('h1', 'Overview', 0)];
    for (let i = 0; i < 60; i += 1) {
      many.push(block('paragraph', `Idea number ${i} explains a distinct concept in detail.`, i * 1_000));
    }
    const cards = buildStudyCards('lec_1', many);
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.length).toBeLessThanOrEqual(MAX_STUDY_CARDS);
  });

  it('uses the definition and formula blocks as cards', () => {
    const cards = buildStudyCards('lec_1', LECTURE_BLOCKS);
    const tags = new Set(cards.flatMap((card) => card.tags));
    expect(tags.has('definition')).toBe(true);
    expect(tags.has('formula')).toBe(true);
    expect(tags.has('concept')).toBe(true);
  });

  it('never produces duplicate fronts', () => {
    const cards = buildStudyCards('lec_1', LECTURE_BLOCKS);
    const fronts = cards.map((card) => foldForMatch(card.front));
    expect(new Set(fronts).size).toBe(fronts.length);
  });

  it('keeps several distinct formulas instead of dropping all but one', () => {
    const blocks: NoteBlock[] = [
      block('h1', 'Mechanics', 0),
      block('paragraph', 'Forces change the motion of a body in a measurable way.', 1_000),
      block('h2', 'Momentum', 2_000),
      block('math', 'p = m * v', 3_000),
      block('math', 'F = m * a', 4_000),
    ];
    const formulas = buildStudyCards('lec_m', blocks).filter((card) => card.tags.includes('formula'));
    expect(formulas).toHaveLength(2);
    expect(new Set(formulas.map((card) => card.front)).size).toBe(2);
  });

  it('gives the same card the same id across deck refreshes', () => {
    const first = buildStudyCards('lec_1', LECTURE_BLOCKS);
    const second = buildStudyCards('lec_1', LECTURE_BLOCKS);
    expect(second.map((card) => card.id)).toEqual(first.map((card) => card.id));
    // A new card inserted above must not shift the ids of the others.
    const withExtra = buildStudyCards('lec_1', [
      block('h1', 'Inserted', 0),
      block('paragraph', 'A brand new opening idea long enough to become a card.', 500),
      ...LECTURE_BLOCKS,
    ]);
    for (const card of first) {
      expect(withExtra.some((candidate) => candidate.id === card.id && candidate.front === card.front)).toBe(true);
    }
  });

  it('is empty for a lecture with no notes', () => {
    expect(buildStudyCards('lec_1', [])).toEqual([]);
  });
});

describe('buildStudyCardsFromSeeds', () => {
  it('keeps valid seeds and trims blank fields', () => {
    const cards = buildStudyCardsFromSeeds('lec_2', [
      { front: '  What is an AVL tree?  ', back: 'A balanced search tree.', startMs: 12_000, tag: '' },
      { front: '   ', back: 'Dropped front', startMs: 0, tag: 'concept' },
      { front: 'Missing back', back: '   ', startMs: 0, tag: 'concept' },
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.front).toBe('What is an AVL tree?');
    expect(cards[0]!.tags).toEqual(['concept']);
  });

  it('ignores duplicate fronts and non-finite timestamps', () => {
    const cards = buildStudyCardsFromSeeds('lec_2', [
      { front: 'Same', back: 'One', startMs: Number.NaN, tag: 'concept' },
      { front: 'same', back: 'Two', startMs: 5_000, tag: 'concept' },
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.startMs).toBe(0);
  });
});

describe('buildPracticeQuestions', () => {
  it('builds an ordered hint ladder that points at the timestamp first', () => {
    const cards = buildStudyCards('lec_1', LECTURE_BLOCKS);
    const questions = buildPracticeQuestions(cards, LECTURE_BLOCKS);
    expect(questions.length).toBeGreaterThan(0);
    for (const question of questions) {
      expect(question.hints.length).toBeGreaterThanOrEqual(2);
      expect(question.hints[0]).toContain(formatStudyTimestamp(question.startMs));
      expect(question.keywords.length).toBeGreaterThan(0);
    }
  });

  it('returns nothing when there are no cards', () => {
    expect(buildPracticeQuestions([], LECTURE_BLOCKS)).toEqual([]);
  });
});

describe('checkPracticeAnswer', () => {
  const question = buildPracticeQuestions(
    buildStudyCards('lec_1', LECTURE_BLOCKS),
    LECTURE_BLOCKS,
  )[0]!;

  it('accepts an answer that covers most keywords', () => {
    const check = checkPracticeAnswer(question, question.answer);
    expect(check.correct).toBe(true);
  });

  it('asks for a first hint on an empty attempt', () => {
    expect(checkPracticeAnswer(question, '   ')).toEqual({
      correct: false,
      revealedHints: 1,
      showAnswer: false,
    });
  });

  it('reveals more of the ladder on a near miss', () => {
    const check = checkPracticeAnswer(question, 'rotation');
    expect(check.correct).toBe(false);
    expect(check.revealedHints).toBeGreaterThanOrEqual(1);
  });
});

describe('review scheduling', () => {
  it('brings an "again" card straight back', () => {
    expect(nextReviewIntervalDays('again', 3)).toBe(0);
  });

  it('expands the interval with repetitions and caps it', () => {
    expect(nextReviewIntervalDays('good', 0)).toBe(2);
    expect(nextReviewIntervalDays('good', 2)).toBe(8);
    expect(nextReviewIntervalDays('easy', 20)).toBe(96);
  });

  it('treats a null date as due', () => {
    expect(isReviewDue(null, 1_000)).toBe(true);
    expect(isReviewDue(2_000, 1_000)).toBe(false);
  });
});
describe('toAnkiText', () => {
  it('emits the tab separated header, one line per card, and keeps timestamps', () => {
    const cards = buildStudyCards('lec_1', LECTURE_BLOCKS);
    const text = toAnkiText(cards, 'Balanced Search Trees');
    const lines = text.trimEnd().split('\n');
    expect(lines[0]).toBe('#separator:tab');
    expect(lines[1]).toBe('#html:false');
    expect(lines[2]).toBe('#tags column:3');
    const rows = lines.slice(3);
    expect(rows).toHaveLength(cards.length);
    for (const row of rows) {
      const fields = row.split('\t');
      expect(fields).toHaveLength(3);
      expect(fields[1]).toMatch(/\[\d{2}:\d{2}\]$/);
      expect(fields[2]).toContain('balanced-search-trees');
    }
  });

  it('never emits HTML even though the timestamp stays in the back field', () => {
    // `#html:false` makes Anki print markup verbatim, so the deck must not
    // contain a single tag.
    const cards = buildStudyCards('lec_1', LECTURE_BLOCKS);
    expect(toAnkiText(cards, 'Balanced Search Trees')).not.toMatch(/<[a-z/][^>]*>/i);
  });

  it('escapes tabs, newlines and control characters inside a card', () => {
    const cards = buildStudyCardsFromSeeds('lec_3', [
      { front: 'Line one\nLine two', back: 'Back\twith tab', startMs: 1_000, tag: 'concept' },
    ]);
    const rows = toAnkiText(cards, 'Notes').trimEnd().split('\n').slice(3);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.split('\t')).toHaveLength(3);
    expect(rows[0]).toContain('Line one Line two');
    expect(rows[0]).toContain('Back with tab');
  });

  it('folds unknown tags and strips tags that would inject columns', () => {
    const cards = buildStudyCardsFromSeeds('lec_4', [
      {
        front: 'Safe front',
        back: 'Safe back',
        startMs: 2_000,
        tag: 'evil\tcolumn\r\ninjection',
      },
    ]);
    const row = toAnkiText(cards, 'Notes').trimEnd().split('\n').slice(3)[0]!;
    expect(row.split('\t')).toHaveLength(3);
    expect(cards[0]!.tags).toEqual(['concept']);
    expect(row).not.toContain('\r');
  });

  it('trims edge dashes from the course tag and falls back when nothing is left', () => {
    const cards = buildStudyCardsFromSeeds('lec_5', [
      { front: 'F', back: 'B', startMs: 1_000, tag: 'concept' },
    ]);
    const tagOf = (title: string) =>
      toAnkiText(cards, title).trimEnd().split('\n').slice(3)[0]!.split('\t')[2]!.split(' ')[0];
    // A title that is all punctuation must not produce an empty tag.
    expect(tagOf('!!!')).toBe('keyleaf');
    expect(tagOf('  Giai tich 1  ')).toBe('giai-tich-1');
    expect(tagOf('---Toán---')).toBe('toán');
  });
});

describe('formatting helpers', () => {
  it('formats timestamps and guards bad input', () => {
    expect(formatStudyTimestamp(0)).toBe('00:00');
    expect(formatStudyTimestamp(65_000)).toBe('01:05');
    expect(formatStudyTimestamp(Number.NaN)).toBe('00:00');
  });

  it('formats course citations as a bracketed label', () => {
    expect(formatCourseCitationLabel('Graphs', 125_000)).toBe('[Graphs \u2022 02:05]');
    expect(formatCourseCitationLabel('', 0)).toBe('[Untitled session \u2022 00:00]');
  });
});
