// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserLiveHostLink,
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  type HostRuntime,
  type QaTurn,
} from '../bridge-client';
import { PcAiClient } from '../bridge-client/live-browser/pcAiClient';
import { PcNotebookStore } from '../bridge-client/live-browser/pcStorage';
import {
  buildTutorMessages,
  extractAnswerCitations,
  parseFormattedAnswerSegments,
} from '../bridge-client/live-browser/pcTutorChat';
import type { NoteBlock } from '../bridge-client/types';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, val: string) => {
      map.set(key, val);
    },
  };
}

function mockViewportWidth(widthPx: number): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const m = query.match(/min-width:\s*(\d+)px/);
      const threshold = m ? Number(m[1]) : 0;
      return {
        matches: widthPx >= threshold,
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
}

function mountWithRuntime(runtime: HostRuntime): HTMLElement {
  activeRuntime = runtime;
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
  return container;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  activeRuntime?.dispose();
  activeRuntime = null;
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('pcTutorChat & PcAiClient.askLectureQuestion', () => {
  const sampleBlocks: NoteBlock[] = [
    {
      id: 'blk_1',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'h2',
      contentMd: 'AVL Tree Balance Factor',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 68_000,
      audioEndMs: 95_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
    {
      id: 'blk_2',
      lectureId: 'lec_1',
      sortKey: 'a1',
      type: 'math',
      contentMd: '$$T(n) = O(\\log n)$$',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 155_000,
      audioEndMs: 190_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
  ];

  it('builds grounded tutor messages with course glossary, timestamped blocks, live speech, and prior turns', () => {
    const messages = buildTutorMessages({
      courseTitle: 'Data Structures & Algorithms',
      glossaryHint: 'AVL tree, rotation, balance factor',
      lectureTitle: 'Balanced Search Trees',
      lectureStatus: 'RECORDING',
      blocks: sampleBlocks,
      recentTranscripts: ['Right rotation restores height balance in constant time.'],
      priorTurns: [
        {
          id: 'q1',
          lectureId: 'lec_1',
          role: 'user',
          contentMd: 'What keeps an AVL tree balanced?',
          createdAt: 10,
        },
        {
          id: 'a1',
          lectureId: 'lec_1',
          role: 'assistant',
          contentMd: 'Every node maintains balance factor in $\\{-1, 0, 1\\}$ [01:08].',
          createdAt: 11,
        },
      ],
      question: 'Why is search logarithmic?',
    });

    expect(messages[0]!.role).toBe('system');
    expect(messages[0]!.content).toContain('Data Structures & Algorithms');
    expect(messages[0]!.content).toContain('Use entries only to preserve spelling and accents.');
    expect(messages[0]!.content).toContain(JSON.stringify(['AVL tree', 'rotation', 'balance factor']));
    expect(messages[0]!.content).toContain('[01:08]');
    expect(messages[0]!.content).not.toContain('Right rotation restores height balance');
    expect(messages.at(-1)!.role).toBe('user');
    expect(messages.at(-1)!.content).toContain('Right rotation restores height balance');
    expect(messages.at(-1)!.content).toContain('Why is search logarithmic?');
  });

  it('extracts timestamp citations matched to note blocks and parses math, code, and bullet segments', () => {
    const answer = [
      'Search takes $O(\\log n)$ time as noted at [02:35] because balance is bounded at [01:08]:',
      '',
      '- Height stays proportional to $\\log_2 n$ with `node->height`',
      '- Rotations take $O(1)$ pointer updates',
      '',
      '$$h \\le 1.44 \\log_2(n + 2)$$',
    ].join('\n');

    const citations = extractAnswerCitations(answer, sampleBlocks);
    expect(citations).toHaveLength(2);
    expect(citations[0]).toMatchObject({
      label: '02:35',
      blockId: 'blk_2',
      audioStartMs: 155_000,
    });
    expect(citations[1]).toMatchObject({
      label: '01:08',
      blockId: 'blk_1',
      audioStartMs: 68_000,
    });

    const segments = parseFormattedAnswerSegments(answer);
    expect(segments.some((s) => s.kind === 'paragraph')).toBe(true);
    expect(segments.some((s) => s.kind === 'bullets')).toBe(true);
    expect(segments.some((s) => s.kind === 'math')).toBe(true);
  });

  it('sends Q&A request via PcAiClient.askLectureQuestion using consolidatorModel fallback to liveModel', async () => {
    let capturedBody = '';
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Height is bounded by $O(\\log n)$ [02:35].' } }],
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
        },
      );
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fetchMock });
    const res = await client.askLectureQuestion(
      {
        baseUrl: 'http://127.0.0.1:8045/v1',
        apiKey: 'sk-test',
        liveModel: 'fast-live-v1',
        consolidatorModel: '',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
        theme: 'light',
      },
      [
        { role: 'system', content: 'Context notes' },
        { role: 'user', content: 'Explain height bound' },
      ],
    );

    expect(res.answerMd).toContain('O(\\log n)');
    expect(capturedBody).toContain('fast-live-v1');
  });
});

describe('BrowserLiveHostLink — non-blocking live Q&A, chat persistence & meeting capture mode', () => {
  it('answers Q&A while recording is actively running without pausing audio or blocking live block patches, and persists turns', async () => {
    const storage = createMemoryStorage();
    const store = new PcNotebookStore({ storage });
    let capturedMode: string | undefined;
    let pauseCalled = false;
    let emitSpeechChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;

    const link = new BrowserLiveHostLink({
      store,
      targetWindow: {
        location: { search: '?live=1&meet=1' },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as Window,
      audioSessionFactory: (cb) => {
        capturedMode = (cb as { captureMode?: string }).captureMode;
        emitSpeechChunk = (wav, startMs, endMs) =>
          cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(() => {
            pauseCalled = true;
          }),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockResolvedValue({
          rawContent: JSON.stringify({
            verbatim_heard: 'Đạo hàm của hàm hợp bằng tích các đạo hàm.',
            no_lecture_content: false,
            ops: [
              {
                op: 'append_block',
                type: 'math',
                content_md: "$$(f \\circ g)'(x) = f'(g(x)) \\cdot g'(x)$$",
              },
            ],
          }),
          latencyMs: 80,
        }),
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 80 }),
        askLectureQuestion: vi.fn().mockResolvedValue({
          answerMd: "Theo bài giảng tại [00:00], công thức đạo hàm hàm hợp là $(f \\circ g)'(x) = f'(g(x))g'(x)$.",
          latencyMs: 110,
        }),
      },
    });

    const runtime = createHostRuntime(link);
    runtime.start();

    expect(runtime.read().capture.captureSources.some((s) => s.kind === 'meeting')).toBe(true);
    expect(runtime.read().vault.capabilities.assistantAvailable).toBe(true);
    expect(runtime.read().capture.activeSourceId).toBe('meeting_tab');

    await runtime.submit('notebook.saveCourse', {
      title: 'Calculus',
      colorHex: '#2563EB',
      glossaryHint: 'chain rule',
    });
    const courseId = runtime.read().document.courses[0]!.id;
    void runtime.submit('capture.start', { courseId, title: 'Chain Rule Session' });

    await vi.waitFor(() => expect(emitSpeechChunk).not.toBeNull());
    expect(capturedMode).toBe('meeting');
    expect(runtime.read().capture.captureState).toBe('RECORDING');

    emitSpeechChunk!(new Uint8Array([1, 2, 3, 4]), 0, 4500);
    await vi.waitFor(() => expect(runtime.read().document.blocks).toHaveLength(1));

    const lectureId = runtime.read().document.activeLectureId!;
    const reply = await runtime.submit<'notebook.runAssistant', { qaTurns?: QaTurn[] }>(
      'notebook.runAssistant',
      {
        action: 'ask',
        lectureId,
        question: 'Nhắc lại quy tắc đạo hàm hàm hợp?',
      },
    );
    expect(reply.ok).toBe(true);
    const turns = reply.ok ? (reply.data?.qaTurns ?? []) : [];

    expect(pauseCalled).toBe(false);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(turns).toHaveLength(2);
    expect(turns[1]!.role).toBe('assistant');
    expect(turns[1]!.contentMd).toContain("f'(g(x))");
    expect(runtime.read().document.qaTurns).toHaveLength(2);

    // Reload store from storage -> chat turns persist!
    const reloadedStore = new PcNotebookStore({ storage });
    expect(reloadedStore.getQaTurns(lectureId)).toHaveLength(2);

    await runtime.submit('notebook.runAssistant', { action: 'clearQa', lectureId });
    expect(runtime.read().document.qaTurns).toHaveLength(0);
    expect(new PcNotebookStore({ storage }).getQaTurns(lectureId)).toHaveLength(0);

    runtime.dispose();
  });
});

describe('WorkspaceShell UI — Desktop Studio Ask tab, Compact Ask dialog, and Audio source selector', () => {
  it('switches between Outline and Ask in DesktopStudioRail (>=1280px), renders KaTeX math answers, and jumps on citation click', async () => {
    mockViewportWidth(1920);
    const link = new InMemoryHostLink({
      targetWindow: window,
      autoInstallHook: false,
      seedDemo: true,
    });
    const runtime = createHostRuntime(link);
    const el = mountWithRuntime(runtime);

    const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    expect(rail).not.toBeNull();
    expect(rail.textContent).toContain('Outline');
    expect(rail.textContent).toContain('Outline');
    // Audio source selector is visible in DesktopStudioRail Card 1 with Microphone | Meeting (aria-label="Online meeting")
    const audioSourceGroup = el.querySelector('[role="radiogroup"][aria-label="Audio source"]') as HTMLElement;
    expect(audioSourceGroup).not.toBeNull();
    const meetingRadio = audioSourceGroup.querySelector<HTMLButtonElement>(
      '[role="radio"][aria-label="Online meeting"]',
    );
    expect(meetingRadio).not.toBeNull();
    act(() => {
      meetingRadio!.click();
    });
    expect(runtime.read().capture.activeSourceId).toBe('meeting_tab');

    // Switch Studio view segmented control to Ask AI (accessible name "Ask")
    const studioTabs = rail.querySelector('[role="radiogroup"][aria-label="Studio view"]') as HTMLElement;
    expect(studioTabs).not.toBeNull();
    const askTab = studioTabs.querySelector<HTMLButtonElement>('[role="radio"][aria-label="Ask"]');
    expect(askTab).not.toBeNull();
    act(() => {
      askTab!.click();
    });

    // Clean Ask empty state: no redundant intro heading/subtitle and zero hardcoded starter chips
    expect(rail.textContent).not.toContain('Ask anything about this session');
    expect(rail.textContent).not.toContain('Explain key points');
    expect(rail.textContent).not.toContain('Check formulas');
    expect(rail.textContent).not.toContain('Practice questions');
    expect(rail.querySelectorAll('[data-testid="ask-dynamic-suggestion"]')).toHaveLength(0);

    // Submit custom question "Check formulas" through Ask input
    const askInput = rail.querySelector<HTMLInputElement>(
      'input[placeholder="Ask a question about this session..."]',
    );
    expect(askInput).not.toBeNull();
    const sendBtn = rail.querySelector<HTMLButtonElement>('button[aria-label="Send question"]');
    expect(sendBtn).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(askInput!, 'Check formulas');
      askInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      sendBtn!.click();
    });

    await vi.waitFor(() => {
      expect(rail.querySelector('.katex')).not.toBeNull();
    });

    // Answer & user turns must carry data-lecture-content="true"
    const contentNodes = rail.querySelectorAll('[data-lecture-content="true"]');
    expect(contentNodes.length).toBeGreaterThanOrEqual(2);

    // Clicking a timestamp citation chip seeks audio when session is completed
    const jumpBtn = Array.from(rail.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
      btn.textContent?.includes('Jump to 01:08'),
    );
    expect(jumpBtn).toBeDefined();
    act(() => {
      jumpBtn!.click();
    });
    expect(runtime.read().playback.isPlaying).toBe(true);
    expect(runtime.getLatestTelemetry('playback')?.positionMs).toBe(68_000);

    // Clear chat clears conversation
    const clearBtn = Array.from(rail.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear chat',
    );
    expect(clearBtn).toBeDefined();
    act(() => {
      clearBtn!.click();
    });
    expect(rail.querySelectorAll('[data-lecture-content="true"]')).toHaveLength(0);
    expect(rail.querySelector('input[placeholder="Ask a question about this session..."]')).not.toBeNull();
  });

  it('shows Listening to meeting while recording in meeting mode and sanitizes errors while preserving input text', async () => {
    mockViewportWidth(1920);
    const storage = createMemoryStorage();
    const store = new PcNotebookStore({ storage });
    const link = new BrowserLiveHostLink({
      store,
      targetWindow: {
        location: { search: '?live=1&meet=1' },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as Window,
      audioSessionFactory: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(null),
      }),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi
          .fn()
          .mockRejectedValueOnce(new Error('HTTP 401 Unauthorized: invalid bearer token')),
      },
    });
    const runtime = createHostRuntime(link);
    const el = mountWithRuntime(runtime);

    await act(async () => {
      await runtime.submit('notebook.saveCourse', {
        title: 'Physics',
        colorHex: '#0F766E',
        glossaryHint: 'momentum',
      });
      const courseId = runtime.read().document.courses[0]!.id;
      await runtime.submit('capture.start', { courseId, title: 'Online Seminar' });
    });

    const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    expect(rail.textContent).toContain('Listening to meeting');

    const askTab = rail.querySelector(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Ask"]',
    ) as HTMLButtonElement | null;
    expect(askTab).not.toBeNull();
    act(() => {
      askTab!.click();
    });
    expect(rail.textContent).not.toContain('Recording continues uninterrupted while you ask.');

    const input = rail.querySelector(
      'input[placeholder="Ask a question about this session..."]',
    ) as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'Explain conservation of momentum');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const sendBtn = rail.querySelector<HTMLButtonElement>('button[aria-label="Send question"]')!;
    await act(async () => {
      sendBtn.click();
    });

    const alertEl = rail.querySelector('[role="alert"]') as HTMLElement;
    expect(alertEl).not.toBeNull();
    expect(alertEl.textContent).toBe('Invalid access key.');
    expect(input.value).toBe('Explain conservation of momentum');
  });

  it('opens the studio rail Ask tab from the compact header (<960px) and submits a custom question', async () => {
    mockViewportWidth(768);
    const link = new InMemoryHostLink({
      targetWindow: window,
      autoInstallHook: false,
      seedDemo: true,
    });
    const runtime = createHostRuntime(link);
    const el = mountWithRuntime(runtime);

    // Desktop rail is hidden < 960px; Ask lives in the mobile studio rail sheet.
    expect(el.querySelector('aside[aria-label="Lecture overview"]')).toBeNull();
    const openRailBtn = el.querySelector(
      '[data-testid="mobile-open-studio-rail"]',
    ) as HTMLButtonElement | null;
    expect(openRailBtn).not.toBeNull();

    act(() => {
      openRailBtn!.click();
    });

    const sheet = document.body.querySelector(
      '[data-testid="mobile-studio-rail-sheet"]',
    ) as HTMLElement | null;
    expect(sheet).not.toBeNull();

    const askTab = sheet!.querySelector(
      '[role="radio"][aria-label="Ask"]',
    ) as HTMLButtonElement | null;
    expect(askTab).not.toBeNull();

    act(() => {
      askTab!.click();
    });

    const panel = sheet!.querySelector('#inspector-panel-ask') as HTMLElement | null;
    expect(panel).not.toBeNull();

    const input = panel!.querySelector(
      'input[placeholder="Ask a question about this session..."]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'How do AVL rotations fix height imbalance?');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const sendBtn = panel!.querySelector<HTMLButtonElement>('button[aria-label="Send question"]');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.disabled).toBe(false);

    await act(async () => {
      sendBtn!.click();
    });

    await vi.waitFor(() => {
      expect(panel!.querySelector('.katex')).not.toBeNull();
    });
    expect(panel!.textContent).toContain('How do AVL rotations fix height imbalance?');
  });
});
