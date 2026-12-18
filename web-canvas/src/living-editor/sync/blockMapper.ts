import type { Editor, JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { BlockType, NoteBlock } from '../../bridge-client/types';
import { escapeMarkdownText, toSafeHttpHref } from '../../shared/markdownText';
import {
  parseMarkdownListTree,
  resolveOrderedListStart,
  type ParsedListTree,
} from '../../shared/noteFormatting';
import { SCREEN_CAPTURE_CODE_LANG } from '../../shared/screenCapturePayload';
import { normalizeHighlightColor, type HighlightColor } from '../extensions/HighlightMark';
import {
  normalizeDrawingData,
  normalizeFontColorValue,
  normalizeFontSizeValue,
} from '../extensions/richTextExtras';
import { isMarkdownTable } from '../visual/tableParser';

const INLINE_SIMPLE_TOKEN_RE =
  /(&#(?:36|38|42|60|61|62|91|92|93|95|96|126);|\*\*\*`[^`\n]+`\*\*\*|\*\*`[^`\n]+`\*\*|\*`[^`\n]+`\*|\*\*\*(?!\*|\s)(?:[^*\n]|\*(?!\*\*))+(?<!\s)\*\*\*|\*\*(?!\*|\s)(?:[^*\n]|\*(?!\*))+(?<!\s)\*\*|\*(?!\*|\s)[^*\n]+(?<!\s)\*|`[^`\n]+`|\$\$(?:[^$\n]|\$(?!\$))+\$\$|(?<!\\)(?<!\$)(?<!\d)\$(?!\$|\s)(?:\\.|[^$\\\n])+?(?<![\s(\[{])\$(?!\$|\d)|\\\((?:[^\\\n]|\\(?![()]))+\\\)|==(?:\[(?:amber|blue|green|rose|purple|#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\])?[^=\n](?:[^=\n]|=(?!=))*==|<mark>[^<\n]+<\/mark>|~~[^~\n](?:[^~\n]|~(?!~))*~~|<u>[^<\n]+<\/u>|<draw>[a-zML0-9:; ]+<\/draw>)/g;

const LEADING_HEADING_HASHES_RE = /^\s*#{1,6}(?:\s+|$)/;

const HIGHLIGHT_COLOR_PREFIX_RE =
  /^\[(amber|blue|green|rose|purple|#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\](?!\((?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)(?:[^)=\s\n]|=(?!=))+\))([\s\S]+)$/;

const MAX_INLINE_NESTING_DEPTH = 6;

type InlineMark = { type: string; attrs?: Record<string, unknown> };

function attachMarkToNodes(nodes: JSONContent[], mark: InlineMark): JSONContent[] {
  return nodes.map((node) => {
    if (node.type !== 'text') return node;
    const existing = Array.isArray(node.marks) ? node.marks : [];
    if (existing.some((m) => m.type === mark.type)) return node;
    return { ...node, marks: [...existing, mark] };
  });
}

interface LineMatchCache {
  start: number;
  end: number;
  matches: Map<number, number>;
}

function buildLineMatchCache(
  raw: string,
  start: number,
  lineEnd: number,
  openChar: string,
  closeChar: string,
): LineMatchCache {
  const matches = new Map<number, number>();
  const stack: number[] = [];
  for (let i = start; i < lineEnd; i += 1) {
    const ch = raw[i];
    if (ch === openChar) {
      stack.push(i);
    } else if (ch === closeChar) {
      const openIdx = stack.pop();
      if (openIdx !== undefined) {
        matches.set(openIdx, i);
      }
    }
  }
  return { start, end: lineEnd, matches };
}

function buildFullLineMatchCache(
  raw: string,
  anchorIdx: number,
  openChar: string,
  closeChar: string,
  knownLineEnd?: number,
): LineMatchCache {
  const prevNl = anchorIdx > 0 ? raw.lastIndexOf('\n', anchorIdx - 1) : -1;
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  const lineEnd =
    knownLineEnd !== undefined
      ? knownLineEnd
      : (() => {
          const nextNl = raw.indexOf('\n', anchorIdx);
          return nextNl === -1 ? raw.length : nextNl;
        })();
  return buildLineMatchCache(raw, lineStart, lineEnd, openChar, closeChar);
}

function ensureLineBracketCache(
  raw: string,
  startIdx: number,
  existing: LineMatchCache | undefined,
): LineMatchCache {
  if (existing && startIdx >= existing.start && startIdx < existing.end) {
    return existing;
  }
  return buildFullLineMatchCache(raw, startIdx, '[', ']');
}

type MarkdownLinkAttempt =
  | {
      ok: true;
      label: string;
      href: string;
      endIdx: number;
      lineBracketCache?: LineMatchCache;
      lineParenCache?: LineMatchCache;
    }
  | {
      ok: false;
      skipBracketsBefore: number;
      lineBracketCache?: LineMatchCache;
      lineParenCache?: LineMatchCache;
    };

function tryParseMarkdownLink(
  raw: string,
  startIdx: number,
  lineBracketCache?: LineMatchCache,
  lineParenCache?: LineMatchCache,
): MarkdownLinkAttempt {
  if (raw[startIdx] !== '[') {
    return { ok: false, skipBracketsBefore: startIdx + 1, lineBracketCache, lineParenCache };
  }

  let closeBracket = -1;
  let usedBracketCache = false;
  let sawNestedBracket = false;

  if (lineBracketCache && startIdx >= lineBracketCache.start && startIdx < lineBracketCache.end) {
    usedBracketCache = true;
    const cachedClose = lineBracketCache.matches.get(startIdx);
    if (cachedClose === undefined) {
      return { ok: false, skipBracketsBefore: startIdx + 1, lineBracketCache, lineParenCache };
    }
    closeBracket = cachedClose;
  } else {
    let bracketDepth = 1;
    let lineEnd = raw.length;
    for (let i = startIdx + 1; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === '\n') {
        lineEnd = i;
        break;
      }
      if (ch === '[') {
        bracketDepth += 1;
        sawNestedBracket = true;
      } else if (ch === ']') {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          closeBracket = i;
          break;
        }
      }
    }
    if (closeBracket === -1) {
      if (!sawNestedBracket) {
        return {
          ok: false,
          skipBracketsBefore: lineEnd < raw.length ? lineEnd + 1 : raw.length,
          lineBracketCache,
          lineParenCache,
        };
      }
      const nextBracketCache = buildFullLineMatchCache(raw, startIdx, '[', ']', lineEnd);
      const skipTo =
        nextBracketCache.matches.size === 0
          ? lineEnd < raw.length
            ? lineEnd + 1
            : raw.length
          : startIdx + 1;
      return {
        ok: false,
        skipBracketsBefore: skipTo,
        lineBracketCache: nextBracketCache,
        lineParenCache,
      };
    }
  }

  const failAfterBracket = (nextParenCache = lineParenCache): MarkdownLinkAttempt => {
    if (usedBracketCache) {
      return {
        ok: false,
        skipBracketsBefore: startIdx + 1,
        lineBracketCache,
        lineParenCache: nextParenCache,
      };
    }
    if (sawNestedBracket) {
      return {
        ok: false,
        skipBracketsBefore: startIdx + 1,
        lineBracketCache: ensureLineBracketCache(raw, startIdx, lineBracketCache),
        lineParenCache: nextParenCache,
      };
    }
    return {
      ok: false,
      skipBracketsBefore: closeBracket + 1,
      lineBracketCache,
      lineParenCache: nextParenCache,
    };
  };

  if (closeBracket <= startIdx + 1 || raw[closeBracket + 1] !== '(') {
    return failAfterBracket();
  }

  const openParenIdx = closeBracket + 1;
  const hrefStart = closeBracket + 2;

  if (
    lineParenCache &&
    openParenIdx >= lineParenCache.start &&
    openParenIdx < lineParenCache.end
  ) {
    const closeParenIdx = lineParenCache.matches.get(openParenIdx);
    if (closeParenIdx !== undefined && closeParenIdx > hrefStart) {
      return {
        ok: true,
        label: raw.slice(startIdx + 1, closeBracket),
        href: raw.slice(hrefStart, closeParenIdx),
        endIdx: closeParenIdx + 1,
        lineBracketCache,
        lineParenCache,
      };
    }
    return failAfterBracket();
  }

  let depth = 1;
  let hrefLineEnd = raw.length;
  for (let j = hrefStart; j < raw.length; j += 1) {
    const ch = raw[j];
    if (ch === '\n') {
      hrefLineEnd = j;
      break;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        if (j === hrefStart) {
          return failAfterBracket();
        }
        return {
          ok: true,
          label: raw.slice(startIdx + 1, closeBracket),
          href: raw.slice(hrefStart, j),
          endIdx: j + 1,
          lineBracketCache,
          lineParenCache,
        };
      }
    }
  }

  return failAfterBracket(buildFullLineMatchCache(raw, openParenIdx, '(', ')', hrefLineEnd));
}

interface StyleTagMatch {
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  mark: InlineMark;
}

interface LineStyleTagCache {
  start: number;
  end: number;
  matches: Map<number, StyleTagMatch>;
}

function parseStyleTagHeader(tagName: string): InlineMark | null {
  if (tagName.startsWith('fs-')) {
    const rawValue = tagName.slice(3);
    const normalized = normalizeFontSizeValue(rawValue);
    if (normalized === null || normalized !== rawValue) return null;
    return { type: 'fontSize', attrs: { value: normalized } };
  }
  if (tagName.startsWith('fc-')) {
    const normalized = normalizeFontColorValue(tagName.slice(3));
    if (normalized === null) return null;
    return { type: 'textColor', attrs: { value: normalized } };
  }
  return null;
}

/**
 * Builds an O(lineLength) match map for paired `<fs-...>...</fs-...>` and
 * `<fc-...>...</fc-...>` tags on a single line so malformed lines with many
 * unclosed tags never cause quadratic backtracking.
 */
function buildLineStyleTagCache(raw: string, anchorIdx: number): LineStyleTagCache {
  const prevNl = anchorIdx > 0 ? raw.lastIndexOf('\n', anchorIdx - 1) : -1;
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  const nextNl = raw.indexOf('\n', anchorIdx);
  const lineEnd = nextNl === -1 ? raw.length : nextNl;
  const matches = new Map<number, StyleTagMatch>();
  const stacks = new Map<string, Array<{ openStart: number; openEnd: number; mark: InlineMark }>>();

  let i = lineStart;
  while (i < lineEnd) {
    if (raw[i] !== '<') {
      i += 1;
      continue;
    }
    const isClosing = raw[i + 1] === '/';
    const prefixStart = isClosing ? i + 2 : i + 1;
    if (raw[prefixStart] !== 'f') {
      i += 1;
      continue;
    }
    const kindChar = raw[prefixStart + 1];
    if ((kindChar !== 's' && kindChar !== 'c') || raw[prefixStart + 2] !== '-') {
      i += 1;
      continue;
    }
    const gt = raw.indexOf('>', prefixStart + 3);
    if (gt === -1 || gt >= lineEnd || gt - prefixStart > 16) {
      i += 1;
      continue;
    }
    const tagName = raw.slice(prefixStart, gt);
    const mark = parseStyleTagHeader(tagName);
    if (!mark) {
      i += 1;
      continue;
    }

    if (isClosing) {
      const stack = stacks.get(tagName);
      const open = stack?.pop();
      if (open && i > open.openEnd) {
        matches.set(open.openStart, {
          openEnd: open.openEnd,
          closeStart: i,
          closeEnd: gt + 1,
          mark: open.mark,
        });
      }
    } else {
      let stack = stacks.get(tagName);
      if (!stack) {
        stack = [];
        stacks.set(tagName, stack);
      }
      stack.push({ openStart: i, openEnd: gt + 1, mark });
    }
    i = gt + 1;
  }

  return { start: lineStart, end: lineEnd, matches };
}

function ensureLineStyleTagCache(
  raw: string,
  startIdx: number,
  existing: LineStyleTagCache | undefined,
): LineStyleTagCache {
  if (existing && startIdx >= existing.start && startIdx < existing.end) {
    return existing;
  }
  return buildLineStyleTagCache(raw, startIdx);
}

function pushTextWithBreaks(nodes: JSONContent[], text: string): void {
  if (!text) return;
  if (!text.includes('\n') && !text.includes('\r')) {
    nodes.push({ type: 'text', text });
    return;
  }
  const parts = text.split(/\r?\n/);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.length > 0) {
      nodes.push({ type: 'text', text: part });
    }
    if (i < parts.length - 1) {
      nodes.push({ type: 'hardBreak' });
    }
  }
}

function pushSimpleToken(nodes: JSONContent[], token: string, depth: number): void {
  if (token.startsWith('&#')) {
    nodes.push({ type: 'text', text: String.fromCharCode(Number(token.slice(2, -1))) });
  } else if (token.startsWith('***') && token.endsWith('***') && token.length > 6) {
    const inner = token.slice(3, -3);
    if (depth < MAX_INLINE_NESTING_DEPTH) {
      const parsed = attachMarkToNodes(
        attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), { type: 'italic' }),
        { type: 'bold' },
      );
      nodes.push(...parsed);
    } else {
      nodes.push({
        type: 'text',
        text: inner,
        marks: [{ type: 'bold' }, { type: 'italic' }],
      });
    }
  } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
    const inner = token.slice(2, -2);
    if (depth < MAX_INLINE_NESTING_DEPTH) {
      nodes.push(...attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), { type: 'bold' }));
    } else {
      nodes.push({
        type: 'text',
        text: inner,
        marks: [{ type: 'bold' }],
      });
    }
  } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
    const inner = token.slice(1, -1);
    if (depth < MAX_INLINE_NESTING_DEPTH) {
      nodes.push(...attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), { type: 'italic' }));
    } else {
      nodes.push({
        type: 'text',
        text: inner,
        marks: [{ type: 'italic' }],
      });
    }
  } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
    nodes.push({
      type: 'text',
      text: token.slice(1, -1),
      marks: [{ type: 'code' }],
    });
  } else if (token.startsWith('$$') && token.endsWith('$$') && token.length > 4) {
    nodes.push({
      type: 'inlineMath',
      attrs: { latex: token.slice(2, -2).trim() },
    });
  } else if (token.startsWith('$') && token.endsWith('$') && token.length > 2) {
    nodes.push({
      type: 'inlineMath',
      attrs: { latex: token.slice(1, -1) },
    });
  } else if (token.startsWith('\\(') && token.endsWith('\\)') && token.length > 4) {
    const latex = token.slice(2, -2).trim();
    if (latex.length > 0) {
      nodes.push({
        type: 'inlineMath',
        attrs: { latex },
      });
    } else {
      pushTextWithBreaks(nodes, token);
    }
  } else if (token.startsWith('==') && token.endsWith('==') && token.length > 4) {
    const rawInner = token.slice(2, -2);
    const colorMatch = rawInner.match(HIGHLIGHT_COLOR_PREFIX_RE);
    const color: HighlightColor = colorMatch ? normalizeHighlightColor(colorMatch[1]) : 'amber';
    const inner = colorMatch ? colorMatch[2]! : rawInner;
    const mark: InlineMark = { type: 'highlight', attrs: { color } };
    if (depth < MAX_INLINE_NESTING_DEPTH) {
      nodes.push(...attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), mark));
    } else {
      nodes.push({ type: 'text', text: inner, marks: [mark] });
    }
  } else if (token.startsWith('<mark>') && token.endsWith('</mark>') && token.length > 13) {
    const inner = token.slice(6, -7);
    const mark: InlineMark = { type: 'highlight', attrs: { color: 'amber' } };
    if (depth < MAX_INLINE_NESTING_DEPTH) {
      nodes.push(...attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), mark));
    } else {
      nodes.push({ type: 'text', text: inner, marks: [mark] });
    }
  } else if (token.startsWith('~~') && token.endsWith('~~') && token.length > 4) {
    const inner = token.slice(2, -2);
    if (depth < MAX_INLINE_NESTING_DEPTH) {
      nodes.push(...attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), { type: 'strike' }));
    } else {
      nodes.push({ type: 'text', text: inner, marks: [{ type: 'strike' }] });
    }
  } else if (token.startsWith('<draw>') && token.endsWith('</draw>')) {
    const cleanData = normalizeDrawingData(token.slice(6, -7));
    if (cleanData) {
      nodes.push({ type: 'inlineDrawing', attrs: { data: cleanData } });
    } else {
      pushTextWithBreaks(nodes, token);
    }
  } else if (token.startsWith('<u>') && token.endsWith('</u>') && token.length > 7) {
    const inner = token.slice(3, -4);
    if (depth < MAX_INLINE_NESTING_DEPTH) {
      nodes.push(...attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), { type: 'underline' }));
    } else {
      nodes.push({ type: 'text', text: inner, marks: [{ type: 'underline' }] });
    }
  } else {
    pushTextWithBreaks(nodes, token);
  }
}

export function parseInlineMarkdown(raw: string, depth = 0): JSONContent[] {
  if (!raw) return [];
  // Brackets past the last possible link separator can only be plain text or other markup.
  const lastLinkEnd = raw.lastIndexOf(')');
  const lastLinkSeparator = lastLinkEnd > 0 ? raw.lastIndexOf('](', lastLinkEnd - 1) : -1;
  const lastStyleClose = raw.lastIndexOf('</f');
  const nodes: JSONContent[] = [];
  let textStart = 0;
  let scanPos = 0;
  let skipBracketsBefore = 0;
  let skipStyleTagsBefore = 0;
  let cachedSimpleMatch: RegExpExecArray | null = null;
  let simpleDone = false;
  let lineBracketCache: LineMatchCache | undefined;
  let lineParenCache: LineMatchCache | undefined;
  let lineStyleTagCache: LineStyleTagCache | undefined;

  while (scanPos < raw.length) {
    if (!simpleDone && (cachedSimpleMatch === null || cachedSimpleMatch.index < scanPos)) {
      INLINE_SIMPLE_TOKEN_RE.lastIndex = scanPos;
      cachedSimpleMatch = INLINE_SIMPLE_TOKEN_RE.exec(raw);
      if (cachedSimpleMatch === null) {
        simpleDone = true;
      }
    }

    const match = cachedSimpleMatch;
    const linkSearchStart = scanPos > skipBracketsBefore ? scanPos : skipBracketsBefore;
    const linkBracketIdx = linkSearchStart < lastLinkSeparator
      ? raw.indexOf('[', linkSearchStart)
      : -1;
    const styleSearchStart = scanPos > skipStyleTagsBefore ? scanPos : skipStyleTagsBefore;
    const styleTagIdx = styleSearchStart < lastStyleClose
      ? raw.indexOf('<f', styleSearchStart)
      : -1;

    const hasLinkCandidate = linkBracketIdx !== -1 && linkBracketIdx < lastLinkSeparator;
    const hasStyleCandidate = styleTagIdx !== -1 && styleTagIdx < lastStyleClose;

    if (
      hasStyleCandidate &&
      (!hasLinkCandidate || styleTagIdx < linkBracketIdx) &&
      (match === null || styleTagIdx < match.index)
    ) {
      lineStyleTagCache = ensureLineStyleTagCache(raw, styleTagIdx, lineStyleTagCache);
      const styleMatch = lineStyleTagCache.matches.get(styleTagIdx);
      if (styleMatch) {
        if (styleTagIdx > textStart) {
          pushTextWithBreaks(nodes, raw.slice(textStart, styleTagIdx));
        }
        const inner = raw.slice(styleMatch.openEnd, styleMatch.closeStart);
        if (depth < MAX_INLINE_NESTING_DEPTH) {
          nodes.push(...attachMarkToNodes(parseInlineMarkdown(inner, depth + 1), styleMatch.mark));
        } else {
          nodes.push({ type: 'text', text: inner, marks: [styleMatch.mark] });
        }
        textStart = styleMatch.closeEnd;
        scanPos = styleMatch.closeEnd;
        if (cachedSimpleMatch !== null && cachedSimpleMatch.index < styleMatch.closeEnd) {
          cachedSimpleMatch = null;
        }
      } else {
        skipStyleTagsBefore =
          lineStyleTagCache.matches.size === 0 ? lineStyleTagCache.end : styleTagIdx + 2;
      }
      continue;
    }

    if (
      hasLinkCandidate &&
      (match === null || linkBracketIdx < match.index)
    ) {
      const attempt = tryParseMarkdownLink(
        raw,
        linkBracketIdx,
        lineBracketCache,
        lineParenCache,
      );
      lineBracketCache = attempt.lineBracketCache;
      lineParenCache = attempt.lineParenCache;
      if (attempt.ok) {
        const href = toSafeHttpHref(attempt.href);
        if (linkBracketIdx > textStart) {
          pushTextWithBreaks(nodes, raw.slice(textStart, linkBracketIdx));
        }
        const labelText = attempt.label || attempt.href;
        if (href) {
          const label: JSONContent[] =
            attempt.label && depth < MAX_INLINE_NESTING_DEPTH && /[*`[\]$=~<&\\]/.test(attempt.label)
              ? parseInlineMarkdown(attempt.label, depth + 1)
              : [{ type: 'text', text: labelText }];
          nodes.push(...attachMarkToNodes(label, { type: 'link', attrs: { href } }));
        } else if (attempt.label) {
          if (depth < MAX_INLINE_NESTING_DEPTH && /[*`[\]$=~<&\\]/.test(attempt.label)) {
            nodes.push(...parseInlineMarkdown(attempt.label, depth + 1));
          } else {
            pushTextWithBreaks(nodes, attempt.label);
          }
        }
        textStart = attempt.endIdx;
        scanPos = attempt.endIdx;
        if (cachedSimpleMatch !== null && cachedSimpleMatch.index < attempt.endIdx) {
          cachedSimpleMatch = null;
        }
      } else {
        if (attempt.skipBracketsBefore > skipBracketsBefore) {
          skipBracketsBefore = attempt.skipBracketsBefore;
        }
      }
      continue;
    }

    if (match !== null) {
      if (match.index > textStart) {
        pushTextWithBreaks(nodes, raw.slice(textStart, match.index));
      }
      pushSimpleToken(nodes, match[0], depth);
      textStart = match.index + match[0].length;
      scanPos = textStart;
      continue;
    }

    break;
  }

  if (textStart < raw.length) {
    pushTextWithBreaks(nodes, raw.slice(textStart));
  }
  return nodes;
}

function buildTipTapListContent(tree: ParsedListTree): JSONContent[] {
  if (tree.items.length === 0) {
    return [
      {
        type: 'listItem',
        content: [{ type: 'paragraph' }],
      },
    ];
  }
  return tree.items.map((item) => {
    const inline = parseInlineMarkdown(item.text);
    const content: JSONContent[] = [
      {
        type: 'paragraph',
        ...(inline.length > 0 ? { content: inline } : {}),
      },
    ];
    for (const child of item.children) {
      if (child.kind === 'numbered') {
        const explicitStart =
          child.explicitStart !== null && child.explicitStart > 1 ? child.explicitStart : null;
        content.push({
          type: 'orderedList',
          attrs: {
            start: child.explicitStart ?? 1,
            explicitStart,
          },
          content: buildTipTapListContent(child),
        });
      } else {
        content.push({
          type: 'bulletList',
          content: buildTipTapListContent(child),
        });
      }
    }
    return {
      type: 'listItem',
      content,
    };
  });
}

function serializeParsedListTree(tree: ParsedListTree, depth = 0): string[] {
  const indent = '  '.repeat(depth);
  const isOrdered = tree.kind === 'numbered';
  let num =
    isOrdered && tree.explicitStart !== null && tree.explicitStart > 1 ? tree.explicitStart : 1;
  const lines: string[] = [];
  for (const item of tree.items) {
    const marker = isOrdered ? `${num}. ` : '- ';
    if (isOrdered) num += 1;
    lines.push(`${indent}${marker}${item.text.replace(/\r?\n+/g, ' ')}`);
    for (const child of item.children) {
      lines.push(...serializeParsedListTree(child, depth + 1));
    }
  }
  return lines;
}

function serializeListNode(listNode: ProseMirrorNode, depth: number): string[] {
  const isOrdered = listNode.type.name === 'orderedList';
  const rawExplicit = listNode.attrs.explicitStart;
  const explicitStart =
    typeof rawExplicit === 'number' && Number.isInteger(rawExplicit) && rawExplicit > 1
      ? rawExplicit
      : null;
  const rawStart = listNode.attrs.start;
  const nestedStart =
    typeof rawStart === 'number' && Number.isInteger(rawStart) && rawStart > 1 ? rawStart : 1;
  let num = isOrdered ? (depth === 0 ? (explicitStart ?? 1) : (explicitStart ?? nestedStart)) : 1;
  const indent = '  '.repeat(depth);
  const lines: string[] = [];

  listNode.forEach((li) => {
    const textParts: string[] = [];
    const childLists: ProseMirrorNode[] = [];
    li.forEach((child) => {
      if (child.type.name === 'bulletList' || child.type.name === 'orderedList') {
        childLists.push(child);
      } else {
        textParts.push(serializeProseMirrorInline(child).replace(/\r?\n+/g, ' '));
      }
    });

    const itemText = textParts.join(' ');
    if (itemText.trim().length === 0 && childLists.length === 0) {
      return;
    }

    const marker = isOrdered ? `${num}. ` : '- ';
    if (isOrdered) num += 1;
    lines.push(`${indent}${marker}${itemText}`);

    for (const childList of childLists) {
      lines.push(...serializeListNode(childList, depth + 1));
    }
  });

  return lines;
}

function normalizeHeadingContent(raw: string): string {
  return raw.replace(LEADING_HEADING_HASHES_RE, '').replace(/\r?\n+/g, ' ');
}

export function blockToTipTapNode(block: NoteBlock, orderedStart?: number): JSONContent {
  const metaAttrs = {
    blockId: block.id,
    sortKey: block.sortKey,
    audioStartMs: block.audioStartMs,
    audioEndMs: block.audioEndMs,
    status: block.status,
    revision: block.revision,
  };

  switch (block.type) {
    case 'h1':
    case 'h2':
    case 'h3': {
      const level = block.type === 'h1' ? 1 : block.type === 'h2' ? 2 : 3;
      const inline = parseInlineMarkdown(normalizeHeadingContent(block.contentMd));
      return {
        type: 'heading',
        attrs: { ...metaAttrs, level },
        ...(inline.length > 0 ? { content: inline } : {}),
      };
    }
    case 'paragraph': {
      if (isMarkdownTable(block.contentMd)) {
        return {
          type: 'tableBlock',
          attrs: {
            ...metaAttrs,
            markdown: block.contentMd,
          },
        };
      }
      const inline = parseInlineMarkdown(block.contentMd);
      return {
        type: 'paragraph',
        attrs: metaAttrs,
        ...(inline.length > 0 ? { content: inline } : {}),
      };
    }
    case 'bullet': {
      const tree = parseMarkdownListTree(block.contentMd, 'bullet');
      return {
        type: 'bulletList',
        attrs: metaAttrs,
        content: buildTipTapListContent(tree),
      };
    }
    case 'numbered': {
      const tree = parseMarkdownListTree(block.contentMd, 'numbered');
      const explicitStart =
        tree.explicitStart !== null && tree.explicitStart > 1 ? tree.explicitStart : null;
      const start = orderedStart ?? explicitStart ?? 1;
      return {
        type: 'orderedList',
        attrs: {
          ...metaAttrs,
          start,
          explicitStart,
        },
        content: buildTipTapListContent(tree),
      };
    }
    case 'callout': {
      const inline = parseInlineMarkdown(block.contentMd);
      return {
        type: 'callout',
        attrs: {
          ...metaAttrs,
          calloutKind: block.calloutKind ?? 'note',
        },
        ...(inline.length > 0 ? { content: inline } : {}),
      };
    }
    case 'code': {
      const normalizedLang = block.codeLang?.trim().toLowerCase();
      if (normalizedLang === SCREEN_CAPTURE_CODE_LANG) {
        return {
          type: 'screenCaptureBlock',
          attrs: {
            ...metaAttrs,
            contentMd: block.contentMd,
          },
        };
      }
      if (normalizedLang === 'svg' || normalizedLang === 'chart') {
        return {
          type: 'visualBlock',
          attrs: {
            ...metaAttrs,
            kind: normalizedLang,
            source: block.contentMd,
          },
        };
      }
      return {
        type: 'codeBlock',
        attrs: {
          ...metaAttrs,
          language: block.codeLang ?? 'plaintext',
          code: block.contentMd,
        },
      };
    }
    case 'math':
      return {
        type: 'mathBlock',
        attrs: {
          ...metaAttrs,
          latex: block.contentMd,
        },
      };
    case 'divider':
      return {
        type: 'horizontalRule',
        attrs: metaAttrs,
      };
    case 'audio_bookmark':
      return {
        type: 'audioBookmark',
        attrs: {
          ...metaAttrs,
          note: block.contentMd,
        },
      };
  }
}

export function noteBlocksToDoc(blocks: NoteBlock[]): JSONContent {
  const visible = blocks.filter((b) => b.status !== 'retracted');
  const content: JSONContent[] = [];
  let prevWasNumbered = false;
  let runningNumber = 1;

  for (const block of visible) {
    if (block.type === 'numbered') {
      const tree = parseMarkdownListTree(block.contentMd, 'numbered');
      const start = resolveOrderedListStart(prevWasNumbered, runningNumber, tree.explicitStart);
      content.push(blockToTipTapNode(block, start));
      runningNumber = start + Math.max(1, tree.items.length);
      prevWasNumbered = true;
    } else {
      prevWasNumbered = false;
      runningNumber = 1;
      content.push(blockToTipTapNode(block));
    }
  }

  return {
    type: 'doc',
    content,
  };
}

export function serializeProseMirrorInline(node: ProseMirrorNode): string {
  let out = '';
  node.forEach((child) => {
    if (child.isText) {
      let text = child.text ?? '';
      const hasBold = child.marks.some((m) => m.type.name === 'bold');
      const hasItalic = child.marks.some((m) => m.type.name === 'italic');
      const hasStrike = child.marks.some((m) => m.type.name === 'strike');
      const hasUnderline = child.marks.some((m) => m.type.name === 'underline');
      const hasCode = child.marks.some((m) => m.type.name === 'code');
      const highlightMark = child.marks.find((m) => m.type.name === 'highlight');
      const linkMark = child.marks.find((m) => m.type.name === 'link');
      if (hasCode) {
        text = `\`${text}\``;
      } else if (/[*`\[$=~<&\\]/.test(text)) {
        const parsed = parseInlineMarkdown(text);
        if (parsed.length !== 1 || parsed[0]?.text !== text || parsed[0].marks?.length) {
          text = escapeMarkdownText(text);
        }
      }
      if (hasBold) text = `**${text}**`;
      if (hasItalic) text = `*${text}*`;
      if (hasStrike) text = `~~${text}~~`;
      if (hasUnderline) text = `<u>${text}</u>`;
      if (highlightMark) {
        const color = normalizeHighlightColor(highlightMark.attrs?.color);
        text =
          color === 'amber' && !HIGHLIGHT_COLOR_PREFIX_RE.test(text)
            ? `==${text}==`
            : `==[${color}]${text}==`;
      }
      const textColorValue = normalizeFontColorValue(
        child.marks.find((m) => m.type.name === 'textColor')?.attrs?.value,
      );
      if (textColorValue) text = `<fc-${textColorValue}>${text}</fc-${textColorValue}>`;
      const fontSizeValue = normalizeFontSizeValue(
        child.marks.find((m) => m.type.name === 'fontSize')?.attrs?.value,
      );
      if (fontSizeValue) text = `<fs-${fontSizeValue}>${text}</fs-${fontSizeValue}>`;
      const safeHref = toSafeHttpHref(linkMark?.attrs?.href);
      if (safeHref) {
        const escapedHref = safeHref.replace(/[()\s]/g, (ch) =>
          ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch),
        );
        text = `[${text}](${escapedHref})`;
      }
      out += text;
    } else if (child.type.name === 'inlineMath') {
      out += `$${String(child.attrs.latex ?? '')}$`;
    } else if (child.type.name === 'inlineDrawing') {
      const cleanDraw = normalizeDrawingData(child.attrs.data);
      if (cleanDraw) out += `<draw>${cleanDraw}</draw>`;
    } else if (child.type.name === 'hardBreak') {
      out += '\n';
    } else if (child.childCount > 0) {
      out += serializeProseMirrorInline(child);
    }
  });
  return out;
}

export function extractBlockContentMd(node: ProseMirrorNode): {
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
} {
  switch (node.type.name) {
    case 'heading': {
      const level = Number(node.attrs.level ?? 2);
      const type: BlockType = level === 1 ? 'h1' : level === 3 ? 'h3' : 'h2';
      return { type, contentMd: serializeProseMirrorInline(node), codeLang: null };
    }
    case 'bulletList': {
      return { type: 'bullet', contentMd: serializeListNode(node, 0).join('\n'), codeLang: null };
    }
    case 'orderedList': {
      return { type: 'numbered', contentMd: serializeListNode(node, 0).join('\n'), codeLang: null };
    }
    case 'callout':
      return { type: 'callout', contentMd: serializeProseMirrorInline(node), codeLang: null };
    case 'codeBlock': {
      const rawLang = String(node.attrs.language ?? '').trim();
      return {
        type: 'code',
        contentMd: String(node.attrs.code ?? ''),
        codeLang: !rawLang || rawLang === 'plaintext' ? null : rawLang,
      };
    }
    case 'mathBlock':
      return { type: 'math', contentMd: String(node.attrs.latex ?? ''), codeLang: null };
    case 'horizontalRule':
      return { type: 'divider', contentMd: '', codeLang: null };
    case 'audioBookmark':
      return { type: 'audio_bookmark', contentMd: String(node.attrs.note ?? ''), codeLang: null };
    case 'tableBlock':
      return {
        type: 'paragraph',
        contentMd: String(node.attrs.markdown ?? ''),
        codeLang: null,
      };
    case 'visualBlock': {
      const kind = node.attrs.kind === 'chart' ? 'chart' : 'svg';
      return {
        type: 'code',
        contentMd: String(node.attrs.source ?? ''),
        codeLang: kind,
      };
    }
    case 'screenCaptureBlock': {
      return {
        type: 'code',
        contentMd: String(node.attrs.contentMd ?? ''),
        codeLang: SCREEN_CAPTURE_CODE_LANG,
      };
    }
    default:
      return { type: 'paragraph', contentMd: serializeProseMirrorInline(node), codeLang: null };
  }
}

export function findBlockRange(
  doc: ProseMirrorNode,
  blockId: string,
): { pos: number; end: number; node: ProseMirrorNode } | null {
  let offset = 0;
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    if (child.attrs.blockId === blockId) {
      return { pos: offset, end: offset + child.nodeSize, node: child };
    }
    offset += child.nodeSize;
  }
  return null;
}

function findLastAdjacentBlockRange(
  doc: ProseMirrorNode,
  blockId: string,
): { pos: number; end: number; node: ProseMirrorNode } | null {
  let offset = 0;
  let range: { pos: number; end: number; node: ProseMirrorNode } | null = null;
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    if (child.attrs.blockId === blockId) {
      range = { pos: offset, end: offset + child.nodeSize, node: child };
    } else if (range) {
      break;
    }
    offset += child.nodeSize;
  }
  return range;
}

export function findPrecedingBlockId(
  doc: ProseMirrorNode,
  blockId: string,
): { found: boolean; prevBlockId: string | null } {
  let prevId: string | null = null;
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    if (child.attrs.blockId === blockId) {
      return { found: true, prevBlockId: prevId };
    }
    prevId = child.attrs.blockId ? String(child.attrs.blockId) : null;
  }
  return { found: false, prevBlockId: null };
}

function findSortKeyInsertPos(doc: ProseMirrorNode, sortKey: string): number | null {
  if (!sortKey) return null;
  let offset = 0;
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    const childSortKey = String(child.attrs.sortKey ?? '');
    if (childSortKey.length > 0 && sortKey < childSortKey) {
      return offset;
    }
    offset += child.nodeSize;
  }
  return null;
}

export function insertBlockIntoEditor(
  editor: Editor,
  block: NoteBlock,
  afterBlockId?: string | null,
  options?: { prependIfNull?: boolean },
): boolean {
  if (block.status === 'retracted') return false;
  const existing = findBlockRange(editor.state.doc, block.id);
  if (existing) return updateBlockInEditor(editor, block);

  const jsonNode = blockToTipTapNode(block);
  const pmNode = editor.state.schema.nodeFromJSON(jsonNode);

  const doc = editor.state.doc;
  if (
    doc.childCount === 1 &&
    !doc.child(0).attrs.blockId &&
    doc.child(0).type.name === 'paragraph' &&
    doc.child(0).content.size === 0
  ) {
    const tr = editor.state.tr
      .replaceWith(0, doc.content.size, pmNode)
      .setMeta('preventAutolink', true)
      .setMeta('addToHistory', false);
    editor.view.dispatch(tr);
    return true;
  }

  let insertPos: number | null = null;
  if (afterBlockId) {
    const anchor = findLastAdjacentBlockRange(doc, afterBlockId);
    if (anchor) {
      insertPos = anchor.end;
    }
  } else if (afterBlockId == null && options?.prependIfNull) {
    insertPos = 0;
  }
  if (insertPos === null) {
    insertPos = findSortKeyInsertPos(doc, block.sortKey) ?? doc.content.size;
  }

  const tr = editor.state.tr.insert(insertPos, pmNode)
    .setMeta('preventAutolink', true)
    .setMeta('addToHistory', false);
  editor.view.dispatch(tr);
  return true;
}

export function updateBlockInEditor(editor: Editor, block: NoteBlock): boolean {
  const existing = findBlockRange(editor.state.doc, block.id);
  if (!existing) {
    return insertBlockIntoEditor(editor, block, null);
  }
  if (existing.node.attrs.status === 'user_locked' && block.status !== 'user_locked') {
    return false;
  }
  if (editor.isEditable) {
    const { from, to } = editor.state.selection;
    const selectionInside = from >= existing.pos && to <= existing.end;
    if (selectionInside) {
      const extracted = extractBlockContentMd(existing.node);
      const normalizedIncoming =
        block.type === 'bullet' || block.type === 'numbered'
          ? serializeParsedListTree(parseMarkdownListTree(block.contentMd, block.type)).join('\n')
          : block.type === 'h1' || block.type === 'h2' || block.type === 'h3'
            ? normalizeHeadingContent(block.contentMd)
            : block.contentMd;
      if (
        extracted.type === block.type &&
        (extracted.contentMd === block.contentMd || extracted.contentMd === normalizedIncoming) &&
        (extracted.codeLang ?? null) === (block.codeLang ?? null)
      ) {
        return true;
      }
    }
  }
  const pmNode = editor.state.schema.nodeFromJSON(blockToTipTapNode(block));
  const tr = editor.state.tr
    .replaceWith(existing.pos, existing.end, pmNode)
    .setMeta('preventAutolink', true)
    .setMeta('addToHistory', false);
  editor.view.dispatch(tr);
  return true;
}

export function deleteBlockFromEditor(
  editor: Editor,
  blockId: string,
  options?: { force?: boolean },
): boolean {
  const existing = findBlockRange(editor.state.doc, blockId);
  if (!existing) return false;
  if (existing.node.attrs.status === 'user_locked' && !options?.force) {
    return false;
  }
  const tr = editor.state.tr
    .delete(existing.pos, existing.end)
    .setMeta('addToHistory', false);
  editor.view.dispatch(tr);
  return true;
}
