/**
 * Debug log. Always keeps the last 2000 lines in memory. Turn on file logging by opening
 * the app with ?debug=1 (?debug=0 turns it off): lines are also printed to the browser
 * console and, on the dev server, appended to logs/voicenote-debug.log.
 * From the browser console: __voicenoteDebug.download() saves the buffer as a file.
 */
const MAX_LINES = 2000;
const FLAG_KEY = 'voicenote:debug';
const buffer: string[] = [];
let queue: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let serverSinkDead = false;

function redact(text: string): string {
  return text.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***').replace(/("?(?:authorization|apiKey|api_key)"?\s*[:=]\s*"?)[^",}\s]+/gi, '$1***');
}

function readFlag(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    const q = new URLSearchParams(window.location?.search ?? '').get('debug');
    if (q === '1') window.localStorage.setItem(FLAG_KEY, '1');
    if (q === '0') window.localStorage.removeItem(FLAG_KEY);
    return window.localStorage.getItem(FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

function flush(): void {
  timer = null;
  const lines = queue;
  queue = [];
  if (lines.length === 0 || serverSinkDead || typeof fetch !== 'function') return;
  void fetch('/__debug_log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines }),
    keepalive: true,
  })
    .then((res) => { if (res.status === 404) serverSinkDead = true; })
    .catch(() => { serverSinkDead = true; });
}

export function debugLog(event: string, data?: unknown): void {
  let detail = '';
  if (data !== undefined) {
    try { detail = ` ${JSON.stringify(data)}`; } catch { detail = ` ${String(data)}`; }
  }
  const line = redact(`${new Date().toISOString()} ${event}${detail}`);
  buffer.push(line);
  if (buffer.length > MAX_LINES) buffer.shift();
  if (!readFlag()) return;
  console.debug('[voicenote]', line);
  queue.push(line);
  if (!timer) timer = setTimeout(flush, 800);
}

if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__voicenoteDebug = {
    lines: () => [...buffer],
    download: () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([buffer.join('\n')], { type: 'text/plain;charset=utf-8' }));
      a.download = 'voicenote-debug.log';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    },
  };
}

let reasoningSeen = false;
/** Called when a streamed reply carries reasoning text, i.e. the model is still thinking. */
export function noteReasoning(chars: number): void {
  if (reasoningSeen || chars <= 0) return;
  reasoningSeen = true;
  debugLog('ai.reasoning_detected', { note: 'model streams reasoning even though thinking-off params were sent' });
}
