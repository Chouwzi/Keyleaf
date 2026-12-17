import { hasValidCaptureImageMagic } from '../../shared/screenCapturePayload';
import {
  DEFAULT_STATIC_TICK_MS,
  type GrayFrame,
  hammingDistance64,
} from './visualSensorMath';

/**
 * Ephemeral RAM-only 90-second Ring Buffer, 12-Scene Pinned Stack, and
 * BrowserVideoFrameSampler for Meeting Mode Smart Screenshot Capture.
 *
 * Strictly ADR-001 compliant: zero DOM-only hard failures in Node tests,
 * zero persistent storage writes, and deterministic injectable clocks.
 */

export const RING_RETENTION_MS = 90_000;
export const RING_MAX_FRAMES = 60;
export const RING_MAX_BYTES = 24 * 1024 * 1024; // 24 MiB
export const BURST_ENCODE_INTERVAL_MS = 2_000; // 1 frame / 2s during continuous motion
export const SCENE_STACK_MAX_SCENES = 12;
export const SCENE_STACK_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB
export const SCENE_DISTINCT_DHASH_THRESHOLD = 10;
export const DEFAULT_PURGE_WINDOW_MS = 3_000;
export const SURFACE_SWITCH_POLL_MS = 1_000;
export const SENSOR_ANALYSIS_WIDTH = 320;
export const SENSOR_ANALYSIS_HEIGHT = 180;
export const MAX_RETAINED_RGBA_BYTES = SENSOR_ANALYSIS_WIDTH * SENSOR_ANALYSIS_HEIGHT * 4;

function hasValidEncodedImageMagic(
  bytes: Uint8Array | undefined,
  mimeType: VisualFrameMimeType | undefined,
): boolean {
  return hasValidCaptureImageMagic(bytes, mimeType ?? 'image/webp');
}

export type DisplaySurfaceKind = 'browser' | 'window' | 'monitor' | 'application' | 'unknown';
export type VisualFrameSourceKind = 'display_media' | 'isolated_stage' | 'synthetic';
export type VisualFrameMimeType = 'image/webp' | 'image/jpeg' | 'application/octet-stream';

export function normalizeDisplaySurface(raw: unknown): DisplaySurfaceKind {
  if (raw === 'browser' || raw === 'window' || raw === 'monitor' || raw === 'application') {
    return raw;
  }
  return 'unknown';
}

export function readDisplaySurfaceFromTrack(
  track: Pick<MediaStreamTrack, 'getSettings'> | null | undefined,
): DisplaySurfaceKind {
  if (!track || typeof track.getSettings !== 'function') return 'unknown';
  try {
    const settings = track.getSettings() as MediaTrackSettings & { displaySurface?: unknown };
    return normalizeDisplaySurface(settings?.displaySurface);
  } catch {
    return 'unknown';
  }
}

export interface RingFrameEntry {
  readonly frameId: string;
  readonly capturedAtMs: number;
  readonly width: number;
  readonly height: number;
  readonly dHash: string;
  readonly pHash: string;
  readonly dText: number;
  readonly qSharp: number;
  readonly qStable: number;
  readonly chatterTileRatio: number;
  readonly nonChatterMad: number;
  readonly sourceKind: VisualFrameSourceKind;
  readonly mimeType: VisualFrameMimeType;
  readonly encodedBytes: Uint8Array;
  readonly byteLength: number;
  readonly rgba?: Uint8ClampedArray;
  readonly rgbaWidth?: number;
  readonly rgbaHeight?: number;
  readonly gray320x180?: GrayFrame;
}

export interface PushRingFrameInput {
  readonly frameId?: string;
  readonly capturedAtMs?: number;
  readonly width: number;
  readonly height: number;
  readonly dHash: string;
  readonly pHash: string;
  readonly dText: number;
  readonly qSharp: number;
  readonly qStable: number;
  readonly chatterTileRatio?: number;
  readonly nonChatterMad?: number;
  readonly sourceKind?: VisualFrameSourceKind;
  readonly mimeType?: VisualFrameMimeType;
  readonly encodedBytes: Uint8Array;
  readonly rgba?: Uint8ClampedArray;
  readonly rgbaWidth?: number;
  readonly rgbaHeight?: number;
  readonly gray320x180?: GrayFrame;
  /** True during continuous scroll/typing bursts to enforce 1 frame / 2s throttle. */
  readonly isMoving?: boolean;
}

export interface PushRingFrameResult {
  readonly accepted: boolean;
  readonly reason?: 'burst_throttled' | 'oversized';
  readonly entry?: RingFrameEntry;
}

export interface PinnedSceneEntry {
  readonly sceneId: string;
  readonly frameId: string;
  readonly frame: RingFrameEntry;
  settledStartMs: number;
  settledEndMs: number;
}

export interface VisualRingBufferOptions {
  readonly clock?: () => number;
  readonly retentionMs?: number;
  readonly maxFrames?: number;
  readonly maxBytes?: number;
  readonly burstIntervalMs?: number;
  readonly maxScenes?: number;
  readonly maxSceneBytes?: number;
  readonly distinctSceneDHashThreshold?: number;
}

export interface VisualRingBufferMetrics {
  readonly ringFrameCount: number;
  readonly ringBytes: number;
  readonly sceneStackCount: number;
  readonly sceneStackBytes: number;
  readonly lockedFrameCount: number;
  readonly totalFramesIngested: number;
  readonly totalBurstThrottled: number;
  readonly totalFramesEvicted: number;
  readonly totalFramesPurged: number;
}

export class VisualRingBuffer {
  private readonly clock: () => number;
  private readonly retentionMs: number;
  private readonly maxFrames: number;
  private readonly maxBytes: number;
  private readonly burstIntervalMs: number;
  private readonly maxScenes: number;
  private readonly maxSceneBytes: number;
  private readonly distinctSceneDHashThreshold: number;

  private readonly ringFrames: RingFrameEntry[] = [];
  private readonly sceneStack: PinnedSceneEntry[] = [];
  private readonly lockCounts = new Map<string, number>();
  private readonly lockedEntries = new Map<string, RingFrameEntry>();

  private ringBytes = 0;
  private sceneStackBytes = 0;
  private lastBurstEncodedAtMs: number | null = null;
  private frameSeq = 0;
  private sceneSeq = 0;

  private totalFramesIngested = 0;
  private totalBurstThrottled = 0;
  private totalFramesEvicted = 0;
  private totalFramesPurged = 0;

  constructor(options: VisualRingBufferOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.retentionMs = options.retentionMs ?? RING_RETENTION_MS;
    this.maxFrames = options.maxFrames ?? RING_MAX_FRAMES;
    this.maxBytes = options.maxBytes ?? RING_MAX_BYTES;
    this.burstIntervalMs = options.burstIntervalMs ?? BURST_ENCODE_INTERVAL_MS;
    this.maxScenes = options.maxScenes ?? SCENE_STACK_MAX_SCENES;
    this.maxSceneBytes = options.maxSceneBytes ?? SCENE_STACK_MAX_BYTES;
    this.distinctSceneDHashThreshold =
      options.distinctSceneDHashThreshold ?? SCENE_DISTINCT_DHASH_THRESHOLD;
  }

  private isLocked(frameId: string): boolean {
    return (this.lockCounts.get(frameId) ?? 0) > 0;
  }

  shouldThrottleBurst(capturedAtMs: number, isMoving: boolean): boolean {
    if (!isMoving || this.lastBurstEncodedAtMs === null) return false;
    return capturedAtMs - this.lastBurstEncodedAtMs < this.burstIntervalMs;
  }

  pushFrame(input: PushRingFrameInput): PushRingFrameResult {
    const capturedAtMs = input.capturedAtMs ?? this.clock();
    const isMoving = input.isMoving === true;

    if (this.shouldThrottleBurst(capturedAtMs, isMoving)) {
      this.totalBurstThrottled += 1;
      return { accepted: false, reason: 'burst_throttled' };
    }

    const mimeType: VisualFrameMimeType = input.mimeType ?? 'image/webp';
    const hasValidEncoded = hasValidEncodedImageMagic(input.encodedBytes, mimeType);
    // Never retain large (> 320x180) raw RGBA buffers in RAM when valid compressed WebP/JPEG bytes exist.
    const retainedRgba =
      input.rgba && !(hasValidEncoded && input.rgba.byteLength > MAX_RETAINED_RGBA_BYTES)
        ? input.rgba
        : undefined;
    const retainedRgbaWidth = retainedRgba ? (input.rgbaWidth ?? input.width) : undefined;
    const retainedRgbaHeight = retainedRgba ? (input.rgbaHeight ?? input.height) : undefined;
    const grayBytes = input.gray320x180?.luma.byteLength ?? 0;
    const rgbaBytes = retainedRgba?.byteLength ?? 0;
    const byteLength = input.encodedBytes.byteLength + grayBytes + rgbaBytes;
    if (byteLength > this.maxBytes) {
      return { accepted: false, reason: 'oversized' };
    }

    const frameId = input.frameId ?? `vf_${++this.frameSeq}_${Math.round(capturedAtMs)}`;
    const entry: RingFrameEntry = {
      frameId,
      capturedAtMs,
      width: input.width,
      height: input.height,
      dHash: input.dHash,
      pHash: input.pHash,
      dText: input.dText,
      qSharp: input.qSharp,
      qStable: input.qStable,
      chatterTileRatio: input.chatterTileRatio ?? 0,
      nonChatterMad: input.nonChatterMad ?? 0,
      sourceKind: input.sourceKind ?? 'display_media',
      mimeType,
      encodedBytes: input.encodedBytes,
      byteLength,
      ...(retainedRgba
        ? { rgba: retainedRgba, rgbaWidth: retainedRgbaWidth, rgbaHeight: retainedRgbaHeight }
        : {}),
      ...(input.gray320x180 ? { gray320x180: input.gray320x180 } : {}),
    };

    // Maintain chronological insertion order
    if (
      this.ringFrames.length === 0 ||
      this.ringFrames[this.ringFrames.length - 1]!.capturedAtMs <= capturedAtMs
    ) {
      this.ringFrames.push(entry);
    } else {
      let insertAt = this.ringFrames.length;
      while (insertAt > 0 && this.ringFrames[insertAt - 1]!.capturedAtMs > capturedAtMs) {
        insertAt -= 1;
      }
      this.ringFrames.splice(insertAt, 0, entry);
    }

    this.ringBytes += byteLength;
    this.totalFramesIngested += 1;
    this.lastBurstEncodedAtMs = capturedAtMs;

    this.evictRing(capturedAtMs);
    return { accepted: true, entry };
  }

  private evictRing(nowMs: number): void {
    const retentionCutoff = nowMs - this.retentionMs;

    // 1. Evict unlocked frames older than 90s retention window
    for (let i = 0; i < this.ringFrames.length; ) {
      const candidate = this.ringFrames[i]!;
      if (candidate.capturedAtMs < retentionCutoff && !this.isLocked(candidate.frameId)) {
        this.ringFrames.splice(i, 1);
        this.ringBytes = Math.max(0, this.ringBytes - candidate.byteLength);
        this.totalFramesEvicted += 1;
      } else {
        i += 1;
      }
    }

    // 2. Enforce maxFrames (<= 60) and maxBytes (<= 24 MiB) on unlocked frames
    while (this.ringFrames.length > this.maxFrames || this.ringBytes > this.maxBytes) {
      const evictIdx = this.ringFrames.findIndex((f) => !this.isLocked(f.frameId));
      if (evictIdx < 0) break;
      const [removed] = this.ringFrames.splice(evictIdx, 1);
      if (removed) {
        this.ringBytes = Math.max(0, this.ringBytes - removed.byteLength);
        this.totalFramesEvicted += 1;
      }
    }
  }

  /**
   * Pins a distinct settled scene into the 12-Scene Pinned Stack with [settledStartMs, settledEndMs].
   * Extends the active scene's settledEndMs when matching the latest scene (unless forceDistinct=true).
   */
  pinSettledScene(
    frameIdOrEntry: string | RingFrameEntry,
    settledStartMs: number,
    settledEndMs?: number,
    forceDistinct = false,
  ): PinnedSceneEntry | null {
    const frame =
      typeof frameIdOrEntry === 'string' ? this.getFrame(frameIdOrEntry) : frameIdOrEntry;
    if (!frame) return null;

    const endMs = Math.max(settledStartMs, settledEndMs ?? frame.capturedAtMs);
    const latest = this.sceneStack[this.sceneStack.length - 1];

    if (
      !forceDistinct &&
      latest &&
      hammingDistance64(latest.frame.dHash, frame.dHash) < this.distinctSceneDHashThreshold
    ) {
      latest.settledStartMs = Math.min(latest.settledStartMs, settledStartMs);
      latest.settledEndMs = Math.max(latest.settledEndMs, endMs);
      if (frame.qSharp > latest.frame.qSharp + 0.08 && frame.byteLength <= this.maxSceneBytes) {
        const deltaBytes = frame.byteLength - latest.frame.byteLength;
        const upgraded: PinnedSceneEntry = {
          sceneId: latest.sceneId,
          frameId: frame.frameId,
          frame,
          settledStartMs: latest.settledStartMs,
          settledEndMs: latest.settledEndMs,
        };
        this.sceneStack[this.sceneStack.length - 1] = upgraded;
        this.sceneStackBytes = Math.max(0, this.sceneStackBytes + deltaBytes);
        this.evictScenes();
        return upgraded;
      }
      return latest;
    }

    if (frame.byteLength > this.maxSceneBytes) {
      return null;
    }

    const pinned: PinnedSceneEntry = {
      sceneId: `sc_${++this.sceneSeq}_${Math.round(settledStartMs)}`,
      frameId: frame.frameId,
      frame,
      settledStartMs,
      settledEndMs: endMs,
    };
    this.sceneStack.push(pinned);
    this.sceneStackBytes += frame.byteLength;
    this.evictScenes();
    return pinned;
  }

  private evictScenes(): void {
    while (this.sceneStack.length > this.maxScenes || this.sceneStackBytes > this.maxSceneBytes) {
      const evictIdx = this.sceneStack.findIndex((s) => !this.isLocked(s.frameId));
      if (evictIdx < 0) break;
      const [removed] = this.sceneStack.splice(evictIdx, 1);
      if (removed) {
        this.sceneStackBytes = Math.max(0, this.sceneStackBytes - removed.frame.byteLength);
      }
    }
  }

  /**
   * Acquires an immutable ref-counted lock before async VLM grounding so eviction
   * never drops an in-flight frame.
   */
  lockFrame(frameId: string): boolean {
    const existing = this.getFrame(frameId);
    if (!existing) return false;
    this.lockedEntries.set(frameId, existing);
    this.lockCounts.set(frameId, (this.lockCounts.get(frameId) ?? 0) + 1);
    return true;
  }

  unlockFrame(frameId: string): void {
    const current = this.lockCounts.get(frameId) ?? 0;
    if (current <= 1) {
      this.lockCounts.delete(frameId);
      this.lockedEntries.delete(frameId);
      const latestNow =
        this.ringFrames.length > 0
          ? this.ringFrames[this.ringFrames.length - 1]!.capturedAtMs
          : this.clock();
      this.evictRing(latestNow);
      this.evictScenes();
      return;
    }
    this.lockCounts.set(frameId, current - 1);
  }

  isFrameLocked(frameId: string): boolean {
    return this.isLocked(frameId);
  }

  getFrame(frameId: string): RingFrameEntry | null {
    const locked = this.lockedEntries.get(frameId);
    if (locked) return locked;
    for (let i = this.ringFrames.length - 1; i >= 0; i -= 1) {
      if (this.ringFrames[i]!.frameId === frameId) return this.ringFrames[i]!;
    }
    for (let i = this.sceneStack.length - 1; i >= 0; i -= 1) {
      if (this.sceneStack[i]!.frameId === frameId) return this.sceneStack[i]!.frame;
    }
    return null;
  }

  getLatestFrame(): RingFrameEntry | null {
    if (this.ringFrames.length > 0) {
      return this.ringFrames[this.ringFrames.length - 1]!;
    }
    if (this.sceneStack.length > 0) {
      return this.sceneStack[this.sceneStack.length - 1]!.frame;
    }
    return null;
  }

  getRingFrames(): readonly RingFrameEntry[] {
    return this.ringFrames;
  }

  getPinnedScenes(): readonly PinnedSceneEntry[] {
    return this.sceneStack;
  }

  /**
   * Returns all unique frames from BOTH the 90s ring buffer and 12-scene stack
   * intersecting [startMs, endMs], sorted ascending by capturedAtMs.
   */
  queryWindow(startMs: number, endMs: number): RingFrameEntry[] {
    const lo = Math.min(startMs, endMs);
    const hi = Math.max(startMs, endMs);
    const byId = new Map<string, RingFrameEntry>();

    for (const frame of this.ringFrames) {
      if (frame.capturedAtMs >= lo && frame.capturedAtMs <= hi) {
        byId.set(frame.frameId, frame);
      }
    }
    for (const scene of this.sceneStack) {
      const overlaps = scene.settledEndMs >= lo && scene.settledStartMs <= hi;
      if (overlaps || (scene.frame.capturedAtMs >= lo && scene.frame.capturedAtMs <= hi)) {
        byId.set(scene.frameId, scene.frame);
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  }

  /**
   * Picks up to maxScenes (default 3) distinct candidate frames overlapping
   * [startMs, endMs] for retroactive Stage-2.5/3 temporal alignment.
   */
  pickCandidateScenes(startMs: number, endMs: number, maxScenes = 3): RingFrameEntry[] {
    const cap = Math.max(1, Math.floor(maxScenes));
    const lo = Math.min(startMs, endMs);
    const hi = Math.max(startMs, endMs);
    const midpoint = (lo + hi) * 0.5;
    const span = Math.max(1_000, hi - lo);

    interface RankedCandidate {
      readonly frame: RingFrameEntry;
      readonly priority: number;
    }

    const pool = new Map<string, RankedCandidate>();

    const scoreCandidate = (frame: RingFrameEntry, isPinnedScene: boolean): number => {
      const dist = Math.abs(frame.capturedAtMs - midpoint) / span;
      const proximity = Math.max(0, 1 - dist * 0.5);
      const clarity = 0.45 * frame.qSharp + 0.35 * frame.qStable + 0.20 * frame.dText;
      return clarity * 0.65 + proximity * 0.25 + (isPinnedScene ? 0.10 : 0);
    };

    for (const scene of this.sceneStack) {
      const overlaps = scene.settledEndMs >= lo && scene.settledStartMs <= hi;
      if (overlaps || (scene.frame.capturedAtMs >= lo && scene.frame.capturedAtMs <= hi)) {
        pool.set(scene.frameId, {
          frame: scene.frame,
          priority: scoreCandidate(scene.frame, true),
        });
      }
    }

    for (const frame of this.ringFrames) {
      if (frame.capturedAtMs >= lo && frame.capturedAtMs <= hi && !pool.has(frame.frameId)) {
        pool.set(frame.frameId, {
          frame,
          priority: scoreCandidate(frame, false),
        });
      }
    }

    const ranked = Array.from(pool.values()).sort((a, b) => b.priority - a.priority);
    const selected: RingFrameEntry[] = [];

    for (const item of ranked) {
      if (selected.length >= cap) break;
      const isNearDup = selected.some(
        (chosen) => hammingDistance64(chosen.dHash, item.frame.dHash) < 8,
      );
      if (!isNearDup) {
        selected.push(item.frame);
      }
    }

    // Fallback: if all frames were visually close (single stable scene), keep the top-ranked one
    if (selected.length === 0 && ranked.length > 0) {
      selected.push(ranked[0]!.frame);
    }

    return selected.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  }

  /**
   * Atomically purges recent frames from BOTH the 90s ring buffer (capturedAtMs >= now - windowMs)
   * AND the 12-scene pinned stack (settledEndMs >= now - windowMs || capturedAtMs >= now - windowMs),
   * overriding active locks so private surface-switch pixels can never escape.
   * Returns deduplicated purged frameIds so the orchestrator cancels pending tickets (privacy_purged).
   */
  purgeRecentFrames(windowMs = DEFAULT_PURGE_WINDOW_MS, nowMs?: number): string[] {
    const now = nowMs ?? this.clock();
    const cutoff = now - Math.max(0, windowMs);
    const purgedIds = new Set<string>();

    // 1. Purge 90s ring buffer
    for (let i = this.ringFrames.length - 1; i >= 0; i -= 1) {
      const frame = this.ringFrames[i]!;
      if (frame.capturedAtMs >= cutoff) {
        this.ringFrames.splice(i, 1);
        this.ringBytes = Math.max(0, this.ringBytes - frame.byteLength);
        purgedIds.add(frame.frameId);
      }
    }

    // 2. Purge 12-scene pinned stack
    for (let i = this.sceneStack.length - 1; i >= 0; i -= 1) {
      const scene = this.sceneStack[i]!;
      if (scene.settledEndMs >= cutoff || scene.frame.capturedAtMs >= cutoff) {
        this.sceneStack.splice(i, 1);
        this.sceneStackBytes = Math.max(0, this.sceneStackBytes - scene.frame.byteLength);
        purgedIds.add(scene.frameId);
      }
    }

    // 3. Purge matching locked entries so getFrame() returns null immediately
    for (const [frameId, entry] of this.lockedEntries.entries()) {
      if (purgedIds.has(frameId) || entry.capturedAtMs >= cutoff) {
        purgedIds.add(frameId);
        this.lockedEntries.delete(frameId);
        this.lockCounts.delete(frameId);
      }
    }

    this.totalFramesPurged += purgedIds.size;
    return Array.from(purgedIds);
  }

  clear(): void {
    this.ringFrames.length = 0;
    this.sceneStack.length = 0;
    this.lockCounts.clear();
    this.lockedEntries.clear();
    this.ringBytes = 0;
    this.sceneStackBytes = 0;
    this.lastBurstEncodedAtMs = null;
  }

  getMetrics(): VisualRingBufferMetrics {
    return {
      ringFrameCount: this.ringFrames.length,
      ringBytes: this.ringBytes,
      sceneStackCount: this.sceneStack.length,
      sceneStackBytes: this.sceneStackBytes,
      lockedFrameCount: this.lockCounts.size,
      totalFramesIngested: this.totalFramesIngested,
      totalBurstThrottled: this.totalBurstThrottled,
      totalFramesEvicted: this.totalFramesEvicted,
      totalFramesPurged: this.totalFramesPurged,
    };
  }
}

// ---------------------------------------------------------------------------
// BrowserVideoFrameSampler (MediaStreamTrackProcessor + <video> Canvas Fallback)
// ---------------------------------------------------------------------------

export interface VideoFrameLike {
  readonly displayWidth?: number;
  readonly displayHeight?: number;
  readonly codedWidth?: number;
  readonly codedHeight?: number;
  readonly timestamp?: number;
  close(): void;
}

export interface TrackProcessorLike {
  readonly readable: ReadableStream<VideoFrameLike>;
}

export type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => TrackProcessorLike;

export interface SampledVideoFrame {
  readonly capturedAtMs: number;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  readonly sensorWidth?: number;
  readonly sensorHeight?: number;
  readonly encodedBytes?: Uint8Array;
  readonly mimeType?: VisualFrameMimeType;
  readonly displaySurface: DisplaySurfaceKind;
}

export interface SurfaceSwitchEvent {
  readonly reason: 'label_changed' | 'surface_changed' | 'track_muted';
  readonly previousLabel: string;
  readonly nextLabel: string;
  readonly previousSurface: DisplaySurfaceKind;
  readonly nextSurface: DisplaySurfaceKind;
  readonly purgedFrameIds: readonly string[];
  readonly timestampMs: number;
}

export interface VideoClockTickEvent {
  readonly nowMs: number;
  readonly trackLive: boolean;
  readonly trackMuted: boolean;
  readonly displaySurface: DisplaySurfaceKind;
}

export interface BrowserVideoFrameSamplerMetrics {
  readonly mode: 'track_processor' | 'video_canvas_fallback' | 'stopped';
  readonly videoFramesReceived: number;
  readonly videoFramesClosed: number;
  readonly displaySurface: DisplaySurfaceKind;
  readonly trackLabel: string;
  readonly surfaceSwitchCount: number;
  readonly tickCount: number;
  readonly lockHeld: boolean;
}

export interface BrowserVideoFrameSamplerOptions {
  readonly track: MediaStreamTrack;
  readonly lectureId?: string;
  readonly ringBuffer?: VisualRingBuffer;
  readonly clock?: () => number;
  readonly tickIntervalMs?: number;
  readonly surfacePollIntervalMs?: number;
  readonly purgeWindowMs?: number;
  readonly maxCaptureWidth?: number;
  readonly maxCaptureHeight?: number;
  readonly encodeQuality?: number;
  readonly grabFrameTimeoutMs?: number;
  readonly videoReadyTimeoutMs?: number;
  readonly trackProcessorCtor?: TrackProcessorCtor | null;
  /** Optional hook to extract RGBA/WebP from a VideoFrame (useful in tests or workers). */
  readonly extractFromVideoFrame?: (
    frame: VideoFrameLike,
    capturedAtMs: number,
  ) => Promise<Omit<SampledVideoFrame, 'displaySurface'> | null> | Omit<SampledVideoFrame, 'displaySurface'> | null;
  /** Optional hook for fallback <video> polling in non-DOM test environments. */
  readonly fallbackCaptureFrame?: (
    track: MediaStreamTrack,
    capturedAtMs: number,
  ) => Promise<Omit<SampledVideoFrame, 'displaySurface'> | null> | Omit<SampledVideoFrame, 'displaySurface'> | null;
  readonly onFrame?: (frame: SampledVideoFrame) => void | Promise<void>;
  readonly onClockTick?: (event: VideoClockTickEvent) => void;
  readonly onSurfaceSwitch?: (event: SurfaceSwitchEvent) => void;
  readonly onTrackEnded?: () => void;
  readonly onError?: (err: unknown) => void;
}

function resolveDefaultTrackProcessorCtor(): TrackProcessorCtor | null {
  const g = globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorCtor };
  return typeof g.MediaStreamTrackProcessor === 'function' ? g.MediaStreamTrackProcessor : null;
}

interface NavigatorLocksLike {
  request?: (
    name: string,
    optionsOrCallback: unknown,
    callback?: () => Promise<void>,
  ) => Promise<unknown>;
}

export class BrowserVideoFrameSampler {
  private readonly track: MediaStreamTrack;
  private readonly lectureId: string;
  private readonly ringBuffer: VisualRingBuffer | null;
  private readonly clock: () => number;
  private readonly tickIntervalMs: number;
  private readonly surfacePollIntervalMs: number;
  private readonly purgeWindowMs: number;
  private readonly maxCaptureWidth: number;
  private readonly maxCaptureHeight: number;
  private readonly encodeQuality: number;
  private readonly grabFrameTimeoutMs: number;
  private readonly videoReadyTimeoutMs: number;
  private readonly trackProcessorCtor: TrackProcessorCtor | null;
  private readonly extractFromVideoFrame?: BrowserVideoFrameSamplerOptions['extractFromVideoFrame'];
  private readonly fallbackCaptureFrame?: BrowserVideoFrameSamplerOptions['fallbackCaptureFrame'];
  private readonly onFrame?: BrowserVideoFrameSamplerOptions['onFrame'];
  private readonly onClockTick?: BrowserVideoFrameSamplerOptions['onClockTick'];
  private readonly onSurfaceSwitch?: BrowserVideoFrameSamplerOptions['onSurfaceSwitch'];
  private readonly onTrackEnded?: BrowserVideoFrameSamplerOptions['onTrackEnded'];
  private readonly onError?: BrowserVideoFrameSamplerOptions['onError'];

  private mode: 'track_processor' | 'video_canvas_fallback' | 'stopped' = 'stopped';
  private started = false;
  private stopped = false;

  private videoFramesReceived = 0;
  private videoFramesClosed = 0;
  private surfaceSwitchCount = 0;
  private tickCount = 0;
  private lockHeld = false;
  private releaseSessionLock: (() => void) | null = null;

  private currentLabel: string;
  private currentSurface: DisplaySurfaceKind;

  private reader: ReadableStreamDefaultReader<VideoFrameLike> | null = null;
  private readerLoopPromise: Promise<void> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private surfacePollTimer: ReturnType<typeof setInterval> | null = null;
  private fallbackVideoEl: HTMLVideoElement | null = null;
  private fallbackCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private sensorCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private fallbackBusy = false;
  private bootstrapCaptured = false;

  private readonly handleTrackMute = (): void => {
    if (this.stopped) return;
    this.triggerSurfacePrivacyPurge('track_muted', this.currentLabel, this.currentSurface);
  };

  private readonly handleTrackEnded = (): void => {
    if (this.stopped) return;
    try {
      this.onTrackEnded?.();
    } catch {
      // Never propagate track lifecycle errors
    }
    void this.stop();
  };

  constructor(options: BrowserVideoFrameSamplerOptions) {
    this.track = options.track;
    this.lectureId = options.lectureId ?? 'active';
    this.ringBuffer = options.ringBuffer ?? null;
    this.clock = options.clock ?? (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_STATIC_TICK_MS;
    this.surfacePollIntervalMs = options.surfacePollIntervalMs ?? SURFACE_SWITCH_POLL_MS;
    this.purgeWindowMs = options.purgeWindowMs ?? DEFAULT_PURGE_WINDOW_MS;
    this.maxCaptureWidth = options.maxCaptureWidth ?? 1920;
    this.maxCaptureHeight = options.maxCaptureHeight ?? 1080;
    this.encodeQuality = options.encodeQuality ?? 0.82;
    this.grabFrameTimeoutMs = Math.max(20, options.grabFrameTimeoutMs ?? 600);
    this.videoReadyTimeoutMs = Math.max(20, options.videoReadyTimeoutMs ?? 450);
    this.trackProcessorCtor =
      options.trackProcessorCtor === undefined
        ? resolveDefaultTrackProcessorCtor()
        : options.trackProcessorCtor;
    this.extractFromVideoFrame = options.extractFromVideoFrame;
    this.fallbackCaptureFrame = options.fallbackCaptureFrame;
    this.onFrame = options.onFrame;
    this.onClockTick = options.onClockTick;
    this.onSurfaceSwitch = options.onSurfaceSwitch;
    this.onTrackEnded = options.onTrackEnded;
    this.onError = options.onError;

    this.currentLabel = typeof options.track.label === 'string' ? options.track.label : '';
    this.currentSurface = readDisplaySurfaceFromTrack(options.track);
  }

  getDisplaySurface(): DisplaySurfaceKind {
    return this.currentSurface;
  }

  getMetrics(): BrowserVideoFrameSamplerMetrics {
    return {
      mode: this.mode,
      videoFramesReceived: this.videoFramesReceived,
      videoFramesClosed: this.videoFramesClosed,
      displaySurface: this.currentSurface,
      trackLabel: this.currentLabel,
      surfaceSwitchCount: this.surfaceSwitchCount,
      tickCount: this.tickCount,
      lockHeld: this.lockHeld,
    };
  }

  private async acquireNavigatorLock(): Promise<void> {
    if (typeof navigator === 'undefined') return;
    const locks = (navigator as unknown as { locks?: NavigatorLocksLike }).locks;
    if (!locks || typeof locks.request !== 'function') return;

    const lockName = `keyleaf-meeting-capture-${this.lectureId}`;
    try {
      await locks.request(lockName, { ifAvailable: true }, async () => {
        if (this.stopped) return;
        this.lockHeld = true;
        await new Promise<void>((resolve) => {
          this.releaseSessionLock = resolve;
        });
        this.lockHeld = false;
      });
    } catch {
      this.lockHeld = false;
    }
  }

  private triggerSurfacePrivacyPurge(
    reason: SurfaceSwitchEvent['reason'],
    nextLabel: string,
    nextSurface: DisplaySurfaceKind,
  ): void {
    const previousLabel = this.currentLabel;
    const previousSurface = this.currentSurface;
    this.currentLabel = nextLabel;
    this.currentSurface = nextSurface;
    this.surfaceSwitchCount += 1;
    this.bootstrapCaptured = false;

    const nowMs = this.clock();
    const purgedFrameIds = this.ringBuffer
      ? this.ringBuffer.purgeRecentFrames(this.purgeWindowMs, nowMs)
      : [];

    try {
      this.onSurfaceSwitch?.({
        reason,
        previousLabel,
        nextLabel,
        previousSurface,
        nextSurface,
        purgedFrameIds,
        timestampMs: nowMs,
      });
    } catch (err) {
      this.onError?.(err);
    }
  }

  /**
   * Polls track.label and displaySurface to detect surfaceSwitching even when
   * Chromium swaps captured tabs/windows in-place on the same MediaStreamTrack.
   */
  pollSurfaceState(): boolean {
    if (this.stopped) return false;
    const nextLabel = typeof this.track.label === 'string' ? this.track.label : '';
    const nextSurface = readDisplaySurfaceFromTrack(this.track);
    if (nextSurface !== this.currentSurface) {
      this.triggerSurfacePrivacyPurge('surface_changed', nextLabel, nextSurface);
      return true;
    }
    if (nextLabel !== this.currentLabel) {
      this.triggerSurfacePrivacyPurge('label_changed', nextLabel, nextSurface);
      return true;
    }
    return false;
  }

  /**
   * Drives a deterministic 500ms clock tick (for static compositor-damage streams
   * and <video> fallback sampling). Also callable directly in tests.
   */
  async triggerClockTick(): Promise<void> {
    if (this.stopped) return;
    const nowMs = this.clock();
    this.tickCount += 1;

    const trackLive = this.track.readyState === 'live';
    const trackMuted = Boolean(this.track.muted);

    if (this.mode === 'video_canvas_fallback' && trackLive && !trackMuted && !this.fallbackBusy) {
      this.fallbackBusy = true;
      const switchEpoch = this.surfaceSwitchCount;
      const frameSurface = this.currentSurface;
      try {
        const sampled = await this.captureFallbackFrame(nowMs);
        if (
          sampled &&
          !this.stopped &&
          this.surfaceSwitchCount === switchEpoch &&
          !this.track.muted
        ) {
          await this.onFrame?.({
            ...sampled,
            displaySurface: frameSurface,
          });
        }
      } catch (err) {
        this.onError?.(err);
      } finally {
        this.fallbackBusy = false;
      }
    } else if (
      this.mode === 'track_processor' &&
      this.videoFramesReceived === 0 &&
      !this.bootstrapCaptured &&
      trackLive &&
      !trackMuted &&
      !this.fallbackBusy
    ) {
      this.fallbackBusy = true;
      const switchEpoch = this.surfaceSwitchCount;
      try {
        const sampled = await this.captureFrameNow();
        if (
          sampled &&
          !this.stopped &&
          this.surfaceSwitchCount === switchEpoch &&
          !this.track.muted
        ) {
          this.bootstrapCaptured = true;
          await this.onFrame?.(sampled);
        }
      } catch (err) {
        this.onError?.(err);
      } finally {
        this.fallbackBusy = false;
      }
    }

    try {
      this.onClockTick?.({
        nowMs,
        trackLive,
        trackMuted,
        displaySurface: this.currentSurface,
      });
    } catch (err) {
      this.onError?.(err);
    }
  }

  private async defaultExtractVideoFrame(
    frame: VideoFrameLike,
    capturedAtMs: number,
  ): Promise<Omit<SampledVideoFrame, 'displaySurface'> | null> {
    const rawW = frame.displayWidth ?? frame.codedWidth ?? 0;
    const rawH = frame.displayHeight ?? frame.codedHeight ?? 0;
    if (rawW <= 0 || rawH <= 0) return null;

    const scale = Math.min(1, this.maxCaptureWidth / rawW, this.maxCaptureHeight / rawH);
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));

    return this.drawSourceToSampledFrame(frame as unknown as CanvasImageSource, width, height, capturedAtMs);
  }

  private async grabFrameViaImageCapture(
    capturedAtMs: number,
  ): Promise<Omit<SampledVideoFrame, 'displaySurface'> | null> {
    const ImageCaptureCtor = (
      globalThis as unknown as {
        ImageCapture?: new (
          track: MediaStreamTrack,
        ) => { grabFrame?: () => Promise<ImageBitmap> };
      }
    ).ImageCapture;
    if (typeof ImageCaptureCtor !== 'function') {
      return null;
    }
    let bitmap: ImageBitmap | null = null;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const capturer = new ImageCaptureCtor(this.track);
      if (typeof capturer.grabFrame !== 'function') {
        return null;
      }
      const grabPromise = Promise.resolve(capturer.grabFrame()).then(
        (lateBitmap) => {
          if (timedOut) {
            try {
              lateBitmap?.close();
            } catch {
              // Ignore late bitmap close errors
            }
            return null;
          }
          return lateBitmap;
        },
        () => null,
      );
      bitmap = await Promise.race([
        grabPromise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, this.grabFrameTimeoutMs);
        }),
      ]);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!bitmap || bitmap.width <= 0 || bitmap.height <= 0) {
        return null;
      }
      const scale = Math.min(
        1,
        this.maxCaptureWidth / bitmap.width,
        this.maxCaptureHeight / bitmap.height,
      );
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      return await this.drawSourceToSampledFrame(bitmap, width, height, capturedAtMs);
    } catch {
      return null;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      try {
        bitmap?.close();
      } catch {
        // Ignore ImageBitmap close errors
      }
    }
  }

  private async waitForFallbackVideoReady(
    timeoutMs = this.videoReadyTimeoutMs,
  ): Promise<HTMLVideoElement | null> {
    if (!this.fallbackVideoEl) {
      this.setupFallbackVideoElement();
    }
    const video = this.fallbackVideoEl;
    if (!video) return null;
    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      return video;
    }
    if (typeof video.addEventListener !== 'function') {
      return null;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('loadeddata', finish);
        video.removeEventListener('canplay', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      video.addEventListener('loadeddata', finish, { once: true });
      video.addEventListener('canplay', finish, { once: true });
    });
    return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 ? video : null;
  }

  /**
   * Grabs a single frame on demand from the live display track even when
   * compositor-damage streams (`MediaStreamTrackProcessor`) have emitted 0 frames
   * on a static shared window/tab/monitor. Prefers a warm hidden `<video>` draw
   * (non-blocking on static Chrome WGC streams) and bounds `ImageCapture.grabFrame()`
   * with a strict timeout so capture can never hang indefinitely.
   */
  async captureFrameNow(): Promise<SampledVideoFrame | null> {
    if (this.stopped || this.track.readyState !== 'live' || this.track.muted) {
      return null;
    }
    const switchEpoch = this.surfaceSwitchCount;
    const frameSurface = this.currentSurface;
    const capturedAtMs = this.clock();

    let sampled: Omit<SampledVideoFrame, 'displaySurface'> | null = null;
    if (this.fallbackCaptureFrame) {
      sampled = await this.fallbackCaptureFrame(this.track, capturedAtMs);
    }
    if (!sampled) {
      const readyVideo = await this.waitForFallbackVideoReady(this.videoReadyTimeoutMs);
      if (readyVideo) {
        sampled = await this.captureFallbackFrame(capturedAtMs);
      }
    }
    if (!sampled) {
      sampled = await this.grabFrameViaImageCapture(capturedAtMs);
    }
    if (
      !sampled ||
      this.stopped ||
      this.surfaceSwitchCount !== switchEpoch ||
      this.track.muted
    ) {
      return null;
    }
    return {
      ...sampled,
      displaySurface: frameSurface,
    };
  }

  private async captureFallbackFrame(
    capturedAtMs: number,
  ): Promise<Omit<SampledVideoFrame, 'displaySurface'> | null> {
    if (this.fallbackCaptureFrame) {
      return await this.fallbackCaptureFrame(this.track, capturedAtMs);
    }
    const video = this.fallbackVideoEl;
    if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return null;
    }
    const scale = Math.min(
      1,
      this.maxCaptureWidth / video.videoWidth,
      this.maxCaptureHeight / video.videoHeight,
    );
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    return this.drawSourceToSampledFrame(video, width, height, capturedAtMs);
  }

  private async drawSourceToSampledFrame(
    source: CanvasImageSource,
    width: number,
    height: number,
    capturedAtMs: number,
  ): Promise<Omit<SampledVideoFrame, 'displaySurface'> | null> {
    let canvas: OffscreenCanvas | HTMLCanvasElement | null = this.fallbackCanvas;
    if (!canvas) {
      if (typeof OffscreenCanvas === 'function') {
        canvas = new OffscreenCanvas(width, height);
      } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        canvas = document.createElement('canvas');
      }
      this.fallbackCanvas = canvas;
    }
    if (!canvas) return null;

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    // Keep full-res canvas strictly for GPU-friendly compressed WebP encoding (no 1080p getImageData stall).
    const ctx = canvas.getContext('2d') as
      | OffscreenCanvasRenderingContext2D
      | CanvasRenderingContext2D
      | null;
    if (!ctx) return null;

    ctx.drawImage(source, 0, 0, width, height);

    // Draw onto a dedicated 320x180 sensor canvas for fast 230 KiB CPU analysis readback (~36x smaller than 1080p).
    let sensorCanvas: OffscreenCanvas | HTMLCanvasElement | null = this.sensorCanvas;
    if (!sensorCanvas) {
      if (typeof OffscreenCanvas === 'function') {
        sensorCanvas = new OffscreenCanvas(SENSOR_ANALYSIS_WIDTH, SENSOR_ANALYSIS_HEIGHT);
      } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        sensorCanvas = document.createElement('canvas');
      }
      this.sensorCanvas = sensorCanvas;
    }
    if (!sensorCanvas) return null;
    if (sensorCanvas.width !== SENSOR_ANALYSIS_WIDTH) sensorCanvas.width = SENSOR_ANALYSIS_WIDTH;
    if (sensorCanvas.height !== SENSOR_ANALYSIS_HEIGHT) sensorCanvas.height = SENSOR_ANALYSIS_HEIGHT;

    const sensorCtx = sensorCanvas.getContext('2d', { willReadFrequently: true }) as
      | OffscreenCanvasRenderingContext2D
      | CanvasRenderingContext2D
      | null;
    if (!sensorCtx) return null;

    sensorCtx.drawImage(source, 0, 0, SENSOR_ANALYSIS_WIDTH, SENSOR_ANALYSIS_HEIGHT);
    const sensorImgData = sensorCtx.getImageData(
      0,
      0,
      SENSOR_ANALYSIS_WIDTH,
      SENSOR_ANALYSIS_HEIGHT,
    );

    let encodedBytes: Uint8Array | undefined;
    let mimeType: VisualFrameMimeType | undefined;

    try {
      const encoded = await this.encodeCanvasToWebpOrJpeg(canvas);
      if (encoded) {
        encodedBytes = encoded.bytes;
        mimeType = encoded.mimeType;
      }
    } catch {
      // Encoding is optional when canvas WebP/JPEG encoding is unavailable
    }

    return {
      capturedAtMs,
      width,
      height,
      rgba: sensorImgData.data,
      sensorWidth: SENSOR_ANALYSIS_WIDTH,
      sensorHeight: SENSOR_ANALYSIS_HEIGHT,
      ...(encodedBytes ? { encodedBytes } : {}),
      ...(mimeType ? { mimeType } : {}),
    };
  }

  private async encodeCanvasToWebpOrJpeg(
    canvas: OffscreenCanvas | HTMLCanvasElement,
  ): Promise<{ bytes: Uint8Array; mimeType: 'image/webp' | 'image/jpeg' } | null> {
    const encodeOnce = async (
      targetMime: 'image/webp' | 'image/jpeg',
    ): Promise<Blob | null> => {
      if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
        return typeof canvas.convertToBlob === 'function'
          ? canvas.convertToBlob({ type: targetMime, quality: this.encodeQuality })
          : null;
      }
      if ('toBlob' in canvas && typeof canvas.toBlob === 'function') {
        return new Promise<Blob | null>((resolve) => {
          (canvas as HTMLCanvasElement).toBlob(resolve, targetMime, this.encodeQuality);
        });
      }
      return null;
    };

    const webpBlob = await encodeOnce('image/webp');
    if (webpBlob) {
      const webpBytes = new Uint8Array(await webpBlob.arrayBuffer());
      if (hasValidCaptureImageMagic(webpBytes, 'image/webp')) {
        return { bytes: webpBytes, mimeType: 'image/webp' };
      }
      if (hasValidCaptureImageMagic(webpBytes, 'image/jpeg')) {
        return { bytes: webpBytes, mimeType: 'image/jpeg' };
      }
    }

    // Retry JPEG cleanly rather than mislabeling a PNG fallback as image/webp.
    const jpegBlob = await encodeOnce('image/jpeg');
    if (jpegBlob) {
      const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
      if (hasValidCaptureImageMagic(jpegBytes, 'image/jpeg')) {
        return { bytes: jpegBytes, mimeType: 'image/jpeg' };
      }
    }
    return null;
  }

  private async runTrackProcessorLoop(
    reader: ReadableStreamDefaultReader<VideoFrameLike>,
  ): Promise<void> {
    try {
      while (!this.stopped) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;

        this.videoFramesReceived += 1;
        this.bootstrapCaptured = true;
        if (this.mode === 'track_processor' && this.fallbackVideoEl) {
          this.teardownFallbackVideoElement();
        }
        try {
          if (!this.stopped && !this.track.muted) {
            const switchEpoch = this.surfaceSwitchCount;
            const frameSurface = this.currentSurface;
            const capturedAtMs = this.clock();
            const extracted = this.extractFromVideoFrame
              ? await this.extractFromVideoFrame(frame, capturedAtMs)
              : await this.defaultExtractVideoFrame(frame, capturedAtMs);
            if (
              extracted &&
              !this.stopped &&
              this.surfaceSwitchCount === switchEpoch &&
              !this.track.muted
            ) {
              await this.onFrame?.({
                ...extracted,
                displaySurface: frameSurface,
              });
            }
          }
        } catch (err) {
          this.onError?.(err);
        } finally {
          try {
            frame.close();
          } finally {
            this.videoFramesClosed += 1;
          }
        }
      }
    } catch (err) {
      if (!this.stopped) {
        this.onError?.(err);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors
      }
      if (!this.stopped && this.mode === 'track_processor' && this.track.readyState === 'live') {
        this.mode = 'video_canvas_fallback';
        this.setupFallbackVideoElement();
      }
    }
  }

  private teardownFallbackVideoElement(): void {
    if (!this.fallbackVideoEl) return;
    try {
      this.fallbackVideoEl.pause?.();
      this.fallbackVideoEl.srcObject = null;
    } catch {
      // Ignore video element cleanup errors
    }
    this.fallbackVideoEl = null;
  }

  private setupFallbackVideoElement(): void {
    if (this.fallbackCaptureFrame) return;
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    let playResult: unknown;
    try {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      if (typeof MediaStream === 'function') {
        video.srcObject = new MediaStream([this.track]);
      }
      this.fallbackVideoEl = video;
      playResult = video.play?.();
    } catch (err) {
      this.onError?.(err);
      return;
    }
    void Promise.resolve(playResult).catch(() => undefined);
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;

    void this.acquireNavigatorLock();

    if (typeof this.track.addEventListener === 'function') {
      this.track.addEventListener('mute', this.handleTrackMute);
      this.track.addEventListener('ended', this.handleTrackEnded);
    }

    let processorStarted = false;
    if (this.trackProcessorCtor) {
      try {
        const processor = new this.trackProcessorCtor({ track: this.track });
        this.reader = processor.readable.getReader();
        this.mode = 'track_processor';
        this.readerLoopPromise = this.runTrackProcessorLoop(this.reader);
        processorStarted = true;
      } catch (err) {
        this.onError?.(err);
      }
    }

    if (!processorStarted) {
      this.mode = 'video_canvas_fallback';
      this.setupFallbackVideoElement();
    } else if (!this.fallbackCaptureFrame) {
      // Keep Chrome's video frame pipeline warm on static WGC display tracks until
      // MediaStreamTrackProcessor delivers its first live VideoFrame (torn down on frame #1).
      this.setupFallbackVideoElement();
    }

    this.tickTimer = setInterval(() => {
      void this.triggerClockTick();
    }, this.tickIntervalMs);

    this.surfacePollTimer = setInterval(() => {
      this.pollSurfaceState();
    }, this.surfacePollIntervalMs);
  }

  /**
   * Stops sampling cleanly without stopping the underlying display MediaStreamTrack
   * (track lifetime belongs to pcAudioEngine so audio capture is never disturbed).
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.mode = 'stopped';

    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.surfacePollTimer !== null) {
      clearInterval(this.surfacePollTimer);
      this.surfacePollTimer = null;
    }

    if (typeof this.track.removeEventListener === 'function') {
      this.track.removeEventListener('mute', this.handleTrackMute);
      this.track.removeEventListener('ended', this.handleTrackEnded);
    }

    const activeReader = this.reader;
    this.reader = null;
    if (activeReader) {
      try {
        await activeReader.cancel();
      } catch {
        // Ignore reader cancel errors
      }
    }

    if (this.readerLoopPromise) {
      try {
        await this.readerLoopPromise;
      } catch {
        // Ignore loop exit errors
      }
      this.readerLoopPromise = null;
    }

    this.teardownFallbackVideoElement();
    this.fallbackCanvas = null;
    this.sensorCanvas = null;

    if (this.releaseSessionLock) {
      const release = this.releaseSessionLock;
      this.releaseSessionLock = null;
      release();
    }
    this.lockHeld = false;
  }
}
