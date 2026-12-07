import type { JSONContent } from '@tiptap/core';
import { Fragment, useMemo, type ReactNode } from 'react';
import { normalizeHighlightColor } from '../extensions/HighlightMark';
import { renderKatexSafe } from '../math/katexGate';
import { parseInlineMarkdown } from '../sync/blockMapper';

export interface RichInlineTextProps {
  text: string;
  className?: string;
}

function toSafeHttpHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function renderInlineNode(node: JSONContent, key: number): ReactNode {
  if (node.type === 'hardBreak') {
    return <br key={key} />;
  }

  if (node.type === 'inlineMath') {
    const latex = typeof node.attrs?.latex === 'string' ? node.attrs.latex : '';
    const rendered = renderKatexSafe(latex, false);
    return (
      <span
        key={key}
        className="vn-inline-math"
        dangerouslySetInnerHTML={{ __html: rendered.html }}
      />
    );
  }

  if (node.type !== 'text') {
    return null;
  }

  let content: ReactNode = node.text ?? '';
  const marks = Array.isArray(node.marks) ? node.marks : [];

  const hasCode = marks.some((m) => m.type === 'code');
  const hasBold = marks.some((m) => m.type === 'bold');
  const hasItalic = marks.some((m) => m.type === 'italic');
  const hasUnderline = marks.some((m) => m.type === 'underline');
  const hasStrike = marks.some((m) => m.type === 'strike');
  const highlightMark = marks.find((m) => m.type === 'highlight');
  const linkMark = marks.find((m) => m.type === 'link');

  if (hasCode) {
    content = <code>{content}</code>;
  }
  if (hasBold) {
    content = <strong>{content}</strong>;
  }
  if (hasItalic) {
    content = <em>{content}</em>;
  }
  if (hasUnderline) {
    content = <u>{content}</u>;
  }
  if (hasStrike) {
    content = <s>{content}</s>;
  }
  if (highlightMark) {
    const color = normalizeHighlightColor(highlightMark.attrs?.color);
    content = (
      <mark className="vn-hl" data-hl-color={color}>
        {content}
      </mark>
    );
  }
  if (linkMark) {
    const safeHref = toSafeHttpHref(linkMark.attrs?.href);
    if (safeHref) {
      content = (
        <a
          href={safeHref}
          className="vn-link"
          target="_blank"
          rel="noopener noreferrer nofollow"
        >
          {content}
        </a>
      );
    }
  }

  return <Fragment key={key}>{content}</Fragment>;
}

export function RichInlineText({ text, className }: RichInlineTextProps) {
  const nodes = useMemo(() => parseInlineMarkdown(text), [text]);
  return <span className={className}>{nodes.map((node, index) => renderInlineNode(node, index))}</span>;
}
