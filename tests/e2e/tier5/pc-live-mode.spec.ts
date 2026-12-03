import { expect, test } from '@playwright/test';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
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
          headers: { 'Content-Type': 'application/json', 'X-VoiceNote-Proxy': '1' },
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
        headers: { 'Content-Type': 'application/json', 'X-VoiceNote-Proxy': '1' },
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

    // 1. Must NOT install mock hook and must show clean first-run empty state
    const hasMockHook = await page.evaluate(
      () => typeof (window as unknown as { __voiceNoteBridge?: unknown }).__voiceNoteBridge !== 'undefined',
    );
    expect(hasMockHook).toBe(false);
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();

    // 2. Test Connection via Settings -> Vite /__ai_proxy
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await page.getByRole('button', { name: 'Test Connection' }).click();
    await expect(page.getByText(/Connected \(/)).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Save' }).click();

    // 3. Create a real course
    await page.getByRole('button', { name: 'New Course' }).first().click();
    await page.getByLabel('Course Name').fill('Giải tích 1');
    await page.getByRole('button', { name: 'Create Course' }).click();
    await expect(page.getByRole('heading', { name: 'No lectures yet' })).toBeVisible();

    // 4. Start real PC lecture -> WebAudio captures 5.25s speech + pause -> flushes 16kHz RIFF WAVE -> renders blocks
    await page.getByRole('button', { name: 'Start Lecture' }).first().click();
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
});
