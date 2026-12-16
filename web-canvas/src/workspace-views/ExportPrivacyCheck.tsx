import { useI18n } from '../i18n';
import { CustomButton } from '../ui-primitives';

export function ExportPrivacyCheck({ privateCount, phones, emails, asides, masked, unavailable, onToggleMask }: {
  privateCount: number;
  phones: number;
  emails: number;
  asides: number;
  masked: boolean;
  unavailable: boolean;
  onToggleMask: () => void;
}) {
  const { t } = useI18n();
  const findings: string[] = [];
  if (phones > 0) {
    findings.push(
      phones === 1
        ? t('export.privacyPhoneOne')
        : t('export.privacyPhoneMany', { count: phones }),
    );
  }
  if (emails > 0) {
    findings.push(
      emails === 1
        ? t('export.privacyEmailOne')
        : t('export.privacyEmailMany', { count: emails }),
    );
  }
  if (asides > 0) {
    findings.push(
      asides === 1
        ? t('export.privacyAsideOne')
        : t('export.privacyAsideMany', { count: asides }),
    );
  }

  let statusText: string;
  if (unavailable) {
    statusText = t('export.privacyUnavailable');
  } else {
    const parts: string[] = [];
    if (privateCount > 0) {
      parts.push(
        privateCount === 1
          ? t('export.privacyPrivateOne')
          : t('export.privacyPrivateMany', { count: privateCount }),
      );
    }
    if (masked) {
      parts.push(t('export.privacyHidden'));
    } else if (findings.length > 0) {
      parts.push(t('export.privacyFound', { findings: findings.join(', ') }));
    } else {
      parts.push(t('export.privacyNone'));
    }
    statusText = parts.join(' ');
  }

  return (
    <section
      aria-label={t('export.privacyTitle')}
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] px-3 py-2"
    >
      <div className="min-w-0">
        <h3 className="text-sm font-semibold">{t('export.privacyTitle')}</h3>
        <p className="text-xs text-[var(--text-secondary)]" role="status">
          {statusText}
        </p>
      </div>
      {!unavailable && (masked || findings.length > 0) ? (
        <CustomButton variant="secondary" size="sm" aria-pressed={masked} onClick={onToggleMask}>
          {masked ? t('export.privacyShowDetails') : t('export.privacyHideDetails')}
        </CustomButton>
      ) : null}
    </section>
  );
}
