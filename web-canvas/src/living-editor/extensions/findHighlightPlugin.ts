import { Extension, type Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export interface FindQueryOptions {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
}

export interface FindTextRange {
  start: number;
  end: number;
}

export type FindOccurrence =
  | {
      kind: 'inline';
      blockId: string | null;
      from: number;
      to: number;
      runs: readonly { from: number; to: number }[];
    }
  | {
      kind: 'atom';
      blockId: string | null;
      from: number;
      to: number;
    };

export interface FindHighlightPluginState {
  options: FindQueryOptions;
  activeIndex: number;
  matches: readonly FindOccurrence[];
  invalidRegex: boolean;
  decorations: DecorationSet;
}

export const EMPTY_FIND_OPTIONS: FindQueryOptions = {
  query: '',
  caseSensitive: false,
  wholeWord: false,
  useRegex: false,
};

export const FIND_HIGHLIGHT_PLUGIN_KEY = new PluginKey<FindHighlightPluginState>('findHighlight');

const COMBINING_DIACRITIC_RE = /[\u0300-\u036f]/;
const COMBINING_DIACRITIC_GLOBAL_RE = /[\u0300-\u036f]/g;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const MAX_FIND_MATCHES = 2000;
const MAX_REGEX_QUERY_LEN = 256;
const MAX_REGEX_STEPS = 4000;

/**
 * Static ReDoS guard: rejects patterns with nested quantifiers such as `(a+)+`,
 * `([a-z]+)*`, `(a{1,5})+`, or quantified backreferences (`\1+`) that can trigger
 * catastrophic exponential backtracking in JS RegExp engines.
 */
export function isPotentiallyCatastrophicRegex(pattern: string): boolean {
  let inCharClass = false;
  let escaped = false;
  // Stack tracks whether each open capturing/non-capturing group contains an inner quantifier or alternation.
  const groupHasQuantifier: boolean[] = [];

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) {
      // Quantified backreference like \1+ or \2*
      if (ch >= '1' && ch <= '9') {
        const next = pattern[i + 1];
        if (next === '+' || next === '*' || next === '{') {
          return true;
        }
      }
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      groupHasQuantifier.push(false);
      continue;
    }
    if (ch === ')') {
      const innerQuantified = groupHasQuantifier.pop() ?? false;
      if (innerQuantified) {
        const next = pattern[i + 1];
        if (next === '+' || next === '*' || next === '{') {
          return true;
        }
        // Propagate inner quantifier flag to outer enclosing group as well
        if (groupHasQuantifier.length > 0) {
          groupHasQuantifier[groupHasQuantifier.length - 1] = true;
        }
      }
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{' || ch === '|') {
      if (groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
    }
  }
  return false;
}

const ATOM_TEXT_ATTR_KEYS = ['code', 'latex', 'markdown', 'caption', 'title', 'contentMd'] as const;

/**
 * Case-insensitive + Vietnamese diacritic-insensitive normalizer so queries such as
 * "duong di" match "đường đi" and "Đường đi".
 */
export function normalizeFindText(value: string): string {
  return value
    .normalize('NFD')
    .replace(COMBINING_DIACRITIC_GLOBAL_RE, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function isWordBoundary(text: string, start: number, end: number): boolean {
  let prevIdx = start - 1;
  while (prevIdx >= 0 && COMBINING_DIACRITIC_RE.test(text[prevIdx]!)) {
    prevIdx -= 1;
  }
  if (prevIdx >= 0) {
    const prevChar =
      prevIdx > 0 && text.charCodeAt(prevIdx) >= 0xdc00 && text.charCodeAt(prevIdx) <= 0xdfff
        ? text.slice(prevIdx - 1, prevIdx + 1)
        : text[prevIdx]!;
    if (WORD_CHAR_RE.test(prevChar)) return false;
  }

  let nextIdx = end;
  while (nextIdx < text.length && COMBINING_DIACRITIC_RE.test(text[nextIdx]!)) {
    nextIdx += 1;
  }
  if (nextIdx < text.length) {
    const cp = text.codePointAt(nextIdx) ?? 0;
    const nextChar = text.slice(nextIdx, nextIdx + (cp > 0xffff ? 2 : 1));
    if (WORD_CHAR_RE.test(nextChar)) return false;
  }
  return true;
}

function findRegexRanges(
  text: string,
  options: FindQueryOptions,
): { ranges: FindTextRange[]; invalidRegex: boolean } {
  if (
    options.query.length > MAX_REGEX_QUERY_LEN ||
    isPotentiallyCatastrophicRegex(options.query)
  ) {
    return { ranges: [], invalidRegex: true };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(options.query, options.caseSensitive ? 'gu' : 'giu');
  } catch {
    return { ranges: [], invalidRegex: true };
  }

  const ranges: FindTextRange[] = [];
  let steps = 0;
  let match: RegExpExecArray | null;
  while (
    (match = regex.exec(text)) !== null &&
    ranges.length < MAX_FIND_MATCHES &&
    steps < MAX_REGEX_STEPS
  ) {
    steps += 1;
    const matched = match[0];
    if (matched.length === 0) {
      const cp = text.codePointAt(regex.lastIndex);
      regex.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    const start = match.index;
    const end = start + matched.length;
    if (!options.wholeWord || isWordBoundary(text, start, end)) {
      ranges.push({ start, end });
    }
  }
  return { ranges, invalidRegex: false };
}

function findCaseSensitiveLiteralRanges(
  text: string,
  query: string,
  wholeWord: boolean,
): FindTextRange[] {
  const nfcQuery = query.normalize('NFC');
  if (!nfcQuery) return [];

  // Fast path when both text and query are already canonical NFC
  if (text.normalize('NFC') === text) {
    const ranges: FindTextRange[] = [];
    let cursor = 0;
    while (cursor <= text.length - nfcQuery.length && ranges.length < MAX_FIND_MATCHES) {
      const idx = text.indexOf(nfcQuery, cursor);
      if (idx < 0) break;
      const end = idx + nfcQuery.length;
      if (!wholeWord || isWordBoundary(text, idx, end)) {
        ranges.push({ start: idx, end });
      }
      cursor = Math.max(idx + 1, end);
    }
    return ranges;
  }

  // Offset-mapped NFC path for NFD-decomposed Vietnamese text so NFC/NFD match identically even with Aa enabled
  const nfcChars: string[] = [];
  const origStartMap: number[] = [];
  const origEndMap: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0;
    let clusterEnd = i + (cp > 0xffff ? 2 : 1);
    while (clusterEnd < text.length && COMBINING_DIACRITIC_RE.test(text[clusterEnd]!)) {
      clusterEnd += 1;
    }
    const composed = text.slice(i, clusterEnd).normalize('NFC');
    for (let k = 0; k < composed.length; k += 1) {
      nfcChars.push(composed[k]!);
      origStartMap.push(i);
      origEndMap.push(clusterEnd);
    }
    i = clusterEnd;
  }

  const nfcText = nfcChars.join('');
  const ranges: FindTextRange[] = [];
  let cursor = 0;
  while (cursor <= nfcText.length - nfcQuery.length && ranges.length < MAX_FIND_MATCHES) {
    const idx = nfcText.indexOf(nfcQuery, cursor);
    if (idx < 0) break;
    const origStart = origStartMap[idx]!;
    const origEnd = origEndMap[idx + nfcQuery.length - 1]!;
    if (!wholeWord || isWordBoundary(text, origStart, origEnd)) {
      ranges.push({ start: origStart, end: origEnd });
    }
    cursor = Math.max(idx + 1, idx + nfcQuery.length);
  }
  return ranges;
}

function findFoldedLiteralRanges(
  text: string,
  query: string,
  wholeWord: boolean,
): FindTextRange[] {
  const normQuery = normalizeFindText(query);
  if (!normQuery) return [];

  const normChars: string[] = [];
  const origStartMap: number[] = [];
  const origEndMap: number[] = [];

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0;
    const len = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + len);
    const folded = normalizeFindText(ch);
    for (let k = 0; k < folded.length; k += 1) {
      normChars.push(folded[k]!);
      origStartMap.push(i);
      origEndMap.push(i + len);
    }
    i += len;
  }

  const normText = normChars.join('');
  const ranges: FindTextRange[] = [];
  let cursor = 0;
  while (cursor <= normText.length - normQuery.length && ranges.length < MAX_FIND_MATCHES) {
    const idx = normText.indexOf(normQuery, cursor);
    if (idx < 0) break;
    const origStart = origStartMap[idx]!;
    let origEnd = origEndMap[idx + normQuery.length - 1]!;
    while (origEnd < text.length && COMBINING_DIACRITIC_RE.test(text[origEnd]!)) {
      origEnd += 1;
    }
    if (!wholeWord || isWordBoundary(text, origStart, origEnd)) {
      ranges.push({ start: origStart, end: origEnd });
    }
    cursor = Math.max(idx + 1, idx + normQuery.length);
  }
  return ranges;
}

/**
 * Pure substring matching engine supporting:
 * - Default mode: case-insensitive + Vietnamese diacritic-insensitive with exact UTF-16 offset mapping
 * - `caseSensitive` (`Aa`): exact case & diacritics
 * - `wholeWord` (`ab`): Unicode-aware word boundary matching (`[\p{L}\p{N}_]`)
 * - `useRegex` (`.*`): safe RegExp matching with length/loop guards and graceful invalid-pattern handling
 */
export function findTextRanges(
  text: string,
  options: FindQueryOptions,
): { ranges: FindTextRange[]; invalidRegex: boolean } {
  if (!options.query || !text) {
    if (options.useRegex && options.query.length > 0) {
      return findRegexRanges('', options);
    }
    return { ranges: [], invalidRegex: false };
  }
  if (options.useRegex) {
    return findRegexRanges(text, options);
  }
  if (options.caseSensitive) {
    return {
      ranges: findCaseSensitiveLiteralRanges(text, options.query, options.wholeWord),
      invalidRegex: false,
    };
  }
  return {
    ranges: findFoldedLiteralRanges(text, options.query, options.wholeWord),
    invalidRegex: false,
  };
}

function collectTextblockInlineRuns(
  node: ProseMirrorNode,
  contentStartPos: number,
  options: FindQueryOptions,
  blockId: string | null,
  outMatches: FindOccurrence[],
): boolean {
  let text = '';
  const pmPosMap: number[] = [];

  node.forEach((child, offset) => {
    const childPos = contentStartPos + offset;
    if (child.isText && child.text) {
      for (let i = 0; i < child.text.length; i += 1) {
        pmPosMap.push(childPos + i);
      }
      text += child.text;
    } else if (child.isInline) {
      // Non-text inline atom (e.g. inlineMath / hardBreak): emit separator so matches cannot bridge across it
      pmPosMap.push(-1);
      text += '\uFFFC';
    }
  });

  if (!text) return false;
  const { ranges, invalidRegex } = findTextRanges(text, options);
  if (invalidRegex) return true;

  for (const range of ranges) {
    if (outMatches.length >= MAX_FIND_MATCHES) break;
    const runs: { from: number; to: number }[] = [];
    let runStart = -1;
    let runEnd = -1;

    for (let i = range.start; i < range.end; i += 1) {
      const pmPos = pmPosMap[i] ?? -1;
      if (pmPos < 0) {
        if (runStart >= 0) {
          runs.push({ from: runStart, to: runEnd });
          runStart = -1;
          runEnd = -1;
        }
        continue;
      }
      if (runStart < 0) {
        runStart = pmPos;
        runEnd = pmPos + 1;
      } else if (pmPos === runEnd) {
        runEnd = pmPos + 1;
      } else {
        runs.push({ from: runStart, to: runEnd });
        runStart = pmPos;
        runEnd = pmPos + 1;
      }
    }
    if (runStart >= 0) {
      runs.push({ from: runStart, to: runEnd });
    }
    if (runs.length > 0) {
      outMatches.push({
        kind: 'inline',
        blockId,
        from: runs[0]!.from,
        to: runs[runs.length - 1]!.to,
        runs,
      });
    }
  }
  return false;
}

function extractAtomNodeText(node: ProseMirrorNode): string {
  const attrs = node.attrs as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ATOM_TEXT_ATTR_KEYS) {
    const val = attrs[key];
    if (typeof val === 'string' && val.length > 0) {
      parts.push(val);
    }
  }
  return parts.join('\n');
}

export function computeFindState(
  doc: ProseMirrorNode,
  options: FindQueryOptions,
  requestedActiveIndex: number,
): FindHighlightPluginState {
  if (!options.query) {
    return {
      options,
      activeIndex: 0,
      matches: [],
      invalidRegex: false,
      decorations: DecorationSet.empty,
    };
  }

  if (options.useRegex) {
    const probe = findRegexRanges('', options);
    if (probe.invalidRegex) {
      return {
        options,
        activeIndex: 0,
        matches: [],
        invalidRegex: true,
        decorations: DecorationSet.empty,
      };
    }
  }

  const matches: FindOccurrence[] = [];
  let invalidRegex = false;

  doc.forEach((topNode, topOffset) => {
    if (invalidRegex || matches.length >= MAX_FIND_MATCHES) return;
    const rawBlockId = topNode.attrs?.blockId;
    const blockId = typeof rawBlockId === 'string' && rawBlockId.length > 0 ? rawBlockId : null;

    if (topNode.isTextblock) {
      invalidRegex = collectTextblockInlineRuns(topNode, topOffset + 1, options, blockId, matches);
      return;
    }

    if (topNode.isAtom) {
      const atomText = extractAtomNodeText(topNode);
      if (!atomText) return;
      const res = findTextRanges(atomText, options);
      if (res.invalidRegex) {
        invalidRegex = true;
        return;
      }
      if (res.ranges.length > 0) {
        matches.push({
          kind: 'atom',
          blockId,
          from: topOffset,
          to: topOffset + topNode.nodeSize,
        });
      }
      return;
    }

    // Container block (bulletList, orderedList, calloutBlock, etc.): scan descendant textblocks
    topNode.descendants((child, relPos) => {
      if (invalidRegex || matches.length >= MAX_FIND_MATCHES) return false;
      if (child.isTextblock) {
        invalidRegex = collectTextblockInlineRuns(
          child,
          topOffset + 1 + relPos + 1,
          options,
          blockId,
          matches,
        );
        return false;
      }
      return true;
    });
  });

  if (invalidRegex || matches.length === 0) {
    return {
      options,
      activeIndex: 0,
      matches: [],
      invalidRegex,
      decorations: DecorationSet.empty,
    };
  }

  const activeIndex = Math.max(0, Math.min(requestedActiveIndex, matches.length - 1));
  const decorations: Decoration[] = [];

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i]!;
    const isActive = i === activeIndex;
    if (match.kind === 'inline') {
      const cls = isActive ? 'vn-find-hit vn-find-hit-active' : 'vn-find-hit';
      for (const run of match.runs) {
        decorations.push(
          Decoration.inline(run.from, run.to, {
            class: cls,
            'data-find-hit': String(i),
            ...(isActive ? { 'data-find-hit-active': 'true' } : {}),
          }),
        );
      }
    } else {
      const cls = isActive ? 'vn-find-atom-hit vn-find-atom-hit-active' : 'vn-find-atom-hit';
      decorations.push(
        Decoration.node(match.from, match.to, {
          class: cls,
          'data-find-hit': String(i),
          ...(isActive ? { 'data-find-hit-active': 'true' } : {}),
        }),
      );
    }
  }

  return {
    options,
    activeIndex,
    matches,
    invalidRegex: false,
    decorations: DecorationSet.create(doc, decorations),
  };
}

interface FindPluginMeta {
  options: FindQueryOptions;
  activeIndex: number;
}

export const FindHighlightExtension = Extension.create({
  name: 'findHighlight',
  addProseMirrorPlugins() {
    return [
      new Plugin<FindHighlightPluginState>({
        key: FIND_HIGHLIGHT_PLUGIN_KEY,
        state: {
          init: (): FindHighlightPluginState => ({
            options: EMPTY_FIND_OPTIONS,
            activeIndex: 0,
            matches: [],
            invalidRegex: false,
            decorations: DecorationSet.empty,
          }),
          apply: (tr, prev): FindHighlightPluginState => {
            const meta = tr.getMeta(FIND_HIGHLIGHT_PLUGIN_KEY) as FindPluginMeta | undefined;
            if (meta) {
              return computeFindState(tr.doc, meta.options, meta.activeIndex);
            }
            if (tr.docChanged && prev.options.query.length > 0) {
              return computeFindState(tr.doc, prev.options, prev.activeIndex);
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            return FIND_HIGHLIGHT_PLUGIN_KEY.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});

export function setEditorFindState(
  editor: Editor | null | undefined,
  options: FindQueryOptions,
  activeIndex: number,
): FindHighlightPluginState | null {
  if (!editor || editor.isDestroyed) return null;
  const tr = editor.state.tr
    .setMeta(FIND_HIGHLIGHT_PLUGIN_KEY, { options, activeIndex } satisfies FindPluginMeta)
    .setMeta('addToHistory', false);
  editor.view.dispatch(tr);
  return FIND_HIGHLIGHT_PLUGIN_KEY.getState(editor.state) ?? null;
}

export function clearEditorFindState(editor: Editor | null | undefined): void {
  if (!editor || editor.isDestroyed) return;
  const current = FIND_HIGHLIGHT_PLUGIN_KEY.getState(editor.state);
  if (!current || (!current.options.query && current.matches.length === 0)) return;
  const tr = editor.state.tr
    .setMeta(FIND_HIGHLIGHT_PLUGIN_KEY, {
      options: EMPTY_FIND_OPTIONS,
      activeIndex: 0,
    } satisfies FindPluginMeta)
    .setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

export function getEditorFindState(
  editor: Editor | null | undefined,
): FindHighlightPluginState | null {
  if (!editor || editor.isDestroyed) return null;
  return FIND_HIGHLIGHT_PLUGIN_KEY.getState(editor.state) ?? null;
}
