import { VIDEO_AUDIO_DURATION_HEADER, VIDEO_AUDIO_IMPORT_PATH } from '../../shared/fileSummary';
import { isLoopbackHost } from '../pwa/cloudSyncClient';

export async function importVideoAudio(
  file: File,
  extension: string,
  signal: AbortSignal,
): Promise<{ audio: Blob; durationMs: number }> {
  if (typeof window === 'undefined' || !isLoopbackHost(window.location.hostname)) {
    throw new Error('Open the local Keyleaf web app to import this video.');
  }
  const response = await fetch(VIDEO_AUDIO_IMPORT_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Keyleaf-File-Extension': extension,
    },
    body: file,
    redirect: 'error',
    signal,
  });
  const type = response.headers.get('Content-Type');
  if (!response.ok && type?.startsWith('application/json')) {
    const result = await response.json().catch(() => null) as { error?: unknown } | null;
    if (typeof result?.error === 'string') throw new Error(result.error);
  }
  if (!response.ok || type !== 'audio/mpeg') {
    await response.body?.cancel();
    throw new Error('Open the local Keyleaf web app to import this video.');
  }

  const durationMs = Number(response.headers.get(VIDEO_AUDIO_DURATION_HEADER));
  return {
    audio: await response.blob(),
    durationMs: Number.isSafeInteger(durationMs) && durationMs > 0 ? durationMs : 0,
  };
}
