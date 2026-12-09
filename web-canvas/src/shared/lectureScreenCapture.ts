async function waitForScreenFrame(video: HTMLVideoElement) {
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const wait = AbortSignal.timeout(8_000);
  await new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error('The shared screen did not provide a frame.'));
    video.addEventListener('loadeddata', () => resolve(), { once: true, signal: wait });
    video.addEventListener('error', fail, { once: true, signal: wait });
    wait.addEventListener('abort', fail, { once: true });
  });
}

export async function takeLectureScreenshot(): Promise<File> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  try {
    video.srcObject = stream;
    const frame = waitForScreenFrame(video);
    await Promise.all([video.play(), frame]);
    const scale = Math.min(1, 1_920 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context || !video.videoWidth) throw new Error('The shared screen did not provide an image.');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Could not save the screen image.');
    return new File([blob], 'Screen capture.png', { type: 'image/png' });
  } finally {
    video.srcObject = null;
    for (const track of stream.getTracks()) track.stop();
  }
}
