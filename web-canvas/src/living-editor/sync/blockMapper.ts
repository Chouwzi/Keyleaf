import type { Editor, JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { BlockType, NoteBlock } from '../../bridge-client/types';

const INLINE_SIMPLE_TOKEN_RE =
  /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\$\$(?:[^$\n]|\$(?!\$))+\$\$|(?<!\$)\$(?!\$)[^$\n]+?(?<!\$)\$(?!\$))/g;

function tryParseMarkdownLink(
  raw: string,
  startIdx: number,
): { label: string; href: string; endIdx: number } | null {
  if (raw[startIdx] !== '[') return null;
  let closeBracket = -1;
  for (let i = startIdx + 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\n') return null;
    if (ch === ']') {
      closeBracket = i;
      break;
    }
  }
  if (closeBracket <= startIdx + 1 || raw[closeBracket + 1] !== '(') {
    return null;
  }

  let depth = 1;
  const hrefStart = closeBracket + 2;
  for (let j = hrefStart; j < raw.length; j += 1) {
    const ch = raw[j];
    if (ch === '\n') return null;
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        if (j === hrefStart) return null;
        return {
          label: raw.slice(startIdx + 1, closeBracket),
          href: raw.slice(hrefStart, j),
          endIdx: j + 1,
        };
      }
    }
  }
  return null;
}

function pushSimpleToken(nodes: JSONContent[], token: string): void {
  if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
    nodes.push({
      type: 'text',
      text: token.slice(2, -2),
      marks: [{ type: 'bold' }],
    });
  } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
    nodes.push({
      type: 'text',
      text: token.slice(1, -1),
      marks: [{ type: 'italic' }],
    });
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
  } else {
    nodes.push({ type: 'text', text: token });
  }
}

export function parseInlineMarkdown(raw: string): JSONContent[] {
  if (!raw) return [];
  const nodes: JSONContent[] = [];
  let textStart = 0;
  let scanPos = 0;

  while (scanPos < raw.length) {
    INLINE_SIMPLE_TOKEN_RE.lastIndex = scanPos;
    const match = INLINE_SIMPLE_TOKEN_RE.exec(raw);
    const linkBracketIdx = raw.indexOf('[', scanPos);

    if (linkBracketIdx !== -1 && (match === null || linkBracketIdx < match.index)) {
      const link = tryParseMarkdownLink(raw, linkBracketIdx);
      if (link) {
        if (linkBracketIdx > textStart) {
          nodes.push({ type: 'text', text: raw.slice(textStart, linkBracketIdx) });
        }
        nodes.push({
          type: 'text',
          text: link.label || link.href,
          marks: [{ type: 'link', attrs: { href: link.href } }],
        });
        textStart = link.endIdx;
        scanPos = link.endIdx;
      } else {
        scanPos = linkBracketIdx + 1;
      }
      continue;
    }

    if (match !== null) {
      if (match.index > textStart) {
        nodes.push({ type: 'text', text: raw.slice(textStart, match.index) });
      }
      pushSimpleToken(nodes, match[0]);
      textStart = match.index + match[0].length;
      scanPos = textStart;
      continue;
    }

    break;
  }

  if (textStart < raw.length) {
    nodes.push({ type: 'text', text: raw.slice(textStart) });
  }
  return nodes;
}

function listItemsFromLines(contentMd: string): JSONContent[] {
  const lines = contentMd
    .split(/\r?\n/)
    .map((line) => line.replace(/^(\s*[-*•]\s+|\s*\d+[.)]\s+)/, '').trim())
    .filter((line) => line.length > 0);
  const safeLines = lines.length > 0 ? lines : [''];
  return safeLines.map((line) => {
    const inline = parseInlineMarkdown(line);
    return {
      type: 'listItem',
      content: [
        {
          type: 'paragraph',
          ...(inline.length > 0 ? { content: inline } : {}),
        },
      ],
    };
  });
}

export function blockToTipTapNode(block: NoteBlock): JSONContent {
  const metaAttrs = {
    blockId: block.id,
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
      const inline = parseInlineMarkdown(block.contentMd);
      return {
        type: 'heading',
        attrs: { ...metaAttrs, level },
        ...(inline.length > 0 ? { content: inline } : {}),
      };
    }
    case 'paragraph': {
      const inline = parseInlineMarkdown(block.contentMd);
      return {
        type: 'paragraph',
        attrs: metaAttrs,
        ...(inline.length > 0 ? { content: inline } : {}),
      };
    }
    case 'bullet':
      return {
        type: 'bulletList',
        attrs: metaAttrs,
        content: listItemsFromLines(block.contentMd),
      };
    case 'numbered':
      return {
        type: 'orderedList',
        attrs: metaAttrs,
        content: listItemsFromLines(block.contentMd),
      };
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
    case 'code':
      return {
        type: 'codeBlock',
        attrs: {
          ...metaAttrs,
          language: block.codeLang ?? 'plaintext',
          code: block.contentMd,
        },
      };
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
  return {
    type: 'doc',
    content: visible.map(blockToTipTapNode),
  };
}

export function serializeProseMirrorInline(node: ProseMirrorNode): string {
  let out = '';
  node.forEach((child) => {
    if (child.isText) {
      let text = child.text ?? '';
      const hasBold = child.marks.some((m) => m.type.name === 'bold');
      const hasItalic = child.marks.some((m) => m.type.name === 'italic');
      const hasCode = child.marks.some((m) => m.type.name === 'code');
      const linkMark = child.marks.find((m) => m.type.name === 'link');
      if (hasCode) text = `\`${text}\``;
      if (hasBold) text = `**${text}**`;
      if (hasItalic) text = `*${text}*`;
      if (linkMark?.attrs?.href) text = `[${text}](${String(linkMark.attrs.href)})`;
      out += text;
    } else if (child.type.name === 'inlineMath') {
      out += `$${String(child.attrs.latex ?? '')}$`;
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
      const lines: string[] = [];
      node.forEach((li) => lines.push(serializeProseMirrorInline(li)));
      return { type: 'bullet', contentMd: lines.join('\n'), codeLang: null };
    }
    case 'orderedList': {
      const lines: string[] = [];
      node.forEach((li) => lines.push(serializeProseMirrorInline(li)));
      return { type: 'numbered', contentMd: lines.join('\n'), codeLang: null };
    }
    case 'callout':
      return { type: 'callout', contentMd: serializeProseMirrorInline(node), codeLang: null };
    case 'codeBlock':
      return {
        type: 'code',
        contentMd: String(node.attrs.code ?? ''),
        codeLang: String(node.attrs.language ?? 'plaintext'),
      };
    case 'mathBlock':
      return { type: 'math', contentMd: String(node.attrs.latex ?? ''), codeLang: null };
    case 'horizontalRule':
      return { type: 'divider', contentMd: '', codeLang: null };
    case 'audioBookmark':
      return { type: 'audio_bookmark', contentMd: String(node.attrs.note ?? ''), codeLang: null };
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

  let insertPos =
    afterBlockId == null && options?.prependIfNull ? 0 : editor.state.doc.content.size;
  if (afterBlockId) {
    const anchor = findBlockRange(editor.state.doc, afterBlockId);
    if (anchor) {
      insertPos = anchor.end;
    }
  }

  const tr = editor.state.tr.insert(insertPos, pmNode).setMeta('addToHistory', false);
  editor.view.dispatch(tr);
  return true;
}

export function updateBlockInEditor(editor: Editor, block: NoteBlock): boolean {
  const existing = findBlockRange(editor.state.doc, block.id);
  if (!existing) {
    return insertBlockIntoEditor(editor, block, null);
  }
  if (editor.isEditable) {
    const { from, to } = editor.state.selection;
    const selectionInside = from >= existing.pos && to <= existing.end;
    if (selectionInside) {
      const extracted = extractBlockContentMd(existing.node);
      if (
        extracted.type === block.type &&
        extracted.contentMd === block.contentMd &&
        (extracted.codeLang ?? null) === (block.codeLang ?? null)
      ) {
        return true;
      }
    }
  }
  const pmNode = editor.state.schema.nodeFromJSON(blockToTipTapNode(block));
  const tr = editor.state.tr
    .replaceWith(existing.pos, existing.end, pmNode)
    .setMeta('addToHistory', false);
  editor.view.dispatch(tr);
  return true;
}

export function deleteBlockFromEditor(editor: Editor, blockId: string): boolean {
  const existing = findBlockRange(editor.state.doc, blockId);
  if (!existing) return false;
  const tr = editor.state.tr
    .delete(existing.pos, existing.end)
    .setMeta('addToHistory', false);
  editor.view.dispatch(tr);
  return true;
}
