import type { OnboardingPersistedRecord, OnboardingPersistedStatus } from './onboardingTypes';

export const ONBOARDING_STORAGE_KEY = 'keyleaf_onboarding_guide_v1';

function resolveReadStorage(
  storage?: Pick<Storage, 'getItem'> | null,
): Pick<Storage, 'getItem'> | null {
  if (storage !== undefined) {
    return storage;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  return window.localStorage;
}

function resolveWriteStorage(
  storage?: Pick<Storage, 'setItem'> | null,
): Pick<Storage, 'setItem'> | null {
  if (storage !== undefined) {
    return storage;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  return window.localStorage;
}

function isPersistedStatus(value: unknown): value is OnboardingPersistedStatus {
  return value === 'completed' || value === 'dismissed';
}

export function readOnboardingRecord(
  storage?: Pick<Storage, 'getItem'> | null,
): OnboardingPersistedRecord | null {
  try {
    const target = resolveReadStorage(storage);
    const raw = target?.getItem(ONBOARDING_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      record.version !== 1 ||
      !isPersistedStatus(record.status) ||
      typeof record.updatedAt !== 'number' ||
      !Number.isFinite(record.updatedAt)
    ) {
      return null;
    }
    return {
      version: 1,
      status: record.status,
      updatedAt: record.updatedAt,
    };
  } catch {
    return null;
  }
}

export function writeOnboardingRecord(
  status: OnboardingPersistedStatus,
  storage?: Pick<Storage, 'setItem'> | null,
  nowMs?: number,
): OnboardingPersistedRecord {
  const updatedAt = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const record: OnboardingPersistedRecord = {
    version: 1,
    status,
    updatedAt,
  };
  try {
    const target = resolveWriteStorage(storage);
    target?.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Restricted or full storage degrades cleanly to in-memory session state.
  }
  return record;
}

export function hasOnboardingQueryOverride(search?: string): boolean {
  try {
    const raw =
      search !== undefined ? search : typeof window !== 'undefined' ? window.location.search : '';
    if (!raw) {
      return false;
    }
    const params = new URLSearchParams(raw);
    return params.get('onboarding') === '1';
  } catch {
    return false;
  }
}
