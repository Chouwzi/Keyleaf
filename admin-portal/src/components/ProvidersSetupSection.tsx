import { useState } from 'react';
import type {
  OAuthProviderKey,
  OAuthProvidersMap,
  ProviderHealthCheckResult,
  ProviderStatusSummary,
} from '../api/types';
import { Badge, CustomButton, Icon, InfoTooltip, useToast } from '../ui';

const OAUTH_META: ReadonlyArray<{
  key: OAuthProviderKey;
  name: string;
  description: string;
  defaultEnvKeys: string[];
}> = [
  {
    key: 'google',
    name: 'Google',
    description: 'One-click Google sign-in across web, desktop, and mobile.',
    defaultEnvKeys: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  },
  {
    key: 'facebook',
    name: 'Facebook',
    description: 'Verified Facebook account sign-in via Meta Graph.',
    defaultEnvKeys: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  },
  {
    key: 'github',
    name: 'GitHub',
    description: 'Developer and student sign-in using verified GitHub email.',
    defaultEnvKeys: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
  },
];

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export interface ProvidersSetupSectionProps {
  providers: ReadonlyArray<ProviderStatusSummary>;
  oauth: OAuthProvidersMap | null;
  oauthUnavailable?: boolean;
  checkingProvider: string | null;
  providerResults: Record<string, ProviderHealthCheckResult>;
  onRunHealthCheck: (providerId: 'gemini' | 'openai') => void;
  onOpenGeminiPool?: () => void;
  showGeminiCard?: boolean;
}

export function ProvidersSetupSection({
  providers,
  oauth,
  oauthUnavailable = false,
  checkingProvider,
  providerResults,
  onRunHealthCheck,
  onOpenGeminiPool,
  showGeminiCard = true,
}: ProvidersSetupSectionProps) {
  const { pushToast } = useToast();
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const visibleAiProviders = showGeminiCard
    ? providers
    : providers.filter((p) => p.id !== 'gemini');

  const handleCopyCommand = async (id: string, label: string, envKeys: ReadonlyArray<string>) => {
    const cmd = envKeys.map((k) => `wrangler secret put ${k}`).join('\n');
    const ok = await copyText(cmd);
    if (ok) {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 2000);
    }
    pushToast({
      kind: ok ? 'success' : 'info',
      title: ok ? `Copied ${label} setup commands` : `${label} environment secrets`,
      description: ok ? `Run in cloud-backbone/worker to configure ${label}.` : envKeys.join(', '),
    });
  };

  return (
    <div className="flex flex-col gap-5">
      {visibleAiProviders.length > 0 ? (
        <div
          className={
            visibleAiProviders.length === 1
              ? 'grid grid-cols-1 gap-4'
              : 'grid grid-cols-1 gap-4 md:grid-cols-2'
          }
        >
          {visibleAiProviders.map((provider) => {
            const liveCheck = providerResults[provider.id];
            const isOpenAi = provider.id === 'openai';
            const setupKeys = isOpenAi ? ['OPENAI_API_KEY'] : ['GEMINI_API_KEY'];

            return (
              <section
                key={provider.id}
                className="flex flex-col justify-between gap-4 rounded-[12px] p-4 sm:p-5"
                style={{
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="m-0 text-[15.5px] font-semibold">{provider.displayName}</h2>
                      <Badge
                        tone={
                          provider.status === 'healthy'
                            ? 'success'
                            : provider.status === 'degraded'
                              ? 'warning'
                              : 'danger'
                        }
                        dot
                      >
                        {provider.status === 'healthy'
                          ? 'Healthy'
                          : provider.status === 'degraded'
                            ? 'Degraded'
                            : 'Not Configured'}
                      </Badge>
                    </div>
                    <div
                      className="mt-1 break-all font-mono text-[12px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {provider.pinnedHost} · {provider.enabledModelCount} enabled{' '}
                      {provider.enabledModelCount === 1 ? 'model' : 'models'}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {provider.id === 'gemini' && onOpenGeminiPool ? (
                      <CustomButton
                        variant="ghost"
                        visualSize="sm"
                        onClick={onOpenGeminiPool}
                      >
                        <Icon name="key" size={14} />
                        <span>Key Pool</span>
                      </CustomButton>
                    ) : null}
                    <CustomButton
                      variant="outline"
                      visualSize="sm"
                      loading={checkingProvider === provider.id}
                      onClick={() => onRunHealthCheck(provider.id)}
                    >
                      <Icon name="activity" size={14} />
                      <span>Run Health Check</span>
                    </CustomButton>
                  </div>
                </div>

                <div
                  className="grid grid-cols-1 gap-3 rounded-[9px] p-3.5 text-[12.5px] sm:grid-cols-2"
                  style={{
                    backgroundColor: 'var(--bg-sidebar)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      {provider.id === 'gemini' && provider.keyCount !== undefined
                        ? 'Gemini Key Pool'
                        : 'Server Access Secret'}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <Badge tone={provider.secretConfigured ? 'success' : 'danger'}>
                        {provider.id === 'gemini' && provider.keyCount !== undefined
                          ? `${provider.healthyKeyCount ?? 0}/${provider.keyCount} Healthy`
                          : provider.secretConfigured
                            ? 'Configured'
                            : 'Not Configured'}
                      </Badge>
                      {provider.secretHint ? (
                        <span className="font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          {provider.secretHint}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div>
                    <div style={{ color: 'var(--text-secondary)' }}>Last Health Check</div>
                    <div className="mt-1 font-mono font-medium tabular-nums">
                      {liveCheck ? `${liveCheck.responseMs} ms` : 'Run check to measure'}
                    </div>
                  </div>
                </div>

                {!provider.secretConfigured ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] px-3 py-2.5 text-[12px]"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      border: '1px solid var(--border-hairline)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <div className="min-w-0">
                      <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        Connect via Wrangler secret:{' '}
                      </span>
                      <code className="font-mono text-[11.5px]">{setupKeys.join(', ')}</code>
                    </div>
                    <CustomButton
                      variant="ghost"
                      visualSize="xs"
                      onClick={() => {
                        void handleCopyCommand(`ai-${provider.id}`, provider.displayName, setupKeys);
                      }}
                    >
                      <Icon name={copiedId === `ai-${provider.id}` ? 'check' : 'copy'} size={13} />
                      <span>{copiedId === `ai-${provider.id}` ? 'Copied' : 'Copy Command'}</span>
                    </CustomButton>
                  </div>
                ) : null}

                {liveCheck ? (
                  <div
                    className="rounded-[8px] px-3 py-2 text-[12.5px]"
                    style={{
                      backgroundColor: liveCheck.ok ? 'var(--success-soft)' : 'var(--warning-soft)',
                      color: liveCheck.ok ? 'var(--success-text)' : 'var(--warning-text)',
                    }}
                  >
                    {liveCheck.summary}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : null}

      {/* Social Sign-In Providers Card (OAuth readiness from GET /v1/admin/providers) */}
      <section
        aria-label="Social sign-in providers"
        className="rounded-[12px] p-4 sm:p-5"
        style={{
          backgroundColor: 'var(--bg-card)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h2 className="m-0 text-[15.5px] font-semibold">Social Sign-In Providers</h2>
              <InfoTooltip
                label="About social sign-in providers"
                content="Email and password sign-in is always active. Set provider secrets in Cloudflare Worker to enable each social button automatically."
              />
            </div>
            <p className="m-0 mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
              {oauthUnavailable || !oauth
                ? 'Live social provider status is unavailable on this server version. Secret names are listed below for reference.'
                : 'Providers activate automatically on the sign-in screen once their Worker secrets are configured.'}
            </p>
          </div>
          <Badge tone="success">
            <Icon name="check-circle" size={12} />
            <span>Email & Password Active</span>
          </Badge>
        </div>

        <div
          className="mt-4 divide-y divide-[var(--border-hairline)] overflow-hidden rounded-[10px]"
          style={{
            backgroundColor: 'var(--bg-sidebar)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          {OAUTH_META.map((item) => {
            const status = oauth ? oauth[item.key] : null;
            const configured = Boolean(status?.configured);
            const envKeys = status?.envKeys?.length ? status.envKeys : item.defaultEnvKeys;
            const copyKey = `oauth-${item.key}`;

            return (
              <div
                key={item.key}
                className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {item.name}
                    </span>
                    {oauth ? (
                      <Badge tone={configured ? 'success' : 'neutral'}>
                        <Icon name={configured ? 'check-circle' : 'info'} size={12} />
                        <span>{configured ? 'Configured' : 'Ready to Connect'}</span>
                      </Badge>
                    ) : (
                      <Badge tone="neutral">
                        <Icon name="info" size={12} />
                        <span>Status Unavailable</span>
                      </Badge>
                    )}
                  </div>
                  <div className="mt-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {item.description}
                  </div>
                  <div
                    className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span>Secrets:</span>
                    {envKeys.map((envName) => (
                      <code
                        key={envName}
                        className="rounded-[5px] px-1.5 py-0.5"
                        style={{
                          backgroundColor: 'var(--bg-card)',
                          border: '1px solid var(--border-hairline)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {envName}
                      </code>
                    ))}
                  </div>
                </div>

                <div className="shrink-0">
                  <CustomButton
                    variant="outline"
                    visualSize="xs"
                    onClick={() => {
                      void handleCopyCommand(copyKey, item.name, envKeys);
                    }}
                  >
                    <Icon name={copiedId === copyKey ? 'check' : 'copy'} size={13} />
                    <span>{copiedId === copyKey ? 'Copied' : 'Copy Wrangler Setup'}</span>
                  </CustomButton>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
