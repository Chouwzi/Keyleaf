import { afterEach, expect, it, vi } from 'vitest';
import { takeLectureScreenshot } from './lectureScreenCapture';

function mockDisplay() {
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] };
  const getDisplayMedia = vi.fn(async () => stream);
  const video = {
    readyState: 2, videoWidth: 3_840, videoHeight: 2_160,
    play: vi.fn(async () => {}), srcObject: null,
  };
  const drawImage = vi.fn();
  const jpeg = new Blob(['image'], { type: 'image/jpeg' });
  const canvas = {
    width: 0, height: 0, getContext: () => ({ drawImage }),
    toBlob: vi.fn((callback: BlobCallback, _type: string, _quality: number) => callback(jpeg)),
  };
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
  vi.stubGlobal('HTMLMediaElement', { HAVE_CURRENT_DATA: 2 });
  vi.stubGlobal('document', { createElement: (tag: string) => tag === 'video' ? video : canvas });
  return { video, canvas, getDisplayMedia, drawImage, stop };
}

afterEach(() => vi.unstubAllGlobals());

it('downsizes a frame, retries JPEG encoding and releases the stream', async () => {
  const { video, canvas, getDisplayMedia, drawImage, stop } = mockDisplay();
  canvas.toBlob.mockImplementationOnce((callback) => callback(null));
  const file = await takeLectureScreenshot();
  expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false });
  expect(canvas).toMatchObject({ width: 1920, height: 1080 });
  expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 1920, 1080);
  expect(canvas.toBlob.mock.calls.map(([, , quality]) => quality)).toEqual([0.92, 0.75]);
  expect(file).toMatchObject({ name: 'Screen capture.jpg', type: 'image/jpeg' });
  expect(video.srcObject).toBeNull();
  expect(stop).toHaveBeenCalledTimes(1);
});

it('releases all screen resources when the browser cannot play the stream', async () => {
  const { video, canvas, stop } = mockDisplay();
  video.play.mockRejectedValueOnce(new Error('Screen unavailable'));
  await expect(takeLectureScreenshot()).rejects.toThrow('Screen unavailable');
  expect(video.srcObject).toBeNull();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(canvas.toBlob).not.toHaveBeenCalled();
});
