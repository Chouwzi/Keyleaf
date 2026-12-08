import { useEffect, useRef } from 'react';
import type { HostNotice } from '../bridge-client';
import type { ToastInput } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

const CAPTURE_NOTICE_PREFIX = 'capture_notice_';
const LIVE_AI_NOTICE_TOAST_ID = 'live-ai-notice';
const MAX_SEEN_NOTICE_IDS = 200;

function rememberNoticeId(seen: Set<string>, id: string): void {
  seen.add(id);
  while (seen.size > MAX_SEEN_NOTICE_IDS) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

const PAUSED_LIVE_NOTICE_MESSAGES = new Set<string>([
  'Invalid access key.',
  'Access denied. Check your access key.',
  'Access denied. Check your access key or private access settings.',
  'Selected note mode was not found on the server.',
  'Usage limit reached for this note mode. Switch modes or try again later.',
  'Enter a valid server address.',
  'Enter a fast note mode name.',
  'Enter a deep summary mode name.',
]);

export interface UseHostNoticeToastsOptions {
  notices: readonly HostNotice[];
  dismissNotice: (id: string) => void;
  pushToast: (input: ToastInput) => string;
  onOpenSettings: () => void;
}

export function useHostNoticeToasts({
  notices,
  dismissNotice,
  pushToast,
  onOpenSettings,
}: UseHostNoticeToastsOptions): void {
  const onOpenSettingsRef = useRef(onOpenSettings);
  const seenIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    onOpenSettingsRef.current = onOpenSettings;
  }, [onOpenSettings]);

  useEffect(() => {
    const seen = seenIdsRef.current;
    let selected: { description: string; isPaused: boolean } | null = null;
    const toDismiss: string[] = [];

    for (const notice of notices) {
      if (!notice.intentId?.startsWith(CAPTURE_NOTICE_PREFIX)) continue;
      if (seen.has(notice.id)) continue;

      rememberNoticeId(seen, notice.id);
      toDismiss.push(notice.id);

      const description = sanitizePlainError(notice.message);
      const isPaused = PAUSED_LIVE_NOTICE_MESSAGES.has(description);

      // Paused notices (with Settings action) win over transient notices arriving
      // together; among equal priority, the latest notice wins.
      if (!selected || isPaused || !selected.isPaused) {
        selected = { description, isPaused };
      }
    }

    if (selected) {
      pushToast({
        id: LIVE_AI_NOTICE_TOAST_ID,
        kind: 'error',
        title: selected.isPaused ? 'Live notes paused' : 'Could not update live notes',
        description: selected.description,
        ...(selected.isPaused
          ? {
              action: {
                label: 'Settings',
                onClick: () => onOpenSettingsRef.current(),
              },
            }
          : {}),
      });
    }

    for (const id of toDismiss) {
      dismissNotice(id);
    }
  }, [notices, dismissNotice, pushToast]);
}
