import type {
  BlockDelta,
  ExportResultPayload,
  Lecture,
  NoteBlock,
  PlaybackProgress,
} from '../types';
import { setActiveAcousticAnalyser } from './acousticFeed';
import type { SanitizedPcOp } from './pcAiPipeline';
import { betweenSortKey, loadPcAudioBlob, nextFractionalSortKey } from './pcStorage';

export function applySanitizedOpsToBlocks(
  lectureId: string,
  existingBlocks: NoteBlock[],
  nextRev: number,
  ops: SanitizedPcOp[],
  options?: { allowUserLocked?: boolean },
): { blocks: NoteBlock[]; mutations: BlockDelta[] } {
  const skipLocked = !options?.allowUserLocked;
  const blocks = [...existingBlocks];
  const now = Date.now();
  const mutations: BlockDelta[] = [];

  for (const op of ops) {
    if (op.kind === 'append') {
      const lastKey = blocks[blocks.length - 1]?.sortKey ?? null;
      const created: NoteBlock = {
        id: `blk_${now}_${Math.random().toString(36).slice(2, 7)}`,
        lectureId,
        sortKey: nextFractionalSortKey(lastKey),
        type: op.type,
        contentMd: op.contentMd,
        codeLang: op.codeLang,
        calloutKind: op.calloutKind,
        audioStartMs: op.audioStartMs,
        audioEndMs: op.audioEndMs,
        status: op.status,
        supersededBy: null,
        revision: nextRev,
        updatedAt: now,
      };
      const prevActive = [...blocks].reverse().find((b) => b.status !== 'retracted');
      blocks.push(created);
      mutations.push({
        type: 'insert',
        block: created,
        afterBlockId: prevActive?.id ?? null,
      });
    } else if (op.kind === 'insert_after') {
      const idx = blocks.findIndex((b) => b.id === op.afterBlockId);
      const afterBlock = idx >= 0 ? blocks[idx]! : null;
      const nextBlock = idx >= 0 ? (blocks[idx + 1] ?? null) : null;
      const sortKey = afterBlock
        ? betweenSortKey(afterBlock.sortKey, nextBlock?.sortKey ?? null)
        : nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null);
      const created: NoteBlock = {
        id: `blk_${now}_${Math.random().toString(36).slice(2, 7)}`,
        lectureId,
        sortKey,
        type: op.type,
        contentMd: op.contentMd,
        codeLang: op.codeLang,
        calloutKind: op.calloutKind,
        audioStartMs: op.audioStartMs,
        audioEndMs: op.audioEndMs,
        status: op.status,
        supersededBy: null,
        revision: nextRev,
        updatedAt: now,
      };
      if (idx >= 0) {
        blocks.splice(idx + 1, 0, created);
      } else {
        blocks.push(created);
      }
      mutations.push({
        type: 'insert',
        block: created,
        afterBlockId: afterBlock?.id ?? null,
      });
    } else if (op.kind === 'append_lines') {
      const idx = blocks.findIndex((b) => b.id === op.targetBlockId);
      if (idx < 0) continue;
      const prev = blocks[idx]!;
      if ((skipLocked && prev.status === 'user_locked') || prev.status === 'retracted') continue;
      const updated: NoteBlock = {
        ...prev,
        contentMd: `${prev.contentMd}\n${op.appendedMd}`,
        audioEndMs: Math.max(prev.audioEndMs, op.audioEndMs),
        revision: nextRev,
        updatedAt: now,
      };
      blocks[idx] = updated;
      mutations.push({ type: 'update', block: updated });
    } else if (op.kind === 'update') {
      const idx = blocks.findIndex((b) => b.id === op.targetBlockId);
      if (idx < 0) continue;
      const prev = blocks[idx]!;
      if ((skipLocked && prev.status === 'user_locked') || prev.status === 'retracted') continue;
      const updated: NoteBlock = {
        ...prev,
        type: op.type ?? prev.type,
        contentMd: op.contentMd,
        codeLang: op.codeLang !== undefined ? op.codeLang : prev.codeLang,
        calloutKind: op.calloutKind !== undefined ? op.calloutKind : prev.calloutKind,
        status: op.status ?? prev.status,
        revision: nextRev,
        updatedAt: now,
      };
      blocks[idx] = updated;
      mutations.push({ type: 'update', block: updated });
    } else if (op.kind === 'retract') {
      const idx = blocks.findIndex((b) => b.id === op.targetBlockId);
      if (idx < 0) continue;
      const prev = blocks[idx]!;
      if ((skipLocked && prev.status === 'user_locked') || prev.status === 'retracted') continue;
      blocks[idx] = { ...prev, status: 'retracted', revision: nextRev, updatedAt: now };
      mutations.push({
        type: 'retract',
        blockId: prev.id,
        reason: op.reason ?? null,
        supersededBy: null,
      });
    } else if (op.kind === 'replace') {
      const idx = blocks.findIndex((b) => b.id === op.targetBlockId);
      if (idx < 0) continue;
      const prev = blocks[idx]!;
      if ((skipLocked && prev.status === 'user_locked') || prev.status === 'retracted') continue;
      const replacement: NoteBlock = {
        id: `blk_${now}_${Math.random().toString(36).slice(2, 7)}`,
        lectureId,
        sortKey: prev.sortKey,
        type: op.replacement.type,
        contentMd: op.replacement.contentMd,
        codeLang: op.replacement.codeLang,
        calloutKind: op.replacement.calloutKind,
        audioStartMs: prev.audioStartMs,
        audioEndMs: Math.max(prev.audioEndMs, op.replacement.audioEndMs),
        status: op.replacement.status,
        supersededBy: null,
        revision: nextRev,
        updatedAt: now,
      };
      blocks[idx] = {
        ...prev,
        status: 'retracted',
        supersededBy: replacement.id,
        revision: nextRev,
        updatedAt: now,
      };
      blocks.splice(idx + 1, 0, replacement);
      mutations.push({
        type: 'replace',
        retractedBlockId: prev.id,
        reason: op.reason ?? null,
        replacement,
      });
    }
  }

  return { blocks, mutations };
}

export class PcAudioPlayerController {
  private audioEl: HTMLAudioElement | null = null;
  private audioObjectUrl: string | null = null;
  private playbackCtx: AudioContext | null = null;
  private playbackAnalyser: AnalyserNode | null = null;
  private decodedBuffer: AudioBuffer | null = null;
  private bufferSource: AudioBufferSourceNode | null = null;
  private bufferStartedCtxSec = 0;
  private bufferOffsetMs = 0;
  private bufferGen = 0;
  private opSeq = 0;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private state: PlaybackProgress = {
    lectureId: null,
    positionMs: 0,
    durationMs: 0,
    isPlaying: false,
    speed: 1.0,
  };

  constructor(private readonly onProgress: (progress: PlaybackProgress) => void) {}

  getState(): PlaybackProgress {
    return this.state;
  }

  setSpeed(speed: number): void {
    if (this.decodedBuffer && this.playbackCtx && this.bufferSource && this.state.isPlaying) {
      this.bufferOffsetMs = this.computeBufferPositionMs();
      this.bufferStartedCtxSec = this.playbackCtx.currentTime;
      this.bufferSource.playbackRate.value = speed;
    }
    this.state = { ...this.state, speed, positionMs: this.decodedBuffer ? this.bufferOffsetMs : this.state.positionMs };
    if (this.audioEl) {
      this.audioEl.playbackRate = speed;
    }
    this.onProgress(this.state);
  }

  reset(): void {
    this.cleanup();
    this.state = {
      lectureId: null,
      positionMs: 0,
      durationMs: 0,
      isPlaying: false,
      speed: this.state.speed,
    };
    this.onProgress(this.state);
  }

  async seek(lectureId: string, positionMs: number, fallbackDurationMs: number): Promise<void> {
    const seq = ++this.opSeq;
    const ready = await this.ensureMediaLoaded(lectureId, fallbackDurationMs);
    if (!ready || seq !== this.opSeq) return;

    if (this.decodedBuffer && this.playbackCtx) {
      await this.startBufferPlaybackAt(lectureId, positionMs);
      return;
    }

    const el = this.audioEl;
    if (!el) return;
    const safeSec = Math.max(0, positionMs / 1000);
    el.currentTime = safeSec;
    if (this.playbackCtx?.state === 'suspended') {
      await this.playbackCtx.resume().catch(() => undefined);
    }
    await el.play().catch(() => undefined);
    if (!el.paused && this.playbackAnalyser) {
      setActiveAcousticAnalyser(this.playbackAnalyser);
    }
    this.state = {
      ...this.state,
      lectureId,
      positionMs: Math.round(safeSec * 1000),
      durationMs:
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.round(el.duration * 1000)
          : this.state.durationMs,
      isPlaying: !el.paused,
    };
    this.startProgressLoop();
    this.onProgress(this.state);
  }

  async togglePlayPause(
    lectureId: string | null,
    fallbackLectureId: string | null,
    fallbackDurationMs: number,
  ): Promise<void> {
    if (lectureId === null) {
      this.cleanup();
      this.state = { ...this.state, lectureId: null, isPlaying: false };
      this.onProgress(this.state);
      return;
    }
    const targetId = lectureId || this.state.lectureId || fallbackLectureId;
    if (!targetId) return;
    const seq = ++this.opSeq;
    const ready = await this.ensureMediaLoaded(targetId, fallbackDurationMs);
    if (!ready || seq !== this.opSeq) return;

    if (this.decodedBuffer && this.playbackCtx) {
      if (this.state.isPlaying) {
        const pausedAt = this.computeBufferPositionMs();
        this.stopBufferSource();
        this.bufferOffsetMs = pausedAt;
        setActiveAcousticAnalyser(null);
        this.state = { ...this.state, lectureId: targetId, positionMs: pausedAt, isPlaying: false };
        this.onProgress(this.state);
      } else {
        const resumeMs =
          this.bufferOffsetMs >= this.state.durationMs - 150 ? 0 : this.bufferOffsetMs;
        await this.startBufferPlaybackAt(targetId, resumeMs);
      }
      return;
    }

    const el = this.audioEl;
    if (!el) return;
    if (el.paused) {
      if (this.playbackCtx?.state === 'suspended') {
        await this.playbackCtx.resume().catch(() => undefined);
      }
      await el.play().catch(() => undefined);
      if (!el.paused && this.playbackAnalyser) {
        setActiveAcousticAnalyser(this.playbackAnalyser);
      }
      this.startProgressLoop();
    } else {
      el.pause();
      setActiveAcousticAnalyser(null);
    }
    this.state = { ...this.state, lectureId: targetId, isPlaying: !el.paused };
    this.onProgress(this.state);
  }

  cleanup(): void {
    this.opSeq += 1;
    this.releaseMediaResources();
  }

  private releaseMediaResources(): void {
    setActiveAcousticAnalyser(null);
    this.stopBufferSource();
    this.decodedBuffer = null;
    this.bufferOffsetMs = 0;
    if (this.playbackTimer) {
      clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }
    if (this.playbackCtx) {
      try {
        void this.playbackCtx.close();
      } catch {
        // Ignore
      }
      this.playbackCtx = null;
      this.playbackAnalyser = null;
    }
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.src = '';
      } catch {
        // Ignore
      }
      this.audioEl = null;
    }
    if (this.audioObjectUrl) {
      try {
        URL.revokeObjectURL(this.audioObjectUrl);
      } catch {
        // Ignore
      }
      this.audioObjectUrl = null;
    }
  }

  private stopBufferSource(): void {
    this.bufferGen += 1;
    if (!this.bufferSource) return;
    try {
      this.bufferSource.onended = null;
      this.bufferSource.stop();
      this.bufferSource.disconnect();
    } catch {
      // Ignore
    }
    this.bufferSource = null;
  }

  private computeBufferPositionMs(): number {
    if (!this.decodedBuffer || !this.playbackCtx) return this.bufferOffsetMs;
    const totalMs = Math.max(1, Math.round(this.decodedBuffer.duration * 1000));
    if (!this.state.isPlaying || !this.bufferSource) {
      return Math.min(totalMs, Math.max(0, this.bufferOffsetMs));
    }
    const elapsedSec = Math.max(0, this.playbackCtx.currentTime - this.bufferStartedCtxSec);
    return Math.min(totalMs, Math.round(this.bufferOffsetMs + elapsedSec * 1000 * this.state.speed));
  }

  private async startBufferPlaybackAt(lectureId: string, requestedMs: number): Promise<void> {
    if (!this.decodedBuffer || !this.playbackCtx) return;
    this.stopBufferSource();
    if (this.playbackCtx.state === 'suspended') {
      await this.playbackCtx.resume().catch(() => undefined);
    }
    const totalMs = Math.max(1, Math.round(this.decodedBuffer.duration * 1000));
    const clampedMs = Math.min(Math.max(0, Math.round(requestedMs)), Math.max(0, totalMs - 10));
    const gen = this.bufferGen;
    const src = this.playbackCtx.createBufferSource();
    src.buffer = this.decodedBuffer;
    src.playbackRate.value = this.state.speed;
    if (this.playbackAnalyser) {
      src.connect(this.playbackAnalyser);
    } else {
      src.connect(this.playbackCtx.destination);
    }
    src.onended = () => {
      if (gen !== this.bufferGen) return;
      this.bufferSource = null;
      this.bufferOffsetMs = totalMs;
      setActiveAcousticAnalyser(null);
      this.state = { ...this.state, positionMs: totalMs, durationMs: totalMs, isPlaying: false };
      this.onProgress(this.state);
    };
    this.bufferOffsetMs = clampedMs;
    this.bufferStartedCtxSec = this.playbackCtx.currentTime;
    this.bufferSource = src;
    src.start(0, clampedMs / 1000);
    if (this.playbackAnalyser) {
      setActiveAcousticAnalyser(this.playbackAnalyser);
    }
    this.state = {
      ...this.state,
      lectureId,
      positionMs: clampedMs,
      durationMs: totalMs,
      isPlaying: true,
    };
    this.startProgressLoop();
    this.onProgress(this.state);
  }

  private async ensureMediaLoaded(
    lectureId: string,
    fallbackDurationMs: number,
  ): Promise<boolean> {
    if (this.state.lectureId === lectureId && (this.decodedBuffer || this.audioEl)) {
      return true;
    }
    this.releaseMediaResources();
    const blob = await loadPcAudioBlob(lectureId);
    if (!blob) return false;

    const Ctor =
      (typeof window !== 'undefined'
        ? window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined) ??
      (typeof AudioContext !== 'undefined' ? AudioContext : undefined);

    if (Ctor) {
      try {
        const ctx = new Ctor();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.74;
        analyser.connect(ctx.destination);
        this.playbackCtx = ctx;
        this.playbackAnalyser = analyser;

        if (typeof ctx.decodeAudioData === 'function' && typeof ctx.createBufferSource === 'function') {
          const rawBuf =
            typeof blob.arrayBuffer === 'function'
              ? await blob.arrayBuffer()
              : await new Response(blob).arrayBuffer();
          const copyBuf =
            rawBuf && typeof (rawBuf as ArrayBuffer).slice === 'function'
              ? rawBuf.slice(0)
              : new ArrayBuffer(0);
          const decoded = await ctx.decodeAudioData(copyBuf);
          if (decoded && decoded.duration > 0) {
            this.decodedBuffer = decoded;
            const totalMs = Math.max(1000, Math.round(decoded.duration * 1000));
            this.state = {
              lectureId,
              positionMs: 0,
              durationMs: totalMs,
              isPlaying: false,
              speed: this.state.speed,
            };
            return true;
          }
        }
      } catch {
        // Fall through to HTMLAudioElement fallback
      }
    }

    if (typeof Audio === 'undefined') return false;
    this.audioObjectUrl = URL.createObjectURL(blob);
    const el = new Audio(this.audioObjectUrl);
    el.playbackRate = this.state.speed;
    el.onended = () => {
      setActiveAcousticAnalyser(null);
      this.state = { ...this.state, isPlaying: false };
      this.onProgress(this.state);
    };
    if (this.playbackCtx && this.playbackAnalyser) {
      try {
        const mediaSrc = this.playbackCtx.createMediaElementSource(el);
        mediaSrc.connect(this.playbackAnalyser);
      } catch {
        // Ignore
      }
    }
    this.audioEl = el;
    this.state = {
      lectureId,
      positionMs: 0,
      durationMs: fallbackDurationMs || 60_000,
      isPlaying: false,
      speed: this.state.speed,
    };
    return true;
  }

  private startProgressLoop(): void {
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.playbackTimer = setInterval(() => {
      if (this.decodedBuffer && this.playbackCtx) {
        if (!this.state.isPlaying || !this.bufferSource) return;
        const pos = this.computeBufferPositionMs();
        const dur = Math.max(1000, Math.round(this.decodedBuffer.duration * 1000));
        this.state = { ...this.state, positionMs: pos, durationMs: dur, isPlaying: true };
        this.onProgress(this.state);
        return;
      }
      if (!this.audioEl || this.audioEl.paused || (this.audioEl as { seeking?: boolean }).seeking) return;
      const dur =
        Number.isFinite(this.audioEl.duration) && this.audioEl.duration > 0
          ? Math.round(this.audioEl.duration * 1000)
          : this.state.durationMs;
      this.state = {
        ...this.state,
        positionMs: Math.round(this.audioEl.currentTime * 1000),
        durationMs: dur,
        isPlaying: true,
      };
      this.onProgress(this.state);
    }, 250);
  }
}

const COLORED_HIGHLIGHT_EXPORT_RE =
  /==\[(amber|blue|green|rose|purple)\](?!\((?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)[^)\s\n]+\))([^=\n](?:[^=\n]|=(?!=))*)==/g;

function normalizeHighlightsForExport(text: string): string {
  return text.replace(COLORED_HIGHLIGHT_EXPORT_RE, '==$2==');
}

export async function exportPcLectureMarkdown(
  lecture: Lecture | undefined,
  blocks: NoteBlock[],
  mode: 'clipboard' | 'file',
): Promise<ExportResultPayload> {
  const lines: string[] = [];
  if (lecture) {
    lines.push(`# ${lecture.title}`, '');
  }
  for (const b of blocks) {
    if (b.status === 'retracted') continue;
    if (b.type === 'code') {
      lines.push(`\`\`\`${b.codeLang ?? ''}`, b.contentMd, '```', '');
      continue;
    }
    if (b.type === 'math') {
      const inner = b.contentMd.replace(/^\$\$\s*|\s*\$\$$/g, '');
      lines.push('$$', inner, '$$', '');
      continue;
    }
    const normalizedMd = normalizeHighlightsForExport(b.contentMd);
    if (b.type === 'h1') lines.push(`# ${normalizedMd}`, '');
    else if (b.type === 'h2') lines.push(`## ${normalizedMd}`, '');
    else if (b.type === 'h3') lines.push(`### ${normalizedMd}`, '');
    else if (b.type === 'bullet') {
      lines.push(
        ...normalizedMd.split('\n').map((l) => (l.startsWith('- ') ? l : `- ${l}`)),
        '',
      );
    } else if (b.type === 'numbered') {
      lines.push(
        ...normalizedMd.split('\n').map((l, idx) => `${idx + 1}. ${l.replace(/^\d+\.\s*/, '')}`),
        '',
      );
    } else if (b.type === 'callout') {
      lines.push(`> **${b.calloutKind ?? 'Note'}:** ${normalizedMd}`, '');
    } else if (b.type === 'divider') {
      lines.push('---', '');
    } else {
      lines.push(normalizedMd, '');
    }
  }
  const markdown = `${lines.join('\n').trim()}\n`;

  if (mode === 'clipboard') {
    try {
      await navigator.clipboard.writeText(markdown);
      return { ok: true, mode, message: 'Copied notes to clipboard.' };
    } catch {
      return { ok: false, mode, message: 'Could not copy to clipboard.' };
    }
  }

  try {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = (lecture?.title ?? 'lecture-notes')
      .toLowerCase()
      .replace(/[^a-z0-9\u00C0-\u024f]+/gi, '-')
      .replace(/^-+|-+$/g, '');
    a.download = `${safeName || 'lecture-notes'}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    return { ok: true, mode, message: 'Saved notes file.' };
  } catch {
    return { ok: false, mode, message: 'Could not save file.' };
  }
}
