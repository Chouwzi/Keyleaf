import { useEffect, useRef } from 'react';
import type { HostNotice } from '../bridge-client';
import type { ToastInput } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

const CAPTURE_NOTICE_PREFIX = 'capture_notice_';
const LIVE_AI_NOTICE_TOAST_ID = 'live-ai-notice';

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

  useEffect(() => {
    onOpenSettingsRef.current = onOpenSettings;
  }, [onOpenSettings]);

  useEffect(() => {
    for (const notice of notices) {
      if (!notice.intentId?.startsWith(CAPTURE_NOTICE_PREFIX)) continue;

      const description = sanitizePlainError(notice.message);
      const isPaused = PAUSED_LIVE_NOTICE_MESSAGES.has(description);

      pushToast({
        id: LIVE_AI_NOTICE_TOAST_ID,
        kind: 'error',
        title: isPaused ? 'Live notes paused' : 'Could not update live notes',
        description,
        ...(isPaused
          ? {
              action: {
                label: 'Settings',
                onClick: () => onOpenSettingsRef.current(),
              },
            }
          : {}),
      });

      dismissNotice(notice.id);
    }
  }, [notices, dismissNotice, pushToast]);
}
