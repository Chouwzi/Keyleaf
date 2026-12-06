import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

const LOG_DIR = path.resolve(process.cwd(), 'logs');
const LOG_FILE = path.join(LOG_DIR, 'voicenote-debug.log');
const MAX_BYTES = 20 * 1024 * 1024;

/** Appends lines to logs/voicenote-debug.log (rotates to .old past 20 MB). */
export function appendDebugLines(lines: string[]): void {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
    fs.appendFileSync(LOG_FILE, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // Logging must never break the dev server
  }
}

export function serverLog(event: string, data?: unknown): void {
  const detail = data instanceof Error ? data.message : data === undefined ? '' : ` ${JSON.stringify(data)}`;
  appendDebugLines([`${new Date().toISOString()} [server] ${event}${detail}`]);
}

export function handleDebugLogRequest(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  if (req.url !== '/__debug_log' || req.method !== 'POST') {
    next();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size <= 1_000_000) chunks.push(c);
  });
  req.on('end', () => {
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { lines?: unknown };
      if (Array.isArray(parsed.lines)) appendDebugLines(parsed.lines.map((l) => String(l)));
    } catch {
      // Ignore malformed log payloads
    }
    res.statusCode = 204;
    res.end();
  });
}
