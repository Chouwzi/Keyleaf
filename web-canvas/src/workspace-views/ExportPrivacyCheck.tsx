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
  const findings = [
    phones && (phones === 1 ? '1 phone number' : phones + ' phone numbers'),
    emails && (emails === 1 ? '1 email address' : emails + ' email addresses'),
    asides && (asides === 1 ? '1 private aside' : asides + ' private asides'),
  ].filter(Boolean);
  return (
    <section aria-label="Privacy Check" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] px-3 py-2">
      <div className="min-w-0">
        <h3 className="text-sm font-semibold">Privacy Check</h3>
        <p className="text-xs text-[var(--text-secondary)]" role="status">
          {unavailable ? 'Privacy settings are unavailable. Note content is excluded.' : [
            privateCount ? privateCount + (privateCount === 1 ? ' private note excluded.' : ' private notes excluded.') : '',
            masked ? 'Sensitive details hidden in this copy.' : findings.length ? findings.join(', ') + ' found.' : 'No sensitive details found.',
          ].filter(Boolean).join(' ')}
        </p>
      </div>
      {!unavailable && (masked || findings.length > 0) ? (
        <CustomButton variant="secondary" size="sm" aria-pressed={masked} onClick={onToggleMask}>
          {masked ? 'Show sensitive details' : 'Hide sensitive details'}
        </CustomButton>
      ) : null}
    </section>
  );
}
