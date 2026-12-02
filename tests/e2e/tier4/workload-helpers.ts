import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import {
  makeAudioStatus,
  makeNoteBlock,
  makePlaybackProgress,
  type AudioStatusPayload,
  type BlockDelta,
  type BlockType,
  type BridgeEnvelope,
  type CalloutKind,
  type NoteBlock,
  type PlaybackProgress,
} from '../fixtures/bridge/sample-envelopes';

export function makeAudioStatusEnvelope(
  overrides: Partial<AudioStatusPayload> = {},
): BridgeEnvelope<'AudioStatus', AudioStatusPayload> {
  return {
    type: 'AudioStatus',
    requestId: null,
    payload: makeAudioStatus(overrides),
  };
}

export function makePlaybackProgressEnvelope(
  overrides: Partial<PlaybackProgress> = {},
): BridgeEnvelope<'PlaybackProgress', PlaybackProgress> {
  return {
    type: 'PlaybackProgress',
    requestId: null,
    payload: makePlaybackProgress(overrides),
  };
}
import type { G4PatchOp } from '../helpers/ai-client';
import { runGradleTask, type GradleRunResult } from '../helpers/android-runner';

const GRADLE_LOCK_FILE = path.join(os.tmpdir(), 'voicenote-e2e-gradle.lock');
const STALE_LOCK_MS = 5 * 60 * 1000;
const LOCK_ACQUIRE_TIMEOUT_MS = 10 * 60 * 1000;
const LOCK_POLL_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runGradleSerialized(
  tasks: string | string[],
  opts: { androidRoot?: string; timeoutMs?: number } = {},
): Promise<GradleRunResult> {
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(GRADLE_LOCK_FILE, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}:${new Date().toISOString()}`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      try {
        const stat = fs.statSync(GRADLE_LOCK_FILE);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fs.rmSync(GRADLE_LOCK_FILE, { force: true });
          continue;
        }
      } catch {
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting ${LOCK_ACQUIRE_TIMEOUT_MS}ms for cross-worker Gradle lock at ${GRADLE_LOCK_FILE}`,
        );
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  try {
    return await runGradleTask(tasks, opts);
  } finally {
    fs.rmSync(GRADLE_LOCK_FILE, { force: true });
  }
}

export function formatSortKey(index: number): string {
  return `a${String(index).padStart(4, '0')}`;
}

const SORT_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

export function midpointSortKey(prevKey: string, nextKey: string): string {
  if (prevKey >= nextKey) {
    return `${prevKey}i`;
  }
  let prefix = '';
  let i = 0;
  let prevMatches = true;
  let nextMatches = true;

  while (i <= 64) {
    const prevIdx =
      prevMatches && i < prevKey.length ? SORT_ALPHABET.indexOf(prevKey[i]!) : 0;
    const nextIdx =
      nextMatches && i < nextKey.length
        ? SORT_ALPHABET.indexOf(nextKey[i]!)
        : SORT_ALPHABET.length;

    const lo = prevIdx >= 0 ? prevIdx : 0;
    const hi = nextIdx >= 0 ? nextIdx : SORT_ALPHABET.length;

    if (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      return prefix + SORT_ALPHABET[mid]!;
    }

    const ch = SORT_ALPHABET[lo]!;
    prefix += ch;
    if (prevMatches && (i >= prevKey.length || prevKey[i] !== ch)) {
      prevMatches = false;
    }
    if (nextMatches && (i >= nextKey.length || nextKey[i] !== ch)) {
      nextMatches = false;
    }
    i += 1;
  }

  return `${prevKey}i`;
}

export function g4OpsToBlockDeltas(
  lectureId: string,
  ops: G4PatchOp[],
  existingBlocks: NoteBlock[],
  startAudioMs: number,
  endAudioMs: number,
): { deltas: BlockDelta[]; nextBlocks: NoteBlock[] } {
  const nextBlocks: NoteBlock[] = existingBlocks.map((b) => ({ ...b }));
  const deltas: BlockDelta[] = [];
  let maxParsedIndex = -1;
  for (const existing of nextBlocks) {
    const match = /^a(\d+)/.exec(existing.sortKey);
    if (match && match[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > maxParsedIndex) {
        maxParsedIndex = parsed;
      }
    }
  }
  let seq = Math.max(nextBlocks.length, maxParsedIndex + 1);
  const baseTime = Date.now();

  const nextSortKey = (): string => {
    let key = formatSortKey(seq);
    seq += 1;
    const tailKey = nextBlocks.at(-1)?.sortKey;
    if (tailKey !== undefined && key <= tailKey) {
      while (key <= tailKey && seq < 10_000) {
        key = formatSortKey(seq);
        seq += 1;
      }
      if (key <= tailKey) {
        key = `${tailKey}i`;
      }
    }
    return key;
  };

  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (!op) continue;
    const opStartMs = startAudioMs;
    const opEndMs = Math.max(startAudioMs + 1000, endAudioMs);

    switch (op.op) {
      case 'append_block': {
        const lastBlock = nextBlocks.at(-1);
        const block = makeNoteBlock({
          id: op.temp_id?.trim() || `blk_ai_${baseTime}_${idx}`,
          lectureId,
          sortKey: nextSortKey(),
          type: (op.type ?? 'paragraph') as BlockType,
          contentMd: op.content_md ?? '',
          codeLang: op.code_lang ?? null,
          calloutKind: (op.callout_kind ?? null) as CalloutKind | null,
          audioStartMs: opStartMs,
          audioEndMs: opEndMs,
          status: 'draft',
          revision: 1,
          updatedAt: baseTime + idx,
        });
        nextBlocks.push(block);
        deltas.push({
          type: 'insert',
          block,
          afterBlockId: lastBlock?.id ?? null,
        });
        break;
      }

      case 'insert_after': {
        const afterId = op.after_id ?? null;
        const anchorIdx = afterId
          ? nextBlocks.findIndex((b) => b.id === afterId)
          : -1;
        const sortKey =
          anchorIdx >= 0 && anchorIdx + 1 < nextBlocks.length
            ? midpointSortKey(
                nextBlocks[anchorIdx]!.sortKey,
                nextBlocks[anchorIdx + 1]!.sortKey,
              )
            : nextSortKey();
        const block = makeNoteBlock({
          id: op.temp_id?.trim() || `blk_ai_${baseTime}_${idx}`,
          lectureId,
          sortKey,
          type: (op.type ?? 'paragraph') as BlockType,
          contentMd: op.content_md ?? '',
          codeLang: op.code_lang ?? null,
          calloutKind: (op.callout_kind ?? null) as CalloutKind | null,
          audioStartMs: opStartMs,
          audioEndMs: opEndMs,
          status: 'draft',
          revision: 1,
          updatedAt: baseTime + idx,
        });
        if (anchorIdx >= 0) {
          nextBlocks.splice(anchorIdx + 1, 0, block);
        } else {
          nextBlocks.push(block);
        }
        deltas.push({
          type: 'insert',
          block,
          afterBlockId: afterId,
        });
        break;
      }

      case 'append_lines': {
        const targetIdx = nextBlocks.findIndex((b) => b.id === op.target_id);
        const existing = targetIdx >= 0 ? nextBlocks[targetIdx] : undefined;
        if (existing) {
          const updated: NoteBlock = {
            ...existing,
            contentMd: existing.contentMd
              ? `${existing.contentMd}\n${op.content_md ?? ''}`
              : (op.content_md ?? ''),
            audioEndMs: opEndMs,
            revision: existing.revision + 1,
            updatedAt: baseTime + idx,
          };
          nextBlocks[targetIdx] = updated;
          deltas.push({ type: 'update', block: updated });
        }
        break;
      }

      case 'update_block': {
        const targetIdx = nextBlocks.findIndex((b) => b.id === op.target_id);
        const existing = targetIdx >= 0 ? nextBlocks[targetIdx] : undefined;
        if (existing) {
          const updated: NoteBlock = {
            ...existing,
            type: ((op.replacement?.type ?? op.type) ?? existing.type) as BlockType,
            contentMd:
              op.replacement?.content_md ?? op.content_md ?? existing.contentMd,
            codeLang:
              op.replacement?.code_lang !== undefined
                ? op.replacement.code_lang
                : op.code_lang !== undefined
                  ? op.code_lang
                  : existing.codeLang,
            calloutKind: ((op.replacement?.callout_kind !== undefined
              ? op.replacement.callout_kind
              : op.callout_kind !== undefined
                ? op.callout_kind
                : existing.calloutKind) ?? null) as CalloutKind | null,
            audioEndMs: opEndMs,
            revision: existing.revision + 1,
            updatedAt: baseTime + idx,
          };
          nextBlocks[targetIdx] = updated;
          deltas.push({ type: 'update', block: updated });
        } else {
          const lastBlock = nextBlocks.at(-1);
          const block = makeNoteBlock({
            id: op.target_id?.trim() || `blk_ai_${baseTime}_${idx}`,
            lectureId,
            sortKey: nextSortKey(),
            type: ((op.replacement?.type ?? op.type) ?? 'paragraph') as BlockType,
            contentMd: op.replacement?.content_md ?? op.content_md ?? '',
            codeLang: op.replacement?.code_lang ?? op.code_lang ?? null,
            calloutKind: ((op.replacement?.callout_kind ?? op.callout_kind) ??
              null) as CalloutKind | null,
            audioStartMs: opStartMs,
            audioEndMs: opEndMs,
            status: 'draft',
            revision: 1,
            updatedAt: baseTime + idx,
          });
          nextBlocks.push(block);
          deltas.push({
            type: 'insert',
            block,
            afterBlockId: lastBlock?.id ?? null,
          });
        }
        break;
      }

      case 'retract_block': {
        const targetId = op.target_id?.trim() || '';
        if (!targetId) break;
        const targetIdx = nextBlocks.findIndex((b) => b.id === targetId);
        const existing = targetIdx >= 0 ? nextBlocks[targetIdx] : undefined;

        if (op.replacement) {
          const replacement = makeNoteBlock({
            id: op.temp_id?.trim() || `blk_rep_${baseTime}_${idx}`,
            lectureId,
            sortKey: existing?.sortKey ?? nextSortKey(),
            type: op.replacement.type as BlockType,
            contentMd: op.replacement.content_md,
            codeLang: op.replacement.code_lang ?? null,
            calloutKind: (op.replacement.callout_kind ?? null) as CalloutKind | null,
            audioStartMs: existing?.audioStartMs ?? opStartMs,
            audioEndMs: opEndMs,
            status: 'stable',
            revision: (existing?.revision ?? 0) + 1,
            updatedAt: baseTime + idx,
          });
          if (targetIdx >= 0) {
            nextBlocks.splice(targetIdx, 1, replacement);
          } else {
            nextBlocks.push(replacement);
          }
          deltas.push({
            type: 'replace',
            retractedBlockId: targetId,
            reason: op.reason ?? null,
            replacement,
          });
        } else {
          if (targetIdx >= 0) {
            nextBlocks.splice(targetIdx, 1);
          }
          deltas.push({
            type: 'retract',
            blockId: targetId,
            reason: op.reason ?? null,
            supersededBy: null,
          });
        }
        break;
      }
    }
  }

  return { deltas, nextBlocks };
}

export async function resolveScrollContainerSelector(page: Page): Promise<string> {
  return await page.evaluate(() => {
    for (const prev of document.querySelectorAll('[data-e2e-scroll-root]')) {
      prev.removeAttribute('data-e2e-scroll-root');
    }

    const prose = document.querySelector('.ProseMirror');
    let curr: HTMLElement | null = prose instanceof HTMLElement ? prose : null;

    while (curr && curr !== document.body && curr !== document.documentElement) {
      const style = getComputedStyle(curr);
      const overflowY = style.overflowY;
      const maxScroll = curr.scrollHeight - curr.clientHeight;
      if (
        maxScroll >= 40 &&
        (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay')
      ) {
        curr.setAttribute('data-e2e-scroll-root', 'true');
        return '[data-e2e-scroll-root="true"]';
      }
      curr = curr.parentElement;
    }

    const mainEl = document.querySelector('main');
    if (mainEl instanceof HTMLElement && mainEl.scrollHeight - mainEl.clientHeight >= 40) {
      mainEl.setAttribute('data-e2e-scroll-root', 'true');
      return '[data-e2e-scroll-root="true"]';
    }

    return 'main';
  });
}

export function makeLectureOverflowBlocks(
  lectureId: string,
  count = 18,
  prefix = 'blk',
): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  for (let i = 0; i < count; i++) {
    const id = `${prefix}_${String(i + 1).padStart(3, '0')}`;
    const startMs = i * 10_000;
    const endMs = startMs + 8_000;
    if (i === 0) {
      blocks.push(
        makeNoteBlock({
          id,
          lectureId,
          sortKey: formatSortKey(i),
          type: 'h1',
          contentMd: 'Algorithms and Data Structures Overview',
          audioStartMs: startMs,
          audioEndMs: endMs,
          status: 'stable',
        }),
      );
    } else if (i % 5 === 0) {
      blocks.push(
        makeNoteBlock({
          id,
          lectureId,
          sortKey: formatSortKey(i),
          type: 'h2',
          contentMd: `Section ${i / 5}: Asymptotic Analysis`,
          audioStartMs: startMs,
          audioEndMs: endMs,
          status: 'stable',
        }),
      );
    } else if (i === 7) {
      blocks.push(
        makeNoteBlock({
          id,
          lectureId,
          sortKey: formatSortKey(i),
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'int mid = low + (high - low) / 2;\nif (arr[mid] == target) return mid;',
          audioStartMs: startMs,
          audioEndMs: endMs,
          status: 'stable',
        }),
      );
    } else if (i === 11) {
      blocks.push(
        makeNoteBlock({
          id,
          lectureId,
          sortKey: formatSortKey(i),
          type: 'math',
          contentMd: 'T(n) = T(n / 2) + O(1) = O(\\log n)',
          audioStartMs: startMs,
          audioEndMs: endMs,
          status: 'stable',
        }),
      );
    } else {
      blocks.push(
        makeNoteBlock({
          id,
          lectureId,
          sortKey: formatSortKey(i),
          type: 'paragraph',
          contentMd: `Topic point ${i + 1}: Balanced search structures maintain logarithmic height across repeated insertions and lookups during lecture demonstration.`,
          audioStartMs: startMs,
          audioEndMs: endMs,
          status: i < count - 3 ? 'stable' : 'draft',
        }),
      );
    }
  }
  return blocks;
}
