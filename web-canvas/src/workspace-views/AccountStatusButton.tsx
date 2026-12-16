import { useRef, useState } from 'react';
import type { CloudSyncStatusSnapshot } from '../bridge-client';
import { CustomButton, Icon, Popover, Tooltip, type IconName } from '../ui-primitives';
import { useOptionalCloudSession } from './useCloudSession';
import { GUEST_USER_PROFILE, type ProfileProvider, type UserProfile } from './useWorkspaceStorage';

export type AccountStatusButtonProps = Readonly<{
  userProfile?: UserProfile;
  isCompact?: boolean;
  syncStatus?: CloudSyncStatusSnapshot;
  isCloudAuthenticated?: boolean;
  onOpenAccount?: () => void;
  onOpenSettings?: () => void;
  onSyncNow?: () => void | Promise<void>;
  onSignOut?: () => void;
}>;

interface SyncBadgeMeta {
  label: string;
  icon: IconName;
  color: string;
}

function getSyncBadgeMeta(
  status: CloudSyncStatusSnapshot | undefined,
  isCloudAuthenticated: boolean,
): SyncBadgeMeta {
  if (!isCloudAuthenticated || !status || status.status === 'local') {
    return {
      label: 'Local',
      icon: 'cloud-off',
      color: 'var(--text-secondary)',
    };
  }
  switch (status.status) {
    case 'syncing':
      return {
        label: 'Syncing...',
        icon: 'refresh-cw',
        color: 'var(--accent-text)',
      };
    case 'synced':
      return {
        label: 'Synced',
        icon: 'cloud',
        color: 'var(--success-text)',
      };
    case 'offline':
      return {
        label: 'Offline',
        icon: 'cloud-off',
        color: 'var(--text-secondary)',
      };
    case 'error':
      return {
        label: 'Sync issue - Retry',
        icon: 'alert-triangle',
        color: 'var(--danger-text)',
      };
  }
}

function formatProviderBadge(provider: ProfileProvider): string {
  switch (provider) {
    case 'google':
      return 'Google';
    case 'facebook':
      return 'Facebook';
    case 'github':
      return 'GitHub';
    case 'email':
      return 'Keyleaf Account';
    case 'guest':
      return 'Local Only';
  }
}

function formatLastSynced(timestampMs: number | null): string {
  if (!timestampMs) return 'Not synced yet';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 30) return 'Synced just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Synced ${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `Synced ${diffHr}h ago`;
}

export function AccountStatusButton({
  userProfile,
  isCompact = false,
  syncStatus: explicitSyncStatus,
  isCloudAuthenticated: explicitAuthed,
  onOpenAccount,
  onOpenSettings,
  onSyncNow,
  onSignOut,
}: AccountStatusButtonProps) {
  const cloudCtx = useOptionalCloudSession();
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const profile = userProfile ?? cloudCtx?.profile ?? GUEST_USER_PROFILE;
  const syncStatus = explicitSyncStatus ?? cloudCtx?.syncStatus;
  const isAuthed =
    explicitAuthed ??
    (cloudCtx ? cloudCtx.isAuthenticated : false);
  const handleSyncNow = onSyncNow ?? cloudCtx?.syncNow;
  const handleSignOut = onSignOut ?? cloudCtx?.signOutToGuest;

  const isGuest = profile.provider === 'guest';
  const badge = getSyncBadgeMeta(syncStatus, isAuthed);

  if (isGuest) {
    if (!onOpenAccount) return null;
    if (isCompact) {
      return (
        <Tooltip content="Sign in" placement="bottom">
          <CustomButton
            variant="icon"
            visualSize="md"
            aria-label="Sign in"
            data-testid="account-sign-in-button"
            onClick={onOpenAccount}
          >
            <Icon name="user" size={18} />
          </CustomButton>
        </Tooltip>
      );
    }
    return (
      <CustomButton
        variant="outline"
        visualSize="sm"
        aria-label="Sign in"
        data-testid="account-sign-in-button"
        onClick={onOpenAccount}
      >
        <Icon name="user" size={14} />
        <span>Sign in</span>
      </CustomButton>
    );
  }

  return (
    <>
      <Tooltip content={`${profile.name} (${badge.label})`} placement="bottom">
        <button
          ref={triggerRef}
          type="button"
          data-testid="account-status-button"
          aria-label={`Account menu for ${profile.name}, ${badge.label}`}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((prev) => !prev)}
          className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
        >
          <span
            className={`inline-flex items-center gap-1.5 rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] ${
              isCompact ? 'h-[32px] px-1.5' : 'h-[32px] pl-1 pr-2.5'
            }`}
            style={{
              backgroundColor: 'var(--bg-subtle)',
              border: '1px solid var(--border-control)',
              color: 'var(--text-primary)',
            }}
          >
            <span
              aria-hidden="true"
              className="inline-flex size-[24px] shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-text)',
              }}
            >
              {profile.initials}
            </span>
            {!isCompact ? (
              <span
                className="inline-flex items-center gap-1 text-[12px] font-medium"
                style={{ color: badge.color }}
              >
                <Icon
                  name={badge.icon}
                  size={13}
                  className={syncStatus?.status === 'syncing' ? 'animate-spin' : undefined}
                />
                <span>{badge.label}</span>
              </span>
            ) : null}
          </span>
        </button>
      </Tooltip>

      <Popover
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        anchorRef={triggerRef}
        ariaLabel="Account and sync status"
        align="end"
        placement="bottom"
        showArrow
        className="w-[272px] p-3"
      >
        <div className="flex flex-col gap-3 select-none">
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className="inline-flex size-[36px] shrink-0 items-center justify-center rounded-full text-[13px] font-semibold"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-text)',
              }}
            >
              {profile.initials}
            </span>
            <div className="min-w-0 flex-1">
              <div
                className="truncate text-[13.5px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {profile.name}
              </div>
              <div
                className="truncate text-[12px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {profile.email}
              </div>
            </div>
          </div>

          <div
            className="flex flex-col gap-1.5 rounded-[10px] px-2.5 py-2"
            style={{
              backgroundColor: 'var(--bg-rail)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className="inline-flex items-center gap-1.5 text-[12px] font-medium"
                style={{ color: badge.color }}
              >
                <Icon
                  name={badge.icon}
                  size={13}
                  className={syncStatus?.status === 'syncing' ? 'animate-spin' : undefined}
                />
                <span>{badge.label}</span>
              </span>
              <span
                className="rounded-full px-1.5 py-0.5 text-[10.5px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                {formatProviderBadge(profile.provider)}
              </span>
            </div>
            <span className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              {isAuthed
                ? syncStatus?.lastError
                  ? syncStatus.lastError
                  : formatLastSynced(syncStatus?.lastSyncedAt ?? null)
                : 'Saved on this device only'}
            </span>
          </div>

          <div className="flex flex-col gap-1">
            {isAuthed && handleSyncNow ? (
              <CustomButton
                variant="secondary"
                visualSize="sm"
                className="w-full justify-start"
                loading={syncStatus?.status === 'syncing'}
                onClick={() => {
                  void handleSyncNow();
                }}
              >
                <Icon name="refresh-cw" size={14} />
                <span>
                  {syncStatus?.status === 'error' || syncStatus?.status === 'offline'
                    ? 'Retry sync'
                    : 'Sync now'}
                </span>
              </CustomButton>
            ) : null}

            {onOpenSettings ? (
              <CustomButton
                variant="ghost"
                visualSize="sm"
                className="w-full justify-start"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings();
                }}
              >
                <Icon name="settings" size={14} />
                <span>Settings</span>
              </CustomButton>
            ) : null}

            {onOpenAccount ? (
              <CustomButton
                variant="ghost"
                visualSize="sm"
                className="w-full justify-start"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenAccount();
                }}
              >
                <Icon name="user" size={14} />
                <span>Switch account</span>
              </CustomButton>
            ) : null}

            {handleSignOut ? (
              <CustomButton
                variant="ghost"
                visualSize="sm"
                className="w-full justify-start"
                style={{ color: 'var(--danger-text)' }}
                onClick={() => {
                  setMenuOpen(false);
                  handleSignOut();
                }}
              >
                <Icon name="log-out" size={14} />
                <span>Sign out</span>
              </CustomButton>
            ) : null}
          </div>
        </div>
      </Popover>
    </>
  );
}
