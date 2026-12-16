import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useAdmin } from '../api/AdminContext';
import { isAbortError } from '../api/adminApiClient';
import type {
  AdminUserRecord,
  UsageUserDetailResponse,
  UserAccessMode,
  UserDetailResponse,
  UserQuotas,
  UserRole,
  UsersListResponse,
  UserStatus,
} from '../api/types';
import { PaginationBar } from '../components/PaginationBar';
import { AreaLineChart } from '../components/charts/AreaLineChart';
import {
  Badge,
  CustomAlertDialog,
  CustomButton,
  CustomDialog,
  CustomInput,
  CustomSelect,
  CustomSwitch,
  CustomTooltip,
  Icon,
  InfoTooltip,
  QuotaMeterBar,
  SegmentedControl,
  SlideOverDrawer,
  useToast,
} from '../ui';
import {
  formatBytes,
  formatCompactNumber,
  formatDurationMs,
  formatNumber,
  formatTimestamp,
  formatUsd,
  shortId,
} from '../utils/format';
import { useDebouncedValue } from '../utils/hooks';

function UserQuotaMeters({ user }: { user: AdminUserRecord }) {
  return (
    <>
      <QuotaMeterBar
        label="Requests"
        used={user.usage.monthlyRequestsUsed}
        limit={user.quotas.monthlyRequestLimit}
        usedLabel={formatCompactNumber(user.usage.monthlyRequestsUsed)}
        limitLabel={formatCompactNumber(user.quotas.monthlyRequestLimit)}
      />
      <QuotaMeterBar
        label="AI Units"
        used={user.usage.monthlyTokensUsed}
        limit={user.quotas.monthlyTokenLimit}
        usedLabel={formatCompactNumber(user.usage.monthlyTokensUsed)}
        limitLabel={formatCompactNumber(user.quotas.monthlyTokenLimit)}
      />
      <QuotaMeterBar
        label="Audio"
        used={user.usage.r2StorageUsedBytes}
        limit={user.quotas.r2StorageLimitBytes}
        usedLabel={formatBytes(user.usage.r2StorageUsedBytes)}
        limitLabel={formatBytes(user.quotas.r2StorageLimitBytes)}
      />
    </>
  );
}

function parseQuotaFields(
  reqRaw: string,
  unitRaw: string,
  storageGbRaw: string,
): { ok: true; quotas: UserQuotas } | { ok: false; error: string } {
  const req = Number(reqRaw);
  const units = Number(unitRaw);
  const storageGb = Number(storageGbRaw);
  if (!Number.isInteger(req) || req < 1) {
    return { ok: false, error: 'Monthly Requests must be a whole number of at least 1.' };
  }
  if (!Number.isInteger(units) || units < 1000) {
    return { ok: false, error: 'Monthly AI Units must be a whole number of at least 1,000.' };
  }
  if (!Number.isFinite(storageGb) || storageGb <= 0) {
    return { ok: false, error: 'Storage Cap (GB) must be greater than zero.' };
  }
  return {
    ok: true,
    quotas: {
      monthlyRequestLimit: req,
      monthlyTokenLimit: units,
      r2StorageLimitBytes: Math.round(storageGb * 1024 ** 3),
    },
  };
}

export interface UsersPageProps {
  onOpenUsage?: () => void;
}

export function UsersPage({ onOpenUsage }: UsersPageProps = {}) {
  const { client, adminUser, refreshNonce } = useAdmin();
  const { pushToast } = useToast();

  const [data, setData] = useState<UsersListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 250);
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [modeFilter, setModeFilter] = useState('all');
  const [sortBy, setSortBy] = useState<'lastActiveAt' | 'requests' | 'tokens' | 'storage'>(
    'lastActiveAt',
  );
  const [page, setPage] = useState(1);

  // Add User modal
  const [addOpen, setAddOpen] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('user');
  const [newAccessMode, setNewAccessMode] = useState<UserAccessMode>('hosted');
  const [newReqLimit, setNewReqLimit] = useState('2000');
  const [newUnitLimit, setNewUnitLimit] = useState('4000000');
  const [newStorageGb, setNewStorageGb] = useState('5');
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // Inspector drawer
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [detail, setDetail] = useState<UserDetailResponse | null>(null);
  const [usageDetail, setUsageDetail] = useState<UsageUserDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Purge user cache confirm
  const [purgeCacheTarget, setPurgeCacheTarget] = useState<AdminUserRecord | null>(null);
  const [purgingCache, setPurgingCache] = useState(false);

  // Edit user modal
  const [editTarget, setEditTarget] = useState<AdminUserRecord | null>(null);
  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('user');
  const [editStatus, setEditStatus] = useState<UserStatus>('active');
  const [editAccessMode, setEditAccessMode] = useState<UserAccessMode>('hosted');
  const [editReason, setEditReason] = useState('');
  const [editReqLimit, setEditReqLimit] = useState('');
  const [editUnitLimit, setEditUnitLimit] = useState('');
  const [editStorageGb, setEditStorageGb] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Reset quota modal
  const [resetTarget, setResetTarget] = useState<AdminUserRecord | null>(null);
  const [resetScope, setResetScope] = useState<'requests' | 'tokens' | 'all'>('all');
  const [resetReason, setResetReason] = useState('');
  const [resetting, setResetting] = useState(false);

  // Revoke all sessions confirm
  const [revokeTarget, setRevokeTarget] = useState<AdminUserRecord | null>(null);
  const [revoking, setRevoking] = useState(false);

  // Suspend / Restore confirm
  const [suspendTarget, setSuspendTarget] = useState<AdminUserRecord | null>(null);
  const [suspendReason, setSuspendReason] = useState('');
  const [suspending, setSuspending] = useState(false);

  // Delete user confirm
  const [deleteTarget, setDeleteTarget] = useState<AdminUserRecord | null>(null);
  const [purgeAudio, setPurgeAudio] = useState(true);
  const [deleting, setDeleting] = useState(false);

  const usersReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);

  const loadUsers = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++usersReqIdRef.current;
      setLoading(true);
      try {
        const res = await client.listUsers(
          {
            search: debouncedSearch.trim() || undefined,
            role: roleFilter === 'all' ? undefined : roleFilter,
            status: statusFilter === 'all' ? undefined : statusFilter,
            mode: modeFilter === 'all' ? undefined : modeFilter,
            sort: sortBy,
            page,
            pageSize: 20,
          },
          signal,
        );
        if (reqId !== usersReqIdRef.current || signal?.aborted) return;
        setData(res);
      } catch (err) {
        if (reqId !== usersReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load users',
          description: err instanceof Error ? err.message : 'Unexpected server error.',
        });
      } finally {
        if (reqId === usersReqIdRef.current && !signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [client, debouncedSearch, modeFilter, page, pushToast, roleFilter, sortBy, statusFilter],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadUsers(controller.signal);
    return () => controller.abort();
  }, [loadUsers, refreshNonce]);

  const openInspector = async (userId: string) => {
    const reqId = ++detailReqIdRef.current;
    setInspectingId(userId);
    setLoadingDetail(true);
    setDetail(null);
    setUsageDetail(null);
    try {
      const [res, usageRes] = await Promise.all([
        client.getUserDetail(userId),
        client.getUsageUserDetail(userId, '30d').catch(() => null),
      ]);
      if (reqId !== detailReqIdRef.current) return;
      setDetail(res);
      setUsageDetail(usageRes);
    } catch (err) {
      if (reqId !== detailReqIdRef.current) return;
      pushToast({
        kind: 'error',
        title: 'Unable to load account details',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
      setInspectingId(null);
    } finally {
      if (reqId === detailReqIdRef.current) {
        setLoadingDetail(false);
      }
    }
  };

  const handlePurgeUserCache = async () => {
    if (!purgeCacheTarget) return;
    setPurgingCache(true);
    try {
      const res = await client.purgeCache('user', purgeCacheTarget.id);
      pushToast({
        kind: 'success',
        title: 'User cache cleared',
        description: `Removed ${formatNumber(res.deletedEntries)} cached entries (${formatBytes(res.freedBytes)}) for ${purgeCacheTarget.email}.`,
      });
      const targetId = purgeCacheTarget.id;
      setPurgeCacheTarget(null);
      if (inspectingId === targetId) {
        const refreshedUsage = await client.getUsageUserDetail(targetId, '30d').catch(() => null);
        if (refreshedUsage) setUsageDetail(refreshedUsage);
      }
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not purge user cache',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setPurgingCache(false);
    }
  };

  const openEditModal = (user: AdminUserRecord) => {
    setEditTarget(user);
    setEditName(user.displayName);
    setEditRole(user.role);
    setEditStatus(user.status);
    setEditAccessMode(user.accessMode);
    setEditReason(user.suspendedReason ?? '');
    setEditReqLimit(String(user.quotas.monthlyRequestLimit));
    setEditUnitLimit(String(user.quotas.monthlyTokenLimit));
    setEditStorageGb(String(Number((user.quotas.r2StorageLimitBytes / 1024 ** 3).toFixed(2))));
    setEditError(null);
  };

  const handleAddUser = async (event: FormEvent) => {
    event.preventDefault();
    setAddError(null);
    const trimmedEmail = newEmail.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setAddError('Enter a valid email address.');
      return;
    }
    if (newPassword.length > 0 && newPassword.length < 8) {
      setAddError('Initial password must be at least 8 characters.');
      return;
    }
    const parsedQuotas = parseQuotaFields(newReqLimit, newUnitLimit, newStorageGb);
    if (!parsedQuotas.ok) {
      setAddError(parsedQuotas.error);
      return;
    }
    setAdding(true);
    try {
      await client.createUser({
        email: trimmedEmail,
        displayName: newName.trim() || undefined,
        password: newPassword || undefined,
        role: newRole,
        accessMode: newAccessMode,
        quotas: parsedQuotas.quotas,
      });
      pushToast({
        kind: 'success',
        title: 'User account created',
        description: newPassword
          ? `${trimmedEmail} can now sign in with their initial password.`
          : `${trimmedEmail} was provisioned for external sign-in.`,
      });
      setAddOpen(false);
      setNewEmail('');
      setNewName('');
      setNewPassword('');
      await loadUsers();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Unable to create user.');
    } finally {
      setAdding(false);
    }
  };

  const isEditingSelf = Boolean(
    editTarget && editTarget.id.toLowerCase() === (adminUser?.userId ?? '').toLowerCase(),
  );

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editTarget) return;
    setEditError(null);
    const parsedQuotas = parseQuotaFields(editReqLimit, editUnitLimit, editStorageGb);
    if (!parsedQuotas.ok) {
      setEditError(parsedQuotas.error);
      return;
    }
    setSavingEdit(true);
    try {
      const res = await client.updateUser(editTarget.id, {
        displayName: editName.trim(),
        accessMode: editAccessMode,
        ...(isEditingSelf
          ? {}
          : {
              role: editRole,
              status: editStatus,
              suspendedReason: editStatus === 'suspended' ? editReason.trim() || null : null,
            }),
        quotas: parsedQuotas.quotas,
      });
      pushToast({
        kind: 'success',
        title: 'Account updated',
        description: `Saved profile and quotas for ${res.user.email}.`,
      });
      setEditTarget(null);
      if (inspectingId === res.user.id && detail) {
        setDetail({ ...detail, user: res.user });
      }
      await loadUsers();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Could not update account.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleResetQuota = async () => {
    if (!resetTarget) return;
    setResetting(true);
    try {
      const res = await client.resetUserQuota(
        resetTarget.id,
        resetScope,
        resetReason.trim() || undefined,
      );
      pushToast({
        kind: 'success',
        title: 'Monthly quota reset',
        description: `Cleared usage counters for ${res.user.email}.`,
      });
      setResetTarget(null);
      setResetReason('');
      if (inspectingId === res.user.id && detail) {
        setDetail({ ...detail, user: res.user });
      }
      await loadUsers();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not reset quota',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setResetting(false);
    }
  };

  const handleRevokeSessions = async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      const res = await client.revokeUserSessions(revokeTarget.id);
      pushToast({
        kind: 'success',
        title: 'Active sessions revoked',
        description:
          res.revokedCount > 0
            ? `Signed out ${res.revokedCount} active ${res.revokedCount === 1 ? 'session' : 'sessions'} for ${revokeTarget.email}.`
            : `No active sessions remained for ${revokeTarget.email}.`,
      });
      setRevokeTarget(null);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not revoke sessions',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setRevoking(false);
    }
  };

  const handleToggleSuspend = async () => {
    if (!suspendTarget) return;
    setSuspending(true);
    const nextStatus: UserStatus = suspendTarget.status === 'active' ? 'suspended' : 'active';
    try {
      const res = await client.updateUser(suspendTarget.id, {
        status: nextStatus,
        suspendedReason: nextStatus === 'suspended' ? suspendReason.trim() || null : null,
      });
      pushToast({
        kind: 'success',
        title: nextStatus === 'suspended' ? 'Account suspended' : 'Account reactivated',
        description: `${res.user.email} is now ${nextStatus}.`,
      });
      setSuspendTarget(null);
      setSuspendReason('');
      if (inspectingId === res.user.id && detail) {
        setDetail({ ...detail, user: res.user });
      }
      await loadUsers();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Action blocked',
        description: err instanceof Error ? err.message : 'Could not change account status.',
      });
    } finally {
      setSuspending(false);
    }
  };

  const handleDeleteUser = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await client.deleteUser(deleteTarget.id, purgeAudio);
      pushToast({
        kind: 'success',
        title: 'Account deleted',
        description: purgeAudio
          ? `Removed account and ${res.purgedAudioObjects} audio files.`
          : 'Removed account record.',
      });
      if (inspectingId === deleteTarget.id) setInspectingId(null);
      setDeleteTarget(null);
      await loadUsers();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not delete account',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setDeleting(false);
    }
  };

  const summary = data?.summary;
  const items = data?.items ?? [];

  return (
    <div className="flex flex-col gap-5">
      {/* Summary KPI Bar */}
      <section
        aria-label="User summary"
        className="grid grid-cols-2 gap-px overflow-hidden rounded-[10px] sm:grid-cols-5"
        style={{
          backgroundColor: 'var(--border-hairline)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        {[
          { label: 'Total Users', value: summary?.totalUsers ?? 0 },
          { label: 'Active', value: summary?.activeUsers ?? 0 },
          { label: 'Suspended', value: summary?.suspendedUsers ?? 0 },
          { label: 'Admins', value: summary?.adminUsers ?? 0 },
          {
            label: 'Near Quota (>=80%)',
            value: summary?.nearQuotaCount ?? 0,
            tooltip: 'Accounts at or above 80% of monthly request quota.',
            spanFullMobile: true,
          },
        ].map((stat) => (
          <div
            key={stat.label}
            className={`flex flex-col gap-1 px-4 py-3.5 ${stat.spanFullMobile ? 'col-span-2 sm:col-span-1' : ''}`}
            style={{ backgroundColor: 'var(--bg-card)' }}
          >
            <span
              className="inline-flex items-center gap-1.5 text-[12px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>{stat.label}</span>
              {stat.tooltip ? (
                <InfoTooltip label={`About ${stat.label}`} content={stat.tooltip} />
              ) : null}
            </span>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[20px] font-semibold tabular-nums">
                {formatNumber(stat.value)}
              </span>
              {stat.label.startsWith('Near') && stat.value > 0 ? (
                <Badge tone="warning">Review</Badge>
              ) : null}
            </div>
          </div>
        ))}
      </section>

      {/* Toolbar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="w-full sm:max-w-[270px]">
            <CustomInput
              id="users-search"
              label="Search users"
              hideLabelVisually
              leadingIcon="search"
              placeholder="Search name, email, or ID..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
            <CustomSelect
              id="users-role-filter"
              ariaLabel="Filter by role"
              value={roleFilter}
              onChange={(v) => {
                setRoleFilter(v);
                setPage(1);
              }}
              options={[
                { value: 'all', label: 'All roles' },
                { value: 'admin', label: 'Admins' },
                { value: 'user', label: 'Standard users' },
              ]}
            />

            <CustomSelect
              id="users-status-filter"
              ariaLabel="Filter by status"
              value={statusFilter}
              onChange={(v) => {
                setStatusFilter(v);
                setPage(1);
              }}
              options={[
                { value: 'all', label: 'All statuses' },
                { value: 'active', label: 'Active' },
                { value: 'suspended', label: 'Suspended' },
              ]}
            />

            <CustomSelect
              id="users-mode-filter"
              ariaLabel="Filter by service mode"
              value={modeFilter}
              onChange={(v) => {
                setModeFilter(v);
                setPage(1);
              }}
              options={[
                { value: 'all', label: 'All modes' },
                { value: 'hosted', label: 'Keyleaf Hosted' },
                { value: 'byok', label: 'Free Personal' },
                { value: 'hybrid', label: 'Hybrid' },
              ]}
            />

            <CustomSelect
              id="users-sort"
              ariaLabel="Sort users"
              value={sortBy}
              onChange={(v) => setSortBy(v as 'lastActiveAt' | 'requests' | 'tokens' | 'storage')}
              options={[
                { value: 'lastActiveAt', label: 'Sort: Last active' },
                { value: 'tokens', label: 'Sort: AI units' },
                { value: 'requests', label: 'Sort: Highest usage' },
                { value: 'storage', label: 'Sort: Audio storage' },
              ]}
            />
          </div>
        </div>

        <CustomButton variant="primary" visualSize="md" className="w-full sm:w-auto" onClick={() => setAddOpen(true)}>
          <Icon name="plus" size={16} />
          <span>Add User</span>
        </CustomButton>
      </div>

      {/* Users Table (Desktop) + Stacked Cards (Mobile) */}
      <div
        className="overflow-hidden rounded-[10px]"
        style={{
          backgroundColor: 'var(--bg-card)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="kl-scroll-subtle hidden overflow-x-auto md:block">
          <table className="w-full min-w-[820px] border-collapse text-left text-[13px]">
            <thead>
              <tr
                style={{
                  backgroundColor: 'var(--bg-sidebar)',
                  borderBottom: '1px solid var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                <th className="px-3.5 py-3 font-medium whitespace-nowrap">Account</th>
                <th className="px-2.5 py-3 font-medium whitespace-nowrap">
                  <span className="inline-flex items-center gap-1.5">
                    <span>Role & Mode</span>
                    <InfoTooltip
                      label="About service modes"
                      content="Hosted uses Keyleaf servers; Free Personal uses a user-supplied access key; Hybrid uses both."
                    />
                  </span>
                </th>
                <th className="px-2.5 py-3 font-medium whitespace-nowrap">Status</th>
                <th className="w-[216px] px-2.5 py-3 font-medium whitespace-nowrap">
                  <span className="inline-flex items-center gap-1.5">
                    <span>Quotas & Storage</span>
                    <InfoTooltip
                      label="About monthly quotas"
                      content="Tracks monthly requests, AI usage units, and audio storage against per-account limits."
                    />
                  </span>
                </th>
                <th className="px-2.5 py-3 font-medium whitespace-nowrap">Last Active</th>
                <th className="px-3.5 py-3 text-right font-medium whitespace-nowrap">Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center" style={{ color: 'var(--text-muted)' }}>
                    Loading user directory...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center" style={{ color: 'var(--text-muted)' }}>
                    No accounts match your filters.
                  </td>
                </tr>
              ) : (
                items.map((user) => {
                  const isSelf =
                    user.id.toLowerCase() === (adminUser?.userId ?? '').toLowerCase();
                  return (
                    <tr key={user.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                      <td className="max-w-[235px] px-3.5 py-3.5 align-top">
                        <button
                          type="button"
                          onClick={() => {
                            void openInspector(user.id);
                          }}
                          className="max-w-full cursor-pointer border-0 bg-transparent p-0 text-left"
                        >
                          <div className="truncate font-semibold hover:underline" style={{ color: 'var(--text-primary)' }}>
                            {user.displayName}
                            {isSelf ? (
                              <span
                                className="ml-1.5 text-[11px] font-medium"
                                style={{ color: 'var(--accent-text)' }}
                              >
                                (You)
                              </span>
                            ) : null}
                          </div>
                          <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                            {user.email}
                          </div>
                          <div
                            className="mt-0.5 truncate font-mono text-[11px] tabular-nums"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {shortId(user.id)} · {user.usage.courseCount}{' '}
                            {user.usage.courseCount === 1 ? 'course' : 'courses'} ·{' '}
                            {user.usage.lectureCount}{' '}
                            {user.usage.lectureCount === 1 ? 'lecture' : 'lectures'}
                          </div>
                        </button>
                      </td>

                      <td className="px-2.5 py-3.5 align-top">
                        <div className="flex flex-col items-start gap-1.5">
                          <Badge tone={user.role === 'admin' ? 'accent' : 'neutral'}>
                            {user.role === 'admin' ? 'Admin' : 'User'}
                          </Badge>
                          <Badge tone="neutral">
                            {user.accessMode === 'hosted'
                              ? 'Hosted'
                              : user.accessMode === 'byok'
                                ? 'Free Personal'
                                : 'Hybrid'}
                          </Badge>
                        </div>
                      </td>

                      <td className="px-2.5 py-3.5 align-top">
                        <Badge tone={user.status === 'active' ? 'success' : 'danger'} dot>
                          {user.status === 'active' ? 'Active' : 'Suspended'}
                        </Badge>
                      </td>

                      <td className="w-[216px] px-2.5 py-3.5 align-top">
                        <div className="flex flex-col gap-2">
                          <UserQuotaMeters user={user} />
                        </div>
                      </td>

                      <td
                        className="px-2.5 py-3.5 align-top font-mono text-[11.5px] whitespace-nowrap tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {formatTimestamp(user.lastActiveAt)}
                      </td>

                      <td className="px-3.5 py-3.5 align-top">
                        <div className="flex flex-nowrap items-center justify-end gap-0.5">
                          <CustomButton
                            variant="outline"
                            visualSize="xs"
                            className="mr-1"
                            onClick={() => {
                              void openInspector(user.id);
                            }}
                          >
                            Inspect
                          </CustomButton>
                          <CustomTooltip content={`Edit ${user.displayName}`}>
                            <CustomButton
                              variant="icon"
                              visualSize="xs"
                              onClick={() => openEditModal(user)}
                            >
                              <Icon name="edit" size={14} />
                              <span className="sr-only">Edit</span>
                            </CustomButton>
                          </CustomTooltip>
                          <CustomTooltip content="Reset monthly quota">
                            <CustomButton
                              variant="icon"
                              visualSize="xs"
                              aria-label={`Reset quota for ${user.email}`}
                              onClick={() => {
                                setResetTarget(user);
                                setResetScope('all');
                              }}
                            >
                              <Icon name="rotate-ccw" size={14} />
                            </CustomButton>
                          </CustomTooltip>
                          <CustomTooltip content={`Revoke all sessions for ${user.email}`}>
                            <CustomButton
                              variant="icon"
                              visualSize="xs"
                              aria-label={`Revoke sessions for ${user.email}`}
                              onClick={() => setRevokeTarget(user)}
                            >
                              <Icon name="logout" size={14} />
                            </CustomButton>
                          </CustomTooltip>
                          <CustomTooltip
                            content={
                              isSelf
                                ? 'Cannot suspend your own account'
                                : user.status === 'active'
                                  ? `Suspend ${user.email}`
                                  : `Activate ${user.email}`
                            }
                            tapToggle={isSelf}
                          >
                            <CustomButton
                              variant="icon"
                              visualSize="xs"
                              disabled={isSelf}
                              aria-label={
                                user.status === 'active'
                                  ? `Suspend ${user.email}`
                                  : `Activate ${user.email}`
                              }
                              onClick={() => {
                                setSuspendTarget(user);
                                setSuspendReason(user.suspendedReason ?? '');
                              }}
                            >
                              <Icon name={user.status === 'active' ? 'lock' : 'check-circle'} size={14} />
                            </CustomButton>
                          </CustomTooltip>
                          <CustomTooltip
                            content={isSelf ? 'Cannot delete your own account' : `Delete ${user.email}`}
                            tapToggle={isSelf}
                          >
                            <CustomButton
                              variant="icon"
                              visualSize="xs"
                              disabled={isSelf}
                              aria-label={`Delete ${user.email}`}
                              onClick={() => {
                                setDeleteTarget(user);
                                setPurgeAudio(true);
                              }}
                            >
                              <Icon name="trash" size={14} />
                            </CustomButton>
                          </CustomTooltip>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Stacked Cards (< 768px) */}
        <div className="md:hidden">
          {loading && items.length === 0 ? (
            <div className="px-4 py-10 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              Loading user directory...
            </div>
          ) : items.length === 0 ? (
            <div className="px-4 py-10 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              No accounts match your filters.
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-hairline)]">
              {items.map((user) => {
                const isSelf =
                  user.id.toLowerCase() === (adminUser?.userId ?? '').toLowerCase();
                return (
                  <div key={user.id} className="flex flex-col gap-3 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {user.displayName}
                          {isSelf ? (
                            <span className="ml-1.5 text-[11px] font-medium" style={{ color: 'var(--accent-text)' }}>
                              (You)
                            </span>
                          ) : null}
                        </div>
                        <div className="truncate text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                          {user.email}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          {user.usage.courseCount} courses · {user.usage.lectureCount} lectures · {formatTimestamp(user.lastActiveAt)}
                        </div>
                      </div>
                      <Badge tone={user.status === 'active' ? 'success' : 'danger'} dot>
                        {user.status === 'active' ? 'Active' : 'Suspended'}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={user.role === 'admin' ? 'accent' : 'neutral'}>
                        {user.role === 'admin' ? 'Admin' : 'User'}
                      </Badge>
                      <Badge tone="neutral">
                        {user.accessMode === 'hosted'
                          ? 'Hosted'
                          : user.accessMode === 'byok'
                            ? 'Free Personal'
                            : 'Hybrid'}
                      </Badge>
                    </div>

                    <div
                      className="flex flex-col gap-2 rounded-[8px] p-2.5"
                      style={{ backgroundColor: 'var(--bg-sidebar)', border: '1px solid var(--border-hairline)' }}
                    >
                      <UserQuotaMeters user={user} />
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      <CustomButton
                        variant="outline"
                        visualSize="xs"
                        onClick={() => {
                          void openInspector(user.id);
                        }}
                      >
                        Inspect
                      </CustomButton>
                      <CustomButton variant="ghost" visualSize="xs" onClick={() => openEditModal(user)}>
                        Edit
                      </CustomButton>
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        onClick={() => {
                          setResetTarget(user);
                          setResetScope('all');
                        }}
                      >
                        Reset Quota
                      </CustomButton>
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        onClick={() => setRevokeTarget(user)}
                      >
                        Revoke Sessions
                      </CustomButton>
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        disabled={isSelf}
                        onClick={() => {
                          setSuspendTarget(user);
                          setSuspendReason(user.suspendedReason ?? '');
                        }}
                      >
                        {user.status === 'active' ? 'Suspend' : 'Activate'}
                      </CustomButton>
                      <CustomButton
                        variant="icon"
                        visualSize="xs"
                        disabled={isSelf}
                        aria-label={`Delete ${user.email}`}
                        onClick={() => {
                          setDeleteTarget(user);
                          setPurgeAudio(true);
                        }}
                      >
                        <Icon name="trash" size={14} />
                      </CustomButton>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <PaginationBar
          pagination={data?.pagination}
          itemLabel="accounts"
          onPageChange={setPage}
        />
      </div>

      {/* User Inspector Slide-Over Drawer */}
      <SlideOverDrawer
        open={Boolean(inspectingId)}
        onClose={() => setInspectingId(null)}
        title={detail?.user.displayName ?? 'Account Inspector'}
        subtitle={detail ? `${detail.user.email} · ${detail.user.id}` : undefined}
        footer={
          detail ? (
            <>
              <CustomButton
                variant="danger-soft"
                onClick={() => setRevokeTarget(detail.user)}
              >
                <Icon name="logout" size={14} />
                <span>Revoke All Sessions</span>
              </CustomButton>
              <CustomButton
                variant="outline"
                onClick={() => {
                  setResetTarget(detail.user);
                  setResetScope('all');
                }}
              >
                Reset Quota
              </CustomButton>
              <CustomButton variant="primary" onClick={() => openEditModal(detail.user)}>
                Edit Account
              </CustomButton>
            </>
          ) : null
        }
      >
        {loadingDetail || !detail ? (
          <div className="py-10 text-center text-[13px]" style={{ color: 'var(--text-secondary)' }}>
            Loading account activity...
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={detail.user.status === 'active' ? 'success' : 'danger'} dot>
                {detail.user.status === 'active' ? 'Active' : 'Suspended'}
              </Badge>
              <Badge tone={detail.user.role === 'admin' ? 'accent' : 'neutral'}>
                {detail.user.role === 'admin' ? 'Administrator' : 'Standard User'}
              </Badge>
              <Badge tone="neutral">
                Mode:{' '}
                {detail.user.accessMode === 'hosted'
                  ? 'Hosted'
                  : detail.user.accessMode === 'byok'
                    ? 'Free Personal'
                    : 'Hybrid'}
              </Badge>
            </div>

            {detail.user.suspendedReason ? (
              <div
                className="rounded-[8px] p-3 text-[12.5px]"
                style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
              >
                Suspension note: {detail.user.suspendedReason}
              </div>
            ) : null}

            <div>
              <h3 className="m-0 mb-2 text-[13.5px] font-semibold">30-Day Request Activity</h3>
              <div
                className="rounded-[8px] p-3"
                style={{
                  backgroundColor: 'var(--bg-sidebar)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <AreaLineChart
                  ariaLabel="User 30-day request volume"
                  dates={detail.dailyUsage30d.map((d) => d.bucket)}
                  series={[
                    {
                      id: 'userRequests',
                      label: 'Daily Requests',
                      color: 'var(--chart-1)',
                      values: detail.dailyUsage30d.map((d) => d.requests),
                      formatValue: (v) => `${formatNumber(v)} req`,
                      fillArea: true,
                    },
                  ]}
                  height={160}
                />
              </div>
            </div>

            {usageDetail ? (
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="m-0 text-[13.5px] font-semibold">AI Units & Cache (30d)</h3>
                  {onOpenUsage ? (
                    <CustomButton
                      variant="ghost"
                      visualSize="xs"
                      onClick={() => {
                        setInspectingId(null);
                        onOpenUsage();
                      }}
                    >
                      <span>Open Full Usage</span>
                      <Icon name="chevron-right" size={14} />
                    </CustomButton>
                  ) : null}
                </div>
                <div
                  className="grid grid-cols-2 gap-px overflow-hidden rounded-[9px]"
                  style={{
                    backgroundColor: 'var(--border-hairline)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Total AI Units
                    </div>
                    <div className="mt-0.5 font-mono text-[14.5px] font-semibold tabular-nums">
                      {formatCompactNumber(usageDetail.period.totalTokens)}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      In {formatCompactNumber(usageDetail.period.inputTokens)} · Out{' '}
                      {formatCompactNumber(usageDetail.period.outputTokens)}
                    </div>
                  </div>
                  <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Cache Hit Rate
                    </div>
                    <div className="mt-0.5 font-mono text-[14.5px] font-semibold tabular-nums">
                      {usageDetail.period.cacheHitRatePct.toFixed(1)}%
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {formatCompactNumber(usageDetail.period.tokensSaved)} saved
                    </div>
                  </div>
                  <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Est. Net Spend
                    </div>
                    <div className="mt-0.5 font-mono text-[14.5px] font-semibold tabular-nums">
                      {formatUsd(usageDetail.period.netCostUsd)}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--success-text)' }}>
                      Saved {formatUsd(usageDetail.period.costSavedUsd)}
                    </div>
                  </div>
                  <div className="p-3" style={{ backgroundColor: 'var(--bg-sidebar)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Server Cache
                    </div>
                    <div className="mt-0.5 font-mono text-[14.5px] font-semibold tabular-nums">
                      {formatNumber(usageDetail.cacheFootprint.activeEntries)} entries
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {formatBytes(usageDetail.cacheFootprint.totalBytes)} · {formatNumber(usageDetail.period.syncOps)} sync
                    </div>
                  </div>
                </div>
                <div className="mt-2 flex items-center justify-end">
                  <CustomButton
                    variant="ghost"
                    visualSize="xs"
                    disabled={usageDetail.cacheFootprint.activeEntries === 0}
                    onClick={() => setPurgeCacheTarget(detail.user)}
                  >
                    <Icon name="trash" size={13} />
                    <span>Purge User Cache</span>
                  </CustomButton>
                </div>
              </div>
            ) : null}

            <div>
              <h3 className="m-0 mb-2 text-[13.5px] font-semibold">Quota Utilization</h3>
              <div
                className="flex flex-col gap-3 rounded-[8px] p-3.5"
                style={{
                  backgroundColor: 'var(--bg-sidebar)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <QuotaMeterBar
                  label="Monthly Requests"
                  used={detail.user.usage.monthlyRequestsUsed}
                  limit={detail.user.quotas.monthlyRequestLimit}
                  usedLabel={formatNumber(detail.user.usage.monthlyRequestsUsed)}
                  limitLabel={formatNumber(detail.user.quotas.monthlyRequestLimit)}
                />
                <QuotaMeterBar
                  label="Monthly Usage Units"
                  used={detail.user.usage.monthlyTokensUsed}
                  limit={detail.user.quotas.monthlyTokenLimit}
                  usedLabel={formatCompactNumber(detail.user.usage.monthlyTokensUsed)}
                  limitLabel={formatCompactNumber(detail.user.quotas.monthlyTokenLimit)}
                />
                <QuotaMeterBar
                  label="Audio Storage"
                  used={detail.user.usage.r2StorageUsedBytes}
                  limit={detail.user.quotas.r2StorageLimitBytes}
                  usedLabel={formatBytes(detail.user.usage.r2StorageUsedBytes)}
                  limitLabel={formatBytes(detail.user.quotas.r2StorageLimitBytes)}
                />
              </div>
            </div>

            <div>
              <h3 className="m-0 mb-2 text-[13.5px] font-semibold">Recent Lectures</h3>
              {detail.recentLectures.length === 0 ? (
                <div
                  className="rounded-[8px] p-4 text-[12.5px]"
                  style={{ backgroundColor: 'var(--bg-sidebar)', color: 'var(--text-secondary)' }}
                >
                  No synced lectures recorded for this account yet.
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {detail.recentLectures.map((lec) => (
                    <div
                      key={lec.id}
                      className="rounded-[8px] p-3 text-[12.5px]"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      <div className="font-medium">{lec.title}</div>
                      <div
                        className="mt-0.5 flex items-center justify-between text-[11.5px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>{lec.courseTitle}</span>
                        <span className="font-mono tabular-nums">
                          {formatDurationMs(lec.durationMs)} · {formatTimestamp(lec.updatedAt)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </SlideOverDrawer>

      {/* Add User Modal */}
      <CustomDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add User Account"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setAddOpen(false)} disabled={adding}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={adding}
              onClick={() => {
                const formEl = document.getElementById('add-user-form') as HTMLFormElement | null;
                formEl?.requestSubmit();
              }}
            >
              Create Account
            </CustomButton>
          </>
        }
      >
        <form id="add-user-form" noValidate onSubmit={handleAddUser} className="flex flex-col gap-3.5">
          <CustomInput
            id="add-user-email"
            label="Email Address"
            type="email"
            placeholder="student@university.edu"
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
          />
          <CustomInput
            id="add-user-name"
            label="Display Name"
            placeholder="Full name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <CustomInput
            id="add-user-password"
            label="Initial Password (Optional)"
            labelSuffix={
              <InfoTooltip
                label="About optional initial password"
                content="Leave blank for accounts signing in via external identity."
              />
            }
            autoComplete="new-password"
            revealToggle
            placeholder="Min 8 characters"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <CustomSelect
              id="add-user-role"
              label="Account Role"
              value={newRole}
              onChange={(v) => setNewRole(v as UserRole)}
              options={[
                { value: 'user', label: 'Standard User' },
                { value: 'admin', label: 'Administrator' },
              ]}
            />
            <CustomSelect
              id="add-user-access-mode"
              label="Access Mode"
              value={newAccessMode}
              onChange={(v) => setNewAccessMode(v as UserAccessMode)}
              options={[
                { value: 'hosted', label: 'Keyleaf Hosted' },
                { value: 'byok', label: 'Free Personal' },
                { value: 'hybrid', label: 'Hybrid' },
              ]}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <CustomInput
              id="add-user-req-limit"
              label="Monthly Requests"
              type="number"
              monospace
              value={newReqLimit}
              onChange={(e) => setNewReqLimit(e.target.value)}
            />
            <CustomInput
              id="add-user-unit-limit"
              label="Monthly AI Units"
              type="number"
              monospace
              value={newUnitLimit}
              onChange={(e) => setNewUnitLimit(e.target.value)}
            />
            <CustomInput
              id="add-user-storage-gb"
              label="Storage Cap (GB)"
              type="number"
              step="0.5"
              monospace
              value={newStorageGb}
              onChange={(e) => setNewStorageGb(e.target.value)}
            />
          </div>
          {addError ? (
            <div
              role="alert"
              className="rounded-[8px] px-3 py-2 text-[12.5px]"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
            >
              {addError}
            </div>
          ) : null}
        </form>
      </CustomDialog>

      {/* Edit User Role / Status / Quotas Modal */}
      <CustomDialog
        open={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        title={editTarget ? `Edit ${editTarget.email}` : 'Edit Account'}
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setEditTarget(null)}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={savingEdit}
              onClick={() => {
                const formEl = document.getElementById('edit-user-form') as HTMLFormElement | null;
                formEl?.requestSubmit();
              }}
            >
              Save Changes
            </CustomButton>
          </>
        }
      >
        <form id="edit-user-form" noValidate onSubmit={handleSaveEdit} className="flex flex-col gap-3.5">
          <CustomInput
            id="edit-user-name"
            label="Display Name"
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <CustomSelect
              id="edit-user-role"
              label="Role"
              disabled={isEditingSelf}
              value={editRole}
              onChange={(v) => setEditRole(v as UserRole)}
              options={[
                { value: 'user', label: 'Standard User' },
                { value: 'admin', label: 'Administrator' },
              ]}
            />
            <CustomSelect
              id="edit-user-status"
              label="Status"
              disabled={isEditingSelf}
              value={editStatus}
              onChange={(v) => setEditStatus(v as UserStatus)}
              options={[
                { value: 'active', label: 'Active' },
                { value: 'suspended', label: 'Suspended' },
              ]}
            />
            <CustomSelect
              id="edit-user-access-mode"
              label="Access Mode"
              value={editAccessMode}
              onChange={(v) => setEditAccessMode(v as UserAccessMode)}
              options={[
                { value: 'hosted', label: 'Keyleaf Hosted' },
                { value: 'byok', label: 'Free Personal' },
                { value: 'hybrid', label: 'Hybrid' },
              ]}
            />
          </div>
          {isEditingSelf ? (
            <p className="m-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              You cannot change your own administrator role or account status.
            </p>
          ) : null}
          {editStatus === 'suspended' ? (
            <CustomInput
              id="edit-user-reason"
              label="Suspension Reason"
              placeholder="Explain why this account is paused"
              value={editReason}
              onChange={(e) => setEditReason(e.target.value)}
            />
          ) : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <CustomInput
              id="edit-user-req"
              label="Monthly Requests"
              type="number"
              monospace
              value={editReqLimit}
              onChange={(e) => setEditReqLimit(e.target.value)}
            />
            <CustomInput
              id="edit-user-units"
              label="Monthly AI Units"
              type="number"
              monospace
              value={editUnitLimit}
              onChange={(e) => setEditUnitLimit(e.target.value)}
            />
            <CustomInput
              id="edit-user-storage"
              label="Storage Cap (GB)"
              type="number"
              step="0.5"
              monospace
              value={editStorageGb}
              onChange={(e) => setEditStorageGb(e.target.value)}
            />
          </div>
          {editError ? (
            <div
              role="alert"
              className="rounded-[8px] px-3 py-2 text-[12.5px]"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger-text)' }}
            >
              {editError}
            </div>
          ) : null}
        </form>
      </CustomDialog>

      {/* Reset Quota Modal */}
      <CustomDialog
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title={resetTarget ? `Reset Quota: ${resetTarget.email}` : 'Reset Monthly Usage'}
        maxWidthClass="max-w-[440px]"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setResetTarget(null)}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              loading={resetting}
              onClick={() => {
                void handleResetQuota();
              }}
            >
              Reset Counters
            </CustomButton>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <div className="flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            <span>Reset Scope</span>
            <InfoTooltip
              label="About quota reset scope"
              content="Zeroes selected monthly counters immediately and records an audit entry."
            />
          </div>
          <SegmentedControl<'requests' | 'tokens' | 'all'>
            ariaLabel="Quota reset scope"
            fullWidth
            value={resetScope}
            onChange={setResetScope}
            options={[
              { value: 'requests', label: 'Requests' },
              { value: 'tokens', label: 'AI Units' },
              { value: 'all', label: 'All Usage' },
            ]}
          />
          <CustomInput
            id="reset-quota-reason"
            label="Audit Note (Optional)"
            placeholder="e.g. Exam week courtesy reset"
            value={resetReason}
            onChange={(e) => setResetReason(e.target.value)}
          />
        </div>
      </CustomDialog>

      {/* Suspend / Activate Confirmation */}
      <CustomAlertDialog
        open={Boolean(suspendTarget)}
        onCancel={() => setSuspendTarget(null)}
        onConfirm={() => {
          void handleToggleSuspend();
        }}
        loading={suspending}
        confirmVariant={suspendTarget?.status === 'active' ? 'danger' : 'primary'}
        title={
          suspendTarget?.status === 'active'
            ? 'Suspend user account?'
            : 'Reactivate user account?'
        }
        description={
          suspendTarget?.status === 'active'
            ? `Pause hosted access for ${suspendTarget.email}. They will not be able to run hosted synthesis until restored.`
            : `Restore full hosted access for ${suspendTarget?.email ?? ''}.`
        }
        extraContent={
          suspendTarget?.status === 'active' ? (
            <CustomInput
              id="suspend-reason-input"
              label="Reason (Optional)"
              placeholder="Recorded in audit trail"
              value={suspendReason}
              onChange={(e) => setSuspendReason(e.target.value)}
            />
          ) : undefined
        }
        confirmLabel={suspendTarget?.status === 'active' ? 'Suspend Account' : 'Activate Account'}
      />

      {/* Purge User Cache Confirmation */}
      <CustomAlertDialog
        open={Boolean(purgeCacheTarget)}
        onCancel={() => setPurgeCacheTarget(null)}
        onConfirm={() => {
          void handlePurgeUserCache();
        }}
        loading={purgingCache}
        confirmVariant="danger"
        title="Purge user response cache?"
        description={
          purgeCacheTarget
            ? `Clear cached AI responses for ${purgeCacheTarget.email}. Future repeat requests will compute fresh answers.`
            : ''
        }
        confirmLabel="Purge User Cache"
      />

      {/* Revoke All Sessions Confirmation */}
      <CustomAlertDialog
        open={Boolean(revokeTarget)}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => {
          void handleRevokeSessions();
        }}
        loading={revoking}
        confirmVariant="danger"
        title="Sign out all active sessions?"
        description={
          revokeTarget
            ? `Revoke all active sign-in sessions for ${revokeTarget.email}. They will need to sign in again on all devices.`
            : ''
        }
        confirmLabel="Revoke All Sessions"
      />

      {/* Delete User Confirmation */}
      <CustomAlertDialog
        open={Boolean(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          void handleDeleteUser();
        }}
        loading={deleting}
        title="Delete user account?"
        description={
          deleteTarget
            ? `Permanently delete ${deleteTarget.email} and their synced courses and lectures.`
            : ''
        }
        extraContent={
          <div
            className="rounded-[8px] p-3"
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <CustomSwitch
              label="Also purge audio storage files"
              checked={purgeAudio}
              onCheckedChange={setPurgeAudio}
            />
          </div>
        }
        confirmLabel="Delete Account"
      />
    </div>
  );
}
