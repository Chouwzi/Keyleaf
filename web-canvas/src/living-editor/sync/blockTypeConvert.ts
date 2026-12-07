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

export function getTopLevelBlockConversionState(editor: Editor): TopLevelBlockConversionState {
  const { $from, $to } = editor.state.selection;
  if ($from.depth < 1 || $to.depth < 1) {
    return { canConvert: false, activeType: null };
  }
  if ($from.before(1) !== $to.before(1)) {
    return { canConvert: false, activeType: null };
  }
  const topNode = $from.node(1);
  if (!CONVERTIBLE_NODE_NAMES.has(topNode.type.name)) {
    return { canConvert: false, activeType: null };
  }
  return {
    canConvert: true,
    activeType: resolveActiveType(topNode),
  };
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
    // Wrap single paragraph/heading cleanly with NULL blockId on the inner paragraph.
    const innerParagraph = schema.nodes.paragraph?.create(null, topNode.content);
    const listItem = innerParagraph ? schema.nodes.listItem?.create(null, innerParagraph) : null;
    if (listItem) {
      if (nextType === 'bullet') {
        replacement = schema.nodes.bulletList?.create(preservedBlockAttrs, listItem) ?? null;
      } else {
        replacement =
          schema.nodes.orderedList?.create(
            { ...preservedBlockAttrs, start: 1, explicitStart: null },
            listItem,
          ) ?? null;
      }
      // Opening bulletList/orderedList (+1) + listItem (+1) shifts inner inline positions by +2.
      selectionAnchorPos = $from.pos + 2;
      selectionHeadPos = $to.pos + 2;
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
