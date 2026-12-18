// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PINNED_MEET_EXTENSION_ORIGIN } from '../bridge-client';
import { ToastProvider, ToastViewport } from '../ui-primitives';
import { readMeetingNotice, useMeetingRecordingPrompt } from './useMeetingRecordingPrompt';

const source = 'keyleaf-meet-extension';
const status = (inCall: boolean, callCode = 'meeting-1') => ({
  source, type: 'MEET_CALL_STATUS', callStatus: { inCall, callCode, provider: 'zoom' },
});

it('accepts valid meeting notices and the existing extension caption relay from the pinned origin', () => {
  const allowed = new Set([PINNED_MEET_EXTENSION_ORIGIN]);
  const read = (data: unknown, origin = PINNED_MEET_EXTENSION_ORIGIN) => readMeetingNotice({ origin, data }, allowed);
  expect(read(status(true))).toEqual({ inCall: true, key: 'zoom:meeting-1' });
  expect(read(status(false))).toEqual({ inCall: false });
  expect(
    read({
      source,
      type: 'MEET_CALL_STATUS',
      callStatus: { inCall: true, provider: 'youtube', callCode: 'dQw4w9WgXcQ' },
    }),
  ).toEqual({ inCall: true, key: 'youtube:dQw4w9WgXcQ' });
  expect(
    read({
      source,
      type: 'MEET_CALL_STATUS',
      callStatus: { inCall: true, provider: 'youtube', videoId: 'abc123XYZ99' },
    }),
  ).toEqual({ inCall: true, key: 'youtube:abc123XYZ99' });
  expect(read(status(true), 'https://example.test')).toBeNull();
  expect(read({ source, type: 'MEET_CALL_STATUS', callStatus: { inCall: 'true' } })).toBeNull();
  expect(read({ source, type: 'MEET_CAPTION_LINE', line: { text: 'Hello', callCode: 'abc' } }))
    .toEqual({ inCall: true, key: 'meet:abc', fromCaption: true });
});

it('offers one recording action for a trusted meeting and only starts capture after a click', () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const parent = {} as Window;
  const original = Object.getOwnPropertyDescriptor(window, 'parent')!;
  Object.defineProperty(window, 'parent', { configurable: true, value: parent });
  const onRecord = vi.fn();
  function Panel({ enabled, ready }: { enabled: boolean; ready: boolean }) {
    useMeetingRecordingPrompt({ enabled, ready, courseId: 'course', sourceId: 'browser-meeting', onRecord });
    return <ToastViewport />;
  }
  const render = (enabled: boolean, ready = true) => act(() => {
    root.render(<ToastProvider><Panel enabled={enabled} ready={ready} /></ToastProvider>);
  });
  const send = (data: unknown, origin = PINNED_MEET_EXTENSION_ORIGIN, sender = parent) => act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, origin, source: sender }));
  });
  const recordButton = () => Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Record');
  const reactGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const actEnv = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
  reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    render(false);
    send(status(true));
    expect(recordButton()).toBeUndefined();
    send(status(false));
    render(true);
    send(status(true), 'https://example.test');
    send(status(true), PINNED_MEET_EXTENSION_ORIGIN, window);
    expect(recordButton()).toBeUndefined();
    send(status(true));
    send(status(true));
    expect(document.body.textContent?.match(/Online meeting joined/g)).toHaveLength(1);
    expect(onRecord).not.toHaveBeenCalled();
    act(() => recordButton()?.click());
    expect(onRecord).toHaveBeenCalledExactlyOnceWith('course', 'browser-meeting');
    send(status(true));
    expect(recordButton()).toBeUndefined();
    send(status(false));
    send({ source, type: 'MEET_CAPTION_LINE', line: { text: 'Delayed caption', callCode: 'meeting-1' } });
    expect(recordButton()).toBeUndefined();
    render(true, false);
    send(status(true));
    expect(recordButton()).toBeUndefined();
    render(true);
    expect(recordButton()).toBeDefined();
    send(status(false));
    expect(recordButton()).toBeUndefined();
    send({
      source,
      type: 'MEET_CALL_STATUS',
      callStatus: { inCall: true, provider: 'youtube', callCode: 'ytVid012345' },
    });
    expect(document.body.textContent).toContain('YouTube video opened');
    expect(recordButton()).toBeDefined();
    send({
      source,
      type: 'MEET_CALL_STATUS',
      callStatus: { inCall: false, provider: 'youtube' },
    });
    expect(recordButton()).toBeUndefined();
  } finally {
    act(() => root.unmount());
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = actEnv;
    Object.defineProperty(window, 'parent', original);
    container.remove();
  }
});
