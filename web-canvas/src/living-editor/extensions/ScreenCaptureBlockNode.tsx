import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type { AppTheme, BlockType } from '../../bridge-client/types';
import {
  getScreenCaptureAssetFile,
  overwriteScreenCaptureAssetFile,
} from '../../shared/lectureVisualStorage';
import {
  boxesOverlapForRedaction,
  getScreenCaptureRevisionLabel,
  hasJpegMagicBytes,
  hasWebpMagicBytes,
  MAX_SCREEN_CAPTURE_IMAGE_DIMENSION,
  parseCaptureImageDimensions,
  parseScreenCapturePayload,
  SCREEN_CAPTURE_CODE_LANG,
  SCREEN_CAPTURE_REDACTED_TITLE,
  serializeScreenCapturePayload,
  type ScreenCaptureArtifactType,
  type ScreenCaptureBlockPayload,
  type ScreenCaptureBox2d,
  type ScreenCaptureRevision,
} from '../../shared/screenCapturePayload';
import { CustomButton, CustomDialog, Icon } from '../../ui-primitives';
import { PrivateBlockIds } from '../privateBlockIds';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import './screenCaptureBlock.css';

const MAX_RELATIVE_TIMESTAMP_MS = 86_400_000;

export interface ScreenCaptureDismissInput {
  blockId: string;
  dHash: string;
  entityId: string;
  assetRefs: string[];
}

export interface ScreenCaptureBlockNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  getTheme: () => AppTheme;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
  onDeleteBlock?: (blockId: string) => void;
  onDismissCapture?: (input: ScreenCaptureDismissInput) => void;
}

const ARTIFACT_LABELS: Record<ScreenCaptureArtifactType, string> = {
  question_exercise: 'Question',
  quiz_poll: 'Quiz',
  diagram_chart: 'Diagram',
  code_block: 'Code',
  math_derivation: 'Math',
  table_data: 'Table',
  slide_summary: 'Slide',
};

const FULL_UNIT_RECT: [number, number, number, number] = [0, 0, 1, 1];
const PRIVATE_CAPTURE_TITLE = 'Private screen capture';

async function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read image bytes.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read image bytes.'));
    reader.readAsArrayBuffer(blob);
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

export function mapFrameBoxToRegion(
  inner: ScreenCaptureBox2d,
  container: ScreenCaptureBox2d,
): [number, number, number, number] | null {
  const height = container[2] - container[0];
  const width = container[3] - container[1];
  if (height <= 0 || width <= 0) return null;
  const y0 = Math.max(0, Math.min(1, (inner[0] - container[0]) / height));
  const x0 = Math.max(0, Math.min(1, (inner[1] - container[1]) / width));
  const y1 = Math.max(0, Math.min(1, (inner[2] - container[0]) / height));
  const x1 = Math.max(0, Math.min(1, (inner[3] - container[1]) / width));
  if (y1 <= y0 || x1 <= x0) return null;
  return [y0, x0, y1, x1];
}

export function collectScreenCaptureAssetRefs(payload: ScreenCaptureBlockPayload): string[] {
  const refs = new Set<string>();
  for (const rev of payload.revisions) {
    if (rev.cropAssetRef) refs.add(rev.cropAssetRef);
    if (rev.fullStageAssetRef) refs.add(rev.fullStageAssetRef);
  }
  return Array.from(refs);
}

interface DecodedRaster {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

async function decodeCaptureBytes(
  bytes: ArrayBuffer,
  mimeType: 'image/webp' | 'image/jpeg',
  fallbackWidth: number,
  fallbackHeight: number,
): Promise<DecodedRaster> {
  const headerDims = parseCaptureImageDimensions(new Uint8Array(bytes), mimeType);
  if (
    headerDims &&
    (headerDims.width > MAX_SCREEN_CAPTURE_IMAGE_DIMENSION ||
      headerDims.height > MAX_SCREEN_CAPTURE_IMAGE_DIMENSION)
  ) {
    throw new Error('Captured image exceeds maximum supported dimensions.');
  }
  const blob = new Blob([bytes], { type: mimeType });
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: Math.max(1, bitmap.width || fallbackWidth || 320),
        height: Math.max(1, bitmap.height || fallbackHeight || 180),
        cleanup: () => {
          bitmap.close?.();
        },
      };
    } catch {
      // Fall through to HTMLImageElement decode path.
    }
  }

  if (
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new Error('Image decoding is not available in this browser.');
  }

  const decodeUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode captured image.'));
      el.src = decodeUrl;
    });
    return {
      source: img,
      width: Math.max(1, img.naturalWidth || img.width || fallbackWidth || 320),
      height: Math.max(1, img.naturalHeight || img.height || fallbackHeight || 180),
      cleanup: () => {
        URL.revokeObjectURL?.(decodeUrl);
      },
    };
  } catch (err) {
    URL.revokeObjectURL?.(decodeUrl);
    throw err;
  }
}

async function encodePixelatedCanvas(
  canvas: HTMLCanvasElement,
  preferredMime: 'image/webp' | 'image/jpeg',
): Promise<{ bytes: ArrayBuffer; mimeType: 'image/webp' | 'image/jpeg' }> {
  const firstBlob = await canvasToBlob(canvas, preferredMime, 0.85);
  if (firstBlob) {
    const candidateBuf = await blobToArrayBuffer(firstBlob);
    const candidateView = new Uint8Array(candidateBuf);
    if (hasWebpMagicBytes(candidateView)) {
      return { bytes: candidateBuf, mimeType: 'image/webp' };
    }
    if (hasJpegMagicBytes(candidateView)) {
      return { bytes: candidateBuf, mimeType: 'image/jpeg' };
    }
    if (preferredMime === 'image/webp') {
      const jpegBlob = await canvasToBlob(canvas, 'image/jpeg', 0.85);
      if (jpegBlob) {
        return { bytes: await blobToArrayBuffer(jpegBlob), mimeType: 'image/jpeg' };
      }
    }
    return { bytes: candidateBuf, mimeType: preferredMime };
  }

  const fallbackBlob = await canvasToBlob(canvas, 'image/jpeg', 0.85);
  if (!fallbackBlob) {
    throw new Error('Could not encode blurred capture image.');
  }
  return { bytes: await blobToArrayBuffer(fallbackBlob), mimeType: 'image/jpeg' };
}

export async function pixelateCaptureImageBytes(
  bytes: ArrayBuffer,
  mimeType: 'image/webp' | 'image/jpeg',
  normalizedRect: [number, number, number, number],
  fallbackWidth = 320,
  fallbackHeight = 180,
): Promise<{ bytes: ArrayBuffer; mimeType: 'image/webp' | 'image/jpeg' }> {
  if (typeof document === 'undefined') {
    throw new Error('Canvas redaction requires a browser document.');
  }
  const decoded = await decodeCaptureBytes(bytes, mimeType, fallbackWidth, fallbackHeight);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize canvas for image redaction.');
    }

    ctx.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);

    const rx = Math.max(0, Math.min(canvas.width - 1, Math.floor(normalizedRect[1] * canvas.width)));
    const ry = Math.max(0, Math.min(canvas.height - 1, Math.floor(normalizedRect[0] * canvas.height)));
    const rx2 = Math.max(rx + 1, Math.min(canvas.width, Math.ceil(normalizedRect[3] * canvas.width)));
    const ry2 = Math.max(ry + 1, Math.min(canvas.height, Math.ceil(normalizedRect[2] * canvas.height)));
    const rw = Math.max(1, rx2 - rx);
    const rh = Math.max(1, ry2 - ry);

    const blockSize = Math.max(12, Math.round(Math.min(rw, rh) / 10));
    const smallW = Math.max(2, Math.ceil(rw / blockSize));
    const smallH = Math.max(2, Math.ceil(rh / blockSize));

    const smallCanvas = document.createElement('canvas');
    smallCanvas.width = smallW;
    smallCanvas.height = smallH;
    const smallCtx = smallCanvas.getContext('2d');
    if (smallCtx) {
      smallCtx.drawImage(canvas, rx, ry, rw, rh, 0, 0, smallW, smallH);
      ctx.save?.();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(smallCanvas, 0, 0, smallW, smallH, rx, ry, rw, rh);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.16)';
      ctx.fillRect?.(rx, ry, rw, rh);
      ctx.restore?.();
    } else {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.fillRect?.(rx, ry, rw, rh);
    }

    return await encodePixelatedCanvas(canvas, mimeType);
  } finally {
    decoded.cleanup();
  }
}

type RedactAssetFn = (
  assetId: string,
  rect: [number, number, number, number],
  allowMissing: boolean,
) => Promise<boolean>;

async function redactFullCaptureRevisions(
  revisions: readonly ScreenCaptureRevision[],
  activeIndex: number,
  redactAsset: RedactAssetFn,
  evictedFullStageRevIds: Set<string>,
): Promise<void> {
  // For full-capture Blur, unconditionally blur [0, 0, 1, 1] on EVERY revision's
  // cropAssetRef AND fullStageAssetRef so neither full-slide margins nor sibling tabs
  // can ever expose unblurred content.
  for (let i = 0; i < revisions.length; i += 1) {
    const rev = revisions[i]!;
    await redactAsset(rev.cropAssetRef, FULL_UNIT_RECT, i !== activeIndex);
    if (rev.fullStageAssetRef) {
      const present = await redactAsset(rev.fullStageAssetRef, FULL_UNIT_RECT, true);
      if (!present) {
        evictedFullStageRevIds.add(rev.revId);
      }
    }
  }
}

async function redactPartialCaptureRevisions(
  revisions: readonly ScreenCaptureRevision[],
  activeIndex: number,
  cropNormRect: [number, number, number, number],
  redactFrameBox: ScreenCaptureBox2d,
  redactAsset: RedactAssetFn,
  evictedFullStageRevIds: Set<string>,
): Promise<void> {
  const activeRev = revisions[activeIndex]!;
  await redactAsset(activeRev.cropAssetRef, cropNormRect, false);

  if (activeRev.fullStageAssetRef) {
    const stageRect = mapFrameBoxToRegion(redactFrameBox, activeRev.stageBox2d) ?? FULL_UNIT_RECT;
    const present = await redactAsset(activeRev.fullStageAssetRef, stageRect, true);
    if (!present) {
      evictedFullStageRevIds.add(activeRev.revId);
    }
  }

  for (let i = 0; i < revisions.length; i += 1) {
    if (i === activeIndex) continue;
    const sibling = revisions[i]!;
    if (!boxesOverlapForRedaction(activeRev.stageBox2d, sibling.stageBox2d)) {
      continue;
    }

    const siblingCropRect = mapFrameBoxToRegion(redactFrameBox, sibling.targetBox2d);
    if (siblingCropRect) {
      await redactAsset(sibling.cropAssetRef, siblingCropRect, true);
    }

    if (sibling.fullStageAssetRef) {
      const siblingStageRect =
        mapFrameBoxToRegion(redactFrameBox, sibling.stageBox2d) ?? FULL_UNIT_RECT;
      const present = await redactAsset(sibling.fullStageAssetRef, siblingStageRect, true);
      if (!present) {
        evictedFullStageRevIds.add(sibling.revId);
      }
    }
  }
}

export async function redactScreenCapturePayloadAssets(
  payload: ScreenCaptureBlockPayload,
  activeIndex: number,
  cropNormRect: [number, number, number, number] = FULL_UNIT_RECT,
): Promise<ScreenCaptureBlockPayload> {
  const safeIdx = Math.max(0, Math.min(activeIndex, payload.revisions.length - 1));
  const activeRev = payload.revisions[safeIdx];
  if (!activeRev) {
    throw new Error('Captured revision could not be found.');
  }

  const tyMin = activeRev.targetBox2d[0];
  const txMin = activeRev.targetBox2d[1];
  const tySpan = activeRev.targetBox2d[2] - tyMin;
  const txSpan = activeRev.targetBox2d[3] - txMin;
  const redactFrameBox: ScreenCaptureBox2d = [
    tyMin + cropNormRect[0] * tySpan,
    txMin + cropNormRect[1] * txSpan,
    tyMin + cropNormRect[2] * tySpan,
    txMin + cropNormRect[3] * txSpan,
  ];
  const isFullCropRedaction =
    cropNormRect[0] <= 0.01 &&
    cropNormRect[1] <= 0.01 &&
    cropNormRect[2] >= 0.99 &&
    cropNormRect[3] >= 0.99;

  const redactedAssetIds = new Set<string>();
  const evictedFullStageRevIds = new Set<string>();

  const redactAsset: RedactAssetFn = async (assetId, rect, allowMissing) => {
    if (redactedAssetIds.has(assetId)) return true;
    const existing = await getScreenCaptureAssetFile(assetId);
    if (!existing) {
      if (allowMissing) return false;
      throw new Error('Captured image is no longer stored on this device.');
    }
    const next = await pixelateCaptureImageBytes(
      existing.bytes,
      existing.mimeType,
      rect,
      existing.width,
      existing.height,
    );
    const updated = await overwriteScreenCaptureAssetFile(assetId, next.bytes, next.mimeType);
    if (!updated && !allowMissing) {
      throw new Error('Could not overwrite captured image on this device.');
    }
    redactedAssetIds.add(assetId);
    return updated;
  };

  if (isFullCropRedaction) {
    await redactFullCaptureRevisions(
      payload.revisions,
      safeIdx,
      redactAsset,
      evictedFullStageRevIds,
    );
  } else {
    await redactPartialCaptureRevisions(
      payload.revisions,
      safeIdx,
      cropNormRect,
      redactFrameBox,
      redactAsset,
      evictedFullStageRevIds,
    );
  }

  const nextRevisions: ScreenCaptureRevision[] = payload.revisions.map((rev) => {
    if (!evictedFullStageRevIds.has(rev.revId)) return rev;
    const { fullStageAssetRef: _evicted, ...rest } = rev;
    return rest;
  });

  return {
    ...payload,
    title: SCREEN_CAPTURE_REDACTED_TITLE,
    ocrSummary: '',
    redacted: true,
    revisions: nextRevisions,
  };
}

function resolveRevisionSeekTimestampMs(
  payload: ScreenCaptureBlockPayload,
  revIndex: number,
  fallbackAudioStartMs: number,
): number {
  const baseMs =
    Number.isFinite(payload.utteranceTimestampMs) && payload.utteranceTimestampMs >= 0
      ? payload.utteranceTimestampMs
      : Math.max(0, fallbackAudioStartMs);
  if (revIndex === 0) return baseMs;
  const rev = payload.revisions[revIndex];
  if (
    rev &&
    Number.isFinite(rev.capturedAtMs) &&
    rev.capturedAtMs >= 0 &&
    rev.capturedAtMs < MAX_RELATIVE_TIMESTAMP_MS
  ) {
    return rev.capturedAtMs;
  }
  return baseMs;
}

type AssetLoadState = 'idle' | 'loading' | 'ready' | 'missing';

function useScreenCaptureAssetUrl(
  assetRef: string | null,
  assetVersion: number,
  enabled: boolean,
): { url: string | null; state: AssetLoadState } {
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<AssetLoadState>('idle');

  useEffect(() => {
    if (!enabled) {
      setUrl(null);
      setState('idle');
      return;
    }
    if (!assetRef) {
      setUrl(null);
      setState('missing');
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setUrl(null);
    setState('loading');

    void getScreenCaptureAssetFile(assetRef)
      .then((file) => {
        if (cancelled) return;
        if (!file || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
          setUrl(null);
          setState('missing');
          return;
        }
        createdUrl = URL.createObjectURL(new Blob([file.bytes], { type: file.mimeType }));
        setUrl(createdUrl);
        setState('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setUrl(null);
        setState('missing');
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL?.(createdUrl);
        createdUrl = null;
      }
    };
  }, [assetRef, assetVersion, enabled]);

  return { url, state };
}

function resolveNextTabIndex(key: string, currentIndex: number, revCount: number): number | null {
  if (key === 'ArrowRight' || key === 'ArrowDown') return (currentIndex + 1) % revCount;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (currentIndex - 1 + revCount) % revCount;
  if (key === 'Home') return 0;
  if (key === 'End') return revCount - 1;
  return null;
}

function ScreenCaptureInvalidCard(props: {
  blockId: string;
  status: string;
  audioStartMs: number;
  seekTargetMs: number;
  formattedTs: string;
  onUndo: () => void;
  onSeekAudio: (ms: number) => void;
}) {
  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={props.blockId}
      data-block-status={props.status}
      data-audio-start-ms={String(props.audioStartMs)}
    >
      <div className="vn-block-content">
        <div className="vn-sc-card" data-screen-capture-card="true">
          <div className="vn-sc-header" data-vn-interactive="true">
            <div className="vn-sc-title-group">
              <span className="vn-sc-badge">
                <Icon name="monitor" size={14} />
                <span>Captured screen</span>
              </span>
            </div>
            <div className="vn-sc-actions">
              <CustomButton
                variant="ghost"
                size="sm"
                visualSize="sm"
                aria-label="Undo capture"
                onClick={props.onUndo}
              >
                <Icon name="trash" size={15} />
                <span>Undo</span>
              </CustomButton>
            </div>
          </div>
          <div className="vn-sc-stage">
            <div className="vn-sc-placeholder" role="status">
              <Icon name="alert-triangle" size={16} />
              <span>Captured image is not stored on this device.</span>
            </div>
          </div>
        </div>
      </div>
      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${props.formattedTs}`}
        onClick={() => props.onSeekAudio(props.seekTargetMs)}
      >
        {props.formattedTs}
      </button>
    </NodeViewWrapper>
  );
}

function ScreenCaptureRevisionTabs(props: {
  revisions: readonly ScreenCaptureRevision[];
  safeRevIndex: number;
  onSelect: (index: number) => void;
}) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const revCount = props.revisions.length;

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (revCount <= 1) return;
      const nextIndex = resolveNextTabIndex(event.key, currentIndex, revCount);
      if (nextIndex !== null) {
        event.preventDefault();
        props.onSelect(nextIndex);
        tabRefs.current[nextIndex]?.focus();
      }
    },
    [props, revCount],
  );

  return (
    <div className="vn-sc-tablist" role="tablist" aria-label="Capture versions">
      {props.revisions.map((rev, idx) => {
        const label = getScreenCaptureRevisionLabel(idx, rev.state);
        const selected = idx === props.safeRevIndex;
        return (
          <button
            key={rev.revId}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className="vn-sc-tab"
            onClick={() => props.onSelect(idx)}
            onKeyDown={(event) => handleKeyDown(event, idx)}
          >
            <span className="vn-sc-tab-pill">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function ScreenCaptureStageBody(props: {
  isPrivate: boolean;
  cropState: AssetLoadState;
  cropUrl: string | null;
  displayTitle: string;
  ocrSummary: string;
  redacted: boolean;
}) {
  if (props.isPrivate) {
    return (
      <div className="vn-sc-private-mask" role="status">
        <Icon name="eye-off" size={18} />
        <span>Private screen capture hidden</span>
      </div>
    );
  }
  if (props.cropState === 'loading') {
    return (
      <div className="vn-sc-placeholder" role="status">
        <span>Loading captured image...</span>
      </div>
    );
  }
  if (props.cropUrl) {
    return (
      <figure className="vn-sc-figure">
        <img className="vn-sc-image" src={props.cropUrl} alt={props.displayTitle} />
        {!props.redacted && props.ocrSummary ? (
          <figcaption className="vn-sc-summary">{props.ocrSummary}</figcaption>
        ) : null}
      </figure>
    );
  }
  return (
    <div className="vn-sc-placeholder" role="status">
      <Icon name="alert-triangle" size={16} />
      <span>Captured image is not stored on this device.</span>
    </div>
  );
}

function ScreenCaptureLightbox(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  fallbackToCrop: boolean;
  imageUrl: string | null;
}) {
  return (
    <CustomDialog
      open={props.open}
      onClose={props.onClose}
      title={props.title}
      description={
        props.fallbackToCrop
          ? 'Full slide image was cleared to save space. Showing cropped view.'
          : undefined
      }
      maxWidthClass="max-w-[960px]"
      footer={
        <CustomButton variant="primary" size="sm" onClick={props.onClose}>
          Close
        </CustomButton>
      }
    >
      <div className="vn-sc-lightbox-viewport">
        {props.imageUrl ? (
          <img className="vn-sc-lightbox-image" src={props.imageUrl} alt={props.title} />
        ) : (
          <div className="vn-sc-placeholder" role="status">
            <Icon name="alert-triangle" size={16} />
            <span>Captured image is not stored on this device.</span>
          </div>
        )}
      </div>
    </CustomDialog>
  );
}

function ScreenCaptureCardHeader(props: {
  badgeLabel: string;
  displayTitle: string;
  redacted: boolean;
  isPrivate: boolean;
  isRedacting: boolean;
  revisions: readonly ScreenCaptureRevision[];
  safeRevIndex: number;
  onSelectRevision: (index: number) => void;
  onOpenLightbox: () => void;
  onBlur: () => void;
  onUndo: () => void;
}) {
  const blurLabel = props.isRedacting ? 'Blurring...' : 'Blur';
  return (
    <div className="vn-sc-header" data-vn-interactive="true">
      <div className="vn-sc-title-group">
        <span className="vn-sc-badge">
          <Icon name="monitor" size={14} />
          <span>{props.badgeLabel}</span>
        </span>
        <span className="vn-sc-title">{props.displayTitle}</span>
        {props.redacted && (
          <span className="vn-sc-redacted-badge">
            <Icon name="eye-off" size={13} />
            <span>Blurred</span>
          </span>
        )}
      </div>

      <div className="vn-sc-actions">
        {!props.isPrivate && props.revisions.length > 1 && (
          <ScreenCaptureRevisionTabs
            revisions={props.revisions}
            safeRevIndex={props.safeRevIndex}
            onSelect={props.onSelectRevision}
          />
        )}

        {!props.isPrivate && (
          <>
            <CustomButton
              variant="ghost"
              size="sm"
              visualSize="sm"
              aria-label="View full slide"
              onClick={props.onOpenLightbox}
            >
              <Icon name="maximize" size={15} />
              <span>View full slide</span>
            </CustomButton>

            <CustomButton
              variant="ghost"
              size="sm"
              visualSize="sm"
              aria-label="Blur capture"
              disabled={props.isRedacting}
              loading={props.isRedacting}
              onClick={props.onBlur}
            >
              <Icon name="eraser" size={15} />
              <span>{blurLabel}</span>
            </CustomButton>
          </>
        )}

        <CustomButton
          variant="ghost"
          size="sm"
          visualSize="sm"
          aria-label="Undo capture"
          onClick={props.onUndo}
        >
          <Icon name="trash" size={15} />
          <span>Undo</span>
        </CustomButton>
      </div>
    </div>
  );
}

function resolveScreenCaptureNodePos(
  editor: NodeViewProps['editor'],
  getPos: NodeViewProps['getPos'],
  blockId: string,
): number | null {
  const view = editor?.view;
  if (!view) return null;
  const rawPos = typeof getPos === 'function' ? getPos() : undefined;
  if (typeof rawPos === 'number' && rawPos >= 0) {
    const atPos = view.state.doc.nodeAt(rawPos);
    if (
      atPos &&
      atPos.type.name === 'screenCaptureBlock' &&
      (!blockId || String(atPos.attrs.blockId ?? '') === blockId)
    ) {
      return rawPos;
    }
  }
  if (!blockId) return null;
  let foundPos: number | null = null;
  view.state.doc.forEach((child, offset) => {
    if (
      foundPos === null &&
      child.type.name === 'screenCaptureBlock' &&
      String(child.attrs.blockId ?? '') === blockId
    ) {
      foundPos = offset;
    }
  });
  return foundPos;
}

function ScreenCaptureBlockView({ node, extension, editor, getPos, updateAttributes }: NodeViewProps) {
  const blockId = String(node.attrs.blockId ?? '');
  const contentMd = String(node.attrs.contentMd ?? '');
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const isPrivate = useContext(PrivateBlockIds).has(blockId);
  const opts = extension.options as ScreenCaptureBlockNodeOptions;

  const payload = useMemo(() => parseScreenCapturePayload(contentMd), [contentMd]);
  const revCount = payload?.revisions.length ?? 0;

  const [activeRevIndex, setActiveRevIndex] = useState<number>(() =>
    revCount > 0 ? revCount - 1 : 0,
  );
  const prevRevCountRef = useRef<number>(revCount);
  const [assetVersion, setAssetVersion] = useState<number>(0);
  const [lightboxOpen, setLightboxOpen] = useState<boolean>(false);
  const [isRedacting, setIsRedacting] = useState<boolean>(false);
  const [redactionError, setRedactionError] = useState<string | null>(null);

  useEffect(() => {
    const prevCount = prevRevCountRef.current;
    prevRevCountRef.current = revCount;
    if (revCount === 0) {
      setActiveRevIndex(0);
      return;
    }
    setActiveRevIndex((current) => {
      if (revCount > prevCount && current === Math.max(0, prevCount - 1)) {
        return revCount - 1;
      }
      return current >= revCount ? revCount - 1 : current;
    });
  }, [revCount]);

  useEffect(() => {
    if (isPrivate) {
      setLightboxOpen(false);
    }
  }, [isPrivate]);

  const safeRevIndex = revCount > 0 ? Math.max(0, Math.min(activeRevIndex, revCount - 1)) : 0;
  const activeRevision = payload?.revisions[safeRevIndex] ?? null;

  const cropAsset = useScreenCaptureAssetUrl(
    activeRevision?.cropAssetRef ?? null,
    assetVersion,
    !isPrivate,
  );
  const fullStageAsset = useScreenCaptureAssetUrl(
    activeRevision?.fullStageAssetRef ?? null,
    assetVersion,
    lightboxOpen && !isPrivate,
  );

  const handleBlurCapture = useCallback(async () => {
    if (!payload || !activeRevision || isPrivate || isRedacting) return;
    setIsRedacting(true);
    setRedactionError(null);
    try {
      const updatedPayload = await redactScreenCapturePayloadAssets(payload, safeRevIndex);
      const serialized = serializeScreenCapturePayload(updatedPayload);
      const resolvedPos = resolveScreenCaptureNodePos(editor, getPos, blockId);
      if (resolvedPos !== null && editor?.view) {
        const liveNode = editor.view.state.doc.nodeAt(resolvedPos);
        if (liveNode) {
          const tr = editor.view.state.tr
            .setNodeMarkup(resolvedPos, undefined, {
              ...liveNode.attrs,
              contentMd: serialized,
              status: 'user_locked',
            })
            .setMeta('addToHistory', false);
          editor.view.dispatch(tr);
        }
      } else {
        updateAttributes({
          contentMd: serialized,
          status: 'user_locked',
        });
      }
      setAssetVersion((v) => v + 1);
      if (blockId) {
        opts.onEditBlock?.({
          blockId,
          type: 'code',
          contentMd: serialized,
          codeLang: SCREEN_CAPTURE_CODE_LANG,
        });
      }
    } catch {
      setRedactionError('Could not blur this capture on this device.');
    } finally {
      setIsRedacting(false);
    }
  }, [activeRevision, blockId, editor, getPos, isPrivate, isRedacting, opts, payload, safeRevIndex, updateAttributes]);

  const handleUndoCapture = useCallback(() => {
    if (!blockId) return;
    setLightboxOpen(false);
    if (payload && activeRevision && opts.onDismissCapture) {
      opts.onDismissCapture({
        blockId,
        dHash: activeRevision.dHash,
        entityId: payload.entityId,
        assetRefs: collectScreenCaptureAssetRefs(payload),
      });
      return;
    }
    opts.onDeleteBlock?.(blockId);
  }, [activeRevision, blockId, opts, payload]);

  const seekTargetMs = payload
    ? resolveRevisionSeekTimestampMs(payload, safeRevIndex, audioStartMs)
    : Math.max(0, audioStartMs);
  const formattedTs = formatTimestampMs(seekTargetMs);

  if (!payload || !activeRevision) {
    return (
      <ScreenCaptureInvalidCard
        blockId={blockId}
        status={status}
        audioStartMs={audioStartMs}
        seekTargetMs={seekTargetMs}
        formattedTs={formattedTs}
        onUndo={handleUndoCapture}
        onSeekAudio={opts.onSeekAudio}
      />
    );
  }

  const badgeLabel = ARTIFACT_LABELS[payload.artifactType] ?? 'Slide';
  const displayTitle = isPrivate ? PRIVATE_CAPTURE_TITLE : payload.title;
  const lightboxImageUrl = fullStageAsset.url ?? cropAsset.url;
  const lightboxFallbackToCrop =
    lightboxOpen && !isPrivate && fullStageAsset.state === 'missing';

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-status={status}
      data-audio-start-ms={String(seekTargetMs)}
    >
      <div className="vn-block-content">
        <div
          className="vn-sc-card"
          data-screen-capture-card="true"
          data-screen-capture-entity={isPrivate ? undefined : payload.entityId}
          data-screen-capture-redacted={payload.redacted ? 'true' : 'false'}
        >
          <ScreenCaptureCardHeader
            badgeLabel={badgeLabel}
            displayTitle={displayTitle}
            redacted={payload.redacted === true}
            isPrivate={isPrivate}
            isRedacting={isRedacting}
            revisions={payload.revisions}
            safeRevIndex={safeRevIndex}
            onSelectRevision={setActiveRevIndex}
            onOpenLightbox={() => setLightboxOpen(true)}
            onBlur={() => void handleBlurCapture()}
            onUndo={handleUndoCapture}
          />

          <div className="vn-sc-stage">
            <ScreenCaptureStageBody
              isPrivate={isPrivate}
              cropState={cropAsset.state}
              cropUrl={cropAsset.url}
              displayTitle={displayTitle}
              ocrSummary={payload.ocrSummary}
              redacted={payload.redacted === true}
            />

            {redactionError && (
              <p className="vn-sc-error" role="status">
                {redactionError}
              </p>
            )}
          </div>
        </div>
      </div>

      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${formattedTs}`}
        onClick={() => opts.onSeekAudio(seekTargetMs)}
      >
        {formattedTs}
      </button>

      <ScreenCaptureLightbox
        open={!isPrivate && lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        title={displayTitle}
        fallbackToCrop={lightboxFallbackToCrop}
        imageUrl={lightboxImageUrl}
      />
    </NodeViewWrapper>
  );
}

export const ScreenCaptureBlockNode = Node.create<ScreenCaptureBlockNodeOptions>({
  name: 'screenCaptureBlock',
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
      contentMd: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-screen-capture-content') ?? '',
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-screen-capture-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-screen-capture-block': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(ScreenCaptureBlockView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
