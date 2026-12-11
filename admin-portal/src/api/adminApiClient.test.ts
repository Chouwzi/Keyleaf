import { describe, expect, it, vi } from 'vitest';
import { AdminApiClient, AdminApiError, normalizeOverviewResponse } from './adminApiClient';

function mockFetchReturning(payload: unknown, status = 200) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('AdminApiClient locked /v1/admin/* contract', () => {
  it('sends Bearer authorization and queries every locked endpoint with exact method and path', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        auth: headers.Authorization ?? null,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ ok: true, items: [], accessToken: 'jwt_123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const client = new AdminApiClient({
      baseUrl: 'https://api.keyleaf.dev/',
      getAuthCredential: () => 'adm_cred_abc',
      fetchImpl: fetchSpy,
    });

    await client.login('admin@keyleaf.dev', 'secret');
    await client.getMe();
    await client.getOverview('30d');
    await client.listModels({ provider: 'gemini', enabled: 'true', search: 'flash' });
    await client.setDefaultModel('gemini-flash-lite-latest', 'both');
    await client.testModel('gemini-flash-lite-latest');
    await client.deleteModel('gpt-4o-audio-preview');
    await client.listUsers({ role: 'admin', page: 2, pageSize: 25 });
    await client.resetUserQuota('usr_1', 'all', 'Exam week');
    await client.deleteUser('usr_1', true);
    await client.rebalanceLecture('usr_1', 'lec_1');
    await client.deleteLecture('usr_1', 'lec_1', true);
    await client.cleanupOrphanAudio(true);
    await client.deleteAudioObject('audio/usr_1/lec_1.audio');
    await client.updateSystemConfig({ features: { hostedModeEnabled: true, freePersonalModeEnabled: true, maintenanceMode: false, maintenanceNotice: '' } });
    await client.runProviderHealthCheck('gemini');
    await client.listAuditLogs({ targetType: 'model', outcome: 'success' });
    await client.listErrorLogs({ code: 'RATE_LIMITED' });

    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/auth/login',
      auth: null,
    });
    expect(calls[1]).toMatchObject({
      method: 'GET',
      url: 'https://api.keyleaf.dev/v1/admin/me',
      auth: 'Bearer adm_cred_abc',
    });
    expect(calls[2]?.url).toBe('https://api.keyleaf.dev/v1/admin/overview?range=30d');
    expect(calls[3]?.url).toBe(
      'https://api.keyleaf.dev/v1/admin/models?provider=gemini&enabled=true&search=flash',
    );
    expect(calls[4]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/models/gemini-flash-lite-latest/set-default',
      body: { slot: 'both' },
    });
    expect(calls[5]?.url).toBe('https://api.keyleaf.dev/v1/admin/models/gemini-flash-lite-latest/test');
    expect(calls[6]).toMatchObject({
      method: 'DELETE',
      url: 'https://api.keyleaf.dev/v1/admin/models/gpt-4o-audio-preview',
    });
    expect(calls[7]?.url).toBe('https://api.keyleaf.dev/v1/admin/users?role=admin&page=2&pageSize=25');
    expect(calls[8]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/users/usr_1/reset-quota',
      body: { scope: 'all', reason: 'Exam week' },
    });
    expect(calls[9]).toMatchObject({
      method: 'DELETE',
      url: 'https://api.keyleaf.dev/v1/admin/users/usr_1?purgeAudio=true',
    });
    expect(calls[10]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/content/lectures/usr_1/lec_1/rebalance',
    });
    expect(calls[11]).toMatchObject({
      method: 'DELETE',
      url: 'https://api.keyleaf.dev/v1/admin/content/lectures/usr_1/lec_1?audioOnly=true',
    });
    expect(calls[12]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/content/audio/cleanup-orphans',
      body: { dryRun: true },
    });
    expect(calls[13]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/content/audio/delete',
      body: { r2Key: 'audio/usr_1/lec_1.audio' },
    });
    expect(calls[14]).toMatchObject({
      method: 'PATCH',
      url: 'https://api.keyleaf.dev/v1/admin/system/config',
    });
    expect(calls[15]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/system/providers/gemini/health-check',
    });
    expect(calls[16]?.url).toBe(
      'https://api.keyleaf.dev/v1/admin/audit-logs?targetType=model&outcome=success',
    );
    expect(calls[17]?.url).toBe('https://api.keyleaf.dev/v1/admin/errors?code=RATE_LIMITED');
  });

  it('maps canonical server error envelopes into AdminApiError', async () => {
    const client = new AdminApiClient({
      baseUrl: '',
      getAuthCredential: () => 'cred',
      fetchImpl: mockFetchReturning(
        { error: { code: 'MODEL_IN_USE', userMessage: 'Reassign the default model before removing this entry.' } },
        409,
      ),
    });

    await expect(client.deleteModel('gemini-flash-lite-latest')).rejects.toMatchObject({
      name: 'AdminApiError',
      status: 409,
      code: 'MODEL_IN_USE',
      message: 'Reassign the default model before removing this entry.',
    });
    expect(new AdminApiError(403, 'ADMIN_FORBIDDEN', 'Denied').status).toBe(403);
  });

  it('normalizes both flat numeric KPIs and nested { value, deltaPct } KPI payloads', () => {
    const normalized = normalizeOverviewResponse(
      {
        range: '7d',
        kpis: {
          activeUsers: { value: 120, deltaPct: 9.5 },
          lecturesRecorded: 340,
          aiRequests: 4500,
          estimatedAiCostUsd: 12.4,
          r2StorageBytes: 2048,
          errorRatePct: 0.5,
          p95ResponseMs: 310,
        },
        activeDefaults: { fastModelId: 'gemini-flash-lite-latest', deepModelId: 'gemini-2.5-pro' },
        series: {},
      },
      '7d',
    );
    expect(normalized.kpis.activeUsers).toBe(120);
    expect(normalized.kpis.activeUsersDeltaPct).toBe(9.5);
    expect(normalized.kpis.lecturesRecorded).toBe(340);
    expect(normalized.activeDefaults.fastModelId).toBe('gemini-flash-lite-latest');
  });
});
