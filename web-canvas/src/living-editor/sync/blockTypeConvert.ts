import type { Editor } from '@tiptap/core';
import { Fragment, type Node as ProseMirrorNode, type Schema } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';

export type ToolbarBlockTypeTarget = 'h2' | 'h3' | 'bullet' | 'numbered';

export type ConvertibleBlockActiveType =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'numbered';

export interface TopLevelBlockConversionState {
  canConvert: boolean;
  canConvertToText: boolean;
  activeType: ConvertibleBlockActiveType | null;
}

const CONVERTIBLE_NODE_NAMES = new Set(['paragraph', 'heading', 'bulletList', 'orderedList']);

function resolveActiveType(node: ProseMirrorNode): ConvertibleBlockActiveType | null {
  switch (node.type.name) {
    case 'paragraph':
      return 'paragraph';
    case 'heading': {
      const level = Number(node.attrs.level ?? 2);
      return level === 1 ? 'h1' : level === 3 ? 'h3' : 'h2';
    }
    case 'bulletList':
      return 'bullet';
    case 'orderedList':
      return 'numbered';
    default:
      return null;
  }
}

function hasNonTextListItemChildren(listNode: ProseMirrorNode): boolean {
  let found = false;
  const walkList = (node: ProseMirrorNode) => {
    if (found) return;
    node.forEach((item) => {
      if (found || item.type.name !== 'listItem') return;
      item.forEach((child) => {
        if (found) return;
        if (child.type.name === 'bulletList' || child.type.name === 'orderedList') {
          walkList(child);
        } else if (child.type.name !== 'paragraph' && child.type.name !== 'heading') {
          found = true;
        }
      });
    });
  };
  walkList(listNode);
  return found;
}

export function getTopLevelBlockConversionState(editor: Editor): TopLevelBlockConversionState {
  if (editor.isDestroyed || !editor.isEditable) {
    return { canConvert: false, canConvertToText: false, activeType: null };
  }
  const { $from, $to } = editor.state.selection;
  if ($from.depth < 1 || $to.depth < 1) {
    return { canConvert: false, canConvertToText: false, activeType: null };
  }
  if ($from.before(1) !== $to.before(1)) {
    return { canConvert: false, canConvertToText: false, activeType: null };
  }
  const topNode = $from.node(1);
  if (!CONVERTIBLE_NODE_NAMES.has(topNode.type.name)) {
    return { canConvert: false, canConvertToText: false, activeType: null };
  }
  const isList = topNode.type.name === 'bulletList' || topNode.type.name === 'orderedList';
  return {
    canConvert: true,
    canConvertToText: !isList || !hasNonTextListItemChildren(topNode),
    activeType: resolveActiveType(topNode),
  };
}

interface HardBreakSegment {
  fragment: Fragment;
  srcStart: number;
  srcEnd: number;
}

function splitFragmentOnHardBreaks(fragment: Fragment): HardBreakSegment[] {
  const segments: HardBreakSegment[] = [];
  let current: ProseMirrorNode[] = [];
  let segStart = 0;
  let offset = 0;
  fragment.forEach((child) => {
    if (child.type.name === 'hardBreak') {
      segments.push({
        fragment: Fragment.fromArray(current),
        srcStart: segStart,
        srcEnd: offset,
      });
      current = [];
      offset += child.nodeSize;
      segStart = offset;
    } else {
      current.push(child);
      offset += child.nodeSize;
    }
  });
  segments.push({
    fragment: Fragment.fromArray(current),
    srcStart: segStart,
    srcEnd: offset,
  });
  const nonEmpty = segments.filter((seg) => seg.fragment.size > 0);
  return nonEmpty.length > 0 ? nonEmpty : [segments[0]!];
}

function inlineFragmentWithoutHardBreaks(fragment: Fragment, schema: Schema): Fragment {
  const nodes: ProseMirrorNode[] = [];
  fragment.forEach((child) => {
    if (child.type.name === 'hardBreak') {
      nodes.push(schema.text(' '));
    } else {
      nodes.push(child);
    }
  });
  return Fragment.fromArray(nodes);
}

function collectListItemParagraphFragments(listNode: ProseMirrorNode): Fragment[] {
  const fragments: Fragment[] = [];
  const walkList = (node: ProseMirrorNode) => {
    node.forEach((item) => {
      if (item.type.name !== 'listItem') return;
      item.forEach((child) => {
        if (child.type.name === 'paragraph' || child.type.name === 'heading') {
          fragments.push(child.content);
        } else if (child.type.name === 'bulletList' || child.type.name === 'orderedList') {
          walkList(child);
        }
      });
    });
  };
  walkList(listNode);
  return fragments;
}

function joinInlineFragments(
  fragments: Fragment[],
  schema: Schema,
  asSingleLine: boolean,
): Fragment {
  const nonEmpty = fragments.filter((frag) => frag.size > 0);
  if (nonEmpty.length === 0) return Fragment.empty;

  const nodes: ProseMirrorNode[] = [];
  nonEmpty.forEach((frag, idx) => {
    if (idx > 0) {
      if (!asSingleLine && schema.nodes.hardBreak) {
        nodes.push(schema.nodes.hardBreak.create());
      } else {
        nodes.push(schema.text(' '));
      }
    }
    const normalized = asSingleLine ? inlineFragmentWithoutHardBreaks(frag, schema) : frag;
    normalized.forEach((child) => nodes.push(child));
  });
  return Fragment.fromArray(nodes);
}

export function convertTopLevelBlockType(
  editor: Editor,
  target: ToolbarBlockTypeTarget,
): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const { state } = editor;
  const { $from, $to } = state.selection;
  if ($from.depth < 1 || $to.depth < 1) return false;
  if ($from.before(1) !== $to.before(1)) return false;

  const topPos = $from.before(1);
  const topEnd = $from.after(1);
  const topNode = $from.node(1);
  const currentActive = resolveActiveType(topNode);
  if (!currentActive) return false;

  const nextType: 'paragraph' | ToolbarBlockTypeTarget =
    currentActive === target ? 'paragraph' : target;

  const { schema } = state;
  const preservedBlockAttrs = {
    blockId: topNode.attrs.blockId ?? null,
    sortKey: topNode.attrs.sortKey ?? '',
    audioStartMs: topNode.attrs.audioStartMs ?? 0,
    audioEndMs: topNode.attrs.audioEndMs ?? 0,
    status: 'user_locked',
    revision: topNode.attrs.revision ?? 1,
  };

  let replacement: ProseMirrorNode | null = null;
  let selectionAnchorPos = topPos + 1;
  let selectionHeadPos = topPos + 1;

  const isSourceList = topNode.type.name === 'bulletList' || topNode.type.name === 'orderedList';
  const isTargetList = nextType === 'bullet' || nextType === 'numbered';

  if (isSourceList && !isTargetList && hasNonTextListItemChildren(topNode)) {
    return false;
  }

  if (isSourceList && isTargetList) {
    // Swap top-level list container while keeping every listItem and nested child list intact.
    if (nextType === 'bullet') {
      replacement = schema.nodes.bulletList?.create(preservedBlockAttrs, topNode.content) ?? null;
    } else {
      replacement =
        schema.nodes.orderedList?.create(
          { ...preservedBlockAttrs, start: 1, explicitStart: null },
          topNode.content,
        ) ?? null;
    }
    selectionAnchorPos = $from.pos;
    selectionHeadPos = $to.pos;
  } else if (!isSourceList && isTargetList) {
    // Split on hardBreak lines so bullet -> paragraph -> bullet round-trips losslessly with NULL blockId on inner paragraphs.
    const segments = splitFragmentOnHardBreaks(topNode.content);
    const listItems: ProseMirrorNode[] = [];
    const itemContentStarts: number[] = [];
    let listOffset = topPos + 1;
    for (const seg of segments) {
      const innerParagraph = schema.nodes.paragraph?.create(null, seg.fragment);
      const item = innerParagraph ? schema.nodes.listItem?.create(null, innerParagraph) : null;
      if (item) {
        itemContentStarts.push(listOffset + 2);
        listItems.push(item);
        listOffset += item.nodeSize;
      }
    }
    if (listItems.length > 0) {
      if (nextType === 'bullet') {
        replacement = schema.nodes.bulletList?.create(preservedBlockAttrs, listItems) ?? null;
      } else {
        replacement =
          schema.nodes.orderedList?.create(
            { ...preservedBlockAttrs, start: 1, explicitStart: null },
            listItems,
          ) ?? null;
      }
      const mapPosIntoList = (origPos: number): number => {
        const rel = Math.max(0, origPos - (topPos + 1));
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!;
          if (rel <= seg.srcEnd || i === segments.length - 1) {
            const clampedInSeg = Math.max(0, Math.min(rel - seg.srcStart, seg.fragment.size));
            return (itemContentStarts[i] ?? topPos + 3) + clampedInSeg;
          }
        }
        return topPos + 3;
      };
      selectionAnchorPos = mapPosIntoList($from.pos);
      selectionHeadPos = mapPosIntoList($to.pos);
    }
  } else if (isSourceList && !isTargetList) {
    const asSingleLine = nextType === 'h2' || nextType === 'h3';
    const mergedContent = joinInlineFragments(
      collectListItemParagraphFragments(topNode),
      schema,
      asSingleLine,
    );
    if (nextType === 'paragraph') {
      replacement = schema.nodes.paragraph?.create(preservedBlockAttrs, mergedContent) ?? null;
    } else {
      const level = nextType === 'h2' ? 2 : 3;
      replacement =
        schema.nodes.heading?.create({ ...preservedBlockAttrs, level }, mergedContent) ?? null;
    }
    selectionAnchorPos = topPos + 1 + mergedContent.size;
    selectionHeadPos = selectionAnchorPos;
  } else {
    // Paragraph <-> H2 <-> H3
    if (nextType === 'paragraph') {
      replacement = schema.nodes.paragraph?.create(preservedBlockAttrs, topNode.content) ?? null;
    } else {
      const level = nextType === 'h2' ? 2 : 3;
      const singleLineContent = inlineFragmentWithoutHardBreaks(topNode.content, schema);
      replacement =
        schema.nodes.heading?.create({ ...preservedBlockAttrs, level }, singleLineContent) ?? null;
    }
    selectionAnchorPos = $from.pos;
    selectionHeadPos = $to.pos;
  }

  return editor
    .chain()
    .focus()
    .command(({ tr, dispatch }) => {
      if (!dispatch || !replacement) return Boolean(replacement);
      tr.replaceWith(topPos, topEnd, replacement);
      const minPos = topPos + 1;
      const maxPos = Math.max(minPos, topPos + replacement.nodeSize - 1);
      const clampedAnchor = Math.max(minPos, Math.min(selectionAnchorPos, maxPos));
      const clampedHead = Math.max(minPos, Math.min(selectionHeadPos, maxPos));
      const resolvedAnchor = tr.doc.resolve(clampedAnchor);
      const resolvedHead = tr.doc.resolve(clampedHead);
      const nextSelection =
        clampedAnchor === clampedHead
          ? TextSelection.near(resolvedAnchor)
          : TextSelection.between(resolvedAnchor, resolvedHead);

      tr.setSelection(nextSelection).scrollIntoView();
      dispatch(tr);
      return true;
    })
    .run();
}
