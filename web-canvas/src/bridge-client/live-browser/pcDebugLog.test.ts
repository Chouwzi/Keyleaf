// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type DebugModule = typeof import('./pcDebugLog');
type DebugWindow = Window & {
  __voicenoteDebug?: { lines: () => string[]; download: () => void };
};

const win = window as unknown as DebugWindow;

/** The module keeps its buffer, timer and flags at module scope, so every test gets a fresh copy. */
async function loadModule(): Promise<DebugModule> {
  vi.resetModules();
  return import('./pcDebugLog');
}

function lines(): string[] {
  return win.__voicenoteDebug?.lines() ?? [];
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

describe('pcDebugLog — in-memory buffer', () => {
  it('exposes the buffer on window and appends timestamped event lines', async () => {
    const { debugLog } = await loadModule();
    expect(typeof win.__voicenoteDebug?.lines).toBe('function');

    debugLog('unit.test', { a: 1 });
    const buffered = lines();
    expect(buffered).toHaveLength(1);
    expect(buffered[0]).toContain('unit.test');
    expect(buffered[0]).toContain('{"a":1}');
    expect(buffered[0]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts API keys and authorization headers before buffering', async () => {
    const { debugLog } = await loadModule();
    debugLog('secret.key', { apiKey: 'sk-abcdef1234567890' });
    debugLog('secret.header', 'Authorization: Bearer sk-zzzzzzzzzzzzzzzz');
    const joined = lines().join('\n');
    expect(joined).not.toContain('sk-abcdef1234567890');
    expect(joined).not.toContain('sk-zzzzzzzzzzzzzzzz');
    expect(joined).toContain('sk-***');
  });

  it('survives non-serializable payloads by falling back to String()', async () => {
    const { debugLog } = await loadModule();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => debugLog('circular', circular)).not.toThrow();
    expect(lines()[0]).toContain('circular');
  });

  it('keeps only the newest 2000 lines', async () => {
    const { debugLog } = await loadModule();
    for (let i = 0; i < 2100; i += 1) debugLog('flood', { i });
    const buffered = lines();
    expect(buffered).toHaveLength(2000);
    expect(buffered[buffered.length - 1]).toContain('"i":2099');
    expect(buffered[0]).not.toContain('"i":0}');
  });
});

describe('pcDebugLog — debug flag and server sink', () => {
  it('stays silent until ?debug=1 turns the flag on, and ?debug=0 turns it off', async () => {
    const { debugLog } = await loadModule();
    const consoleSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })));

    debugLog('flag.off');
    expect(consoleSpy).not.toHaveBeenCalled();

    window.history.replaceState({}, '', '/?debug=1');
    debugLog('flag.on');
    expect(consoleSpy).toHaveBeenCalled();
    expect(window.localStorage.getItem('voicenote:debug')).toBe('1');

    window.history.replaceState({}, '', '/?debug=0');
    debugLog('flag.again');
    expect(window.localStorage.getItem('voicenote:debug')).toBeNull();
  });

  it('batches queued lines to the dev-server sink and stops after a 404', async () => {
    const { debugLog } = await loadModule();
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response('', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    window.history.replaceState({}, '', '/?debug=1');

    debugLog('sink.first');
    debugLog('sink.second');
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(800);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      lines: string[];
    };
    expect(body.lines).toHaveLength(2);
    expect(body.lines[0]).toContain('sink.first');

    // The sink answered 404 once: it is dead, so later lines are never posted again.
    debugLog('sink.third');
    await vi.advanceTimersByTimeAsync(800);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('pcDebugLog — reasoning detector', () => {
  it('logs the first reasoning sighting only once per session', async () => {
    const { debugLog, noteReasoning } = await loadModule();
    noteReasoning(0);
    expect(lines()).toHaveLength(0);

    noteReasoning(42);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('ai.reasoning_detected');

    noteReasoning(99);
    expect(lines()).toHaveLength(1);

    // The detector is independent from normal logging.
    debugLog('after.reasoning');
    expect(lines()).toHaveLength(2);
  });
});
