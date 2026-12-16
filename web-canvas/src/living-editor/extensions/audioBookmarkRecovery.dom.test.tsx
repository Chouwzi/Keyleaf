// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NoteBlock } from '../../bridge-client/types';
import { I18nProvider, LANGUAGE_STORAGE_KEY } from '../../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import {
  computeOutageFoldMap,
  type AudioRecoveryView,
} from '../../shared/audioRecoveryTypes';
import { ToastProvider } from '../../ui-primitives';
import {
  CanvasAudioRecoveryPill,
  RecoveredNotesChip,
  StudioRailAudioRecoveryRow,
} from '../../workspace-views/AudioRecoveryStrip';
import { ConfirmDialogs } from '../../workspace-views/ConfirmDialogs';
import { LivingEditor } from '../LivingEditor';
import { ScrollAnchorController } from '../scroll/scrollAnchor';

let mountedContainer: HTMLDivElement | null = null;
let mountedRoot: Root | null = null;

function mountUi(node: React.ReactNode, language: 'en' | 'vi' = 'vi') {
  window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(
      <I18nProvider>
        <ToastProvider>{node}</ToastProvider>
      </I18nProvider>,
    );
  });
  return mountedContainer;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en');
});

function makeBookmark(id: string, sortKey: string, startMs: number, endMs: number): NoteBlock {
  return {
    id,
    lectureId: 'lec_1',
    sortKey,
    type: 'audio_bookmark',
    contentMd: 'Audio clip',
    codeLang: null,
    calloutKind: null,
    audioStartMs: startMs,
    audioEndMs: endMs,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
  };
}

function makeRecoveryView(
  id: string,
  startMs: number,
  endMs: number,
  overrides: Partial<AudioRecoveryView> = {},
): AudioRecoveryView {
  return {
    bookmarkBlockId: id,
    lectureId: 'lec_1',
    startMs,
    endMs,
    state: 'queued',
    failureCategory: 'rate_limited',
    lastErrorMessage: 'Service was busy',
    openSettingsSuggested: false,
    hasAudio: true,
    autoAttemptCount: 0,
    totalAttemptCount: 0,
    nextAutoRetryAtMs: 1_700_000_010_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('AudioBookmark recovery UI, outage folding, and ScrollAnchor stability', () => {
  it('folds >= 3 consecutive recoverable clips into ONE expandable outage card and unfolds in Edit mode or when < 3 remain', async () => {
    const bm1 = makeBookmark('bm_1308', 'B', 788_000, 809_000);
    const bm2 = makeBookmark('bm_1329', 'C', 809_000, 831_000);
    const bm3 = makeBookmark('bm_1351', 'D', 831_000, 852_000);
    const afterNote: NoteBlock = {
      id: 'blk_1434',
      lectureId: 'lec_1',
      sortKey: 'E',
      type: 'h2',
      contentMd: 'Chiến lược chuẩn bị phỏng vấn thuật toán',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 874_000,
      audioEndMs: 890_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1_700_000_000_000,
    };

    const recoveryMap: Record<string, AudioRecoveryView> = {
      bm_1308: makeRecoveryView('bm_1308', 788_000, 809_000, { state: 'queued' }),
      bm_1329: makeRecoveryView('bm_1329', 809_000, 831_000, { state: 'queued' }),
      bm_1351: makeRecoveryView('bm_1351', 831_000, 852_000, { state: 'queued' }),
    };

    // Pure fold helper check
    const foldLive = computeOutageFoldMap([bm1, bm2, bm3, afterNote], recoveryMap, false);
    expect(foldLive.get('bm_1308')?.role).toBe('lead');
    expect(foldLive.get('bm_1329')?.role).toBe('follower');
    expect(foldLive.get('bm_1351')?.role).toBe('follower');
    expect(computeOutageFoldMap([bm1, bm2, bm3, afterNote], recoveryMap, true).size).toBe(0);
    expect(computeOutageFoldMap([bm1, bm2, afterNote], recoveryMap, false).size).toBe(0);

    const onRetryAll = vi.fn();
    const container = mountUi(
      <LivingEditor
        lectureId="lec_1"
        revision={1}
        blocks={[bm1, bm2, bm3, afterNote]}
        mode="live"
        theme="light"
        activePlaybackMs={null}
        highlightedBlockId={null}
        onSeekAudio={vi.fn()}
        audioRecoveryByBlockId={recoveryMap}
        onRetryAudioClip={vi.fn()}
        onRetryLectureAudioClips={onRetryAll}
        onDismissAudioClip={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
      'vi',
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="audio-outage-group"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-outage-folded="true"]')).toHaveLength(2);
    });

    const groupCard = container.querySelector('[data-testid="audio-outage-group"]')!;
    expect(groupCard.textContent).toContain('3 đoạn âm thanh chờ ghi chú');
    expect(groupCard.textContent).toContain('13:08');
    expect(groupCard.textContent).toContain('14:12');

    // Click Retry all on folded group
    const retryAllBtn = container.querySelector<HTMLButtonElement>('[data-testid="audio-outage-retry-all-btn"]')!;
    act(() => {
      retryAllBtn.click();
    });
    expect(onRetryAll).toHaveBeenCalledWith('lec_1');

    // Click Details to expand into individual cards
    const expandBtn = container.querySelector<HTMLButtonElement>('[data-testid="audio-outage-expand-btn"]')!;
    act(() => {
      expandBtn.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="audio-recovery-card"]')).toHaveLength(3);
    });
    expect(container.querySelector('[data-testid="audio-outage-collapse-btn"]')).not.toBeNull();

    // Switching to Edit mode automatically unfolds even without expanded state
    act(() => {
      mountedRoot!.render(
        <I18nProvider>
          <ToastProvider>
            <LivingEditor
              lectureId="lec_1"
              revision={1}
              blocks={[bm1, bm2, bm3, afterNote]}
              mode="edit"
              theme="light"
              activePlaybackMs={null}
              highlightedBlockId={null}
              onSeekAudio={vi.fn()}
              audioRecoveryByBlockId={recoveryMap}
              onRetryAudioClip={vi.fn()}
              onRetryLectureAudioClips={onRetryAll}
              onDismissAudioClip={vi.fn()}
              onOpenSettings={vi.fn()}
            />
          </ToastProvider>
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="audio-outage-group"]')).toBeNull();
      expect(container.querySelectorAll('[data-testid="audio-recovery-card"]')).toHaveLength(3);
    });
  });

  it('renders inline Retry + Dismiss on needs_attention and Settings as SOLE primary CTA on auth_config without needing Edit mode', async () => {
    const bmTransient = makeBookmark('bm_net', 'B', 65_000, 85_000);
    const bmAuth = makeBookmark('bm_auth', 'D', 120_000, 140_000);
    const divider: NoteBlock = {
      id: 'blk_mid',
      lectureId: 'lec_1',
      sortKey: 'C',
      type: 'paragraph',
      contentMd: 'Middle paragraph',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 90_000,
      audioEndMs: 110_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1_700_000_000_000,
    };

    const recoveryMap: Record<string, AudioRecoveryView> = {
      bm_net: makeRecoveryView('bm_net', 65_000, 85_000, {
        state: 'needs_attention',
        failureCategory: 'network',
        openSettingsSuggested: false,
      }),
      bm_auth: makeRecoveryView('bm_auth', 120_000, 140_000, {
        state: 'needs_attention',
        failureCategory: 'auth_config',
        openSettingsSuggested: true,
      }),
    };

    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    const onOpenSettings = vi.fn();

    const container = mountUi(
      <LivingEditor
        lectureId="lec_1"
        revision={1}
        blocks={[bmTransient, divider, bmAuth]}
        mode="live"
        theme="light"
        activePlaybackMs={null}
        highlightedBlockId={null}
        onSeekAudio={vi.fn()}
        audioRecoveryByBlockId={recoveryMap}
        onRetryAudioClip={onRetry}
        onDismissAudioClip={onDismiss}
        onOpenSettings={onOpenSettings}
      />,
      'vi',
    );

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="audio-recovery-card"]')).toHaveLength(2);
    });

    const netWrapper = container.querySelector('[data-block-id="bm_net"]')!;
    const netRetryBtn = netWrapper.querySelector<HTMLButtonElement>('[data-testid="audio-clip-retry-btn"]')!;
    const netDismissBtn = netWrapper.querySelector<HTMLButtonElement>('[data-testid="audio-clip-dismiss-btn"]')!;
    expect(netRetryBtn.textContent).toContain('Thử lại');
    expect(netWrapper.querySelector('[data-testid="audio-clip-settings-btn"]')).toBeNull();

    act(() => {
      netRetryBtn.click();
      netDismissBtn.click();
    });
    expect(onRetry).toHaveBeenCalledWith('lec_1', 'bm_net');
    expect(onDismiss).toHaveBeenCalledWith('lec_1', 'bm_net');

    // Auth card MUST show Cài đặt as SOLE primary CTA (NO Retry button!) + Dismiss
    const authWrapper = container.querySelector('[data-block-id="bm_auth"]')!;
    const authSettingsBtn = authWrapper.querySelector<HTMLButtonElement>('[data-testid="audio-clip-settings-btn"]')!;
    expect(authSettingsBtn.textContent).toContain('Cài đặt');
    expect(authWrapper.querySelector('[data-testid="audio-clip-retry-btn"]')).toBeNull();
    expect(authWrapper.querySelector('[data-testid="audio-clip-dismiss-btn"]')).not.toBeNull();

    act(() => {
      authSettingsBtn.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('preserves Safari/WebKit unpinned reading scroll position when blocks expand above the viewport', () => {
    const scrollEl = document.createElement('div');
    const aboveEl = document.createElement('div');
    aboveEl.setAttribute('data-block-id', 'bm_1308');
    const lowerEl = document.createElement('div');
    lowerEl.setAttribute('data-block-id', 'blk_1434');
    scrollEl.append(aboveEl, lowerEl);
    document.body.appendChild(scrollEl);

    let scrollTopVal = 400;
    Object.defineProperty(scrollEl, 'scrollTop', {
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = v;
      },
      configurable: true,
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scrollEl, 'clientHeight', { value: 600, configurable: true });

    scrollEl.getBoundingClientRect = () =>
      ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600 } as DOMRect);
    aboveEl.getBoundingClientRect = () =>
      ({ top: -120, bottom: -60, left: 0, right: 800, width: 800, height: 60 } as DOMRect);

    let lowerTop = 120;
    lowerEl.getBoundingClientRect = () =>
      ({ top: lowerTop, bottom: lowerTop + 80, left: 0, right: 800, width: 800, height: 80 } as DOMRect);

    const ctrl = new ScrollAnchorController({
      scrollElement: scrollEl,
      liveMode: true,
      onPinnedChange: vi.fn(),
    });
    ctrl.resetPinned(false);

    expect(ctrl.isBlockAboveViewport('bm_1308')).toBe(true);
    expect(ctrl.isBlockAboveViewport('blk_1434')).toBe(false);

    // Simulate bm_1308 expanding above viewport by +210px, pushing blk_1434 down from 120 -> 330
    ctrl.runPreservingViewportAnchor(() => {
      lowerTop = 330;
    }, new Set(['bm_1308']));

    // ScrollTop is synchronously compensated by +210px -> pixel-locked reading stability!
    expect(scrollTopVal).toBe(610);

    ctrl.dispose();
    scrollEl.remove();
  });

  it('renders calm Studio Rail determinate batch row, Canvas pill, RecoveredNotesChip, and Sign-Out warning dialog', () => {
    const recoveryByBlockId: Record<string, AudioRecoveryView> = {
      bm_1: makeRecoveryView('bm_1', 788_000, 809_000, { state: 'retrying' }),
      bm_2: makeRecoveryView('bm_2', 809_000, 831_000, { state: 'queued' }),
      bm_3: makeRecoveryView('bm_3', 831_000, 852_000, { state: 'queued' }),
    };

    const queuedOnlyByBlockId: Record<string, AudioRecoveryView> = {
      bm_1: makeRecoveryView('bm_1', 788_000, 809_000, { state: 'queued' }),
      bm_2: makeRecoveryView('bm_2', 809_000, 831_000, { state: 'queued' }),
      bm_3: makeRecoveryView('bm_3', 831_000, 852_000, { state: 'queued' }),
    };

    const onView = vi.fn();
    const onConfirmSignOut = vi.fn();

    const container = mountUi(
      <>
        <StudioRailAudioRecoveryRow
          lectureId="lec_1"
          recoveryByBlockId={recoveryByBlockId}
          batch={{
            active: true,
            lectureId: 'lec_1',
            completedCount: 0,
            totalCount: 3,
            currentBlockId: 'bm_1',
            paused: false,
          }}
          onRetryAll={vi.fn()}
          onPauseBatch={vi.fn()}
          onOpenSettings={vi.fn()}
        />
        <CanvasAudioRecoveryPill
          lectureId="lec_1"
          recoveryByBlockId={queuedOnlyByBlockId}
          batch={null}
          onRetryAll={vi.fn()}
          onJumpToBlock={vi.fn()}
          onOpenSettings={vi.fn()}
        />
        <RecoveredNotesChip
          startMs={788_000}
          endMs={831_000}
          targetBlockId="blk_recovered_1"
          onView={onView}
          onDismiss={vi.fn()}
        />
        <ConfirmDialogs
          dialog={{ type: 'sign-out-pending-audio', pendingCount: 3 }}
          onCancel={vi.fn()}
          onConfirmEndLecture={vi.fn()}
          onConfirmDeleteLecture={vi.fn()}
          onConfirmDeleteCourse={vi.fn()}
          onConfirmSignOut={onConfirmSignOut}
        />
      </>,
      'vi',
    );

    expect(container.querySelector('[data-testid="studio-rail-audio-recovery-row"]')?.textContent).toContain(
      'Đang bổ sung 1/3 đoạn...',
    );
    expect(container.querySelector('[data-testid="canvas-audio-recovery-pill"]')?.textContent).toContain(
      '3 đoạn âm thanh chờ ghi chú',
    );
    const chip = container.querySelector('[data-testid="recovered-notes-chip"]')!;
    expect(chip.textContent).toContain('Đã bổ sung ghi chú 13:08–13:51');
    act(() => {
      chip.querySelector<HTMLButtonElement>('[data-testid="recovered-notes-chip-view-btn"]')!.click();
    });
    expect(onView).toHaveBeenCalledWith('blk_recovered_1');

    // Sign-out confirmation warning shows calm 1-line pending audio warning
    expect(document.body.textContent).toContain('Còn 3 đoạn âm thanh đang chờ bổ sung ghi chú');

    // Vision QA #5 regression: CanvasAudioRecoveryPill uses rounded-2xl on narrow mobile and sm:rounded-full on desktop
    const pillEl = container.querySelector('[data-testid="canvas-audio-recovery-pill"]')!;
    expect(pillEl.className).toContain('rounded-2xl');
    expect(pillEl.className).toContain('sm:rounded-full');
  });

  it('stacks OutageFoldGroupCard cleanly on narrow mobile, uses WCAG AA --accent fill on Settings CTAs, and ignores display:none folded followers in isBlockAboveViewport', async () => {
    const bm1 = makeBookmark('bm_auth_1', 'B', 788_000, 809_000);
    const bm2 = makeBookmark('bm_auth_2', 'C', 809_000, 831_000);
    const bm3 = makeBookmark('bm_auth_3', 'D', 831_000, 852_000);
    const authRecoveryMap: Record<string, AudioRecoveryView> = {
      bm_auth_1: makeRecoveryView('bm_auth_1', 788_000, 809_000, {
        state: 'needs_attention',
        failureCategory: 'auth_config',
        openSettingsSuggested: true,
      }),
      bm_auth_2: makeRecoveryView('bm_auth_2', 809_000, 831_000, {
        state: 'needs_attention',
        failureCategory: 'auth_config',
        openSettingsSuggested: true,
      }),
      bm_auth_3: makeRecoveryView('bm_auth_3', 831_000, 852_000, {
        state: 'needs_attention',
        failureCategory: 'auth_config',
        openSettingsSuggested: true,
      }),
    };

    const container = mountUi(
      <>
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          blocks={[bm1, bm2, bm3]}
          mode="live"
          theme="dark"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          audioRecoveryByBlockId={authRecoveryMap}
          onRetryAudioClip={vi.fn()}
          onRetryLectureAudioClips={vi.fn()}
          onDismissAudioClip={vi.fn()}
          onOpenSettings={vi.fn()}
        />
        <StudioRailAudioRecoveryRow
          lectureId="lec_1"
          recoveryByBlockId={authRecoveryMap}
          batch={null}
          onRetryAll={vi.fn()}
          onOpenSettings={vi.fn()}
        />
        <CanvasAudioRecoveryPill
          lectureId="lec_1"
          recoveryByBlockId={authRecoveryMap}
          batch={null}
          onRetryAll={vi.fn()}
          onJumpToBlock={vi.fn()}
          onOpenSettings={vi.fn()}
        />
      </>,
      'vi',
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="audio-outage-group"]')).not.toBeNull();
    });

    // Vision QA #5 regression: OutageFoldGroupCard stacks vertically on mobile (`flex-col sm:flex-row`)
    const outageGroup = container.querySelector('[data-testid="audio-outage-group"]')!;
    expect(outageGroup.className).toContain('flex-col');
    expect(outageGroup.className).toContain('sm:flex-row');

    // Vision QA #6 regression: ALL Settings primary CTAs use WCAG AA var(--accent) base fill (5.17:1 in dark mode), NOT --accent-hover (3.68:1)
    for (const testId of [
      'audio-outage-settings-btn',
      'studio-rail-recovery-settings-btn',
      'canvas-recovery-settings-btn',
    ]) {
      const btn = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
      expect(btn).not.toBeNull();
      const visualSpan = btn!.querySelector('span')!;
      expect(visualSpan.className).toContain('bg-[var(--accent)]');
      expect(visualSpan.style.backgroundColor).not.toContain('accent-hover');
    }

    // Vision QA #7 regression: ScrollAnchorController.isBlockAboveViewport ignores display:none folded followers
    const scrollEl = document.createElement('div');
    const visibleLead = document.createElement('div');
    visibleLead.setAttribute('data-block-id', 'bm_lead');
    const foldedFollower = document.createElement('div');
    foldedFollower.setAttribute('data-block-id', 'bm_follower');
    foldedFollower.setAttribute('data-outage-folded', 'true');
    scrollEl.append(visibleLead, foldedFollower);
    document.body.appendChild(scrollEl);

    scrollEl.getBoundingClientRect = () =>
      ({ top: 52, bottom: 652, left: 0, right: 800, width: 800, height: 600 } as DOMRect);
    // Lead is VISIBLE INSIDE viewport (NOT above), while folded follower has zero rect {top:0, bottom:0}
    visibleLead.getBoundingClientRect = () =>
      ({ top: 200, bottom: 268, left: 0, right: 800, width: 800, height: 68 } as DOMRect);
    foldedFollower.getBoundingClientRect = () =>
      ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect);

    const ctrl = new ScrollAnchorController({
      scrollElement: scrollEl,
      liveMode: true,
      onPinnedChange: vi.fn(),
    });
    ctrl.resetPinned(false);

    // Zero-rect folded element must NOT falsely report as above viewport!
    expect(ctrl.isBlockAboveViewport('bm_follower')).toBe(false);
    expect(ctrl.isBlockAboveViewport('bm_follower', 'bm_lead')).toBe(false);

    // When visible lead IS above viewport, follower with fallbackLeadBlockId accurately reports true
    visibleLead.getBoundingClientRect = () =>
      ({ top: -40, bottom: 28, left: 0, right: 800, width: 800, height: 68 } as DOMRect);
    expect(ctrl.isBlockAboveViewport('bm_follower', 'bm_lead')).toBe(true);

    ctrl.dispose();
    scrollEl.remove();
  });
});
