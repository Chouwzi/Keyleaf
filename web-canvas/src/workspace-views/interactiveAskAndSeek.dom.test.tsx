// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserLiveHostLink,
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  type QaTurn,
} from '../bridge-client';
import { PcAudioPlayerController } from '../bridge-client/live-browser/pcAudioEngine';
import {
  deletePcAudioBlob,
  PcNotebookStore,
  savePcAudioBlob,
} from '../bridge-client/live-browser/pcStorage';
import {
  hasUntranslatedEnglishProse,
  type TutorChatMessage,
} from '../bridge-client/live-browser/pcTutorChat';
import type { NoteBlock, PlaybackProgress } from '../bridge-client/types';
import { AudioPlayerBar } from './AudioPlayerBar';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Step 2: Audio Seek / Jump & Scrubber Snap-Back Fixes', () => {
  it('uses Web Audio decoded AudioBuffer seeking so unindexed MediaRecorder WebM blobs jump to any second without snapping back to currentTime', async () => {
    vi.useFakeTimers();
    await savePcAudioBlob('lec_webm_seek', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }));

    // Simulate Chromium's unindexed MediaRecorder WebM <audio>: duration=Infinity and forward seeks snap back to 12s!
    class BrokenWebmAudioElement {
      src = '';
      playbackRate = 1;
      paused = false;
      duration = Number.POSITIVE_INFINITY;
      onended: (() => void) | null = null;
      private internalTime = 12;
      get currentTime() {
        return this.internalTime;
      }
      set currentTime(val: number) {
        // Unindexed WebM ignores forward seek > played buffer (12s)
        if (val <= 12) this.internalTime = val;
      }
      play = vi.fn().mockResolvedValue(undefined);
      pause = vi.fn(() => {
        this.paused = true;
      });
    }
    vi.stubGlobal('Audio', BrokenWebmAudioElement);

    let fakeCtxNowSec = 10;
    const startedOffsets: number[] = [];
    class FakeBufferAudioContext {
      state = 'running';
      destination = {};
      get currentTime() {
        return fakeCtxNowSec;
      }
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      decodeAudioData = vi.fn().mockResolvedValue({
        duration: 120,
        length: 120 * 16000,
        sampleRate: 16000,
        numberOfChannels: 1,
      });
      createAnalyser = vi.fn(() => ({
        fftSize: 128,
        smoothingTimeConstant: 0.74,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createMediaElementSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createBufferSource = vi.fn(() => {
        const node = {
          buffer: null as unknown,
          playbackRate: { value: 1 },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn((_when = 0, offset = 0) => {
            startedOffsets.push(offset);
          }),
          stop: vi.fn(),
        };
        return node;
      });
    }
    vi.stubGlobal('AudioContext', FakeBufferAudioContext);
    Object.defineProperty(window, 'AudioContext', {
      configurable: true,
      writable: true,
      value: FakeBufferAudioContext,
    });

    const emitted: PlaybackProgress[] = [];
    const player = new PcAudioPlayerController((p) => emitted.push({ ...p }));

    await player.seek('lec_webm_seek', 68_000, 120_000);
    expect(startedOffsets).toContain(68);
    expect(emitted.at(-1)?.positionMs).toBe(68_000);

    // Advance 0.5s of playback and let two 250ms progress ticks fire: MUST advance to ~68,500ms, NEVER snap back to 12,000ms!
    fakeCtxNowSec += 0.5;
    vi.advanceTimersByTime(500);
    expect(emitted.at(-1)?.positionMs).toBe(68_500);

    // Pause, then resume from 68.5s without losing position
    await player.togglePlayPause('lec_webm_seek', 'lec_webm_seek', 120_000);
    expect(emitted.at(-1)?.isPlaying).toBe(false);
    expect(emitted.at(-1)?.positionMs).toBe(68_500);

    await player.togglePlayPause('lec_webm_seek', 'lec_webm_seek', 120_000);
    expect(emitted.at(-1)?.isPlaying).toBe(true);
    expect(startedOffsets.at(-1)).toBeCloseTo(68.5, 2);

    player.cleanup();
    await deletePcAudioBlob('lec_webm_seek');
  });

  it('keeps AudioPlayerBar scrubber locked to user drag position while live playback ticks arrive and commits seek once on pointerup', () => {
    const onSeek = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderBar = (positionMs: number) => {
      act(() => {
        root!.render(
          <AudioPlayerBar
            playback={{
              lectureId: 'lec_drag',
              positionMs,
              durationMs: 100_000,
              isPlaying: true,
              speed: 1,
            }}
            onTogglePlayPause={vi.fn()}
            onSeek={onSeek}
            onChangeSpeed={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    };

    renderBar(15_000);
    const slider = container.querySelector('[role="slider"][aria-label="Audio position"]') as HTMLElement;
    const track = slider.firstElementChild as HTMLElement;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 12,
      right: 200,
      bottom: 12,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Begin dragging to 70% (clientX = 140 / 200 -> 70,000ms)
    act(() => {
      slider.dispatchEvent(new PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }));
      slider.dispatchEvent(new PointerEvent('pointermove', { clientX: 140, pointerId: 1, bubbles: true }));
    });
    expect(slider.getAttribute('aria-valuenow')).toBe('70000');
    expect(onSeek).not.toHaveBeenCalled();

    // Incoming 250ms playback tick at old 15,250ms MUST NOT yank the thumb back while user is still dragging!
    renderBar(15_250);
    expect(slider.getAttribute('aria-valuenow')).toBe('70000');

    // Releasing pointer commits the single seek to 70,000ms
    act(() => {
      slider.dispatchEvent(new PointerEvent('pointerup', { clientX: 140, pointerId: 1, bubbles: true }));
    });
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith('lec_drag', 70_000);
  });

  it('accounts for repeated speed changes and uses the latest marked segments', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    const onTogglePlayPause = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderBar = (
      isPlaying: boolean,
      speed = 1,
      segments = [10_000, 30_000],
      reviewInterruptKey = 0,
      isCompact = false,
    ) => {
      act(() => {
        root!.render(
          <AudioPlayerBar
            playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying, speed }}
            reviewSegments={segments}
            reviewInterruptKey={reviewInterruptKey}
            isCompact={isCompact}
            onTogglePlayPause={onTogglePlayPause}
            onSeek={onSeek}
            onChangeSpeed={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    };

    renderBar(false);
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    expect(onSeek).toHaveBeenCalledWith('lec_review', 10_000);
    expect(onTogglePlayPause).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(4_000));
    renderBar(true);
    act(() => vi.advanceTimersByTime(5_000));
    renderBar(true, 2, [5_000, 10_000, 40_000]);
    act(() => vi.advanceTimersByTime(2_000));
    renderBar(true, 0.5, [5_000, 10_000, 40_000]);
    act(() => vi.advanceTimersByTime(21_999));
    expect(onSeek).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    expect(onSeek).toHaveBeenCalledWith('lec_review', 40_000);

    renderBar(true, 2, [5_000, 10_000, 40_000], 0, true);
    expect(container!.querySelector('[data-layout="mobile-pill"]')).not.toBeNull();
    expect(container!.querySelector('[aria-label="Stop marked review clips"] svg')).toBeTruthy();
    act(() => {
      (container!.querySelector('[aria-label="Stop marked review clips"]') as HTMLButtonElement).click();
    });
    expect(onTogglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('keeps marked review running across a brief playback buffering pause', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderBar = (isPlaying: boolean) => {
      act(() => {
        root!.render(
          <AudioPlayerBar
            playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying, speed: 1 }}
            reviewSegments={[10_000, 30_000]}
            onTogglePlayPause={vi.fn()}
            onSeek={onSeek}
            onChangeSpeed={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    };

    renderBar(true);
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
      vi.advanceTimersByTime(3_000);
    });
    renderBar(false);
    act(() => vi.advanceTimersByTime(2_000));
    renderBar(true);
    act(() => vi.advanceTimersByTime(16_999));
    expect(onSeek).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    expect(onSeek).toHaveBeenCalledWith('lec_review', 30_000);
  });

  it('stops the marked review if playback never starts after seeking', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <AudioPlayerBar
          playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying: false, speed: 1 }}
          reviewSegments={[10_000, 30_000]}
          onTogglePlayPause={vi.fn()}
          onSeek={onSeek}
          onChangeSpeed={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
      vi.advanceTimersByTime(4_999);
    });
    expect(container!.querySelector('[aria-label="Stop marked review clips"]')).not.toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(container!.querySelector('[aria-label="Stop marked review clips"]')).toBeNull();
    expect(onSeek).toHaveBeenCalledTimes(1);
  });

  it('rewinds by five seconds without going below zero and interrupts marked review', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <AudioPlayerBar
          playback={{ lectureId: 'lec_review', positionMs: 3_000, durationMs: 100_000, isPlaying: true, speed: 1 }}
          reviewSegments={[10_000, 30_000]}
          onTogglePlayPause={vi.fn()}
          onSeek={onSeek}
          onChangeSpeed={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    expect(onSeek).toHaveBeenNthCalledWith(1, 'lec_review', 10_000);

    act(() => {
      (container!.querySelector('[aria-label="Rewind 5 seconds"]') as HTMLButtonElement).click();
    });
    expect(onSeek).toHaveBeenNthCalledWith(2, 'lec_review', 0);
    act(() => vi.advanceTimersByTime(20_000));
    expect(onSeek).toHaveBeenCalledTimes(2);

    act(() => {
      root!.render(
        <AudioPlayerBar
          playback={{ lectureId: 'lec_review', positionMs: 12_000, durationMs: 100_000, isPlaying: true, speed: 1 }}
          reviewSegments={[10_000, 30_000]}
          onTogglePlayPause={vi.fn()}
          onSeek={onSeek}
          onChangeSpeed={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    act(() => {
      (container!.querySelector('[aria-label="Rewind 5 seconds"]') as HTMLButtonElement).click();
    });
    expect(onSeek).toHaveBeenNthCalledWith(3, 'lec_review', 7_000);
  });

  it('offers both slower custom playback speeds', () => {
    const onChangeSpeed = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <AudioPlayerBar
          playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying: false, speed: 1 }}
          reviewSegments={[10_000]}
          onTogglePlayPause={vi.fn()}
          onSeek={vi.fn()}
          onChangeSpeed={onChangeSpeed}
          onClose={vi.fn()}
        />,
      );
    });

    for (const [label, speed] of [['0.5x', 0.5], ['0.75x', 0.75]] as const) {
      act(() => {
        (container!.querySelector('[aria-label="Playback speed"]') as HTMLButtonElement).click();
      });
      const option = Array.from(document.body.querySelectorAll('[role="option"]')).find(
        (element) => element.textContent?.trim() === label,
      ) as HTMLButtonElement;
      expect(option).toBeDefined();
      act(() => option.click());
      expect(onChangeSpeed).toHaveBeenLastCalledWith(speed);
    }
  });

  it('cancels the marked review when the audio player closes', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    const onClose = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <AudioPlayerBar
          playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying: true, speed: 1 }}
          reviewSegments={[10_000, 30_000]}
          onTogglePlayPause={vi.fn()}
          onSeek={onSeek}
          onChangeSpeed={vi.fn()}
          onClose={onClose}
        />,
      );
    });

    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
      (container!.querySelector('[aria-label="Close audio player"]') as HTMLButtonElement).click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(20_000));
    expect(onSeek).toHaveBeenCalledTimes(1);
  });

  it('stops the sequence on an external seek or host pause', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderBar = (isPlaying: boolean, reviewInterruptKey = 0) => {
      act(() => {
        root!.render(
          <AudioPlayerBar
            playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying, speed: 1 }}
            reviewSegments={[10_000, 30_000]}
            reviewInterruptKey={reviewInterruptKey}
            onTogglePlayPause={vi.fn()}
            onSeek={onSeek}
            onChangeSpeed={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    };

    renderBar(true);
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    renderBar(true, 1);
    act(() => vi.advanceTimersByTime(20_000));
    expect(onSeek).toHaveBeenCalledTimes(1);

    renderBar(true);
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    act(() => vi.advanceTimersByTime(1_000));
    renderBar(false);
    act(() => vi.advanceTimersByTime(20_000));
    expect(onSeek).toHaveBeenCalledTimes(2);
    expect(container!.querySelector('[aria-label="Stop marked review clips"]')).toBeNull();
  });

  it('pauses when stopped manually during playback and when the marked sequence finishes', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    const onTogglePlayPause = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderBar = (segments: number[]) => {
      act(() => {
        root!.render(
          <AudioPlayerBar
            playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying: true, speed: 1 }}
            reviewSegments={segments}
            onTogglePlayPause={onTogglePlayPause}
            onSeek={onSeek}
            onChangeSpeed={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    };

    renderBar([10_000, 30_000]);
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    act(() => {
      (container!.querySelector('[aria-label="Stop marked review clips"]') as HTMLButtonElement).click();
    });
    expect(onTogglePlayPause).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(20_000));
    expect(onSeek).toHaveBeenCalledTimes(1);

    renderBar([10_000]);
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    act(() => vi.advanceTimersByTime(20_000));
    expect(onTogglePlayPause).toHaveBeenCalledTimes(2);
  });

  it('uses the latest playback callbacks throughout a marked-review sequence', () => {
    vi.useFakeTimers();
    const firstSeek = vi.fn();
    const latestSeek = vi.fn();
    const firstToggle = vi.fn();
    const latestToggle = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderBar = (onSeek: typeof firstSeek, onTogglePlayPause: typeof firstToggle) => {
      act(() => {
        root!.render(
          <AudioPlayerBar
            playback={{ lectureId: 'lec_review', positionMs: 0, durationMs: 100_000, isPlaying: true, speed: 1 }}
            reviewSegments={[10_000]}
            onTogglePlayPause={onTogglePlayPause}
            onSeek={onSeek}
            onChangeSpeed={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    };

    renderBar(firstSeek, firstToggle);
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    renderBar(latestSeek, latestToggle);
    act(() => vi.advanceTimersByTime(20_000));

    expect(firstSeek).toHaveBeenCalledWith('lec_review', 10_000);
    expect(latestSeek).not.toHaveBeenCalled();
    expect(firstToggle).not.toHaveBeenCalled();
    expect(latestToggle).toHaveBeenCalledWith('lec_review');
  });

  it('cancels pending marked-review timers when the playback lecture changes', () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderBar = (lectureId: string) => {
      act(() => {
        root!.render(
          <AudioPlayerBar
            playback={{ lectureId, positionMs: 0, durationMs: 100_000, isPlaying: true, speed: 1 }}
            reviewSegments={[10_000, 30_000]}
            onTogglePlayPause={vi.fn()}
            onSeek={onSeek}
            onChangeSpeed={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    };

    renderBar('lec_old');
    act(() => {
      (container!.querySelector('[aria-label="Play marked review clips"]') as HTMLButtonElement).click();
    });
    renderBar('lec_new');
    act(() => vi.advanceTimersByTime(20_000));
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith('lec_old', 10_000);
  });
});

function makeMemStore(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('Step 3: Interactive Ask Co-Editor (Direct Note Editing + 1-Click Undo)', () => {
  it('applies AI note edits (translate, update, insert, retract) directly onto session blocks including user_locked blocks and supports 1-click Undo', async () => {
    const storage = makeMemStore();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB', glossaryHint: 'AVL tree' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'AVL Lecture');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 180_000 });

    const seedBlocks: NoteBlock[] = [
      {
        id: 'b_h2',
        lectureId: lecture.id,
        sortKey: 'a0001',
        type: 'h2',
        contentMd: 'AVL Tree Balance Factor',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 68_000,
        audioEndMs: 90_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 100,
      },
      {
        id: 'b_locked',
        lectureId: lecture.id,
        sortKey: 'a0002',
        type: 'callout',
        contentMd: 'Every node keeps height difference at most 1.',
        codeLang: null,
        calloutKind: 'definition',
        audioStartMs: 92_000,
        audioEndMs: 120_000,
        status: 'user_locked',
        supersededBy: null,
        revision: 2,
        updatedAt: 200,
      },
      {
        id: 'b_noise',
        lectureId: lecture.id,
        sortKey: 'a0003',
        type: 'bullet',
        contentMd: 'Host reminder: please mute microphones.',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 125_000,
        audioEndMs: 130_000,
        status: 'draft',
        supersededBy: null,
        revision: 1,
        updatedAt: 300,
      },
    ];
    store.setBlocks(lecture.id, seedBlocks);

    let capturedMessages: readonly TutorChatMessage[] = [];
    const link = new BrowserLiveHostLink({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockImplementation(async (_s, msgs: readonly TutorChatMessage[]) => {
          capturedMessages = msgs;
          return {
            answerMd: JSON.stringify({
              reply_md: 'Đã dịch toàn bộ bài sang tiếng Việt, thêm ví dụ và xóa câu nhắc tắt mic [01:08].',
              edit_summary: 'Translated notes to Vietnamese',
              ops: [
                {
                  op: 'update_block',
                  target_id: 'b_h2',
                  type: 'h2',
                  content_md: 'Hệ số cân bằng cây AVL',
                },
                {
                  op: 'update_block',
                  target_id: 'b_locked',
                  type: 'callout',
                  callout_kind: 'definition',
                  content_md: 'Mỗi nút giữ độ chênh lệch chiều cao tối đa là 1.',
                },
                {
                  op: 'insert_after',
                  after_id: 'b_locked',
                  type: 'bullet',
                  content_md: '**Ví dụ:** Cây lệch trái-trái được cân bằng bằng 1 phép xoay phải $O(1)$.',
                },
                {
                  op: 'retract_block',
                  target_id: 'b_noise',
                },
              ],
            }),
            latencyMs: 95,
          };
        }),
      },
    });

    const runtime = createHostRuntime(link);
    runtime.start();

    // System prompt must expose block IDs so AI can target exact blocks
    const askReply = await runtime.submit<'notebook.runAssistant', { qaTurns?: QaTurn[] }>(
      'notebook.runAssistant',
      {
        action: 'ask',
        lectureId: lecture.id,
        question: 'Dịch toàn bộ bài sang tiếng Việt, thêm 1 ví dụ ngắn và xóa dòng nhắc tắt mic.',
      },
    );
    expect(askReply.ok).toBe(true);
    const turns = askReply.ok ? (askReply.data?.qaTurns ?? []) : [];
    expect(capturedMessages[0]!.content).toContain('b_h2');
    expect(capturedMessages[0]!.content).toContain('b_locked');

    // Assistant turn shows clean reply + appliedEdit metadata (no raw JSON leaked)
    const assistantTurn = turns.at(-1)!;
    expect(assistantTurn.contentMd).toBe(
      'Đã dịch toàn bộ bài sang tiếng Việt, thêm ví dụ và xóa câu nhắc tắt mic [01:08].',
    );
    expect(assistantTurn.appliedEdit).toBeDefined();
    expect(assistantTurn.appliedEdit?.changedCount).toBe(4);
    expect(assistantTurn.appliedEdit?.undone).toBe(false);

    // Live blocks on the runtime immediately reflect all 4 edits (including b_locked!)
    const updatedBlocks = runtime.read().document.blocks;
    expect(updatedBlocks).toHaveLength(3);
    expect(updatedBlocks[0]!.contentMd).toBe('Hệ số cân bằng cây AVL');
    expect(updatedBlocks[1]!.contentMd).toBe('Mỗi nút giữ độ chênh lệch chiều cao tối đa là 1.');
    expect(updatedBlocks[2]!.contentMd).toContain('Cây lệch trái-trái');
    expect(updatedBlocks.some((b) => b.id === 'b_noise')).toBe(false);

    // 1-click Undo restores the exact pre-edit blocks and marks appliedEdit.undone = true
    const undoReply = await runtime.submit<'notebook.runAssistant', { undone?: boolean }>(
      'notebook.runAssistant',
      {
        action: 'undoQa',
        lectureId: lecture.id,
        actionId: assistantTurn.appliedEdit!.actionId,
      },
    );
    expect(undoReply.ok && undoReply.data?.undone).toBe(true);
    const restoredBlocks = runtime.read().document.blocks;
    expect(restoredBlocks).toHaveLength(3);
    expect(restoredBlocks[0]!.contentMd).toBe('AVL Tree Balance Factor');
    expect(restoredBlocks[1]!.contentMd).toBe('Every node keeps height difference at most 1.');
    expect(restoredBlocks[2]!.contentMd).toBe('Host reminder: please mute microphones.');
    expect(runtime.read().document.qaTurns.at(-1)?.appliedEdit?.undone).toBe(true);

    runtime.dispose();
  });

  it('renders interactive note-editing starter and Undo button in LectureAssistantPanel on Desktop Studio', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => {
        const m = query.match(/min-width:\s*(\d+)px/);
        const threshold = m ? Number(m[1]) : 0;
        return {
          matches: 1440 >= threshold,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        };
      }),
    });

    const link = new InMemoryHostLink({
      targetWindow: window,
      autoInstallHook: false,
      seedDemo: true,
    });
    const runtime = createHostRuntime(link);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <HostRuntimeProvider runtime={runtime}>
          <WorkspaceShell />
        </HostRuntimeProvider>,
      );
    });
    const beforeFirstBlock = runtime.read().document.blocks[0]?.contentMd;
    expect(beforeFirstBlock).toBeTruthy();

    const rail = container.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    const askTab = rail.querySelector(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Ask"]',
    ) as HTMLButtonElement;
    expect(askTab).not.toBeNull();
    act(() => {
      askTab.click();
    });

    // Zero hardcoded starter chips; submit a Vietnamese translation request directly
    expect(rail.querySelectorAll('[data-testid="ask-dynamic-suggestion"]')).toHaveLength(0);
    const askInput = rail.querySelector<HTMLInputElement>(
      'input[placeholder="Ask a question about this session..."]',
    );
    expect(askInput).not.toBeNull();
    const sendBtn = rail.querySelector<HTMLButtonElement>('button[aria-label="Send question"]');
    expect(sendBtn).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(askInput!, 'Translate all notes to Vietnamese');
      askInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      sendBtn!.click();
    });

    // Notes changed directly on runtime & Undo button is visible inside Ask panel
    expect(runtime.read().document.blocks[0]?.contentMd).not.toBe(beforeFirstBlock);
    const undoBtn = Array.from(rail.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Undo',
    );
    expect(undoBtn).toBeDefined();

    act(() => {
      undoBtn!.click();
    });
    expect(runtime.read().document.blocks[0]?.contentMd).toBe(beforeFirstBlock);
    expect(rail.textContent).toContain('Restored previous notes');

    runtime.dispose();
  });

  it('translates 100% of blocks across >20,000-char multi-batch sessions including mixed Vietnamese+English blocks and [id=...] target_ids', async () => {
    const storage = makeMemStore();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'Math PhD', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Long Interview');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 900_000 });

    // 19 long blocks (~18,500 chars > old 16,000 char cutoff) + block #20 = exact mixed Vi+En block from user screenshot
    const longBlocks: NoteBlock[] = [
      ...Array.from({ length: 19 }, (_, idx): NoteBlock => ({
        id: `blk_long_${idx + 1}`,
        lectureId: lecture.id,
        sortKey: `a${String(idx + 1).padStart(4, '0')}`,
        type: 'paragraph',
        contentMd: `Section ${idx + 1}: ${'Detailed English explanation of mathematical research, proofs, and problem solving strategies. '.repeat(11)}`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: idx * 30_000,
        audioEndMs: (idx + 1) * 30_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 100 + idx,
      })),
      {
        id: 'blk_phd_tail',
        lectureId: lecture.id,
        sortKey: 'a0020',
        type: 'paragraph',
        contentMd: [
          '**Câu hỏi:** Bạn có lời khuyên nào dành cho những người muốn theo học ngành Toán hoặc chương trình Tiến sĩ (PhD) không?',
          '',
          '**Lời khuyên:**',
          '- Think carefully before stepping into this field.',
          '- Consider how AI will affect this area, as that is currently the biggest concern of the entire community.',
          "- AI's impact is a major shock, and people are still trying to figure things out.",
          '',
          '**Post-Graduation Plan:** Industry (over academia).',
        ].join('\n'),
        codeLang: null,
        calloutKind: null,
        audioStartMs: 580_000,
        audioEndMs: 610_000,
        status: 'stable',
        supersededBy: null,
        revision: 2,
        updatedAt: 300,
      },
    ];
    store.setBlocks(lecture.id, longBlocks);

    let callCount = 0;
    const link = new BrowserLiveHostLink({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockImplementation(async (_s, msgs: readonly TutorChatMessage[]) => {
          callCount += 1;
          const sys = msgs[0]!.content;
          // Extract block IDs present in this batch prompt
          const idsInPrompt = Array.from(sys.matchAll(/"id":"(blk_[^"]+)"|\[id=(blk_[^\]]+)\]/g)).map(
            (m) => m[1] ?? m[2]!,
          );
          // Simulate lazy LLM on batch 2 skipping blk_phd_tail on its first pass until residual retry specifically asks for it!
          const isResidualRetry = /remaining untranslated|chưa được dịch|every remaining/i.test(
            msgs.at(-1)!.content + '\n' + sys,
          );
          const ops = idsInPrompt
            .filter((id) => isResidualRetry || id !== 'blk_phd_tail')
            .map((id) => ({
              op: 'update_block',
              // Also exercise [id=...] wrapper tolerance
              target_id: id === 'blk_long_1' ? `[id=${id}]` : id,
              type: 'paragraph',
              content_md:
                id === 'blk_phd_tail'
                  ? '**Câu hỏi:** Bạn có lời khuyên nào không?\n\n**Lời khuyên:**\n- Suy nghĩ thật kỹ trước khi bước vào lĩnh vực này.\n- Cân nhắc tác động của AI đối với toàn cộng đồng.\n\n**Kế hoạch sau tốt nghiệp:** Làm việc trong doanh nghiệp (thay vì học thuật).'
                  : `Phần ${id}: Giải thích chi tiết bằng tiếng Việt về nghiên cứu Toán học.`,
            }));
          return {
            answerMd: JSON.stringify({
              reply_md: 'Đã dịch toàn bộ ghi chú sang tiếng Việt.',
              edit_summary: 'Đã dịch toàn bộ ghi chú sang tiếng Việt',
              ops,
            }),
            latencyMs: 50,
          };
        }),
      },
    });

    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('notebook.runAssistant', {
      action: 'ask',
      lectureId: lecture.id,
      question: 'Dịch hết sang tiếng Việt',
    });
    expect(callCount).toBeGreaterThanOrEqual(2);

    const afterBlocks = runtime.read().document.blocks;
    expect(afterBlocks).toHaveLength(20);
    expect(afterBlocks[0]!.contentMd).toContain('Giải thích chi tiết bằng tiếng Việt');
    const tail = afterBlocks.find((b) => b.id === 'blk_phd_tail')!;
    expect(tail.contentMd).toContain('Suy nghĩ thật kỹ trước khi bước vào lĩnh vực này');
    expect(tail.contentMd).not.toContain('Think carefully before stepping into this field');
    expect(tail.contentMd).not.toContain('Post-Graduation Plan');

    // Single 1-click Undo restores all 20 blocks across all batches!
    const actionId = runtime.read().document.qaTurns.at(-1)!.appliedEdit!.actionId;
    await runtime.submit('notebook.runAssistant', {
      action: 'undoQa',
      lectureId: lecture.id,
      actionId,
    });
    expect(
      runtime.read().document.blocks.find((b) => b.id === 'blk_phd_tail')!.contentMd,
    ).toContain('Think carefully before stepping into this field');

    runtime.dispose();
  });

  it('updates LivingEditor DOM immediately when Ask translates notes even while user is in Edit mode', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => {
        const m = query.match(/min-width:\s*(\d+)px/);
        const threshold = m ? Number(m[1]) : 0;
        return {
          matches: 1440 >= threshold,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        };
      }),
    });

    const link = new InMemoryHostLink({
      targetWindow: window,
      autoInstallHook: false,
      seedDemo: true,
    });
    const runtime = createHostRuntime(link);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <HostRuntimeProvider runtime={runtime}>
          <WorkspaceShell />
        </HostRuntimeProvider>,
      );
    });

    // Switch Note mode from Read -> Edit BEFORE running Ask translation!
    const editToggleBtn = container.querySelector(
      '[data-testid="edit-notes-toggle"]',
    ) as HTMLButtonElement;
    expect(editToggleBtn).not.toBeNull();
    act(() => {
      editToggleBtn.click();
    });

    // Entering Edit mode keeps the right StudioRail open (#136) and hides the duplicate RecorderPill (#135).
    // Collapse StudioRail to verify the 1-tap Ask AI popover on the edge RecorderPill while editing.
    const railToggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="top-studio-rail-toggle"]',
    );
    expect(railToggleBtn).not.toBeNull();
    act(() => {
      railToggleBtn!.click();
    });
    const askPillBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="recorder-pill-ask-ai"]',
    );
    expect(askPillBtn).not.toBeNull();
    act(() => {
      askPillBtn!.click();
    });
    const askPopover = document.body.querySelector<HTMLElement>('[data-testid="desktop-ask-popover"]');
    expect(askPopover).not.toBeNull();
    const askInput = askPopover!.querySelector<HTMLInputElement>(
      'input[placeholder="Ask a question about this session..."]',
    );
    expect(askInput).not.toBeNull();
    const sendBtn = askPopover!.querySelector<HTMLButtonElement>('button[aria-label="Send question"]');
    expect(sendBtn).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(askInput!, 'Translate all notes to Vietnamese');
      askInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      sendBtn!.click();
    });

    const prose = container.querySelector('.ProseMirror') as HTMLElement;
    expect(prose.textContent).toContain('Bản dịch tiếng Việt');

    runtime.dispose();
  });

  it('still runs residual English sweep when note is already 90% Vietnamese and pass 1 emits 0 ops on a mixed Vi+En block', async () => {
    expect(hasUntranslatedEnglishProse('Advice to prospective PhD students')).toBe(true);
    expect(hasUntranslatedEnglishProse('Impact of AI on mathematics research')).toBe(true);
    expect(
      hasUntranslatedEnglishProse(
        'Ứng dụng của Machine Learning và Gradient Descent trong bài toán tối ưu hóa.',
      ),
    ).toBe(false);

    const storage = makeMemStore();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'Toán học', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Phỏng vấn Tiến sĩ');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 180_000 });

    store.setBlocks(lecture.id, [
      {
        id: 'blk_vi_1',
        lectureId: lecture.id,
        sortKey: 'a0001',
        type: 'h2',
        contentMd: 'Lời khuyên khi theo đuổi bậc Tiến sĩ (PhD) ngành Toán',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 68_000,
        audioEndMs: 70_000,
        status: 'stable',
        supersededBy: null,
        revision: 2,
        updatedAt: 100,
      },
      {
        id: 'blk_mixed_0108',
        lectureId: lecture.id,
        sortKey: 'a0002',
        type: 'paragraph',
        contentMd: [
          '**Câu hỏi:** Bạn có lời khuyên nào dành cho những người muốn theo học ngành Toán hoặc chương trình Tiến sĩ (PhD) không?',
          '',
          '**Lời khuyên:**',
          '- Think carefully before stepping into this field.',
          '- Consider how AI will affect this area, as that is currently the biggest concern of the entire community.',
          "- AI's impact is a major shock, and people are still trying to figure things out.",
          '',
          '**Post-Graduation Plan:** Industry (over academia).',
        ].join('\n'),
        codeLang: null,
        calloutKind: null,
        audioStartMs: 68_000,
        audioEndMs: 95_000,
        status: 'stable',
        supersededBy: null,
        revision: 2,
        updatedAt: 200,
      },
    ]);

    let callIdx = 0;
    const link = new BrowserLiveHostLink({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockImplementation(async () => {
          callIdx += 1;
          if (callIdx === 1) {
            return {
              answerMd: JSON.stringify({
                reply_md: 'Ghi chú đã được dịch sang tiếng Việt.',
                ops: [],
              }),
              latencyMs: 30,
            };
          }
          return {
            answerMd: JSON.stringify({
              reply_md: 'Đã dịch nốt phần tiếng Anh còn sót sang tiếng Việt.',
              edit_summary: 'Đã dịch phần tiếng Anh còn sót',
              ops: [
                {
                  op: 'update_block',
                  target_id: 'blk_mixed_0108',
                  type: 'paragraph',
                  content_md: [
                    '**Câu hỏi:** Bạn có lời khuyên nào dành cho những người muốn theo học ngành Toán hoặc chương trình Tiến sĩ (PhD) không?',
                    '',
                    '**Lời khuyên:**',
                    '- Hãy suy nghĩ thật kỹ trước khi bước chân vào lĩnh vực này.',
                    '- Cân nhắc cách AI sẽ ảnh hưởng đến lĩnh vực này, vì đây là mối quan tâm lớn nhất của cả cộng đồng.',
                    '- Tác động của AI là một cú sốc lớn, và mọi người vẫn đang tìm hướng đi.',
                    '',
                    '**Kế hoạch sau tốt nghiệp:** Làm việc trong doanh nghiệp (thay vì học thuật).',
                  ].join('\n'),
                },
              ],
            }),
            latencyMs: 40,
          };
        }),
      },
    });

    const runtime = createHostRuntime(link);
    runtime.start();

    const reply = await runtime.submit<'notebook.runAssistant', { qaTurns?: QaTurn[] }>(
      'notebook.runAssistant',
      {
        action: 'ask',
        lectureId: lecture.id,
        question: 'Dịch hết',
      },
    );
    expect(reply.ok).toBe(true);
    const turns = reply.ok ? (reply.data?.qaTurns ?? []) : [];
    expect(callIdx).toBe(2);
    expect(turns.at(-1)!.appliedEdit?.changedCount).toBe(1);
    expect(turns.at(-1)!.contentMd).toBe('Đã dịch nốt phần tiếng Anh còn sót sang tiếng Việt.');
    const fixed = runtime.read().document.blocks.find((b) => b.id === 'blk_mixed_0108')!;
    expect(fixed.contentMd).toContain('Hãy suy nghĩ thật kỹ');
    expect(fixed.contentMd).not.toContain('Think carefully');

    runtime.dispose();
  });
});
