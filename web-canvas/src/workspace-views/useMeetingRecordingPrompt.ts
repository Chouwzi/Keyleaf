import { useEffect, useEffectEvent, useRef } from 'react';
import {
  parseMeetCaptionMessage, resolveAllowedMeetExtensionOrigins, subscribeToMeetingWorkspace,
  type MeetingWorkspaceMessage,
} from '../bridge-client';
import { useToast } from '../ui-primitives';

const TOAST_ID = 'meeting-recording-offer';

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function readMeetingNotice(event: Pick<MessageEvent, 'origin' | 'data'>, allowed: ReadonlySet<string>) {
  if (!allowed.has(event.origin)) return null;
  const data = objectValue(event.data);
  if (!data || (data.source !== 'keyleaf-meet-extension' && data.source !== 'voicenote-meet-extension')) return null;
  if (data.type === 'MEET_CALL_STATUS') {
    const status = objectValue(data.callStatus);
    if (!status || typeof status.inCall !== 'boolean') return null;
    if (!status.inCall) return { inCall: false } as const;
    let rawCode = '';
    if (typeof status.callCode === 'string' && status.callCode.trim()) {
      rawCode = status.callCode;
    } else if (typeof status.videoId === 'string') {
      rawCode = status.videoId;
    }
    const code = rawCode.trim().slice(0, 40);
    const provider =
      status.provider === 'teams' || status.provider === 'zoom' || status.provider === 'youtube'
        ? status.provider
        : 'meet';
    return { inCall: true, key: code ? `${provider}:${code}` : provider } as const;
  }

  // The existing Meet extension can signal activity through its first validated caption.
  if (!parseMeetCaptionMessage(event, allowed)) return null;
  const line = objectValue(data.line) ?? data;
  const code = typeof line.callCode === 'string' ? line.callCode.trim().slice(0, 40) : '';
  const provider =
    line.provider === 'teams' || line.provider === 'zoom' || line.provider === 'youtube'
      ? line.provider
      : 'meet';
  return { inCall: true, key: code ? `${provider}:${code}` : provider, fromCaption: true } as const;
}

interface RecordingPromptOptions {
  enabled: boolean;
  ready: boolean;
  courseId: string | null;
  sourceId: string | undefined;
  onRecord: (courseId: string, sourceId: string) => void;
}

export function useMeetingRecordingPrompt({ enabled, ready, courseId, sourceId, onRecord }: RecordingPromptOptions): void {
  const { pushToast, dismissToast } = useToast();
  const currentMeeting = useRef<string | null>(null);
  const shown = useRef<string | null>(null);
  const explicitStatusSeen = useRef(false);
  const recordCurrent = useRef<(() => void) | null>(null);

  const updatePrompt = useEffectEvent(() => {
    const key = currentMeeting.current;
    if (!enabled || !ready || !courseId || !sourceId || !key) {
      if (recordCurrent.current) dismissToast(TOAST_ID);
      recordCurrent.current = null;
      return;
    }
    recordCurrent.current = () => onRecord(courseId, sourceId);
    if (shown.current === key) return;
    shown.current = key;
    const title =
      key === 'youtube' || key.startsWith('youtube:')
        ? 'YouTube video opened'
        : 'Online meeting joined';
    pushToast({
      id: TOAST_ID, kind: 'info', title, durationMs: 12_000,
      action: { label: 'Record', onClick: () => {
        if (currentMeeting.current === key) recordCurrent.current?.();
      } },
    });
  });

  useEffect(() => {
    updatePrompt();
  }, [enabled, ready, courseId, sourceId, onRecord, dismissToast]);

  useEffect(() => {
    const allowed = resolveAllowedMeetExtensionOrigins();
    const receive = (event: MeetingWorkspaceMessage) => {
      if (window.parent === window || event.source !== window.parent || !allowed.has(event.origin)) return;
      const notice = readMeetingNotice(event, allowed);
      if (!notice) return;
      if (!notice.inCall) {
        explicitStatusSeen.current = true;
        currentMeeting.current = null;
        shown.current = null;
      } else if (!('fromCaption' in notice)) {
        explicitStatusSeen.current = true;
        currentMeeting.current = notice.key;
      } else if (!explicitStatusSeen.current) {
        currentMeeting.current = notice.key;
      }
      updatePrompt();
    };
    window.addEventListener('message', receive);
    const unsubscribe = subscribeToMeetingWorkspace(window, allowed, receive);
    return () => {
      unsubscribe();
      window.removeEventListener('message', receive);
      dismissToast(TOAST_ID);
    };
  }, [dismissToast]);
}
