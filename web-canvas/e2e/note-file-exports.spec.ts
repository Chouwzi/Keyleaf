import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

async function seedLesson(page: Page) {
  await page.addInitScript(() => {
    const key = 'keyleaf:pc:notebook:v1';
    const base = { lectureId: 'lecture', status: 'stable', codeLang: null, calloutKind: null, audioStartMs: 0, audioEndMs: 0,
      supersededBy: null, revision: 1, updatedAt: 1 };
    localStorage.setItem(key, JSON.stringify({
      courses: [{ id: 'course', title: 'Course', colorHex: '#2563eb', glossaryHint: '', createdAt: 1, updatedAt: 1 }],
      lectures: [{ id: 'lecture', courseId: 'course', title: 'Study Session', startedAt: 1, endedAt: 2,
        durationMs: 0, audioPath: '', status: 'COMPLETED' }],
      activeCourseId: 'course', activeLectureId: 'lecture', revision: 1,
      blocksByLecture: { lecture: [
        { ...base, id: 'heading', sortKey: 'a0', type: 'h2', contentMd: 'Bài ôn tập' },
        { ...base, id: 'list', sortKey: 'a1', type: 'bullet', contentMd: '- Giữ gạch đầu dòng' },
        { ...base, id: 'table', sortKey: 'a2', type: 'paragraph', contentMd: '| Tên | Kết quả |\n| --- | --- |\n| An | 42 |' },
      ] },
    }));
  });
}

test('downloads structured Word notes and waits for a saved transcript before exporting captions', async ({ page }) => {
  await seedLesson(page);

  await page.goto('/?live=1');
  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: /^Export & Share/ });
  const saveButtonHeight = (await dialog.getByRole('button', { name: 'Save Note File' }).boundingBox())!.height;
  for (const type of ['vtt', 'srt']) {
    await dialog.getByRole('radio', { name: new RegExp(`Captions \\(\\.${type}\\)`) }).click();
    const captions = dialog.getByRole('button', { name: 'Download Captions' });
    await expect(captions).toBeDisabled();
    expect((await captions.boundingBox())!.height).toBeCloseTo(saveButtonHeight);
  }

  const word = dialog.getByRole('radio', { name: /Word \(\.docx\)/ });
  const downloadWord = async () => {
    const [download] = await Promise.all([
      page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download Word' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('study-session.docx');
    const bytes = await readFile((await download.path())!);
    expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
    const document = bytes.toString('utf8').match(/<w:document[\s\S]*?<\/w:document>/)?.[0];
    expect(document).toBeDefined();
    return document!;
  };

  await word.click();
  const wordButtonHeight = (await dialog.getByRole('button', { name: 'Download Word' }).boundingBox())!.height;
  expect(wordButtonHeight).toBeCloseTo(saveButtonHeight);
  const content = await downloadWord();
  expect(content).toContain('<w:pStyle w:val="Heading2"/>');
  expect(content).toContain('Bài ôn tập');
  expect(content).toContain('<w:numPr>');
  expect(content).toContain('<w:tbl>');
  expect(content).toContain('Kết quả');

  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  await word.click();
  const outline = dialog.getByRole('switch', { name: 'Include headings & outline' });
  await expect(outline).toHaveAttribute('aria-checked', 'true');
  await outline.click();
  await expect(outline).toHaveAttribute('aria-checked', 'false');
  const withoutOutline = await downloadWord();
  expect(withoutOutline).toContain('Study Session');
  expect(withoutOutline).not.toContain('<w:pStyle w:val="Heading2"/>');
  expect(withoutOutline).not.toContain('Bài ôn tập');
  expect(withoutOutline).toContain('<w:numPr>');
  expect(withoutOutline).toContain('<w:tbl>');
});

test('downloads printable notes inside a sandboxed workspace', async ({ page }) => {
  await seedLesson(page);
  await page.route('**/embedded-export-fixture', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<iframe sandbox="allow-scripts allow-same-origin allow-downloads allow-popups" src="/?live=1" title="Workspace" style="width:100%;height:95vh"></iframe>',
  }));
  await page.goto('/embedded-export-fixture');
  const workspace = page.frameLocator('iframe');
  await workspace.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  const dialog = workspace.getByRole('dialog', { name: /^Export & Share/ });
  await dialog.getByRole('radio', { name: /Printable Notes/ }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Download Printable Notes' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('study-session.html');
  const text = await readFile((await download.path())!, 'utf8');
  expect(text).toContain('<h1 class="doc-title">Study Session</h1>');
  expect(text).toContain('<li>Giữ gạch đầu dòng</li>');
});

test('waits for audio permission before reporting a successful recording', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new DOMException('Microphone permission denied', 'NotAllowedError')), 750);
    });
  });

  await page.goto('/?live=1');
  await page.getByRole('main').getByRole('button', { name: 'New Course', exact: true }).click();
  await page.getByRole('textbox', { name: 'Course Name' }).fill('Recording permissions');
  await page.getByRole('button', { name: 'Create Course', exact: true }).click();
  const start = page.getByRole('button', { name: 'Start Lecture', exact: true }).filter({ visible: true }).first();
  await start.click();
  await page.getByTestId('new-lecture-mode-mic').click();
  await expect(page.getByText('Recording started', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Recording could not start', { exact: true })).toBeVisible();
  await expect(page.getByText('Recording started', { exact: true })).toHaveCount(0);
  await expect(start).toBeVisible();
});

test('keeps meeting capture idle with clear guidance until screen selection completes', async ({ page }) => {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __displayMediaCalls: number;
      __rejectDisplay?: (err: unknown) => void;
      __resolveDisplay?: () => void;
    };
    win.__displayMediaCalls = 0;

    const winWithAudio = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    if (!winWithAudio.AudioContext && !winWithAudio.webkitAudioContext) {
      const makeNode = () => ({
        connect() {
          return makeNode();
        },
        disconnect() {},
        gain: { value: 1 },
        frequency: { value: 0 },
        Q: { value: 1 },
        type: 'highpass',
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 1 },
        attack: { value: 0 },
        release: { value: 0 },
      });
      winWithAudio.AudioContext = class FakeAudioContext {
        state = 'running';
        sampleRate = 16_000;
        resume = async () => {};
        close = async () => {};
        createMediaStreamSource = () => makeNode();
        createGain = () => makeNode();
        createBiquadFilter = () => makeNode();
        createDynamicsCompressor = () => makeNode();
        createMediaStreamDestination = () => ({
          ...makeNode(),
          stream: {
            getAudioTracks: () => [{ kind: 'audio', stop() {} }],
            getVideoTracks: () => [],
            getTracks: () => [{ kind: 'audio', stop() {} }],
          },
        });
        createAnalyser = () => ({
          ...makeNode(),
          fftSize: 128,
          smoothingTimeConstant: 0.74,
          frequencyBinCount: 64,
          getByteFrequencyData() {},
          getFloatTimeDomainData() {},
        });
        createScriptProcessor = () => ({
          ...makeNode(),
          onaudioprocess: null,
        });
        createOscillator = () => ({
          ...makeNode(),
          start() {},
          stop() {},
        });
      } as unknown as typeof AudioContext;
    }

    const mediaDevicesObj =
      navigator.mediaDevices ?? ({} as MediaDevices);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: mediaDevicesObj,
    });
    Object.defineProperty(mediaDevicesObj, 'getDisplayMedia', {
      configurable: true,
      writable: true,
      value: () => {
        win.__displayMediaCalls += 1;
        return new Promise((resolve, reject) => {
          win.__rejectDisplay = (err) => reject(err);
          win.__resolveDisplay = () => {
            const AudioCtx = winWithAudio.AudioContext || winWithAudio.webkitAudioContext!;
            const ctx = new AudioCtx();
            const osc = ctx.createOscillator();
            const dest = ctx.createMediaStreamDestination();
            osc.connect(dest);
            osc.start();
            resolve(dest.stream);
          };
        });
      },
    });
    Object.defineProperty(mediaDevicesObj, 'getUserMedia', {
      configurable: true,
      writable: true,
      value: () =>
        Promise.reject(new DOMException('Microphone optional in meeting mode', 'NotAllowedError')),
    });
  });

  await page.goto('/?live=1&meet=1');
  await page.getByRole('main').getByRole('button', { name: 'New Course', exact: true }).click();
  await page.getByRole('textbox', { name: 'Course Name' }).fill('Meeting screen selection');
  await page.getByRole('button', { name: 'Create Course', exact: true }).click();

  const start = page.getByRole('button', { name: 'Start Lecture', exact: true }).filter({ visible: true }).first();
  await start.click();
  await page.getByTestId('new-lecture-mode-meeting').click();

  const rail = page.locator('aside[aria-label="Lecture overview"]');
  const hasDesktopRail = await rail.isVisible();

  // While browser screen picker is open: NOT recording yet + clear guidance everywhere
  await expect(page.getByTestId('pending-capture-banner')).toContainText(
    'Not recording yet - choose a screen or tab to start',
  );
  if (hasDesktopRail) {
    await expect(rail.getByText('Waiting for screen selection')).toBeVisible();
    await expect(rail.getByText('Not recording yet')).toBeVisible();
  }
  await expect(page.getByText('Select a screen to record', { exact: true })).toBeVisible();
  await expect(page.getByText('Listening to meeting')).toHaveCount(0);
  await expect(page.getByText('Listening for speech...')).toHaveCount(0);
  await expect(page.getByText('Capturing audio')).toHaveCount(0);
  await expect(page.getByText('Allow microphone to start recording')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pause', exact: true, disabled: false })).toHaveCount(0);

  // User clicks "Not now" / cancels screen selection -> stays idle with clear alert and retry CTA
  await page.evaluate(() => {
    const win = window as unknown as { __rejectDisplay?: (err: unknown) => void };
    win.__rejectDisplay?.(new DOMException('Permission denied', 'NotAllowedError'));
  });

  await expect(page.getByTestId('meeting-capture-notice')).toContainText(
    'Meeting recording did not start',
  );
  await expect(page.getByText('Recording could not start', { exact: true })).toBeVisible();
  await expect(page.getByText('Allow microphone to start recording')).toHaveCount(0);

  // Retry via Choose Screen and confirm a shared tab with audio -> now enters recording
  await page.getByRole('button', { name: 'Choose Screen', exact: true }).click();
  await expect(page.getByTestId('pending-capture-banner')).toBeVisible();

  await page.evaluate(() => {
    const win = window as unknown as { __resolveDisplay?: () => void };
    win.__resolveDisplay?.();
  });

  await expect(page.getByTestId('pending-capture-banner')).toHaveCount(0);
  if (hasDesktopRail) {
    await expect(rail.getByText('Listening to meeting')).toBeVisible();
  }
  await expect(page.getByText('Listening for speech...')).toBeVisible();
  await expect(page.getByText('Recording started', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause', exact: true }).first()).toBeVisible();
});
