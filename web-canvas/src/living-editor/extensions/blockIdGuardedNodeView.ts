import type { NodeViewRenderer } from '@tiptap/core';
import {
  ReactNodeViewRenderer,
  type ReactNodeViewProps,
  type ReactNodeViewRendererOptions,
} from '@tiptap/react';
import type { ComponentType } from 'react';

export function createBlockIdGuardedNodeView<T = HTMLElement>(
  component: ComponentType<ReactNodeViewProps<T>>,
  options?: Partial<ReactNodeViewRendererOptions>,
): NodeViewRenderer {
  const baseRenderer = ReactNodeViewRenderer(component, options);
  return (props) => {
    const view = baseRenderer(props);
    const origUpdate = view.update?.bind(view);
    if (origUpdate) {
      let trackedNode = props.node;
      view.update = (newNode, decorations, innerDecorations) => {
        if (
          String(trackedNode.attrs.blockId ?? '') !==
          String(newNode.attrs.blockId ?? '')
        ) {
          return false;
        }
        const ok = origUpdate(newNode, decorations, innerDecorations);
        if (ok) {
          trackedNode = newNode;
        }
        return ok;
      };
    }
    return view;
  };
}
