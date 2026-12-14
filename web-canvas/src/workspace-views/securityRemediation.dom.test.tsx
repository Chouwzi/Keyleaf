// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  type Course,
  type HostRuntime,
  type Lecture,
  type NoteBlock,
} from '../bridge-client';
import { escapeMarkdownText } from '../shared/markdownText';
import {
  exportPcLectureMarkdown,
  formatLecturePlainText,
  formatLecturePrintableHtml,
  toSafeExportFilename,
} from '../shared/noteFormatting';
import { ToastProvider, ToastViewport } from '../ui-primitives';
import { GlobalSearchModal } from './GlobalSearchModal';
import {
  GUEST_USER_PROFILE,
  normalizeUserProfile,
  readStarredLectureIds,
  readStoredUserProfile,
  readWorkspaceUiPreferences,
  STARRED_LECTURES_STORAGE_KEY,
  USER_PROFILE_STORAGE_KEY,
  WORKSPACE_UI_PREFS_STORAGE_KEY,
  writeStarredLectureIds,
} from './useWorkspaceStorage';
import { isValidEmailAddress } from './emailValidation';
import { WelcomeSignInView } from './WelcomeSignInView';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function mount(node: ReactNode): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ToastProvider>
        {node}
        <ToastViewport />
      </ToastProvider>,
    );
  });
  return container;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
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
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  delete (window as unknown as Record<string, unknown>).__keyleafMock;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('MED-02: Linear ReDoS safety, input bounds, and zero password persistence', () => {
  it('validates pathological email strings in linear time and enforces <= 254 char bound', () => {
    const adversarial = `a@${'.'.repeat(100_000)} `;
    const started = performance.now();
    expect(isValidEmailAddress(adversarial)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);

    const overlong = `${'a'.repeat(245)}@example.com`;
    expect(overlong.length).toBeGreaterThan(254);
    expect(isValidEmailAddress(overlong)).toBe(false);
    expect(isValidEmailAddress('student@university.edu')).toBe(true);
    expect(isValidEmailAddress('student@sub.university.edu')).toBe(true);
    expect(isValidEmailAddress('bad..dot@example..com')).toBe(false);
  });

  it('strips pathological repeated brackets in formatLecturePlainText in linear time', () => {
    const lecture: Lecture = {
      id: 'lec_redos',
      courseId: 'c1',
      title: 'ReDoS Guard',
      startedAt: 1000,
      endedAt: 2000,
      durationMs: 1000,
      audioPath: '',
      status: 'COMPLETED',
    };
    const blocks: NoteBlock[] = [
      {
        id: 'b1',
        lectureId: 'lec_redos',
        sortKey: 'a0',
        type: 'paragraph',
        contentMd: `${'['.repeat(50_000)}a`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 0,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1000,
      },
    ];
    const started = performance.now();
    const plain = formatLecturePlainText(lecture, blocks);
    expect(performance.now() - started).toBeLessThan(200);
    expect(plain).toContain('ReDoS Guard');
  });

  it('exports imported prose verbatim and keeps printable markup escaped', () => {
    const literal = '[source](https://example.com) **bold** <u>underline</u> &#91;';
    const blocks: NoteBlock[] = [{
      id: 'summary',
      lectureId: 'lecture',
      sortKey: 'a0',
      type: 'paragraph',
      contentMd: escapeMarkdownText(literal),
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 0,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    }];
    expect(formatLecturePlainText(undefined, blocks)).toContain(literal);
    const html = formatLecturePrintableHtml(undefined, blocks);
    expect(html).toContain('[source](https://example.com) **bold** &lt;u&gt;underline&lt;/u&gt; &amp;#91;');
    expect(html).not.toContain('<u>underline</u>');
  });

  it('enforces maxLength, clears password state on submit, and never stores passwords in localStorage or sessionStorage', () => {
    const onCompleteAuth = vi.fn();
    const secretPassword = 'SuperSecretPassword!99';

    const el = mount(
      <WelcomeSignInView
        isCompact={false}
        theme="light"
        currentProfile={GUEST_USER_PROFILE}
        onCompleteAuth={onCompleteAuth}
        onContinueGuest={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );

    const emailInput = el.querySelector('#welcome-email-input') as HTMLInputElement;
    const passwordInput = el.querySelector('#welcome-password-input') as HTMLInputElement;
    expect(emailInput.maxLength).toBe(254);
    expect(passwordInput.maxLength).toBe(128);

    act(() => {
      setInputValue(emailInput, 'alice@university.edu');
      setInputValue(passwordInput, secretPassword);
    });

    const form = el.querySelector('form') as HTMLFormElement;
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(onCompleteAuth).toHaveBeenCalledTimes(1);
    expect(passwordInput.value).toBe('');
    expect(JSON.stringify(onCompleteAuth.mock.calls[0]?.[0])).not.toContain(secretPassword);
    expect(JSON.stringify(window.localStorage)).not.toContain(secretPassword);
    expect(JSON.stringify(window.sessionStorage)).not.toContain(secretPassword);
  });
});

describe('MED-03: Printable HTML CSP & XSS escaping, safe filenames, and deferred ObjectURL cleanup', () => {
  it('includes strict CSP meta header and escapes XSS payloads across title, blocks, codeLang, and audio moments', () => {
    const lecture: Lecture = {
      id: 'lec_xss',
      courseId: 'c1',
      title: '<script>alert("title")</script>',
      startedAt: 1000,
      endedAt: 2000,
      durationMs: 1000,
      audioPath: '',
      status: 'COMPLETED',
    };
    const blocks: NoteBlock[] = [
      {
        id: 'b_p',
        lectureId: 'lec_xss',
        sortKey: 'a0',
        type: 'paragraph',
        contentMd: '<img src=x onerror="alert(1)"> & "quotes" \'single\'',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 0,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1000,
      },
      {
        id: 'b_code',
        lectureId: 'lec_xss',
        sortKey: 'a1',
        type: 'code',
        contentMd: '</pre><script>fetch("https://evil.example")</script>',
        codeLang: '"><svg onload=alert(2)>',
        calloutKind: null,
        audioStartMs: 1000,
        audioEndMs: 2000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1000,
      },
      {
        id: 'b_audio',
        lectureId: 'lec_xss',
        sortKey: 'a2',
        type: 'audio_bookmark',
        contentMd: '<iframe src="javascript:alert(3)"></iframe>',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 5000,
        audioEndMs: 6000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1000,
      },
    ];

    const html = formatLecturePrintableHtml(lecture, blocks);
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';" />`,
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  });

  it('sanitizes extension traversal, Windows reserved names, control chars, and length limits in toSafeExportFilename', () => {
    expect(toSafeExportFilename('CON', '.md')).toBe('note-con.md');
    expect(toSafeExportFilename('nul', 'txt')).toBe('note-nul.txt');
    expect(toSafeExportFilename('COM1', '.html')).toBe('note-com1.html');
    expect(toSafeExportFilename('LPT9', '.wav')).toBe('note-lpt9.wav');
    expect(toSafeExportFilename('Lecture 1', '../../evil.exe')).toBe('lecture-1.evilexe');
    expect(toSafeExportFilename('Lecture 1', '...///\x00')).toBe('lecture-1.txt');

    const longName = toSafeExportFilename('x'.repeat(200), '.md');
    expect(longName.endsWith('.md')).toBe(true);
    expect(longName.length).toBeLessThanOrEqual(83);
  });

  it('revokes ObjectURL in finally via deferred timer even if anchor.click() throws', async () => {
    vi.useFakeTimers();
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw new Error('click blocked');
    });

    const result = await exportPcLectureMarkdown(undefined, [], 'file');
    expect(result.ok).toBe(false);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(revokeSpy).toHaveBeenCalledWith('blob:mock-export');
  });
});

describe('LOW-1, LOW-3, and MED-01 WorkspaceShell error-handling hardening', () => {
  it('rejects array JSON, strips control/Bidi chars, and caps starredIds in useWorkspaceStorage', () => {
    const storage = makeMemoryStorage();

    storage.setItem(USER_PROFILE_STORAGE_KEY, '["not","an","object"]');
    expect(readStoredUserProfile(storage)).toEqual(GUEST_USER_PROFILE);

    storage.setItem(USER_PROFILE_STORAGE_KEY, '{corrupted json');
    expect(readStoredUserProfile(storage)).toEqual(GUEST_USER_PROFILE);

    const normalized = normalizeUserProfile({
      name: 'Ada\u202e\x07 Lovelace',
      email: 'ada\x00@example.edu',
      provider: 'email',
    });
    expect(normalized.name).toBe('Ada Lovelace');
    expect(normalized.email).toBe('ada@example.edu');

    storage.setItem(WORKSPACE_UI_PREFS_STORAGE_KEY, '["array"]');
    expect(readWorkspaceUiPreferences(storage).lastActiveView).toBe('lecture');

    const tooMany = Array.from({ length: 650 }, (_, idx) => `lec_${idx}\u202e`);
    writeStarredLectureIds(tooMany, storage);
    const loaded = readStarredLectureIds(storage);
    expect(loaded).toHaveLength(500);
    expect(loaded[0]).toBe('lec_0');

    storage.setItem(STARRED_LECTURES_STORAGE_KEY, '{broken');
    expect(readStarredLectureIds(storage)).toEqual([]);
  });

  it('debounces onSearchChange by 180ms in GlobalSearchModal and flushes immediately on Clear', () => {
    vi.useFakeTimers();
    const onSearchChange = vi.fn();
    const courses: Course[] = [
      {
        id: 'c1',
        title: 'Algorithms',
        colorHex: '#2563eb',
        glossaryHint: '',
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    mount(
      <GlobalSearchModal
        open
        isCompact={false}
        theme="light"
        courses={courses}
        lectures={[]}
        activeBlocks={[]}
        searchQuery=""
        searchHits={[]}
        supportsLectureQa
        onClose={vi.fn()}
        onSearchChange={onSearchChange}
        onSelectHit={vi.fn()}
        onSelectCourse={vi.fn()}
        onAskAiWithQuery={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );

    const input = document.body.querySelector('input[aria-label="Search Keyleaf"]') as HTMLInputElement;
    act(() => {
      setInputValue(input, 'g');
      setInputValue(input, 'gr');
      setInputValue(input, 'graph');
    });

    expect(onSearchChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(onSearchChange).toHaveBeenCalledTimes(1);
    expect(onSearchChange).toHaveBeenCalledWith('graph');

    const clearBtn = document.body.querySelector(
      'button[aria-label="Clear search query"]',
    ) as HTMLButtonElement;
    act(() => {
      clearBtn.click();
    });
    expect(onSearchChange).toHaveBeenLastCalledWith('');
  });

  it('catches runtime.importAudioFile rejections in WorkspaceShell and displays a sanitized error toast', async () => {
    window.history.replaceState({}, '', '/?demo=1&view=home');
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    activeRuntime = createHostRuntime(link);
    activeRuntime.start();
    vi.spyOn(activeRuntime, 'importAudioFile').mockRejectedValue(
      new Error('SQLite EACCES stacktrace at /secret/path'),
    );

    const el = mount(
      <HostRuntimeProvider runtime={activeRuntime}>
        <WorkspaceShell />
      </HostRuntimeProvider>,
    );
    const fileInput = el.querySelector(
      'input[data-testid="home-import-audio-input"]',
    ) as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const file = new File([new Uint8Array([1, 2, 3])], 'lecture.mp3', { type: 'audio/mpeg' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });

    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const pageText = document.body.textContent ?? '';
    expect(pageText).toContain('Could not import audio');
    expect(pageText).not.toContain('SQLite');
    expect(pageText).not.toContain('/secret/path');
  });
});
