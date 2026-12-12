import { useEffect, useState, type FormEvent } from 'react';
import { useAdmin } from '../api/AdminContext';
import { AdminApiError } from '../api/adminApiClient';
import { AdminValidationError } from '../utils/url';
import {
  CustomButton,
  CustomInput,
  Icon,
  KeyleafLogo,
  SegmentedControl,
} from '../ui';

type AuthTab = 'password' | 'credential';

export function LoginPage() {
  const { apiBase, theme, toggleTheme, signInWithPassword, signInWithCredential, enterPreviewMode } =
    useAdmin();

  const [authTab, setAuthTab] = useState<AuthTab>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [sessionCredential, setSessionCredential] = useState('');
  const [showServerOverride, setShowServerOverride] = useState(Boolean(apiBase));
  const [customServerAddress, setCustomServerAddress] = useState(apiBase);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setCustomServerAddress(apiBase);
    setShowServerOverride(Boolean(apiBase));
  }, [apiBase]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setSubmitting(true);
    try {
      const serverAddr = showServerOverride ? customServerAddress.trim() : apiBase;
      if (authTab === 'password') {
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
      style={{ backgroundColor: 'var(--bg-sidebar)', color: 'var(--text-primary)' }}
    >
      <header
        className="flex h-[56px] items-center justify-between px-5"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <KeyleafLogo size={24} subtitle="Operations Studio" />
        <CustomButton
          variant="ghost"
          visualSize="sm"
          onClick={toggleTheme}
          aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
        >
          <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
          <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
        </CustomButton>
      </header>

      <main className="flex flex-1 items-center justify-center p-5">
        <div
          className="w-full max-w-[440px] rounded-[12px] p-6"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-5">
            <h1 className="m-0 text-[20px] font-semibold leading-[1.25] tracking-[-0.02em]">
              Sign in to Operations Studio
            </h1>
            <p
              className="m-0 mt-1.5 text-[13.5px] leading-[1.5]"
              style={{ color: 'var(--text-secondary)' }}
            >
              Manage hosted AI note models, user quotas, lecture storage, and service controls.
            </p>
          </div>

          <SegmentedControl<AuthTab>
            ariaLabel="Sign in method"
            fullWidth
            value={authTab}
            onChange={(next) => {
              setAuthTab(next);
              setErrorMessage(null);
            }}
            options={[
              { value: 'password', label: 'Email & Password' },
              { value: 'credential', label: 'Admin Session Key' },
            ]}
            className="mb-4"
          />

          <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-3.5">
            {authTab === 'password' ? (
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
                label="Admin Session Credential"
                placeholder="Paste signed session credential"
                autoComplete="off"
                spellCheck={false}
                revealToggle
                monospace
                helperText="Verified immediately against your Keyleaf server."
                value={sessionCredential}
                onChange={(e) => setSessionCredential(e.target.value)}
              />
            )}

            <div>
              <button
                type="button"
                onClick={() => setShowServerOverride((v) => !v)}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-[12.5px] font-medium"
                style={{ color: 'var(--accent-text)' }}
              >
                <Icon name="server" size={14} />
                <span>{showServerOverride ? 'Hide Server Address' : 'Set custom Server Address'}</span>
              </button>
              {showServerOverride ? (
                <div className="mt-1">
                  <CustomInput
                    id="login-server-address"
                    label="Server Address"
                    placeholder="Leave blank for same-origin or https://api.keyleaf.dev"
                    monospace
                    value={customServerAddress}
                    onChange={(e) => setCustomServerAddress(e.target.value)}
                  />
                </div>
              ) : null}
            </div>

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
              {submitting ? 'Verifying access...' : 'Sign in'}
            </CustomButton>
          </form>

          <div
            className="mt-5 pt-4"
            style={{ borderTop: '1px solid var(--border-hairline)' }}
          >
            <p className="m-0 mb-2.5 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
              Evaluating locally without a live server? Explore every chart and workflow offline.
            </p>
            <CustomButton
              variant="outline"
              visualSize="md"
              className="w-full"
              onClick={() => {
                void enterPreviewMode();
              }}
            >
              <Icon name="play" size={14} />
              <span>Preview with Sample Data</span>
            </CustomButton>
          </div>
        </div>
      </main>
    </div>
  );
}
