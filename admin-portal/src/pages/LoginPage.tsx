import { useEffect, useState, type FormEvent } from 'react';
import { useAdmin, type AdminThemePreference } from '../api/AdminContext';
import { AdminApiError } from '../api/adminApiClient';
import { AdminValidationError } from '../utils/url';
import {
  CustomButton,
  CustomInput,
  Icon,
  KeyleafLogo,
  SegmentedControl,
} from '../ui';

type AuthMode = 'password' | 'credential';

const APPEARANCE_OPTIONS: ReadonlyArray<{ value: AdminThemePreference; label: string }> = [
  { value: 'system', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export function LoginPage() {
  const {
    apiBase,
    themePreference,
    setThemePreference,
    signInWithPassword,
    signInWithCredential,
    enterPreviewMode,
  } = useAdmin();

  const [authMode, setAuthMode] = useState<AuthMode>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [sessionCredential, setSessionCredential] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(Boolean(apiBase));
  const [showServerOverride, setShowServerOverride] = useState(Boolean(apiBase));
  const [customServerAddress, setCustomServerAddress] = useState(apiBase);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setCustomServerAddress(apiBase);
    if (apiBase) {
      setShowAdvanced(true);
      setShowServerOverride(true);
    }
  }, [apiBase]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setSubmitting(true);
    try {
      const serverAddr = showServerOverride ? customServerAddress.trim() : apiBase;
      if (authMode === 'password') {
        if (!email.trim() || !password) {
          setErrorMessage('Enter both your administrator email and password.');
          return;
        }
        await signInWithPassword(email.trim(), password, serverAddr);
      } else {
        if (!sessionCredential.trim()) {
          setErrorMessage('Paste an active administrator session key to continue.');
          return;
        }
        await signInWithCredential(sessionCredential.trim(), serverAddr);
      }
    } catch (err) {
      if (err instanceof AdminApiError || err instanceof AdminValidationError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Could not verify administrator sign-in. Try again or open Preview Mode.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="flex min-h-dvh flex-col"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      <header
        className="flex h-[56px] items-center justify-between px-4 sm:px-6"
        style={{
          backgroundColor: 'var(--bg-card)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <KeyleafLogo size={24} subtitle="Operations Studio" />
        <SegmentedControl<AdminThemePreference>
          ariaLabel="Appearance preference"
          size="sm"
          value={themePreference}
          onChange={setThemePreference}
          options={APPEARANCE_OPTIONS}
        />
      </header>

      <main className="flex flex-1 flex-col items-center justify-center p-4 sm:p-6">
        <div
          className="w-full max-w-[416px] rounded-[14px] p-6 sm:p-7"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
            boxShadow: 'var(--shadow-settings)',
          }}
        >
          <div className="mb-5">
            <h1 className="m-0 text-[20px] font-semibold leading-[1.25] tracking-[-0.02em] text-balance">
              Sign in to Operations Studio
            </h1>
            <p className="m-0 mt-1.5 text-[13px] leading-[1.45]" style={{ color: 'var(--text-secondary)' }}>
              {authMode === 'password'
                ? 'Use your Keyleaf administrator email and password.'
                : 'Sign in with a signed administrator session key.'}
            </p>
          </div>

          <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-3.5">
            {authMode === 'password' ? (
              <>
                <CustomInput
                  id="login-email"
                  label="Administrator Email"
                  type="email"
                  autoComplete="email"
                  placeholder="admin@keyleaf.dev"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
                <CustomInput
                  id="login-password"
                  label="Password"
                  autoComplete="current-password"
                  placeholder="Enter password"
                  revealToggle
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </>
            ) : (
              <CustomInput
                id="login-session-key"
                label="Admin Session Key"
                placeholder="Paste signed session key"
                autoComplete="off"
                spellCheck={false}
                revealToggle
                monospace
                value={sessionCredential}
                onChange={(e) => setSessionCredential(e.target.value)}
              />
            )}

            {showServerOverride ? (
              <CustomInput
                id="login-server-address"
                label="Server Address"
                placeholder="Leave blank for same-origin or https://api.keyleaf.dev"
                monospace
                value={customServerAddress}
                onChange={(e) => setCustomServerAddress(e.target.value)}
              />
            ) : null}

            {errorMessage ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[8px] px-3 py-2.5 text-[12.5px] leading-[1.45]"
                style={{
                  backgroundColor: 'var(--danger-soft)',
                  color: 'var(--danger-text)',
                }}
              >
                <Icon name="alert-triangle" size={16} className="mt-0.5 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            ) : null}

            <CustomButton
              type="submit"
              variant="primary"
              visualSize="lg"
              loading={submitting}
              className="mt-1 w-full"
            >
              {submitting ? 'Verifying Access...' : 'Sign In'}
            </CustomButton>
          </form>

          {/* Calm secondary disclosures tucked beneath primary sign-in */}
          <div
            className="mt-5 pt-4"
            style={{ borderTop: '1px solid var(--border-hairline)' }}
          >
            <button
              type="button"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((open) => !open)}
              className="flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-[8px] border-0 bg-transparent px-1 text-[12.5px] font-medium transition-colors hover:bg-[var(--bg-subtle)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>Alternative Sign-In Options</span>
              <span
                className="inline-flex transition-transform duration-150"
                style={{ transform: showAdvanced ? 'rotate(180deg)' : 'rotate(0deg)' }}
              >
                <Icon name="chevron-down" size={15} />
              </span>
            </button>

            {showAdvanced ? (
              <div className="mt-2 flex flex-col gap-1.5 px-1">
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode((prev) => (prev === 'password' ? 'credential' : 'password'));
                    setErrorMessage(null);
                  }}
                  className="inline-flex min-h-[44px] w-full cursor-pointer items-center gap-2 rounded-[8px] border-0 bg-transparent px-2 text-left text-[12.5px] font-medium transition-colors hover:bg-[var(--bg-subtle)]"
                  style={{ color: 'var(--accent-text)' }}
                >
                  <Icon name="key" size={14} />
                  <span>
                    {authMode === 'password'
                      ? 'Use Admin Session Key'
                      : 'Use Email & Password'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowServerOverride((v) => !v)}
                  className="inline-flex min-h-[44px] w-full cursor-pointer items-center gap-2 rounded-[8px] border-0 bg-transparent px-2 text-left text-[12.5px] font-medium transition-colors hover:bg-[var(--bg-subtle)]"
                  style={{ color: 'var(--accent-text)' }}
                >
                  <Icon name="server" size={14} />
                  <span>
                    {showServerOverride ? 'Hide Server Address' : 'Set Custom Server Address'}
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        </div>

        {/* Quiet sample-data evaluation option outside the primary card */}
        <div className="mt-4 flex items-center justify-center">
          <CustomButton
            variant="ghost"
            visualSize="sm"
            onClick={() => {
              void enterPreviewMode();
            }}
          >
            <Icon name="play" size={14} />
            <span>Preview with Sample Data</span>
          </CustomButton>
        </div>
      </main>
    </div>
  );
}
