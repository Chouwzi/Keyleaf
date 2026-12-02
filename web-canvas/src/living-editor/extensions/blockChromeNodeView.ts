import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorView, NodeView } from '@tiptap/pm/view';
import { formatTimestampMs } from '../types';

function createContentElement(node: ProseMirrorNode): HTMLElement {
  switch (node.type.name) {
    case 'heading': {
      const level = Number(node.attrs.level ?? 2);
      const tag = level === 1 ? 'h1' : level === 3 ? 'h3' : 'h2';
      return document.createElement(tag);
    }
    case 'bulletList':
      return document.createElement('ul');
    case 'orderedList':
      return document.createElement('ol');
    case 'horizontalRule': {
      const hr = document.createElement('hr');
      hr.className = 'vn-divider-line';
      return hr;
    }
    default:
      return document.createElement('p');
  }
}

export function createBlockChromeNodeView(
  onSeekAudio: (audioStartMs: number) => void,
) {
  return (
    initialNode: ProseMirrorNode,
    view: EditorView,
    getPos: (() => number | undefined) | boolean,
  ): NodeView => {
    const pos = typeof getPos === 'function' ? getPos() : undefined;
    const isTopLevel =
      typeof pos === 'number' && pos >= 0 && pos <= view.state.doc.content.size
        ? view.state.doc.resolve(pos).depth === 0
        : Boolean(initialNode.attrs.blockId);

    if (!isTopLevel || !initialNode.attrs.blockId) {
      const plainElement = createContentElement(initialNode);
      return {
        dom: plainElement,
        contentDOM: initialNode.type.name === 'horizontalRule' ? undefined : plainElement,
        update(updatedNode: ProseMirrorNode) {
          return (
            updatedNode.type === initialNode.type &&
            Boolean(updatedNode.attrs.blockId) === Boolean(initialNode.attrs.blockId)
          );
        },
      };
    }

    let currentNode = initialNode;

    const dom = document.createElement('div');
    dom.className = 'vn-block';

    const contentWrap = document.createElement('div');
    contentWrap.className = 'vn-block-content';

    const contentElement = createContentElement(initialNode);
    contentWrap.appendChild(contentElement);
    dom.appendChild(contentWrap);

    const tsButton = document.createElement('button');
    tsButton.type = 'button';
    tsButton.className = 'vn-ts-chip';
    tsButton.setAttribute('contenteditable', 'false');

    const syncAttrs = (node: ProseMirrorNode) => {
      const blockId = String(node.attrs.blockId ?? '');
      const status = String(node.attrs.status ?? 'stable');
      const startMs = Number(node.attrs.audioStartMs ?? 0);
      dom.setAttribute('data-block-id', blockId);
      dom.setAttribute('data-block-status', status);
      dom.setAttribute('data-audio-start-ms', String(startMs));
      const formatted = formatTimestampMs(startMs);
      tsButton.textContent = formatted;
      tsButton.setAttribute('aria-label', `Play audio from ${formatted}`);
    };

    syncAttrs(initialNode);

    tsButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const startMs = Number(currentNode.attrs.audioStartMs ?? 0);
      onSeekAudio(startMs);
    });

    dom.appendChild(tsButton);

    return {
      dom,
      contentDOM: initialNode.type.name === 'horizontalRule' ? undefined : contentElement,
      update(updatedNode: ProseMirrorNode) {
        if (updatedNode.type !== currentNode.type) return false;
        if (
          String(updatedNode.attrs.blockId ?? '') !==
          String(currentNode.attrs.blockId ?? '')
        ) {
          return false;
        }
        if (
          updatedNode.type.name === 'heading' &&
          updatedNode.attrs.level !== currentNode.attrs.level
        ) {
          return false;
        }
        currentNode = updatedNode;
        syncAttrs(updatedNode);
        return true;
      },
      stopEvent(event: Event) {
        const target = event.target as Node | null;
        return Boolean(target && tsButton.contains(target));
      },
      ignoreMutation(mutation) {
        const target = mutation.target;
        if (tsButton.contains(target)) return true;
        if (
          target instanceof Element &&
          (target.closest('.vn-strike-layer') || target.closest('.vn-insert-bar'))
        ) {
          return true;
        }
        if (mutation.type === 'childList' && target === dom) {
          const hasOverlayNode = [...mutation.addedNodes, ...mutation.removedNodes].some(
            (n) =>
              n instanceof Element &&
              (n.classList.contains('vn-strike-layer') || n.classList.contains('vn-insert-bar')),
          );
          if (hasOverlayNode) return true;
        }
        return mutation.type === 'attributes' && target === dom;
      },
    };
  };
}
