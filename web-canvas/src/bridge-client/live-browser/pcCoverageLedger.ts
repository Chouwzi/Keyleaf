import type { NoteBlock } from '../types';
import { stitchOverlappingTranscript } from './pcAiPipeline';

export interface TranscriptLedgerEntry {
  startMs: number;
  endMs: number;
  verbatimHeard: string;
}

export interface WindowCoveragePayload {
  transcriptWindow: Array<{
    start_ms: number;
    end_ms: number;
    verbatim_heard: string;
  }>;
  potentiallyMissedFacts: string[];
}

const COMMON_SENTENCE_STARTERS = new Set([
  'tìm', 'để', 'ta', 'giả', 'xét', 'trong', 'khi', 'nếu', 'với', 'vậy', 'do', 'từ', 'cho',
  'định', 'ví', 'bài', 'chương', 'phần', 'bước', 'tuy', 'nhưng', 'ngoài', 'hôm', 'nhóm',
  'chúng', 'các', 'một', 'hai', 'ba', 'mọi', 'trên', 'dưới', 'theo', 'sau', 'trước',
  'the', 'in', 'for', 'if', 'when', 'let', 'suppose', 'given', 'note', 'we', 'this',
  'that', 'by', 'since', 'because', 'however', 'therefore', 'first', 'next', 'finally',
]);

export function normalizeForFactMatch(input: string): string {
  return input
    .normalize('NFC')
    .toLowerCase()
    .replace(/\\le(?:q)?\b/g, '<=')
    .replace(/\\ge(?:q)?\b/g, '>=')
    .replace(/\\ne(?:q)?\b/g, '!=')
    .replace(/\\(?:times|cdot)\b/g, '*')
    .replace(/\\(?:left|right|text|mathrm|mathbf|operatorname)\b/g, '')
    .replace(/\\log\b/g, 'log')
    .replace(/[$`*{}\\]/g, '')
    .replace(/(\d)[,.](?=\d{3}\b)/g, '$1')
    .replace(/\s*(<=|>=|!=|==|<<|>>|[+\-*/^=<>])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractSalientFacts(transcriptText: string): string[] {
  const claimed: Array<[number, number]> = [];
  const candidates: string[] = [];
  const seenNorm = new Set<string>();

  const overlapsClaimed = (start: number, end: number): boolean =>
    claimed.some(([s, e]) => start < e && end > s);

  const tryAdd = (raw: string, start: number, end: number) => {
    const cleaned = raw.trim().replace(/^[.,;:()]+|[.,;:]+$/g, '');
    if (cleaned.length < 2) return;
    if (overlapsClaimed(start, end)) return;
    const norm = normalizeForFactMatch(cleaned);
    if (!norm) return;
    claimed.push([start, end]);
    if (!seenNorm.has(norm)) {
      seenNorm.add(norm);
      candidates.push(cleaned);
    }
  };

  const patterns: Array<{ regex: RegExp; filter?: (match: RegExpExecArray) => boolean }> = [
    // 1. Asymptotic bounds: O(1), O(log n), Θ(n log n)
    { regex: /\b[OΘΩ]\([^)]+\)/g },
    // 2. Exponents & power bounds: 2^31 - 1, 10^9 + 7
    { regex: /\b\d+\s*\^\s*\d+(?:\s*[+-]\s*\d+)?/g },
    // 3. Equations, inequalities & bitwise expressions: left <= right, mid = left + ...
    {
      regex:
        /\b[a-zA-Z_]\w*\s*(?:<=|>=|!=|==|<<|>>|<|>|=)\s*[a-zA-Z0-9_()+\-*/^\s]{1,28}?(?=[,.;:!?\s]|$)/g,
    },
    // 4. Clock deadlines, grouped thousands, & numbers with units or >= 2 digits
    {
      regex:
        /\b\d{1,2}:\d{2}\b|\b\d{1,3}(?:[.,]\d{3})+\b|\b\d+(?:[./]\d+)?\s*(?:%|ms|s|h|hz|khz|mb|gb|bit|-bit)\b|\b\d{2,}(?:\.\d+)?\b/gi,
    },
    // 5. camelCase, snake_case & technical acronyms (AVL, BFS, SQL, Oxyz)
    {
      regex: /\b[a-z]+[A-Z][a-zA-Z0-9]*\b|\b[a-zA-Z]+_[a-zA-Z0-9_]+\b|\b[A-Z]{2,}[a-z0-9]*\b/g,
    },
    // 6. Proper nouns & action owners (Minh, Dijkstra, Cauchy)
    {
      regex: /\b\p{Lu}\p{Ll}{1,20}\b/gu,
      filter: (m) => {
        const word = m[0]!;
        const idx = m.index;
        const before = transcriptText.slice(Math.max(0, idx - 3), idx);
        const atSentenceStart = idx === 0 || /[.!?]\s*$/.test(before);
        if (atSentenceStart && COMMON_SENTENCE_STARTERS.has(word.toLowerCase())) {
          return false;
        }
        return !COMMON_SENTENCE_STARTERS.has(word.toLowerCase());
      },
    },
  ];

  for (const { regex, filter } of patterns) {
    let match: RegExpExecArray | null = regex.exec(transcriptText);
    while (match !== null) {
      if (!filter || filter(match)) {
        tryAdd(match[0], match.index, match.index + match[0].length);
      }
      match = regex.exec(transcriptText);
    }
  }

  return candidates;
}

export function findPotentiallyMissedFacts(
  transcriptText: string,
  coveredBlocks: readonly NoteBlock[],
): string[] {
  const candidates = extractSalientFacts(transcriptText);
  if (candidates.length === 0) return [];
  const coveredCorpus = normalizeForFactMatch(coveredBlocks.map((b) => b.contentMd).join('\n'));
  const missed: string[] = [];
  for (const fact of candidates) {
    const norm = normalizeForFactMatch(fact);
    if (norm && !coveredCorpus.includes(norm)) {
      missed.push(fact);
      if (missed.length >= 24) break;
    }
  }
  return missed;
}

export class FactCoverageLedger {
  private readonly byLecture = new Map<string, TranscriptLedgerEntry[]>();
  private readonly maxEntriesPerLecture: number;

  constructor(options: { maxEntriesPerLecture?: number } = {}) {
    this.maxEntriesPerLecture = options.maxEntriesPerLecture ?? 600;
  }

  recordSegment(lectureId: string, entry: TranscriptLedgerEntry): void {
    const cleaned = entry.verbatimHeard.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 2) return;

    const list = this.byLecture.get(lectureId) ?? [];
    let textToStore = cleaned;
    if (list.length > 0) {
      const prev = list[list.length - 1]!;
      if (entry.startMs <= prev.endMs + 1200) {
        const deduped = stitchOverlappingTranscript(prev.verbatimHeard, cleaned);
        if (!deduped) return;
        textToStore = deduped;
      }
    }

    const safeStart = Math.max(0, entry.startMs);
    list.push({
      startMs: safeStart,
      endMs: Math.max(safeStart, entry.endMs),
      verbatimHeard: textToStore,
    });
    if (list.length > this.maxEntriesPerLecture) {
      list.splice(0, list.length - this.maxEntriesPerLecture);
    }
    this.byLecture.set(lectureId, list);
  }

  getSegments(lectureId: string): readonly TranscriptLedgerEntry[] {
    return this.byLecture.get(lectureId) ?? [];
  }

  buildWindowCoverage(
    lectureId: string,
    windowBlocks: readonly NoteBlock[],
    allActiveBlocks?: readonly NoteBlock[],
  ): WindowCoveragePayload {
    const segments = this.byLecture.get(lectureId) ?? [];
    if (segments.length === 0) {
      return { transcriptWindow: [], potentiallyMissedFacts: [] };
    }

    const timed = windowBlocks.filter((b) => b.audioStartMs > 0 || b.audioEndMs > 0);
    let minStart = 0;
    let maxEnd = Number.MAX_SAFE_INTEGER;
    if (timed.length > 0) {
      minStart = timed[0]!.audioStartMs;
      maxEnd = timed[0]!.audioEndMs;
      for (const b of timed) {
        if (b.audioStartMs < minStart) minStart = b.audioStartMs;
        if (b.audioEndMs > maxEnd) maxEnd = b.audioEndMs;
      }
    }

    const matched =
      timed.length > 0
        ? segments.filter(
            (s) => s.endMs >= Math.max(0, minStart - 1500) && s.startMs <= maxEnd + 1500,
          )
        : segments;

    const transcriptWindow: WindowCoveragePayload['transcriptWindow'] = [];
    let charCount = 0;
    for (const seg of matched) {
      if (charCount + seg.verbatimHeard.length > 4500 && transcriptWindow.length > 0) break;
      transcriptWindow.push({
        start_ms: seg.startMs,
        end_ms: seg.endMs,
        verbatim_heard: seg.verbatimHeard,
      });
      charCount += seg.verbatimHeard.length;
    }

    if (transcriptWindow.length === 0) {
      return { transcriptWindow: [], potentiallyMissedFacts: [] };
    }

    const coveredMap = new Map<string, NoteBlock>();
    for (const b of windowBlocks) coveredMap.set(b.id, b);
    if (allActiveBlocks && timed.length > 0) {
      for (const b of allActiveBlocks) {
        if (b.status === 'retracted') continue;
        if (b.audioEndMs >= Math.max(0, minStart - 3000) && b.audioStartMs <= maxEnd + 3000) {
          coveredMap.set(b.id, b);
        }
      }
    }

    const fullWindowSpeech = transcriptWindow.map((t) => t.verbatim_heard).join(' ');
    const potentiallyMissedFacts = findPotentiallyMissedFacts(
      fullWindowSpeech,
      Array.from(coveredMap.values()),
    );

    return { transcriptWindow, potentiallyMissedFacts };
  }

  clearLecture(lectureId: string): void {
    this.byLecture.delete(lectureId);
  }
}
