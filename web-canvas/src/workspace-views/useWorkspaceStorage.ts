import { useCallback, useState } from 'react';
import {
  DEFAULT_EXPORT_OPTIONS,
  type LectureExportOptions,
} from '../shared/noteFormatting';

export type WorkspaceView = 'lecture' | 'home' | 'course' | 'welcome';

export type ProfileProvider = 'guest' | 'email' | 'google' | 'facebook' | 'github';

export interface UserProfile {
  name: string;
  email: string;
  initials: string;
  plan: 'Academic' | 'Local';
  provider: ProfileProvider;
  signedInAt: number | null;
}

export interface WorkspaceUiPreferences {
  exportOptions: LectureExportOptions;
  lastActiveView: WorkspaceView;
}

export const USER_PROFILE_STORAGE_KEY = 'keyleaf_user_profile_v1';
export const STARRED_LECTURES_STORAGE_KEY = 'keyleaf_starred_lectures_v1';
export const WORKSPACE_UI_PREFS_STORAGE_KEY = 'keyleaf_workspace_ui_prefs_v1';

export const GUEST_USER_PROFILE: UserProfile = {
  name: 'Guest Learner',
  email: 'Local device workspace',
  initials: 'GL',
  plan: 'Local',
  provider: 'guest',
  signedInAt: null,
};

export const DEFAULT_WORKSPACE_UI_PREFERENCES: WorkspaceUiPreferences = {
  exportOptions: { ...DEFAULT_EXPORT_OPTIONS },
  lastActiveView: 'lecture',
};

const VALID_PROVIDERS: ReadonlySet<string> = new Set([
  'guest',
  'email',
  'google',
  'facebook',
  'github',
]);

const VALID_VIEWS: ReadonlySet<string> = new Set(['lecture', 'home', 'course', 'welcome']);

function resolveStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function deriveProfileInitials(name: string, email?: string): string {
  const cleanedName = name.trim();
  if (cleanedName.length > 0) {
    const parts = cleanedName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
    }
    return cleanedName.slice(0, 2).toUpperCase();
  }
  const cleanedEmail = (email ?? '').trim();
  if (cleanedEmail.length > 0) {
    return cleanedEmail.slice(0, 2).toUpperCase();
  }
  return 'KL';
}

export function normalizeUserProfile(
  raw: Partial<UserProfile> | null | undefined,
): UserProfile {
  if (!raw || typeof raw !== 'object') {
    return { ...GUEST_USER_PROFILE };
  }
  const provider: ProfileProvider = VALID_PROVIDERS.has(String(raw.provider))
    ? (raw.provider as ProfileProvider)
    : 'guest';
  const name =
    typeof raw.name === 'string' && raw.name.trim().length > 0
      ? raw.name.trim().slice(0, 80)
      : GUEST_USER_PROFILE.name;
  const email =
    typeof raw.email === 'string' && raw.email.trim().length > 0
      ? raw.email.trim().slice(0, 120)
      : GUEST_USER_PROFILE.email;
  const initials =
    typeof raw.initials === 'string' && raw.initials.trim().length > 0
      ? raw.initials.trim().slice(0, 2).toUpperCase()
      : deriveProfileInitials(name, email);
  const plan: 'Academic' | 'Local' =
    raw.plan === 'Academic' || raw.plan === 'Local'
      ? raw.plan
      : provider === 'guest'
        ? 'Local'
        : 'Academic';
  const signedInAt =
    typeof raw.signedInAt === 'number' && Number.isFinite(raw.signedInAt)
      ? raw.signedInAt
      : null;

  return {
    name,
    email,
    initials,
    plan,
    provider,
    signedInAt,
  };
}

export function readStoredUserProfile(storage?: Storage | null): UserProfile {
  const target = resolveStorage(storage);
  if (!target) return { ...GUEST_USER_PROFILE };
  try {
    const raw = target.getItem(USER_PROFILE_STORAGE_KEY);
    if (!raw) return { ...GUEST_USER_PROFILE };
    return normalizeUserProfile(JSON.parse(raw) as Partial<UserProfile>);
  } catch {
    return { ...GUEST_USER_PROFILE };
  }
}

export function writeStoredUserProfile(
  profile: UserProfile,
  storage?: Storage | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    const normalized = normalizeUserProfile(profile);
    target.setItem(USER_PROFILE_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore restricted storage environments
  }
}

export function readStarredLectureIds(storage?: Storage | null): string[] {
  const target = resolveStorage(storage);
  if (!target) return [];
  try {
    const raw = target.getItem(STARRED_LECTURES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim().length > 0) {
        unique.add(item);
      }
    }
    return Array.from(unique);
  } catch {
    return [];
  }
}

export function writeStarredLectureIds(
  ids: readonly string[],
  storage?: Storage | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    const unique = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)));
    target.setItem(STARRED_LECTURES_STORAGE_KEY, JSON.stringify(unique));
  } catch {
    // Ignore restricted storage environments
  }
}

export function readWorkspaceUiPreferences(
  storage?: Storage | null,
): WorkspaceUiPreferences {
  const target = resolveStorage(storage);
  if (!target) {
    return {
      exportOptions: { ...DEFAULT_EXPORT_OPTIONS },
      lastActiveView: DEFAULT_WORKSPACE_UI_PREFERENCES.lastActiveView,
    };
  }
  try {
    const raw = target.getItem(WORKSPACE_UI_PREFS_STORAGE_KEY);
    if (!raw) {
      return {
        exportOptions: { ...DEFAULT_EXPORT_OPTIONS },
        lastActiveView: DEFAULT_WORKSPACE_UI_PREFERENCES.lastActiveView,
      };
    }
    const parsed = JSON.parse(raw) as Partial<WorkspaceUiPreferences>;
    const rawExport = parsed.exportOptions;
    const exportOptions: LectureExportOptions = {
      includeTimestamps:
        typeof rawExport?.includeTimestamps === 'boolean'
          ? rawExport.includeTimestamps
          : DEFAULT_EXPORT_OPTIONS.includeTimestamps,
      includeCallouts:
        typeof rawExport?.includeCallouts === 'boolean'
          ? rawExport.includeCallouts
          : DEFAULT_EXPORT_OPTIONS.includeCallouts,
      includeAudioMoments:
        typeof rawExport?.includeAudioMoments === 'boolean'
          ? rawExport.includeAudioMoments
          : DEFAULT_EXPORT_OPTIONS.includeAudioMoments,
    };
    const lastActiveView: WorkspaceView = VALID_VIEWS.has(String(parsed.lastActiveView))
      ? (parsed.lastActiveView as WorkspaceView)
      : DEFAULT_WORKSPACE_UI_PREFERENCES.lastActiveView;
    return { exportOptions, lastActiveView };
  } catch {
    return {
      exportOptions: { ...DEFAULT_EXPORT_OPTIONS },
      lastActiveView: DEFAULT_WORKSPACE_UI_PREFERENCES.lastActiveView,
    };
  }
}

export function writeWorkspaceUiPreferences(
  prefs: WorkspaceUiPreferences,
  storage?: Storage | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(WORKSPACE_UI_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore restricted storage environments
  }
}

export function useUserProfile(): {
  profile: UserProfile;
  saveProfile: (next: UserProfile) => void;
  signOutToGuest: () => void;
} {
  const [profile, setProfile] = useState<UserProfile>(() => readStoredUserProfile());

  const saveProfile = useCallback((next: UserProfile) => {
    const normalized = normalizeUserProfile(next);
    setProfile(normalized);
    writeStoredUserProfile(normalized);
  }, []);

  const signOutToGuest = useCallback(() => {
    const guest = { ...GUEST_USER_PROFILE };
    setProfile(guest);
    writeStoredUserProfile(guest);
  }, []);

  return { profile, saveProfile, signOutToGuest };
}

export function useStarredLectures(): {
  starredIds: ReadonlySet<string>;
  isStarred: (lectureId: string) => boolean;
  toggleStarred: (lectureId: string) => void;
} {
  const [starredIds, setStarredIds] = useState<ReadonlySet<string>>(
    () => new Set(readStarredLectureIds()),
  );

  const isStarred = useCallback(
    (lectureId: string) => starredIds.has(lectureId),
    [starredIds],
  );

  const toggleStarred = useCallback((lectureId: string) => {
    if (!lectureId) return;
    setStarredIds((prev) => {
      const next = new Set(prev);
      if (next.has(lectureId)) {
        next.delete(lectureId);
      } else {
        next.add(lectureId);
      }
      writeStarredLectureIds(Array.from(next));
      return next;
    });
  }, []);

  return { starredIds, isStarred, toggleStarred };
}

export function useWorkspaceUiPreferences(): {
  uiPreferences: WorkspaceUiPreferences;
  saveUiPreferences: (next: Partial<WorkspaceUiPreferences>) => void;
} {
  const [uiPreferences, setUiPreferences] = useState<WorkspaceUiPreferences>(() =>
    readWorkspaceUiPreferences(),
  );

  const saveUiPreferences = useCallback((next: Partial<WorkspaceUiPreferences>) => {
    setUiPreferences((prev) => {
      const merged: WorkspaceUiPreferences = {
        exportOptions: next.exportOptions
          ? {
              includeTimestamps: Boolean(next.exportOptions.includeTimestamps),
              includeCallouts: Boolean(next.exportOptions.includeCallouts),
              includeAudioMoments: Boolean(next.exportOptions.includeAudioMoments),
            }
          : prev.exportOptions,
        lastActiveView:
          next.lastActiveView && VALID_VIEWS.has(next.lastActiveView)
            ? next.lastActiveView
            : prev.lastActiveView,
      };
      writeWorkspaceUiPreferences(merged);
      return merged;
    });
  }, []);

  return { uiPreferences, saveUiPreferences };
}
