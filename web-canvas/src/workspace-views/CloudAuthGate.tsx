import type { ReactNode } from 'react';
import type { AppTheme } from '../bridge-client';
import { useI18n } from '../i18n';
import { Icon, KeyleafLogo } from '../ui-primitives';
import { useOptionalCloudSession } from './useCloudSession';
import type { UserProfile } from './useWorkspaceStorage';
import { WelcomeSignInView } from './WelcomeSignInView';

export type CloudAuthGateProps = Readonly<{
  isCompact: boolean;
  theme: AppTheme;
  onCompleteAuth: (profile: UserProfile) => void;
  onToggleTheme: () => void;
  children: ReactNode;
}>;

/**
 * Enforces mandatory sign-in in cloud mode (`cloudBaseUrl !== null`) and holds a calm
 * loading view while checking same-origin server availability / hydrating the active session
 * so unauthenticated visitors never see a workspace flash. Transparent in offline/test mode.
 */
export function CloudAuthGate({
  isCompact,
  theme,
  onCompleteAuth,
  onToggleTheme,
  children,
}: CloudAuthGateProps) {
  const { t } = useI18n();
  const cloud = useOptionalCloudSession();

  if (!cloud || (!cloud.authBootstrapping && !cloud.requiresAuthGate)) {
    return <>{children}</>;
  }

  if (cloud.authBootstrapping) {
    return (
      <div
        data-view="auth-bootstrapping"
        role="status"
        aria-live="polite"
        className="flex w-full flex-col items-center justify-center gap-4 px-6"
        style={{
          height: 'var(--vn-viewport-height, 100dvh)',
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-primary)',
        }}
      >
        <KeyleafLogo size={26} />
        <div
          className="inline-flex items-center gap-2 text-[13.5px] font-medium"
          style={{ color: 'var(--text-secondary)' }}
        >
          <Icon name="refresh-cw" size={15} className="animate-spin" />
          <span>{t('auth.connecting')}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      data-view="auth-gate"
      className="flex w-full flex-col overflow-hidden"
      style={{
        height: 'var(--vn-viewport-height, 100dvh)',
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
        paddingLeft: 'env(safe-area-inset-left)',
        paddingRight: 'env(safe-area-inset-right)',
      }}
    >
      <WelcomeSignInView
        isCompact={isCompact}
        theme={theme}
        currentProfile={cloud.profile}
        cloudAuth={cloud}
        mandatoryAuth
        onCompleteAuth={onCompleteAuth}
        onContinueGuest={() => undefined}
        onToggleTheme={onToggleTheme}
      />
    </div>
  );
}
