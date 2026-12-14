import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { PrivateBlockIds } from '../privateBlockIds';
import type { AppTheme, BlockType } from '../../bridge-client/types';
import {
  CustomButton,
  CustomDialog,
  CustomTextarea,
  Icon,
  Popover,
  SegmentedControl,
  Tooltip,
} from '../../ui-primitives';
import { highlightCodeSync } from '../code/shikiHighlighter';
import { formatTimestampMs } from '../types';
import { extractVisualTitle, renderChartSpecToSvg } from '../visual/chartRenderer';
import { buildStandaloneSvgExport, sanitizeSvg } from '../visual/svgSanitizer';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import { useEditorEditable } from './useEditorEditable';
import { useEditorTheme } from './useEditorTheme';

export type VisualBlockKind = 'svg' | 'chart';

export interface VisualBlockNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  onSlashPopoverDismiss?: (blockId: string) => void;
  getTheme: () => AppTheme;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
}

type VisualRenderResult =
  | { ok: true; svgHtml: string; title: string | null }
  | { ok: false; error: string };

type ViewMode = 'visual' | 'code';
type ZoomLevel = '100' | '125' | '150' | '200';

const VIEW_MODE_OPTIONS = [
  { value: 'visual', label: 'Visual' },
  { value: 'code', label: 'Code' },
] as const;

const ZOOM_OPTIONS = [
  { value: '100', label: '100%' },
  { value: '125', label: '125%' },
  { value: '150', label: '150%' },
  { value: '200', label: '200%' },
] as const;

function renderVisualSource(
  kind: VisualBlockKind,
  source: string,
  scopeId: string,
  theme: AppTheme,
): VisualRenderResult {
  if (kind === 'chart') {
    const res = renderChartSpecToSvg(source, scopeId, theme);
    return res.ok
      ? { ok: true, svgHtml: res.svgHtml, title: res.title }
      : { ok: false, error: res.error };
  }
  return sanitizeSvg(source, scopeId, theme);
}

function buildVisualFilename(
  kind: VisualBlockKind,
  title: string | null,
  ext: 'svg' | 'png',
): string {
  const fallback = kind === 'chart' ? 'chart' : 'diagram';
  const slug = (title ?? fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${slug || fallback}.${ext}`;
}

function parseViewBoxSize(svgXml: string): { width: number; height: number } {
  const match = svgXml.match(/viewBox=["']([^"']+)["']/i);
  if (match?.[1]) {
    const parts = match[1].trim().split(/[\s,]+/).map(Number);
    if (
      parts.length === 4 &&
      parts.every((n) => Number.isFinite(n)) &&
      (parts[2] ?? 0) > 0 &&
      (parts[3] ?? 0) > 0
    ) {
      return { width: parts[2] ?? 680, height: parts[3] ?? 380 };
    }
  }
  return { width: 680, height: 380 };
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL?.(url);
  }, 0);
}

function downloadStandalonePng(standaloneSvg: string, filename: string): void {
  if (
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof Image === 'undefined'
  ) {
    return;
  }
  try {
    const { width, height } = parseViewBoxSize(standaloneSvg);
    const svgBlob = new Blob([standaloneSvg], { type: 'image/svg+xml;charset=utf-8' });
    const svgUrl = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      try {
        const dpr = 2;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * dpr));
        canvas.height = Math.max(1, Math.round(height * dpr));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.scale(dpr, dpr);
          ctx.drawImage(img, 0, 0, width, height);
          canvas.toBlob((pngBlob) => {
            if (pngBlob) {
              triggerBlobDownload(pngBlob, filename);
            }
            URL.revokeObjectURL?.(svgUrl);
          }, 'image/png');
        } else {
          URL.revokeObjectURL?.(svgUrl);
        }
      } catch {
        URL.revokeObjectURL?.(svgUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL?.(svgUrl);
    };
    img.src = svgUrl;
  } catch {
    // Ignore rasterization errors in restricted environments
  }
}

function VisualBlockView({ node, editor, extension, updateAttributes }: NodeViewProps) {
  const kind: VisualBlockKind = node.attrs.kind === 'chart' ? 'chart' : 'svg';
  const source = String(node.attrs.source ?? '');
  const blockId = String(node.attrs.blockId ?? '');
  const isPrivate = useContext(PrivateBlockIds).has(blockId);
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const opts = extension.options as VisualBlockNodeOptions;
  const dismissSlashPopover = () => opts.onSlashPopoverDismiss?.(blockId);
  const theme = useEditorTheme(editor, opts.getTheme);
  const editable = useEditorEditable(editor);
  const reactId = useId();
  const scopeId = blockId || reactId;

  const [viewMode, setViewMode] = useState<ViewMode>('visual');
  const [copied, setCopied] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [zoomLevel, setZoomLevel] = useState<ZoomLevel>('100');
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draftSource, setDraftSource] = useState(source);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDraftSource(source);
  }, [source]);

  useEffect(() => {
    if (!editable) {
      setPopoverOpen(false);
    }
  }, [editable]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const rendered = useMemo(
    () => renderVisualSource(kind, source, scopeId, theme),
    [kind, source, scopeId, theme],
  );

  useEffect(() => {
    if (!rendered.ok) {
      setLightboxOpen(false);
    }
  }, [rendered.ok]);

  const lightboxRendered = useMemo(
    () => (lightboxOpen ? renderVisualSource(kind, source, `${scopeId}_zoom`, theme) : null),
    [lightboxOpen, kind, source, scopeId, theme],
  );

  const previewRendered = useMemo(
    () =>
      popoverOpen ? renderVisualSource(kind, draftSource, `${scopeId}_preview`, theme) : null,
    [popoverOpen, kind, draftSource, scopeId, theme],
  );

  const highlightedCode = useMemo(
    () =>
      viewMode === 'code'
        ? highlightCodeSync(source, kind === 'chart' ? 'json' : 'xml', theme)
        : '',
    [viewMode, source, kind, theme],
  );

  const displayTitle = rendered.ok
    ? (rendered.title ?? extractVisualTitle(kind, source))
    : extractVisualTitle(kind, source);
  const badgeLabel = kind === 'chart' ? 'Chart' : 'Diagram';
  const formattedTs = formatTimestampMs(audioStartMs);

  const handleCopy = () => {
    if (isPrivate) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(source).catch(() => {});
    }
    setCopied(true);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1500);
  };

  const handleDownloadSvg = () => {
    if (isPrivate) return;
    if (!rendered.ok) return;
    const standalone = buildStandaloneSvgExport(rendered.svgHtml, theme);
    const blob = new Blob([standalone], { type: 'image/svg+xml;charset=utf-8' });
    triggerBlobDownload(blob, buildVisualFilename(kind, displayTitle, 'svg'));
  };

  const handleDownloadPng = () => {
    if (isPrivate) return;
    if (!rendered.ok) return;
    const standalone = buildStandaloneSvgExport(rendered.svgHtml, theme);
    downloadStandalonePng(standalone, buildVisualFilename(kind, displayTitle, 'png'));
  };

  const openEditor = () => {
    setDraftSource(source);
    setPopoverOpen(true);
  };

  const openLightbox = () => {
    if (!rendered.ok) return;
    setZoomLevel('100');
    setLightboxOpen(true);
  };

  const handleSave = () => {
    if (!previewRendered?.ok) return;
    updateAttributes({ kind, source: draftSource });
    if (blockId) {
      opts.onEditBlock?.({
        blockId,
        type: 'code',
        contentMd: draftSource,
        codeLang: kind,
      });
    }
    setPopoverOpen(false);
  };

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-status={status}
      data-audio-start-ms={String(audioStartMs)}
    >
      <div className="vn-block-content">
        <div className="vn-visual-card" data-visual-kind={kind}>
          <div className="vn-visual-header" data-vn-interactive="true">
            <div className="vn-visual-title-group">
              <span className="vn-visual-badge">
                <Icon name={kind === 'chart' ? 'bar-chart' : 'sparkles'} size={14} />
                <span>{badgeLabel}</span>
              </span>
              {displayTitle ? <span className="vn-visual-title">{displayTitle}</span> : null}
            </div>

            <div className="vn-visual-actions">
              <SegmentedControl<ViewMode>
                ariaLabel="Visual display mode"
                value={viewMode}
                options={VIEW_MODE_OPTIONS}
                onChange={setViewMode}
              />
              {rendered.ok && !isPrivate ? (
                <>
                  <Tooltip content="Expand">
                    <CustomButton
                      variant="icon"
                      size="sm"
                      aria-label="Expand visual"
                      onClick={openLightbox}
                    >
                      <Icon name="maximize" size={16} />
                    </CustomButton>
                  </Tooltip>
                  <Tooltip content="Download SVG">
                    <CustomButton
                      variant="icon"
                      size="sm"
                      aria-label="Download SVG"
                      onClick={handleDownloadSvg}
                    >
                      <Icon name="download" size={16} />
                    </CustomButton>
                  </Tooltip>
                </>
              ) : null}
              <CustomButton
                variant="ghost"
                size="sm"
                aria-label="Copy source"
                onClick={handleCopy}
              >
                <Icon name={copied ? 'check' : 'copy'} size={15} />
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </CustomButton>
              {editable ? (
                <CustomButton
                  ref={editTriggerRef}
                  variant="ghost"
                  size="sm"
                  aria-label="Edit visual"
                  onClick={openEditor}
                >
                  <Icon name="pencil" size={15} />
                  <span>Edit</span>
                </CustomButton>
              ) : null}
            </div>
          </div>

          {viewMode === 'code' ? (
            <div
              className="vn-code-pre-wrap"
              dangerouslySetInnerHTML={{ __html: highlightedCode }}
            />
          ) : rendered.ok ? (
            <div
              className="vn-svg-stage"
              dangerouslySetInnerHTML={{ __html: rendered.svgHtml }}
            />
          ) : (
            <div className="vn-visual-fallback" role="status">
              <div className="flex items-center gap-2 font-medium" style={{ color: 'var(--text-primary)' }}>
                <Icon name="alert-triangle" size={17} />
                <span>
                  {kind === 'chart'
                    ? 'Unable to render this chart.'
                    : 'Unable to render this diagram.'}
                </span>
              </div>
              <p className="m-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                {rendered.error}
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <CustomButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setViewMode('code')}
                >
                  <Icon name="code" size={15} />
                  <span>View source</span>
                </CustomButton>
                {editable ? (
                  <CustomButton variant="secondary" size="sm" onClick={openEditor}>
                    <Icon name="pencil" size={15} />
                    <span>Edit source</span>
                  </CustomButton>
                ) : null}
              </div>
            </div>
          )}
        </div>
      </div>

      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${formattedTs}`}
        onClick={() => opts.onSeekAudio(audioStartMs)}
      >
        {formattedTs}
      </button>

      <CustomDialog
        open={!isPrivate && lightboxOpen && Boolean(lightboxRendered?.ok)}
        onClose={() => setLightboxOpen(false)}
        title={displayTitle ?? badgeLabel}
        maxWidthClass="max-w-[920px]"
        footer={
          <>
            <CustomButton variant="secondary" size="sm" onClick={handleDownloadSvg}>
              <Icon name="download" size={15} />
              <span>Download SVG</span>
            </CustomButton>
            <CustomButton variant="secondary" size="sm" onClick={handleDownloadPng}>
              <Icon name="download" size={15} />
              <span>Download PNG</span>
            </CustomButton>
            <CustomButton variant="primary" size="sm" onClick={() => setLightboxOpen(false)}>
              Close
            </CustomButton>
          </>
        }
      >
        <div className="vn-lightbox-toolbar">
          <span className="text-[13px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            Zoom
          </span>
          <SegmentedControl<ZoomLevel>
            ariaLabel="Zoom level"
            value={zoomLevel}
            options={ZOOM_OPTIONS}
            onChange={setZoomLevel}
          />
        </div>
        <div className="vn-lightbox-viewport">
          <div className="vn-lightbox-canvas" style={{ width: `${zoomLevel}%` }}>
            {lightboxRendered?.ok ? (
              <div
                className="vn-svg-stage"
                dangerouslySetInnerHTML={{ __html: lightboxRendered.svgHtml }}
              />
            ) : null}
          </div>
        </div>
      </CustomDialog>

      <Popover
        open={popoverOpen}
        onClose={() => setPopoverOpen(false)}
        onEscapeDismiss={dismissSlashPopover}
        anchorRef={editTriggerRef}
        ariaLabel={kind === 'chart' ? 'Edit Chart' : 'Edit Diagram'}
        align="end"
        className={isPrivate ? 'w-[520px] vn-private-note-surface' : 'w-[520px]'}
      >
        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-[15px] font-semibold">
            {kind === 'chart' ? 'Edit Chart' : 'Edit Diagram'}
          </h3>
          <CustomTextarea
            id={`visual-source-${blockId}`}
            label={kind === 'chart' ? 'Chart data' : 'Diagram markup (SVG)'}
            autoFocus
            monospace
            rows={7}
            spellCheck={false}
            autoCorrect="off"
            value={draftSource}
            onChange={(e) => setDraftSource(e.target.value)}
          />
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Preview
            </span>
            {previewRendered?.ok ? (
              <div
                className="vn-svg-stage vn-visual-preview"
                dangerouslySetInnerHTML={{ __html: previewRendered.svgHtml }}
              />
            ) : (
              <p className="m-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {previewRendered ? previewRendered.error : 'Enter valid visual source.'}
              </p>
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <CustomButton variant="secondary" size="sm" onClick={() => {
              setPopoverOpen(false);
              dismissSlashPopover();
            }}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              size="sm"
              disabled={!previewRendered?.ok}
              onClick={() => {
                handleSave();
                dismissSlashPopover();
              }}
            >
              Done
            </CustomButton>
          </div>
        </div>
      </Popover>
    </NodeViewWrapper>
  );
}

export const VisualBlockNode = Node.create<VisualBlockNodeOptions>({
  name: 'visualBlock',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      onSeekAudio: () => {},
      getTheme: () => 'light',
    };
  },

  addAttributes() {
    return {
      kind: {
        default: 'svg',
        parseHTML: (el) => (el.getAttribute('data-visual-kind') === 'chart' ? 'chart' : 'svg'),
        renderHTML: (attrs) => ({
          'data-visual-kind': attrs.kind === 'chart' ? 'chart' : 'svg',
        }),
      },
      source: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-visual-source') ?? '',
        renderHTML: (attrs) => ({ 'data-visual-source': String(attrs.source ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-visual-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-visual-block': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(VisualBlockView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
