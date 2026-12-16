import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { truncateSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { MAX_SUMMARY_FILE_BYTES } from '../src/shared/fileSummary.ts';
import { extractVideoAudio } from './videoAudio.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

it.each(['not JSON', 'null', '{"streams":"invalid"}'])('reports invalid probe output as unreadable audio and cleans up', async (output) => {
  const tool = vi.mocked(spawn);
  tool.mockReset();
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  let input = '';
  tool.mockImplementationOnce((_, args) => {
    input = (args as string[]).at(-1)!;
    queueMicrotask(() => {
      child.stdout.end(output);
      child.emit('close', 0);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  async function* video() { yield Buffer.from('sample video'); }
  await expect(extractVideoAudio(video(), new AbortController().signal, () => {}, {
    ffprobe: ' \t ', ffmpeg: '',
  })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('Could not read the video audio') });
  expect(tool).toHaveBeenCalledExactlyOnceWith('ffprobe', expect.any(Array), expect.any(Object));
  await expect(stat(dirname(input))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('uses FFmpeg from PATH when its configured path is blank', async () => {
  const tool = vi.mocked(spawn);
  tool.mockReset();
  tool.mockImplementation((command, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const output = (args as string[]).at(-1)!;
    queueMicrotask(() => {
      if (command === 'ffprobe') child.stdout.end('{"streams":[{"duration":"1"}]}');
      if (command === 'ffmpeg') writeFileSync(output, 'sample audio');
      child.emit('close', 0);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  async function* video() { yield Buffer.from('sample video'); }
  const progress = vi.fn();
  const output = await extractVideoAudio(video(), new AbortController().signal, progress, {
    ffprobe: '', ffmpeg: ' ',
  });
  expect(output.audio.toString()).toBe('sample audio');
  expect(output.durationMs).toBe(1000);
  expect(tool.mock.calls.map(([command]) => command)).toEqual(['ffprobe', 'ffmpeg']);
  expect(progress).toHaveBeenLastCalledWith(100);
});

it.each([MAX_SUMMARY_FILE_BYTES, MAX_SUMMARY_FILE_BYTES + 1])('preserves the exact audio size boundary (%i bytes)', async (size) => {
  const tool = vi.mocked(spawn);
  tool.mockReset();
  tool.mockImplementation((command, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const flags = args as string[];
    queueMicrotask(() => {
      if (command === 'ffprobe') child.stdout.end('{"streams":[{"duration":"11000"}]}');
      if (command === 'ffmpeg') {
        const output = flags.at(-1)!;
        writeFileSync(output, '');
        truncateSync(output, size);
      }
      child.emit('close', 0);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  async function* video() { yield Buffer.from('sample video'); }
  const progress = vi.fn();
  const result = extractVideoAudio(video(), new AbortController().signal, progress);
  if (size <= MAX_SUMMARY_FILE_BYTES) {
    expect((await result).audio.length).toBe(size);
    expect(progress).toHaveBeenLastCalledWith(100);
  } else {
    await expect(result).rejects.toMatchObject({ status: 422, message: expect.stringContaining('too long') });
    expect(progress).not.toHaveBeenCalledWith(100);
  }
  const args = tool.mock.calls.find(([name]) => name === 'ffmpeg')?.[1] as string[];
  expect(Number(args[args.indexOf('-fs') + 1])).toBeGreaterThan(MAX_SUMMARY_FILE_BYTES);
});
