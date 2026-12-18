import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AppTheme, OAuthProviderId } from '../bridge-client';
import { useI18n, type TranslationKey } from '../i18n';
import {
  CustomButton,
  FluidDropletOrb,
  Icon,
  KeyleafLogo,
  SegmentedControl,
  useToast,
} from '../ui-primitives';
import { AuthLanguageMenu } from './AuthLanguageMenu';
import { isValidEmailAddress, MAX_EMAIL_LENGTH } from './emailValidation';
import { resolveLandingPageUrl } from './landingNavigation';
import { sanitizePlainError } from './plainErrors';
import { useOptionalCloudSession, type CloudSessionController } from './useCloudSession';
import {
  deriveProfileInitials,
  type ProfileProvider,
  type UserProfile,
} from './useWorkspaceStorage';

export type WelcomeSignInViewProps = Readonly<{
  isCompact: boolean;
  theme: AppTheme;
  currentProfile: UserProfile;
  cloudAuth?: CloudSessionController | null;
  mandatoryAuth?: boolean;
  onCompleteAuth: (profile: UserProfile) => void;
  onContinueGuest: () => void;
  onToggleTheme: () => void;
}>;

type AuthMode = 'signin' | 'signup';
type AuthErrorState =
  | Readonly<{ key: TranslationKey; params?: Readonly<Record<string, string | number>> }>
  | Readonly<{ raw: string }>
  | null;

const MAX_NAME_LENGTH = 80;
const MAX_PASSWORD_LENGTH = 128;
const FEATURE_HIGHLIGHT_KEYS = [
  'auth.highlight1',
  'auth.highlight2',
  'auth.highlight3',
] as const;

function deriveNameFromEmail(email: string): string {
  const localPart = email.split('@')[0] ?? '';
  const words = localPart
    .split(/[._-]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (words.length === 0) return 'Keyleaf Learner';
  return words
    .slice(0, 3)
    .map((word) => `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`)
    .join(' ');
}

function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
      />
    </svg>
  );
}

function FacebookMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path
        fill="#1877F2"
        d="M24 12.073C24 5.405 18.627 0 12 0S0 5.405 0 12.073C0 18.1 4.388 23.094 10.125 24v-8.437H7.078v-3.49h3.047V9.413c0-3.025 1.792-4.697 4.533-4.697 1.312 0 2.686.235 2.686.235v2.97h-1.514c-1.491 0-1.956.93-1.956 1.886v2.265h3.328l-.532 3.49h-2.796V24C19.612 23.094 24 18.1 24 12.073Z"
      />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

export function WelcomeSignInView({
  isCompact,
  theme,
  currentProfile,
  cloudAuth,
  mandatoryAuth,
  onCompleteAuth,
  onContinueGuest,
  onToggleTheme,
}: WelcomeSignInViewProps) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const ctxCloud = useOptionalCloudSession();
  const effectiveCloud = cloudAuth !== undefined ? cloudAuth : ctxCloud;
  const isCloudMode = Boolean(effectiveCloud?.isCloudConfigured);
  const isMandatoryAuth = mandatoryAuth ?? Boolean(isCloudMode && !effectiveCloud?.isAuthenticated);
  const showActiveProfileBanner =
    currentProfile.provider !== 'guest' &&
    (!isCloudMode || Boolean(effectiveCloud?.isAuthenticated));
  const landingUrl = resolveLandingPageUrl();
  const registrationAllowed = !isCloudMode || effectiveCloud?.providers?.registrationEnabled !== false;

  const [mode, setMode] = useState<AuthMode>('signin');
  const [fullName, setFullName] = useState(
    currentProfile.provider !== 'guest' ? currentProfile.name : '',
  );
  const [email, setEmail] = useState(
    currentProfile.provider !== 'guest' && isValidEmailAddress(currentProfile.email)
      ? currentProfile.email
      : '',
  );
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<AuthErrorState>(null);
  const [errorField, setErrorField] = useState<'name' | 'email' | 'password' | null>(null);

  useEffect(() => {
    if (!registrationAllowed && mode === 'signup') {
      setMode('signin');
    }
  }, [mode, registrationAllowed]);

  const localErrorMessage =
    errorState === null
      ? null
      : 'key' in errorState
        ? t(errorState.key, errorState.params)
        : errorState.raw;
  const activeErrorMessage =
    localErrorMessage ?? (isCloudMode ? effectiveCloud?.oauthError ?? null : null);
  const isBusy = submitting || Boolean(isCloudMode && effectiveCloud?.authLoading);

  const authBaseId = useId();
  const signinTabId = `${authBaseId}-tab-signin`;
  const signupTabId = `${authBaseId}-tab-signup`;
  const authPanelId = `${authBaseId}-panel`;
  const errorMessageId = `${authBaseId}-error`;
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);

  const isSignUp = mode === 'signup' && registrationAllowed;
  const inputFontClass = isCompact ? 'text-[16px]' : 'text-[14px]';

  const allOAuthProviders = [
    { id: 'google' as const, label: 'Google', mark: <GoogleMark /> },
    { id: 'facebook' as const, label: 'Facebook', mark: <FacebookMark /> },
    { id: 'github' as const, label: 'GitHub', mark: <GitHubMark /> },
  ];

  const enabledCloudProviders = isCloudMode
    ? allOAuthProviders.filter(
        (item) => effectiveCloud?.providers?.providers[item.id]?.enabled === true,
      )
    : allOAuthProviders;

  const handleModeChange = (nextMode: AuthMode) => {
    if (nextMode === 'signup' && !registrationAllowed) return;
    setMode(nextMode);
    setErrorState(null);
    setErrorField(null);
    effectiveCloud?.clearOAuthError();
  };

  const handleProviderSignIn = (provider: Exclude<ProfileProvider, 'guest' | 'email'>) => {
    if (isCloudMode && effectiveCloud) {
      setErrorState(null);
      effectiveCloud.clearOAuthError();
      effectiveCloud.startOAuthSignIn(provider as OAuthProviderId);
      return;
    }

    const providerTitle =
      provider === 'google' ? 'Google' : provider === 'facebook' ? 'Facebook' : 'GitHub';
    const existingValidEmail = isValidEmailAddress(email)
      ? email.trim()
      : currentProfile.provider !== 'guest' && isValidEmailAddress(currentProfile.email)
        ? currentProfile.email
        : `${provider}@keyleaf.local`;
    const resolvedName =
      fullName.trim().length > 0
        ? fullName.trim()
        : currentProfile.provider !== 'guest'
          ? currentProfile.name
          : `${providerTitle} Learner`;

    const nextProfile: UserProfile = {
      name: resolvedName,
      email: existingValidEmail,
      initials: deriveProfileInitials(resolvedName, existingValidEmail),
      plan: 'Academic',
      provider,
      signedInAt: Date.now(),
    };

    setPassword('');
    pushToast({
      kind: 'success',
      title: t('auth.toastSignedInProvider', { provider: providerTitle }),
      description: t('auth.toastLocalSaved'),
    });
    onCompleteAuth(nextProfile);
  };

  const handleForgotPassword = () => {
    if (isCloudMode) {
      pushToast({
        kind: 'info',
        title: t('auth.toastPasswordResetTitle'),
        description: t('auth.toastPasswordResetDesc'),
      });
      return;
    }
    const trimmedEmail = email.trim();
    pushToast({
      kind: 'info',
      title: t('auth.toastLocalProfileTitle'),
      description: trimmedEmail
        ? t('auth.toastLocalProfileWithEmail', { email: trimmedEmail })
        : t('auth.toastLocalProfileNoEmail'),
    });
  };

  const handleGuestContinue = () => {
    setPassword('');
    pushToast({
      kind: 'info',
      title: t('auth.toastGuestTitle'),
      description: t('auth.toastGuestDesc'),
    });
    onContinueGuest();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isBusy) return;
    const trimmedEmail = email.trim();
    const trimmedName = fullName.trim();

    if (isSignUp && trimmedName.length > 0 && trimmedName.length < 2) {
      setErrorState({ key: 'auth.errNameShort' });
      setErrorField('name');
      nameInputRef.current?.focus();
      return;
    }
    if (!isValidEmailAddress(trimmedEmail)) {
      setErrorState({ key: 'auth.errInvalidEmail' });
      setErrorField('email');
      emailInputRef.current?.focus();
      return;
    }
    const minPasswordLength = isCloudMode && isSignUp ? 8 : 6;
    if (password.length < minPasswordLength) {
      setErrorState({ key: 'auth.errShortPassword', params: { min: minPasswordLength } });
      setErrorField('password');
      passwordInputRef.current?.focus();
      return;
    }

    setErrorState(null);
    setErrorField(null);
    effectiveCloud?.clearOAuthError();

    if (isCloudMode && effectiveCloud) {
      setSubmitting(true);
      try {
        const nextProfile = isSignUp
          ? await effectiveCloud.registerWithPassword(
              trimmedEmail,
              password,
              trimmedName || undefined,
            )
          : await effectiveCloud.signInWithPassword(trimmedEmail, password);
        setPassword('');
        pushToast({
          kind: 'success',
          title: isSignUp ? t('auth.toastAccountCreated') : t('auth.toastSignedInKeyleaf'),
          description: nextProfile.email,
        });
        onCompleteAuth(nextProfile);
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : '';
        const fallbackKey: TranslationKey = isSignUp
          ? 'auth.errCreateFailed'
          : 'auth.errSignInFailed';
        const fallbackText = t(fallbackKey);
        const sanitized = sanitizePlainError(rawMsg, fallbackText);
        setErrorState(sanitized === fallbackText ? { key: fallbackKey } : { raw: sanitized });
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setPassword('');
    const resolvedName =
      isSignUp && trimmedName.length > 0
        ? trimmedName
        : deriveNameFromEmail(trimmedEmail);

    const nextProfile: UserProfile = {
      name: resolvedName,
      email: trimmedEmail,
      initials: deriveProfileInitials(resolvedName, trimmedEmail),
      plan: 'Academic',
      provider: 'email',
      signedInAt: Date.now(),
    };

    pushToast({
      kind: 'success',
      title: isSignUp ? t('auth.toastAccountCreated') : t('auth.toastSignedInKeyleaf'),
      description: trimmedEmail,
    });
    onCompleteAuth(nextProfile);
  };

  const authCardContent = (
    <div className="w-full max-w-[396px]">
      {showActiveProfileBanner ? (
        <div
          data-testid="welcome-active-profile-banner"
          className="mb-4 flex items-center gap-2 rounded-[10px] px-3 py-2 text-[12.5px]"
          style={{
            backgroundColor: 'var(--bg-rail)',
            border: '1px solid var(--border-hairline)',
            color: 'var(--text-secondary)',
          }}
        >
          <span className="truncate">
            {t('auth.activeProfile')}{' '}
            <strong style={{ color: 'var(--text-primary)' }}>{currentProfile.name}</strong>
          </span>
        </div>
      ) : null}

      {/* Segmented Switch */}
      {registrationAllowed ? (
        <SegmentedControl<AuthMode>
          groupRole="tablist"
          ariaLabel={t('auth.modeAria')}
          fullWidth
          size={isCompact ? 'lg' : 'md'}
          className="mb-5"
          value={mode}
          onChange={handleModeChange}
          options={[
            {
              id: signinTabId,
              value: 'signin',
              label: t('auth.tabSignIn'),
              ariaControls: !isSignUp ? authPanelId : undefined,
            },
            {
              id: signupTabId,
              value: 'signup',
              label: t('auth.tabCreateAccount'),
              ariaControls: isSignUp ? authPanelId : undefined,
            },
          ]}
        />
      ) : null}

      <div id={authPanelId} role="tabpanel" aria-labelledby={isSignUp ? signupTabId : signinTabId}>
        {!isCompact ? (
          <>
            <h2
              className="m-0 mb-1.5 text-[22px] font-semibold tracking-[-0.02em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {isSignUp ? t('auth.cardTitleSignUp') : t('auth.cardTitleSignIn')}
            </h2>
            <p
              className="m-0 mb-5 text-[13.5px] leading-[1.5]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {isCloudMode
                ? t('auth.cardSubtitleCloud')
                : isSignUp
                  ? t('auth.cardSubtitleLocalSignUp')
                  : t('auth.cardSubtitleLocalSignIn')}
            </p>
          </>
        ) : null}

        {/* OAuth Provider Buttons (Cloud: only enabled providers; Offline: local quick sign-in) */}
        {enabledCloudProviders.length > 0 ? (
          <>
            <div className="mb-1.5" data-testid="welcome-oauth-providers">
              <div
                className={
                  isCloudMode && enabledCloudProviders.length <= 2
                    ? 'flex flex-col gap-2'
                    : `grid grid-cols-3 ${isCompact ? 'gap-2' : 'gap-2.5'}`
                }
              >
                {enabledCloudProviders.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    disabled={isBusy}
                    data-testid={`welcome-oauth-${item.id}`}
                    onClick={() => handleProviderSignIn(item.id)}
                    className={`group inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-60 ${
                      isCompact ? '' : '-my-0.5'
                    }`}
                  >
                    <span
                      className={`inline-flex w-full items-center justify-center gap-2 px-3 text-[13px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-rail)] ${
                        isCompact ? 'h-[44px] rounded-[11px]' : 'h-[40px] rounded-[9px]'
                      }`}
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        color: 'var(--text-primary)',
                        border: '1px solid var(--border-control)',
                      }}
                    >
                      {item.mark}
                      <span>
                        {isCloudMode && enabledCloudProviders.length <= 2
                          ? t('auth.continueWithProvider', { provider: item.label })
                          : item.label}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
              {!isCloudMode ? (
                <p
                  className="m-0 mt-2 mb-3 text-center text-[11.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('auth.quickSignInLocalHint')}
                </p>
              ) : null}
            </div>

            {/* Divider */}
            <div
              className={`mb-4 flex items-center gap-3 text-[12px] ${isCloudMode ? 'mt-4' : ''}`}
              style={{ color: 'var(--text-secondary)' }}
            >
              <span className="h-px flex-1" style={{ backgroundColor: 'var(--border-hairline)' }} />
              <span>{t('auth.orContinueWithEmail')}</span>
              <span className="h-px flex-1" style={{ backgroundColor: 'var(--border-hairline)' }} />
            </div>
          </>
        ) : null}

        {/* Email & Password Form */}
        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
          {isSignUp ? (
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="welcome-name-input"
                className="text-[12.5px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('auth.fullNameLabel')}
              </label>
              <div
                className={`kl-focus-ring flex items-center px-3 ${
                  isCompact ? 'h-[44px] rounded-[11px]' : 'h-[42px] rounded-[9px]'
                }`}
                style={{
                  backgroundColor: isCompact ? 'var(--bg-rail)' : 'var(--bg-canvas)',
                  border: '1px solid var(--border-control)',
                }}
              >
                <input
                  ref={nameInputRef}
                  id="welcome-name-input"
                  type="text"
                  value={fullName}
                  maxLength={MAX_NAME_LENGTH}
                  aria-invalid={errorField === 'name' ? 'true' : undefined}
                  aria-describedby={errorField === 'name' ? errorMessageId : undefined}
                  onChange={(event) => {
                    setFullName(event.target.value);
                    if (errorField === 'name') {
                      setErrorState(null);
                      setErrorField(null);
                    }
                  }}
                  placeholder={t('auth.fullNamePlaceholder')}
                  autoComplete="name"
                  className={`kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--text-secondary)] ${inputFontClass}`}
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="welcome-email-input"
              className="text-[12.5px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {isCompact ? t('auth.emailLabelCompact') : t('auth.emailLabelDesktop')}
            </label>
            <div
              className={`kl-focus-ring flex items-center px-3 ${
                isCompact ? 'h-[44px] rounded-[11px]' : 'h-[42px] rounded-[9px]'
              }`}
              style={{
                backgroundColor: isCompact ? 'var(--bg-rail)' : 'var(--bg-canvas)',
                border: '1px solid var(--border-control)',
              }}
            >
              <input
                ref={emailInputRef}
                id="welcome-email-input"
                type="email"
                value={email}
                maxLength={MAX_EMAIL_LENGTH}
                aria-invalid={errorField === 'email' ? 'true' : undefined}
                aria-describedby={errorField === 'email' ? errorMessageId : undefined}
                onChange={(event) => {
                  setEmail(event.target.value);
                  if (errorState) {
                    setErrorState(null);
                    setErrorField(null);
                  }
                }}
                placeholder={t('auth.emailPlaceholder')}
                autoComplete="email"
                required
                className={`kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--text-secondary)] ${inputFontClass}`}
                style={{ color: 'var(--text-primary)' }}
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="welcome-password-input"
                className="text-[12.5px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('auth.passwordLabel')}
              </label>
              {!isSignUp ? (
                <button
                  type="button"
                  onClick={handleForgotPassword}
                  className="-my-2.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-end bg-transparent p-0 text-[12px] font-medium"
                  style={{ color: 'var(--accent-text)' }}
                >
                  {isCompact ? t('auth.forgotCompact') : t('auth.forgotDesktop')}
                </button>
              ) : null}
            </div>

            <div
              className={`kl-focus-ring flex items-center gap-1 pl-3 pr-1 ${
                isCompact ? 'h-[44px] rounded-[11px]' : 'h-[42px] rounded-[9px]'
              }`}
              style={{
                backgroundColor: isCompact ? 'var(--bg-rail)' : 'var(--bg-canvas)',
                border: '1px solid var(--border-control)',
              }}
            >
              <input
                ref={passwordInputRef}
                id="welcome-password-input"
                type={showPassword ? 'text' : 'password'}
                value={password}
                maxLength={MAX_PASSWORD_LENGTH}
                aria-invalid={errorField === 'password' ? 'true' : undefined}
                aria-describedby={errorField === 'password' ? errorMessageId : undefined}
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (errorState) {
                    setErrorState(null);
                    setErrorField(null);
                  }
                }}
                placeholder={t('auth.passwordPlaceholder')}
                autoComplete={isSignUp ? 'new-password' : 'current-password'}
                required
                className={`kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--text-secondary)] ${inputFontClass}`}
                style={{ color: 'var(--text-primary)' }}
              />
              <button
                type="button"
                aria-label={showPassword ? t('auth.hidePasswordAria') : t('auth.showPasswordAria')}
                onClick={() => setShowPassword((prev) => !prev)}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-lg bg-transparent px-2 text-[12px] font-medium transition-colors duration-150 hover:text-[var(--text-primary)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isCompact ? (
                  <Icon name={showPassword ? 'eye-off' : 'eye'} size={17} />
                ) : (
                  <span>{showPassword ? t('auth.hidePassword') : t('auth.showPassword')}</span>
                )}
              </button>
            </div>
          </div>

          {activeErrorMessage ? (
            <div
              id={errorMessageId}
              role="alert"
              className="rounded-[9px] px-3 py-2.5 text-[13px] font-medium"
              style={{
                backgroundColor: 'var(--danger-soft)',
                color: 'var(--danger-text)',
              }}
            >
              {activeErrorMessage}
            </div>
          ) : null}

          <CustomButton
            type="submit"
            variant="primary"
            loading={isBusy}
            visualSize={isCompact ? undefined : 'lg'}
            pillClassName="h-[42px] rounded-[9px] text-[13.5px]"
            className={
              isCompact
                ? 'mt-1 h-[46px] w-full rounded-[12px] text-[14.5px] font-semibold'
                : 'mt-1 w-full'
            }
          >
            <span>
              {isBusy
                ? isSignUp
                  ? t('auth.submitBusySignUp')
                  : t('auth.submitBusySignIn')
                : isSignUp
                  ? isCompact
                    ? t('auth.submitSignUpCompact')
                    : t('auth.submitSignUpDesktop')
                  : isCompact
                    ? t('auth.submitSignInCompact')
                    : t('auth.submitSignInDesktop')}
            </span>
            {isCompact && !isBusy ? <Icon name="arrow-right" size={16} /> : null}
          </CustomButton>
        </form>
      </div>

      {/* Offline / Guest Entry (hidden when mandatory cloud account gate is active) */}
      {!isMandatoryAuth ? (
        <div className="mt-2 flex flex-col items-center gap-1">
          <CustomButton
            variant="ghost"
            visualSize="md"
            pillClassName="text-[12.5px] font-medium"
            className="w-full"
            onClick={handleGuestContinue}
          >
            <span>{t('auth.continueGuest')}</span>
          </CustomButton>
        </div>
      ) : null}

      <p
        className={`m-0 mt-4 text-center leading-[1.5] ${isCompact ? 'text-[11px]' : 'text-[12px]'}`}
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('auth.legalNote')}
      </p>
    </div>
  );

  if (isCompact) {
    return (
      <div
        data-view="welcome"
        data-layout="mobile"
        className="flex h-full min-h-0 w-full flex-col overflow-y-auto px-5 pt-4 pb-8"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-primary)',
        }}
      >
        <header className="grid h-[54px] grid-cols-[1fr_auto_1fr] items-center gap-2">
          <div className="flex min-w-[44px] items-center gap-1.5 justify-self-start">
            {!isMandatoryAuth ? (
              <CustomButton
                variant="ghost"
                size="sm"
                aria-label={t('auth.backToWorkspace')}
                onClick={onContinueGuest}
              >
                <Icon name="arrow-left" size={16} />
                <span>{t('auth.back')}</span>
              </CustomButton>
            ) : null}
          </div>
          <div className="justify-self-center">
            <a
              href={landingUrl}
              data-testid="welcome-landing-link"
              aria-label={t('auth.backToLanding')}
              className="inline-flex min-h-[44px] items-center rounded-[10px] px-1.5 no-underline transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
            >
              <KeyleafLogo size={18} />
            </a>
          </div>
          <div className="flex items-center gap-1 justify-self-end">
            <AuthLanguageMenu compact />
            <CustomButton
              variant="icon"
              visualSize="md"
              pillClassName="rounded-full bg-[var(--bg-subtle)]"
              aria-label={theme === 'light' ? t('auth.switchToDark') : t('auth.switchToLight')}
              onClick={onToggleTheme}
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={17} />
            </CustomButton>
          </div>
        </header>

        <main className="mx-auto flex w-full max-w-[396px] flex-1 flex-col items-center">
          <section className="flex flex-col items-center pt-2 pb-5 text-center">
            <div className="mb-3">
              <FluidDropletOrb size="mobile-auth" theme={theme} interactive />
            </div>
            <h1
              className="m-0 mb-1 text-[22px] font-semibold leading-[1.2] tracking-[-0.025em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {isSignUp ? t('auth.mobileHeroSignUp') : t('auth.mobileHeroSignIn')}
            </h1>
            <p
              className="m-0 max-w-[300px] text-[13.5px] leading-[1.45]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('auth.mobileTagline')}
            </p>
          </section>

          {authCardContent}
        </main>
      </div>
    );
  }

  return (
    <div
      data-view="welcome"
      data-layout="desktop"
      className="grid h-full min-h-0 w-full overflow-y-auto md:grid-cols-2"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
      }}
    >
      {/* Left Brand Hero Pane — 3-row in-flow symmetry prevents top-bar collisions on short viewports */}
      <section
        aria-label={t('auth.overviewAria')}
        className="flex min-h-full flex-col"
        style={{
          backgroundColor: 'var(--bg-rail)',
          borderRight: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex shrink-0 items-center gap-3 px-7 pt-6 min-h-[68px]">
          <a
            href={landingUrl}
            data-testid="welcome-landing-link"
            aria-label={t('auth.backToLanding')}
            className="inline-flex min-h-[44px] items-center rounded-[10px] px-1.5 -ml-1.5 no-underline transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
          >
            <KeyleafLogo size={22} />
          </a>
          {!isMandatoryAuth ? (
            <CustomButton
              variant="ghost"
              visualSize="sm"
              aria-label={t('auth.backToWorkspace')}
              onClick={onContinueGuest}
            >
              <Icon name="arrow-left" size={14} />
              <span>{t('auth.back')}</span>
            </CustomButton>
          ) : null}
        </div>

        <div className="flex flex-1 flex-col justify-center px-8 py-6 lg:px-14">
          <div className="mx-auto w-full max-w-[420px]">
            <div className="mb-6">
              <FluidDropletOrb size="lg" theme={theme} interactive />
            </div>

            <h1
              className="m-0 mb-3 text-[32px] font-semibold leading-[1.2] tracking-[-0.025em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('auth.heroTitle')}
            </h1>

            <p
              className="m-0 mb-7 text-[15px] leading-[1.65]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('auth.heroSubtitle')}
            </p>

            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {FEATURE_HIGHLIGHT_KEYS.map((key) => (
                <li
                  key={key}
                  className="flex items-center gap-2.5 text-[13.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex size-[22px] shrink-0 items-center justify-center rounded-full"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent-text)',
                    }}
                  >
                    <Icon name="check" size={12} />
                  </span>
                  <span>{t(key)}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div aria-hidden="true" className="h-[68px] shrink-0" />
      </section>

      {/* Right Interactive Auth Form Pane */}
      <main className="flex min-h-full flex-col">
        <div className="flex shrink-0 items-center justify-end gap-2 px-7 pt-6 min-h-[68px]">
          <AuthLanguageMenu />
          <CustomButton
            variant="secondary"
            visualSize="sm"
            aria-label={theme === 'light' ? t('auth.switchToDark') : t('auth.switchToLight')}
            onClick={onToggleTheme}
            style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={14} />
            <span>{theme === 'light' ? t('auth.themeDark') : t('auth.themeLight')}</span>
          </CustomButton>
        </div>

        <div className="flex flex-1 flex-col items-center justify-center px-8 py-6 lg:px-14">
          <div className="w-full max-w-[396px]">{authCardContent}</div>
        </div>

        <div aria-hidden="true" className="h-[68px] shrink-0" />
      </main>
    </div>
  );
}
