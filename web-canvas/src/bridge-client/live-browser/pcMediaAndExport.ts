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
): { blocks: NoteBlock[]; mutations: BlockDelta[] } {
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
      if (prev.status === 'user_locked' || prev.status === 'retracted') continue;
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
      if (prev.status === 'user_locked' || prev.status === 'retracted') continue;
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
      if (prev.status === 'user_locked' || prev.status === 'retracted') continue;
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
      if (prev.status === 'user_locked' || prev.status === 'retracted') continue;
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
    this.state = { ...this.state, speed };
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
    const el = await this.ensureElement(lectureId, fallbackDurationMs);
    if (!el) return;
    el.currentTime = Math.max(0, positionMs / 1000);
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
      positionMs,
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
    const el = await this.ensureElement(targetId, fallbackDurationMs);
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
    setActiveAcousticAnalyser(null);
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

  private async ensureElement(
    lectureId: string,
    fallbackDurationMs: number,
  ): Promise<HTMLAudioElement | null> {
    if (typeof Audio === 'undefined') return null;
    if (this.audioEl && this.state.lectureId === lectureId) {
      return this.audioEl;
    }
    this.cleanup();
    const blob = await loadPcAudioBlob(lectureId);
    if (!blob) return null;

    this.audioObjectUrl = URL.createObjectURL(blob);
    const el = new Audio(this.audioObjectUrl);
    el.playbackRate = this.state.speed;
    el.onended = () => {
      setActiveAcousticAnalyser(null);
      this.state = { ...this.state, isPlaying: false };
      this.onProgress(this.state);
    };
    if (typeof window !== 'undefined') {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctor) {
        try {
          const ctx = new Ctor();
          const src = ctx.createMediaElementSource(el);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 128;
          analyser.smoothingTimeConstant = 0.74;
          src.connect(analyser);
          analyser.connect(ctx.destination);
          this.playbackCtx = ctx;
          this.playbackAnalyser = analyser;
        } catch {
          this.playbackCtx = null;
          this.playbackAnalyser = null;
        }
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
    return el;
  }

  private startProgressLoop(): void {
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.playbackTimer = setInterval(() => {
      if (!this.audioEl || this.audioEl.paused) return;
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
    if (b.type === 'h1') lines.push(`# ${b.contentMd}`, '');
    else if (b.type === 'h2') lines.push(`## ${b.contentMd}`, '');
    else if (b.type === 'h3') lines.push(`### ${b.contentMd}`, '');
    else if (b.type === 'bullet') {
      lines.push(
        ...b.contentMd.split('\n').map((l) => (l.startsWith('- ') ? l : `- ${l}`)),
        '',
      );
    } else if (b.type === 'numbered') {
      lines.push(
        ...b.contentMd.split('\n').map((l, idx) => `${idx + 1}. ${l.replace(/^\d+\.\s*/, '')}`),
        '',
      );
    } else if (b.type === 'code') {
      lines.push(`\`\`\`${b.codeLang ?? ''}`, b.contentMd, '```', '');
    } else if (b.type === 'math') {
      const inner = b.contentMd.replace(/^\$\$\s*|\s*\$\$$/g, '');
      lines.push('$$', inner, '$$', '');
    } else if (b.type === 'callout') {
      lines.push(`> **${b.calloutKind ?? 'Note'}:** ${b.contentMd}`, '');
    } else if (b.type === 'divider') {
      lines.push('---', '');
    } else {
      lines.push(b.contentMd, '');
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
