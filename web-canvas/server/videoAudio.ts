import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const MAX_EXTRACTED_VIDEO_AUDIO_BYTES = 50 * 1024 * 1024;

// Leave room for a complete MP3 frame beyond the accepted limit so a capped output is rejected.
const EXTRA_AUDIO_BYTES = 64 * 1024;
const VIDEO_INPUT_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,asf';
const LOCAL_INPUT = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', VIDEO_INPUT_FORMATS];

export interface VideoAudioTools {
  ffmpeg?: string;
  ffprobe?: string;
}

export class VideoAudioError extends Error {
  constructor(readonly status: 422 | 503, message: string) {
    super(message);
  }
}

function runTool(
  executable: string,
  args: string[],
  signal: AbortSignal,
  onLine?: (line: string) => void,
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let error: Error | undefined;
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      output += text;
      if (onLine) {
        const lines = output.split('\n');
        output = lines.pop() ?? '';
        for (const line of lines) onLine(line.trim());
      }
    });
    child.stderr.resume();
    child.once('error', (cause) => { error = cause; });
    child.once('close', (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(error);
      else if (code !== 0) reject(new Error('Media command failed.'));
      else resolve(output);
    });
  });
}

async function mediaCommand(
  executable: string,
  args: string[],
  signal: AbortSignal,
  onLine?: (line: string) => void,
): Promise<string> {
  try {
    return await runTool(executable, args, signal, onLine);
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new VideoAudioError(503, 'Video audio extraction needs FFmpeg and FFprobe on this computer.');
    }
    throw new VideoAudioError(422, 'Could not read the video audio. Try another copy or format.');
  }
}

type ProbeOutput = { streams?: { duration?: string }[]; format?: { duration?: string } };

function parseProbeOutput(raw: string): ProbeOutput {
  try {
    const info = JSON.parse(raw) as ProbeOutput | null;
    if (info && typeof info === 'object' && !Array.isArray(info) &&
        (info.streams === undefined || Array.isArray(info.streams))) return info;
  } catch {
    // An invalid probe response is handled like unreadable audio.
  }
  throw new VideoAudioError(422, 'Could not read the video audio. Try another copy or format.');
}

export async function extractVideoAudio(
  source: AsyncIterable<Buffer>,
  signal: AbortSignal,
  onProgress: (percent: number | null) => void,
  tools: VideoAudioTools = {},
): Promise<{ audio: Buffer; durationMs: number }> {
  return withExtractedVideoAudio(source, signal, onProgress, tools, async ({ path, durationMs }) => ({
    audio: await readFile(path, { signal }),
    durationMs,
  }));
}

export async function withExtractedVideoAudio<T>(
  source: AsyncIterable<Buffer>,
  signal: AbortSignal,
  onProgress: (percent: number | null) => void,
  tools: VideoAudioTools,
  useAudio: (audio: { path: string; size: number; durationMs: number }) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'keyleaf-video-'));
  const input = join(directory, 'source');
  const output = join(directory, 'audio.mp3');
  try {
    await pipeline(source, createWriteStream(input), { signal });
    onProgress(null);
    const raw = await mediaCommand(tools.ffprobe?.trim() || 'ffprobe', [
      '-v', 'error', ...LOCAL_INPUT, '-select_streams', 'a:0',
      '-show_entries', 'stream=duration:format=duration', '-of', 'json', input,
    ], signal);
    const info = parseProbeOutput(raw);
    const track = info.streams?.[0];
    if (!track) throw new VideoAudioError(422, 'This video does not have an audio track.');
    const trackDuration = Number(track.duration);
    const duration = Number.isFinite(trackDuration) && trackDuration > 0
      ? trackDuration : Number(info.format?.duration);
    const hasDuration = Number.isFinite(duration) && duration > 0;
    if (hasDuration) onProgress(0);
    let lastPercent = 0;
    let endTimeUs = 0;
    await mediaCommand(tools.ffmpeg?.trim() || 'ffmpeg', [
      '-v', 'error', '-nostdin', '-nostats', '-progress', 'pipe:1', ...LOCAL_INPUT, '-i', input,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1',
      '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '40k',
      '-fs', String(MAX_EXTRACTED_VIDEO_AUDIO_BYTES + EXTRA_AUDIO_BYTES), output,
    ], signal, (line) => {
      if (!line.startsWith('out_time_us=')) return;
      const timestamp = Number(line.slice('out_time_us='.length));
      if (!Number.isFinite(timestamp) || timestamp <= 0) return;
      endTimeUs = Math.max(endTimeUs, timestamp);
      if (!hasDuration) return;
      const percent = Math.min(99, Math.floor(timestamp / (duration * 10_000)));
      if (percent > lastPercent) {
        lastPercent = percent;
        onProgress(percent);
      }
    });
    const { size } = await stat(output);
    if (!size) throw new VideoAudioError(422, 'This video has no readable audio.');
    if (size > MAX_EXTRACTED_VIDEO_AUDIO_BYTES) {
      throw new VideoAudioError(422, 'The video audio is too long to process in one file. Try splitting the video.');
    }
    signal.throwIfAborted();
    onProgress(100);
    const durationMs = Math.round(endTimeUs > 0 ? endTimeUs / 1000 : hasDuration ? duration * 1000 : 0);
    return await useAudio({ path: output, size, durationMs });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
