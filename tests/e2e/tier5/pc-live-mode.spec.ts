import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
  assertZeroLayoutAnimations,
} from '../helpers/ui-audit';

test.describe('Tier 5: PC Live Browser Mode (/?live=1 + /__ai_proxy)', () => {
  test('T5-05: Real PC browser mode captures WebAudio WAV chunks, calls AI via /__ai_proxy, renders live blocks, and persists across reload', async ({
    page,
  }) => {
    // Inject a deterministic WebAudio speech-then-pause MediaStream for getUserMedia
    await page.addInitScript(() => {
      const mediaDevicesObj =
        navigator.mediaDevices ?? ({} as MediaDevices);
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: mediaDevicesObj,
      });

      mediaDevicesObj.getUserMedia = async () => {
        const ctx = new AudioContext({ sampleRate: 16_000 });
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 260;

        // 5.2s of active speech energy followed by silence so VAD flushes cleanly at ~5.7s
        const now = ctx.currentTime;
        gain.gain.setValueAtTime(0.25, now);
        gain.gain.setValueAtTime(0.00001, now + 5.25);

        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        return dest.stream;
      };
    });

    let capturedAudioFormat: string | null = null;
    let capturedWavHeader: string | null = null;

    await page.route('**/__ai_proxy', async (route) => {
      const wrapper = JSON.parse(route.request().postData() ?? '{}') as {
        targetUrl?: string;
        headers?: Record<string, string>;
        body?: string;
      };
      const inner = JSON.parse(wrapper.body ?? '{}') as {
        model?: string;
        messages?: Array<{ role: string; content: unknown }>;
      };

      const userMsg = inner.messages?.find((m) => m.role === 'user');
      if (typeof userMsg?.content === 'string' && userMsg.content.includes('OK')) {
        // Forward Test Connection to real Vite /__ai_proxy if :8045 is live, otherwise fulfill
        try {
          const response = await route.fetch();
          if (response.ok()) {
            await route.fulfill({ response });
            return;
          }
        } catch {
          // Fall back to deterministic 200 OK if local :8045 is offline
        }
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
          body: JSON.stringify({
            choices: [{ message: { content: 'OK' } }],
          }),
        });
        return;
      }

      if (Array.isArray(userMsg?.content)) {
        const audioPart = userMsg.content.find(
          (p): p is { type: string; input_audio: { data: string; format: string } } =>
            Boolean(p && typeof p === 'object' && (p as { type?: string }).type === 'input_audio'),
        );
        if (audioPart) {
          capturedAudioFormat = audioPart.input_audio.format;
          const rawBuf = Buffer.from(audioPart.input_audio.data, 'base64');
          capturedWavHeader = rawBuf.subarray(0, 4).toString('ascii') + ':' + rawBuf.subarray(8, 12).toString('ascii');
        }
      }

      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verbatim_heard: 'Định lý cơ bản của giải tích liên kết đạo hàm và tích phân.',
                  no_lecture_content: false,
                  ops: [
                    {
                      op: 'append_block',
                      type: 'h2',
                      content_md: 'Định lý Cơ bản của Giải tích',
                    },
                    {
                      op: 'append_block',
                      type: 'math',
                      content_md: '$$\\int_a^b f\'(x)\\,dx = f(b) - f(a)$$',
                    },
                  ],
                }),
              },
            },
          ],
        }),
      });
    });

    await page.goto('/?live=1');

    // 1. Must NOT install Android/E2E HostLink or InMemoryHostLink mock hook and must show clean first-run empty state
    const hasNonLiveHook = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      return (
        typeof w.__keyleafHostLink !== 'undefined' ||
        typeof w.__e2eHostLink !== 'undefined' ||
        typeof w.__keyleafMock !== 'undefined'
      );
    });
    expect(hasNonLiveHook).toBe(false);
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();

    // 2. Test Connection via Settings -> Vite /__ai_proxy
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await page.getByRole('button', { name: 'Test Connection' }).click();
    await expect(page.getByText(/Connected \(/)).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    // 3. Create a real course
    await page.getByRole('button', { name: 'New Course' }).first().click();
    await page.getByLabel('Course Name').fill('Giải tích 1');
    await page.getByRole('button', { name: 'Create Course' }).click();
    await expect(page.getByRole('heading', { name: 'No lectures yet' })).toBeVisible();

    // 4. Start real PC lecture -> setup dialog -> Microphone -> WebAudio captures 5.25s speech + pause -> flushes 16kHz RIFF WAVE -> renders blocks
    await page.getByRole('button', { name: 'Start Lecture' }).first().click();
    await page.getByTestId('new-lecture-mode-mic').click();
    await expect(
      page.locator('.ProseMirror').getByText('Định lý Cơ bản của Giải tích'),
    ).toBeVisible({ timeout: 15_000 });

    expect(capturedAudioFormat).toBe('wav');
    expect(capturedWavHeader).toBe('RIFF:WAVE');

    // 5. End lecture & reload page -> data persists in localStorage
    await page.getByRole('button', { name: 'End' }).click();
    const alertDialog = page.getByRole('alertdialog');
    if (await alertDialog.isVisible().catch(() => false)) {
      await alertDialog.getByRole('button', { name: /End/i }).click();
    }

    await page.reload();
    await expect(
      page.locator('.ProseMirror').getByText('Định lý Cơ bản của Giải tích'),
    ).toBeVisible({ timeout: 10_000 });
  });

  test('T5-06: Desktop 1920x1080 3-pane studio layout renders 2D liquid sound visualizer, interactive outline, and passes Light/Dark UX audits', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/?demo=1');

    // Desktop right rail ("Lecture overview") and Section outline must be visible at 1920x1080
    const overviewRail = page.locator('aside[aria-label="Lecture overview"]');
    await expect(overviewRail).toBeVisible();
    await expect(overviewRail.getByText('Outline')).toBeVisible();

    // Verify 2D FluidSoundVisualizer canvas draws actual non-transparent pixels
    const hasDrawnPixels = await page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(
        'canvas[data-testid="fluid-sound-visualizer"]',
      );
      if (!canvas) return false;
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonZeroAlpha = 0;
      for (let i = 3; i < data.length; i += 4) {
        if ((data[i] ?? 0) > 0) nonZeroAlpha += 1;
      }
      return nonZeroAlpha > 200;
    });
    expect(hasDrawnPixels).toBe(true);

    // Run full UX-1..UX-6 audits at 1920x1080 across Light & Dark themes
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);
    await assertLightDarkContrast(page, { toggleThemes: true });
  });

  test('T5-07: Desktop 1920x1080 Online meeting dual-source capture and In-Session / Post-Session Ask Q&A panel render KaTeX answers, persist across reload, and pass Light/Dark UX audits', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1920, height: 1080 });

    await page.addInitScript(() => {
      const win = window as unknown as {
        __e2eDisplayMediaCalls: number;
        __e2eUserMediaCalls: number;
      };
      win.__e2eDisplayMediaCalls = 0;
      win.__e2eUserMediaCalls = 0;

      const mediaDevicesObj =
        navigator.mediaDevices ?? ({} as MediaDevices);
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: mediaDevicesObj,
      });

      mediaDevicesObj.getDisplayMedia = async () => {
        win.__e2eDisplayMediaCalls += 1;
        const ctx = new AudioContext({ sampleRate: 16_000 });
        const dest = ctx.createMediaStreamDestination();
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const gain = ctx.createGain();
        osc1.frequency.value = 240;
        osc2.frequency.value = 480;

        // 6.2s speech burst -> 2.6s natural pause (guarantees balanced fast-first or short-utterance flush even under worker CPU jitter) -> gentle live energy for visualizer
        const now = ctx.currentTime;
        gain.gain.setValueAtTime(0.22, now);
        gain.gain.setValueAtTime(0.00001, now + 6.2);
        gain.gain.setValueAtTime(0.14, now + 8.8);

        osc1.connect(gain);
        osc2.connect(gain);
        gain.connect(dest);
        osc1.start();
        osc2.start();

        const canvas = document.createElement('canvas');
        canvas.width = 16;
        canvas.height = 16;
        const videoStream = canvas.captureStream(5);
        for (const vTrack of videoStream.getVideoTracks()) {
          dest.stream.addTrack(vTrack);
        }
        return dest.stream;
      };

      mediaDevicesObj.getUserMedia = async () => {
        win.__e2eUserMediaCalls += 1;
        const ctx = new AudioContext({ sampleRate: 16_000 });
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 310;
        gain.gain.setValueAtTime(0.05, ctx.currentTime);
        gain.gain.setValueAtTime(0.00001, ctx.currentTime + 6.2);
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        return dest.stream;
      };
    });

    let audioChunkCount = 0;
    let qaSystemPromptCaptured = '';
    let qaUserPromptCaptured = '';

    await page.route('**/__ai_proxy', async (route) => {
      const wrapper = JSON.parse(route.request().postData() ?? '{}') as {
        body?: string;
      };
      const inner = JSON.parse(wrapper.body ?? '{}') as {
        messages?: Array<{ role: string; content: unknown }>;
      };

      const systemMsg = inner.messages?.find((m) => m.role === 'system');
      const userMsg = inner.messages?.find((m) => m.role === 'user');
      const systemText = typeof systemMsg?.content === 'string' ? systemMsg.content : '';

      // 1. Live WebAudio WAV chunk -> structured lecture & meeting notes
      if (Array.isArray(userMsg?.content)) {
        audioChunkCount += 1;
        const bodyPayload =
          audioChunkCount === 1
            ? {
                verbatim_heard:
                  'Quorum intersection guarantees any two majority quorums share at least one honest node.',
                no_lecture_content: false,
                ops: [
                  {
                    op: 'append_block',
                    type: 'h1',
                    content_md: 'Consensus Safety & Quorum Intersection',
                  },
                  {
                    op: 'append_block',
                    type: 'callout',
                    callout_kind: 'definition',
                    content_md:
                      'A cluster of $N$ replicas tolerates $f$ crash faults whenever $N \\ge 2f + 1$.',
                  },
                  {
                    op: 'append_block',
                    type: 'bullet',
                    content_md:
                      'Leader proposes entry with monotonically increasing term number\nMajority quorum commits entry before acknowledging client request',
                  },
                  {
                    op: 'append_block',
                    type: 'math',
                    content_md:
                      '$$|Q_1 \\cap Q_2| = |Q_1| + |Q_2| - |Q_1 \\cup Q_2| \\ge (2f + 1) - N = 1$$',
                  },
                  {
                    op: 'append_block',
                    type: 'code',
                    code_lang: 'typescript',
                    content_md:
                      'function quorumSize(nodes: number): number {\n  return Math.floor(nodes / 2) + 1;\n}',
                  },
                ],
              }
            : {
                verbatim_heard: '',
                no_lecture_content: true,
                ops: [],
              };

        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
          body: JSON.stringify({
            choices: [{ message: { content: JSON.stringify(bodyPayload) } }],
          }),
        });
        return;
      }

      // 2. In-Session & Post-Session Q&A assistant turn
      if (systemText.includes('study assistant')) {
        qaSystemPromptCaptured = systemText;
        qaUserPromptCaptured = typeof userMsg?.content === 'string' ? userMsg.content : '';
        const answerMd = [
          'By **Pigeonhole Principle** at [00:00], any two majority quorums $Q_1, Q_2$ in a cluster of $N = 2f + 1$ nodes overlap in at least one honest replica:',
          '',
          '- Minimum quorum size is `Math.floor(N / 2) + 1`, which equals $f + 1$',
          '- Even if $f$ nodes fail, one surviving member holds the latest committed entry',
          '',
          '$$|Q_1 \\cap Q_2| \\ge 2(f + 1) - N \\ge 1$$',
        ].join('\n');

        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
          body: JSON.stringify({
            choices: [{ message: { content: answerMd } }],
          }),
        });
        return;
      }

      // 3. Windowed consolidation pass at session stop -> keep existing blocks clean
      if (systemText.includes('consolidating')) {
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
          body: JSON.stringify({
            choices: [{ message: { content: '{"ops":[]}' } }],
          }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
        body: JSON.stringify({
          choices: [{ message: { content: 'OK' } }],
        }),
      });
    });

    await page.goto('/?live=1&meet=1');

    // Create course -> verify Meeting audio mode UI auto-selected from ?meet=1 and toggles cleanly
    await page.getByRole('button', { name: 'New Course' }).first().click();
    await page.getByLabel('Course Name').fill('Distributed Systems');
    await page.getByRole('button', { name: 'Create Course' }).click();

    const audioSourceGroup = page.getByRole('radiogroup', { name: 'Audio source' });
    await expect(audioSourceGroup).toBeVisible();
    await expect(
      audioSourceGroup.getByRole('radio', { name: 'Online meeting' }),
    ).toHaveAttribute('aria-checked', 'true');

    await audioSourceGroup.getByRole('radio', { name: 'Microphone' }).click();
    await expect(
      audioSourceGroup.getByRole('radio', { name: 'Microphone' }),
    ).toHaveAttribute('aria-checked', 'true');
    await audioSourceGroup.getByRole('radio', { name: 'Online meeting' }).click();
    await expect(
      audioSourceGroup.getByRole('radio', { name: 'Online meeting' }),
    ).toHaveAttribute('aria-checked', 'true');

    // Start Online meeting session -> setup dialog -> Online meeting -> mixes getDisplayMedia + getUserMedia & shows "Listening to meeting"
    await page.getByRole('button', { name: 'Start Lecture' }).first().click();
    await page.getByTestId('new-lecture-mode-meeting').click();

    const overviewRail = page.locator('aside[aria-label="Lecture overview"]');
    await expect(overviewRail).toBeVisible();
    await expect(overviewRail.getByText('Listening to meeting')).toBeVisible();

    const mediaCounts = await page.evaluate(() => {
      const win = window as unknown as {
        __e2eDisplayMediaCalls: number;
        __e2eUserMediaCalls: number;
      };
      return { display: win.__e2eDisplayMediaCalls, mic: win.__e2eUserMediaCalls };
    });
    expect(mediaCounts).toEqual({ display: 1, mic: 1 });

    await expect(
      page.locator('.ProseMirror').getByText('Consensus Safety & Quorum Intersection'),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.ProseMirror .katex').first()).toBeVisible();

    // Switch DesktopStudioRail to Ask WHILE recording is actively running (In-Session Q&A)
    const studioViewGroup = overviewRail.getByRole('radiogroup', { name: 'Studio view' });
    await studioViewGroup.getByRole('radio', { name: 'Ask' }).click();
    await expect(
      overviewRail.getByPlaceholder('Ask a question about this session...'),
    ).toBeVisible();
    await expect(overviewRail.getByText('Ask anything about this session')).toHaveCount(0);
    await expect(overviewRail.getByTestId('ask-dynamic-suggestion')).toHaveCount(0);

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);

    // Submit question during active recording -> renders KaTeX math + citation without pausing
    await overviewRail
      .getByPlaceholder('Ask a question about this session...')
      .fill('Check formulas');
    await overviewRail.getByRole('button', { name: 'Send question' }).click();
    await expect(overviewRail.locator('.katex').first()).toBeVisible({ timeout: 10_000 });
    await expect(overviewRail.locator('.katex-error')).toHaveCount(0);
    await expect(overviewRail.getByRole('button', { name: /Jump to 00:00/i })).toBeVisible();
    await expect(overviewRail.getByRole('button', { name: 'Clear chat' })).toBeVisible();
    await expect(overviewRail.getByText('Listening to meeting')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();

    expect(qaSystemPromptCaptured).toContain('Distributed Systems');
    expect(qaUserPromptCaptured).toContain('Quorum intersection guarantees');

    const screenshotDir = process.env.E2E_SCREENSHOT_DIR?.trim();
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
    }
    const lightShotPath = screenshotDir
      ? path.join(screenshotDir, 'desktop-ask-light.png')
      : testInfo.outputPath('desktop-ask-light.png');
    const darkShotPath = screenshotDir
      ? path.join(screenshotDir, 'desktop-ask-dark.png')
      : testInfo.outputPath('desktop-ask-dark.png');

    // Audit Light mode at 1920x1080 and capture Light screenshot
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);
    await assertZeroLayoutAnimations(page);
    await assertLightDarkContrast(page);
    await page.screenshot({ path: lightShotPath, fullPage: false });

    // Switch to Dark mode at 1920x1080, audit Dark mode, and capture Dark screenshot
    await page.getByRole('button', { name: 'Switch to dark mode' }).first().click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);
    await assertZeroLayoutAnimations(page);
    await assertLightDarkContrast(page);
    await page.screenshot({ path: darkShotPath, fullPage: false });

    // Restore Light mode and verify Post-Session Ask Q&A + Meeting mode UI + reload persistence
    await page.getByRole('button', { name: 'Switch to light mode' }).first().click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    await page.getByRole('button', { name: 'End', exact: true }).click();
    const alertDialog = page.getByRole('alertdialog');
    if (await alertDialog.isVisible().catch(() => false)) {
      await alertDialog.getByRole('button', { name: /End Lecture/i }).click();
    }

    await expect(page.getByRole('radiogroup', { name: 'Audio source' })).toBeVisible();
    await overviewRail
      .getByPlaceholder('Ask a question about this session...')
      .fill('Why do two majority quorums always intersect?');
    await overviewRail.getByRole('button', { name: 'Send question' }).click();
    await expect(overviewRail.getByText('4 messages')).toBeVisible({ timeout: 10_000 });

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);
    await assertLightDarkContrast(page, { toggleThemes: true });

    await page.reload();
    const reloadedRail = page.locator('aside[aria-label="Lecture overview"]');
    await reloadedRail
      .getByRole('radiogroup', { name: 'Studio view' })
      .getByRole('radio', { name: 'Ask' })
      .click();
    await expect(reloadedRail.getByText('4 messages')).toBeVisible({ timeout: 10_000 });
  });
});
