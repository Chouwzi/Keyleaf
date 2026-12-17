import { describe, expect, it, vi } from 'vitest';
import { formatTimestamp } from '../utils/format';
import {
  AdminApiClient,
  AdminApiError,
  normalizeAdminAudio,
  normalizeAdminCourse,
  normalizeAdminLecture,
  normalizeAdminProvidersResponse,
  normalizeAdminUser,
  normalizeAuditLogRow,
  normalizeErrorLogRow,
  normalizeGeminiKeyPoolResponse,
  normalizeModelTestResult,
  normalizeOverviewResponse,
  normalizeSystemConfig,
  normalizeUsageSummaryResponse,
} from './adminApiClient';
import { isValidModelIdentifier } from './types';

function mockFetchReturning(payload: unknown, status = 200) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('AdminApiClient locked /v1/admin/* contract & live-wire parity', () => {
  it('sends Bearer authorization and queries every locked endpoint with exact method, query params, and PATCH schema', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        auth: headers.Authorization ?? null,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          ok: true,
          items: [],
          accessToken: 'jwt_123',
          user: { id: '11111111-1111-4111-8111-111111111111', email: 'a@b.com' },
          config: {},
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as unknown as typeof fetch;

    const client = new AdminApiClient({
      baseUrl: 'https://api.keyleaf.dev/',
      getAuthCredential: () => 'adm_cred_abc',
      fetchImpl: fetchSpy,
    });

    await client.login('admin@keyleaf.dev', 'secret');
    await client.getMe();
    await client.getOverview('30d');
    await client.listModels({ provider: 'openai_chat_input_audio', enabled: 'true', search: 'gpt' });
    await client.setDefaultModel('gemini-flash-lite-latest', 'both');
    await client.testModel('gemini-flash-lite-latest');
    await client.deleteModel('gpt-4o-audio-preview');
    await client.listUsers({ role: 'admin', sort: 'lastActiveAt', page: 2, pageSize: 25 });
    await client.resetUserQuota('11111111-1111-4111-8111-111111111111', 'all', 'Exam week');
    await client.deleteUser('11111111-1111-4111-8111-111111111111', true);
    await client.listLectures({ status: 'RECORDING', needsRebalance: true });
    await client.rebalanceLecture('11111111-1111-4111-8111-111111111111', 'lec_1');
    await client.deleteLecture('11111111-1111-4111-8111-111111111111', 'lec_1', true);
    await client.cleanupOrphanAudio(true);
    await client.deleteAudioObject('audio/11111111-1111-4111-8111-111111111111/lec_1.ogg');
    await client.updateSystemConfig({
      rateLimits: {
        synthesisPerMin: 30,
        synthesisPerDay: 1000,
        syncOpsPerMin: 120,
        audioUploadsPerHour: 60,
        authPerMin: 20,
        adminPerMin: 120,
        globalPerMin: 600,
      },
      uploadCaps: {
        maxAudioUploadBytes: 52_428_800,
        maxJsonBodyBytes: 1_048_576,
        maxSynthesisBodyBytes: 8_388_608,
      },
      features: {
        hostedSynthesisEnabled: true,
        byokAllowed: true,
        registrationEnabled: true,
        maintenanceMode: false,
        maintenanceNotice: '',
      },
    });
    await client.runProviderHealthCheck('gemini');
    await client.listAuditLogs({ targetType: 'ai_model', outcome: 'success' });
    await client.listErrorLogs({ code: 'RATE_LIMITED', severity: 'warn' });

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
      'https://api.keyleaf.dev/v1/admin/models?provider=openai_chat_input_audio&enabled=true&search=gpt',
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
    expect(calls[7]?.url).toBe(
      'https://api.keyleaf.dev/v1/admin/users?role=admin&sort=lastActiveAt&page=2&pageSize=25',
    );
    expect(calls[10]?.url).toBe(
      'https://api.keyleaf.dev/v1/admin/content/lectures?status=RECORDING&needsRebalance=true',
    );
    expect(calls[15]).toMatchObject({
      method: 'PATCH',
      url: 'https://api.keyleaf.dev/v1/admin/system/config',
      body: {
        rateLimits: { synthesisPerMin: 30, syncOpsPerMin: 120, globalPerMin: 600 },
        uploadCaps: { maxAudioUploadBytes: 52_428_800, maxJsonBodyBytes: 1_048_576, maxSynthesisBodyBytes: 8_388_608 },
        features: { hostedSynthesisEnabled: true, byokAllowed: true, registrationEnabled: true, maintenanceMode: false },
      },
    });
    expect(calls[17]?.url).toBe(
      'https://api.keyleaf.dev/v1/admin/audit-logs?targetType=ai_model&outcome=success',
    );
    expect(calls[18]?.url).toBe(
      'https://api.keyleaf.dev/v1/admin/errors?code=RATE_LIMITED&severity=warn',
    );
  });

  it('validates model IDs identically to cloud-backbone MODEL_ID_REGEX', () => {
    expect(isValidModelIdentifier('gemini-flash-lite-latest')).toBe(true);
    expect(isValidModelIdentifier('gpt-4o.mini_2026')).toBe(true);
    expect(isValidModelIdentifier('bad:model')).toBe(false);
    expect(isValidModelIdentifier('bad/model')).toBe(false);
    expect(isValidModelIdentifier('bad..model')).toBe(false);
    expect(isValidModelIdentifier('a'.repeat(81))).toBe(false);
  });

  it('normalizes exact cloud-backbone live responses for overview, model test, users, content, system config, audit, and errors', () => {
    const epochMs = 1765450000000;
    expect(formatTimestamp(epochMs)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatTimestamp('2026-12-11T12:00:00Z')).toBe('2026-12-11 12:00');

    // Overview exact server schema
    const ov = normalizeOverviewResponse(
      {
        range: '30d',
        generatedAt: epochMs,
        kpis: {
          activeUsers: 45,
          totalUsers: 120,
          activeUsersDeltaPct: 12.5,
          lecturesRecorded: 310,
          lecturesDeltaPct: 8.0,
          aiRequests: 9200,
          aiRequestsDeltaPct: 5.4,
          estimatedAiCostUsd: 18.2,
          estimatedCostDeltaPct: -4.1,
          totalTokens: 1_500_000,
          r2StorageBytes: 5_000_000_000,
          audioObjectCount: 142,
          orphanAudioCount: 2,
          errorRatePct: 0.8,
          rateLimitedCount: 14,
          p95ResponseMs: 490,
        },
        activeDefaults: {
          fastModelId: 'gemini-flash-lite-latest',
          deepModelId: 'gemini-2.5-pro',
          enabledModelCount: 3,
          providerStatus: [
            {
              id: 'gemini',
              displayName: 'Google Gemini',
              pinnedHost: 'generativelanguage.googleapis.com',
              secretConfigured: true,
              secretHint: '****99aa',
              enabledModelCount: 2,
              status: 'healthy',
            },
          ],
        },
        series: {
          dailyUsage: [
            {
              bucket: '2026-12-10',
              activeUsers: 22,
              lecturesRecorded: 11,
              aiRequests: 410,
              syncOps: 920,
              audioMinutes: 480,
            },
          ],
          usageByModel: [
            {
              modelId: 'gemini-flash-lite-latest',
              displayName: 'Gemini Flash Lite',
              provider: 'gemini',
              requests: 410,
              inputTokens: 200_000,
              outputTokens: 50_000,
              totalTokens: 250_000,
              estimatedCostUsd: 1.25,
            },
          ],
          storageGrowth: [
            {
              bucket: '2026-12-10',
              addedBytes: 50_000_000,
              cumulativeBytes: 5_000_000_000,
              objectCount: 142,
            },
          ],
          errorBreakdown: {
            timeline: [
              {
                bucket: '2026-12-10',
                rateLimited429: 4,
                auth401: 1,
                server5xx: 2,
                client4xx: 3,
              },
            ],
            byCode: [{ code: 'RATE_LIMITED', count: 4 }],
          },
          modeShare: {
            hostedUsers: 80,
            byokUsers: 30,
            hybridUsers: 10,
            hostedRequests: 9200,
            byokReportedSessions: 120,
            trend: [
              { bucket: '2026-12-09', hostedRequests: 60, byokSessions: 40 },
              { bucket: '2026-12-10', hostedRequests: 75, byokSessions: 25 },
            ],
          },
        },
        recentAlerts: [
          {
            id: 'al_1',
            severity: 'danger',
            title: 'Default disabled',
            detail: 'Check catalog',
            route: '/models',
          },
        ],
      },
      '30d',
    );
    expect(ov.generatedAt).toBe(epochMs);
    expect(ov.kpis.audioObjectCount).toBe(142);
    expect(ov.series.dailyUsage[0]?.bucket).toBe('2026-12-10');
    expect(ov.series.usageByModel[0]?.totalTokens).toBe(250_000);
    expect(ov.series.storageGrowth[0]?.cumulativeBytes).toBe(5_000_000_000);
    expect(ov.series.errorBreakdown.timeline[0]?.rateLimited429).toBe(4);
    expect(ov.series.modeShare.trend[1]?.hostedRequests).toBe(75);
    expect(ov.recentAlerts[0]?.severity).toBe('danger');

    // Model test with object sampleTokens & numeric providerStatus (must never crash React!)
    const testRes = normalizeModelTestResult({
      modelId: 'gemini-flash-lite-latest',
      ok: true,
      responseMs: 245,
      providerStatus: 200,
      checkedAt: epochMs,
      summary: 'Connected cleanly.',
      sampleTokens: { inputTokens: 12, outputTokens: 28, totalTokens: 40 },
    });
    expect(testRes.providerStatus).toBe('200 OK');
    expect(testRes.sampleTotalUnits).toBe(40);
    expect(testRes.sampleInputUnits).toBe(12);
    expect(testRes.sampleOutputUnits).toBe(28);
    expect(testRes.checkedAt).toBe(epochMs);

    // User record exact server schema
    const user = normalizeAdminUser({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      email: 'student@keyleaf.dev',
      displayName: 'Student',
      role: 'user',
      status: 'active',
      suspendedReason: null,
      accessMode: 'hosted',
      quotas: { monthlyRequestLimit: 2000, monthlyTokenLimit: 5000000, r2StorageLimitBytes: 1073741824 },
      usage: {
        monthlyRequestsUsed: 120,
        monthlyTokensUsed: 300000,
        r2StorageUsedBytes: 512000000,
        courseCount: 3,
        lectureCount: 15,
      },
      lastActiveAt: epochMs,
      createdAt: epochMs,
    });
    expect(user.id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(user.usage.r2StorageUsedBytes).toBe(512000000);
    expect(user.usage.courseCount).toBe(3);
    expect(user.usage.lectureCount).toBe(15);

    // Content rows exact server schemas
    const course = normalizeAdminCourse({
      id: 'crs_1',
      userId: user.id,
      ownerEmail: user.email,
      title: 'CS101',
      colorHex: '#2563eb',
      lectureCount: 4,
      blockCount: 220,
      audioBytes: 1024,
      deletedAt: null,
      updatedAt: epochMs,
    });
    expect(course.id).toBe('crs_1');
    expect(course.deletedAt).toBeNull();

    const lecture = normalizeAdminLecture({
      id: 'lec_1',
      userId: user.id,
      ownerEmail: user.email,
      courseId: 'crs_1',
      courseTitle: 'CS101',
      title: 'Intro',
      status: 'PAUSED',
      durationMs: 125_000,
      blockCount: 40,
      lockedBlockCount: 2,
      rebalanceEpoch: 1,
      maxSortKeyLength: 10,
      needsRebalance: false,
      audioObject: null,
      updatedAt: epochMs,
    });
    expect(lecture.id).toBe('lec_1');
    expect(lecture.status).toBe('PAUSED');
    expect(lecture.durationMs).toBe(125_000);

    const audio = normalizeAdminAudio({
      r2Key: `audio/${user.id}/lec_1.ogg`,
      userId: user.id,
      ownerEmail: user.email,
      lectureId: null,
      lectureTitle: null,
      sizeBytes: 4096,
      state: 'orphan_r2',
      updatedAt: epochMs,
    });
    expect(audio.state).toBe('orphan_r2');

    // System config, audit log, and error log exact server schemas
    const cfg = normalizeSystemConfig({
      corsAllowedOrigins: ['https://app.keyleaf.dev'],
      allowedUpstreamHosts: ['generativelanguage.googleapis.com'],
      rateLimits: {
        synthesisPerMin: 25,
        synthesisPerDay: 900,
        syncOpsPerMin: 100,
        audioUploadsPerHour: 50,
        authPerMin: 15,
        adminPerMin: 120,
        globalPerMin: 500,
      },
      defaultUserQuotas: {
        monthlyRequestLimit: 2000,
        monthlyTokenLimit: 5_000_000,
        r2StorageLimitBytes: 1_073_741_824,
      },
      uploadCaps: {
        maxAudioUploadBytes: 52_428_800,
        maxJsonBodyBytes: 1_048_576,
        maxSynthesisBodyBytes: 8_388_608,
      },
      features: {
        hostedSynthesisEnabled: true,
        byokAllowed: true,
        registrationEnabled: false,
        maintenanceMode: false,
        maintenanceNotice: '',
      },
      providers: [
        {
          id: 'gemini',
          displayName: 'Google Gemini',
          pinnedHost: 'generativelanguage.googleapis.com',
          secretConfigured: true,
          secretHint: '****1234',
          enabledModelCount: 2,
          status: 'healthy',
        },
      ],
      updatedAt: epochMs,
    });
    expect(cfg.rateLimits.synthesisPerMin).toBe(25);
    expect(cfg.uploadCaps.maxAudioUploadBytes).toBe(52_428_800);
    expect(cfg.features.registrationEnabled).toBe(false);
    expect(cfg.providers[0]?.displayName).toBe('Google Gemini');
    expect(cfg.providers[0]?.pinnedHost).toBe('generativelanguage.googleapis.com');

    const audit = normalizeAuditLogRow({
      id: 42,
      actorId: user.id,
      actorEmail: 'admin@keyleaf.dev',
      action: 'model.update',
      targetType: 'ai_model',
      targetId: 'gemini-flash-lite-latest',
      outcome: 'success',
      summary: 'Updated model.',
      sourceIp: 'edge-test-01',
      beforeState: { priority: 10 },
      afterState: { priority: 5 },
      createdAt: epochMs,
    });
    expect(audit.createdAt).toBe(epochMs);
    expect(audit.targetType).toBe('ai_model');

    const errRow = normalizeErrorLogRow({
      id: 99,
      requestId: 'req_1',
      route: '/v1/synthesis/live',
      statusCode: 429,
      errorCode: 'RATE_LIMITED',
      severity: 'warn',
      userId: user.id,
      modelId: 'gemini-flash-lite-latest',
      latencyMs: 14,
      summary: 'Rate limited.',
      createdAt: epochMs,
    });
    expect(errRow.errorCode).toBe('RATE_LIMITED');
    expect(errRow.severity).toBe('warn');
    expect(errRow.latencyMs).toBe(14);
    expect(errRow.createdAt).toBe(epochMs);
  });

  it('maps canonical server error envelopes into AdminApiError', async () => {
    const client = new AdminApiClient({
      baseUrl: '',
      getAuthCredential: () => 'cred',
      fetchImpl: mockFetchReturning(
        {
          error: {
            code: 'MODEL_IN_USE',
            userMessage: 'Reassign the default model before removing this entry.',
          },
        },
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

  it('sanitizes untrusted alert routes and malformed course color hex values', () => {
    const ov = normalizeOverviewResponse(
      {
        recentAlerts: [
          { id: '1', severity: 'warning', title: 'Bad route', detail: 'd', route: '/users?nearQuota=true' },
          { id: '2', severity: 'danger', title: 'External', detail: 'd', route: 'https://evil.example/x' },
          { id: '3', severity: 'info', title: 'Trailing', detail: 'd', route: '/models///' },
        ],
      },
      '30d',
    );
    expect(ov.recentAlerts.map((a) => a.route)).toEqual(['/', '/', '/models']);

    const badCourse = normalizeAdminCourse({
      id: 'c1',
      title: 'T',
      colorHex: 'red;position:fixed',
    });
    expect(badCourse.colorHex).toBe('#2563eb');
  });

  it('rejects cleartext remote baseUrl, refreshes once on 401, and invokes onUnauthorized when refresh fails', async () => {
    expect(
      () =>
        new AdminApiClient({
          baseUrl: 'http://api.keyleaf.dev',
          getAuthCredential: () => 'tok',
        }),
    ).toThrow();

    let token = 'expired-jwt';
    let meCalls = 0;
    const refreshSpy = vi.fn(async () => {
      token = 'fresh-jwt';
      return token;
    });
    const unauthSpy = vi.fn();
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      meCalls += 1;
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth === 'Bearer expired-jwt') {
        return new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED', userMessage: 'Expired' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          userId: 'u1',
          email: 'admin@keyleaf.dev',
          displayName: 'Admin',
          role: 'admin',
          serviceVersion: '1.5.0',
          environment: 'test',
          serverTime: Date.now(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new AdminApiClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthCredential: () => token,
      fetchImpl: fetchSpy,
      onRefreshSession: refreshSpy,
      onUnauthorized: unauthSpy,
    });

    const me = await client.getMe();
    expect(me.email).toBe('admin@keyleaf.dev');
    expect(meCalls).toBe(2);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(unauthSpy).not.toHaveBeenCalled();

    // When refresh fails, onUnauthorized is called
    const failingClient = new AdminApiClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthCredential: () => 'dead-jwt',
      fetchImpl: mockFetchReturning({ error: { code: 'AUTH_REQUIRED', userMessage: 'Expired' } }, 401),
      onRefreshSession: async () => null,
      onUnauthorized: unauthSpy,
    });
    await expect(failingClient.getMe()).rejects.toMatchObject({ status: 401 });
    expect(unauthSpy).toHaveBeenCalledTimes(1);
  });

  it('calls locked /v1/admin/providers/gemini/* endpoints with exact methods and normalizes responses', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          strategy: 'smart',
          summary: { total: 1, active: 1, healthy: 1, cooldown: 0, invalid: 0, disabled: 0, totalRequests: 12, totalErrors: 0, avgLatencyMs: 220 },
          items: [
            {
              id: 'k1',
              provider: 'gemini',
              label: 'Primary',
              maskedHint: 'AIza...1234',
              source: 'db',
              enabled: true,
              weight: 3,
              status: 'healthy',
              cooldownUntil: null,
              consecutiveErrors: 0,
              lastErrorCode: null,
              lastUsedAt: 1765450000000,
              lastLatencyMs: 210,
              ewmaLatencyMs: 220,
              totalRequests: 12,
              totalErrors: 0,
              rpmWindowCount: 2,
              createdAt: 1765450000000,
              updatedAt: 1765450000000,
            },
          ],
          created: [{ id: 'k2', label: 'Added', maskedHint: 'AIza...9999', source: 'db', enabled: true, weight: 2, status: 'healthy' }],
          skippedDuplicates: 1,
          key: { id: 'k1', label: 'Updated', maskedHint: 'AIza...1234', source: 'db', enabled: true, weight: 4, status: 'healthy' },
          keyId: 'k1',
          ok: true,
          status: 'healthy',
          latencyMs: 185,
          checkedAt: 1765450000000,
          summaryText: 'ok',
          deleted: true,
          id: 'k1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new AdminApiClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthCredential: () => 'adm_tok',
      fetchImpl: fetchSpy,
    });

    const listed = await client.listGeminiKeys();
    expect(listed.strategy).toBe('smart');
    expect(listed.items[0]?.maskedHint).toBe('AIza...1234');

    const addedSingle = await client.addGeminiKeys([{ apiKey: 'AIzaSingleKey1', label: 'Single', weight: 2 }]);
    expect(addedSingle.skippedDuplicates).toBe(1);

    await client.addGeminiKeys([
      { apiKey: 'AIzaBulkKey1', weight: 3 },
      { apiKey: 'AIzaBulkKey2', weight: 3 },
    ]);
    await client.updateGeminiKey('k1', { label: 'Updated', weight: 4, resetHealth: true });
    const tested = await client.testGeminiKey('k1');
    expect(tested.latencyMs).toBe(185);
    await client.deleteGeminiKey('k1');
    await client.updateGeminiKeyStrategy('least_loaded');

    expect(calls[0]).toMatchObject({ method: 'GET', url: 'https://api.keyleaf.dev/v1/admin/providers/gemini/keys' });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/providers/gemini/keys',
      body: { apiKey: 'AIzaSingleKey1', label: 'Single', weight: 2 },
    });
    expect(calls[2]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/providers/gemini/keys',
      body: {
        keys: [
          { apiKey: 'AIzaBulkKey1', weight: 3 },
          { apiKey: 'AIzaBulkKey2', weight: 3 },
        ],
      },
    });
    expect(calls[3]).toMatchObject({
      method: 'PATCH',
      url: 'https://api.keyleaf.dev/v1/admin/providers/gemini/keys/k1',
      body: { label: 'Updated', weight: 4, resetHealth: true },
    });
    expect(calls[4]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/providers/gemini/keys/k1/test',
    });
    expect(calls[5]).toMatchObject({
      method: 'DELETE',
      url: 'https://api.keyleaf.dev/v1/admin/providers/gemini/keys/k1',
    });
    expect(calls[6]).toMatchObject({
      method: 'PATCH',
      url: 'https://api.keyleaf.dev/v1/admin/providers/gemini/strategy',
      body: { strategy: 'least_loaded' },
    });

    const normalized = normalizeGeminiKeyPoolResponse({
      strategy: 'round_robin',
      items: [{ id: 'env-1', source: 'env', status: 'cooldown', weight: 99 }],
    });
    expect(normalized.strategy).toBe('round_robin');
    expect(normalized.items[0]?.weight).toBe(10);
    expect(normalized.summary.cooldown).toBe(1);
  });

  it('supports GET /v1/admin/providers (with and without oauth), POST revoke-sessions, PATCH accessMode, and GET /v1/admin/errors?search=', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          providers: [
            {
              id: 'gemini',
              displayName: 'Google Gemini',
              pinnedHost: 'generativelanguage.googleapis.com',
              secretConfigured: true,
              secretHint: '****1234',
              enabledModelCount: 2,
              status: 'healthy',
            },
          ],
          oauth: {
            google: { configured: true, envKeys: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] },
            facebook: { configured: false, envKeys: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'] },
            github: { configured: true, envKeys: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'] },
          },
          revoked: true,
          userId: 'u_123',
          revokedCount: 3,
          user: { id: 'u_123', email: 'test@keyleaf.dev', accessMode: 'hybrid' },
          items: [],
          pagination: { page: 1, pageSize: 25, total: 0, totalPages: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new AdminApiClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthCredential: () => 'adm_tok',
      fetchImpl: fetchSpy,
    });

    const prov = await client.getProviders();
    expect(prov.oauth?.google.configured).toBe(true);
    expect(prov.oauth?.facebook.configured).toBe(false);
    expect(prov.oauth?.github.configured).toBe(true);

    const revoked = await client.revokeUserSessions('u_123');
    expect(revoked).toEqual({ revoked: true, userId: 'u_123', revokedCount: 3 });

    const updated = await client.updateUser('u_123', { accessMode: 'hybrid' });
    expect(updated.user.accessMode).toBe('hybrid');

    await client.listErrorLogs({ search: 'req_abc', severity: 'error' });

    expect(calls[0]).toMatchObject({ method: 'GET', url: 'https://api.keyleaf.dev/v1/admin/providers' });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/users/u_123/revoke-sessions',
    });
    expect(calls[2]).toMatchObject({
      method: 'PATCH',
      url: 'https://api.keyleaf.dev/v1/admin/users/u_123',
      body: { accessMode: 'hybrid' },
    });
    expect(calls[3]).toMatchObject({
      method: 'GET',
      url: 'https://api.keyleaf.dev/v1/admin/errors?search=req_abc&severity=error',
    });

    // Older server omitting oauth field returns oauth: null without throwing
    const legacy = normalizeAdminProvidersResponse({ providers: [] });
    expect(legacy.oauth).toBeNull();
  });

  it('calls locked /v1/admin/usage/* and /v1/admin/cache/purge endpoints with exact params and normalizes cache/unit metrics', async () => {
    const calls: Array<{ url: string; method: string; body: unknown; accept: string | null }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        accept: headers.Accept ?? null,
      });
      if (url.includes('format=csv')) {
        return new Response('user_id,email\nu_1,a@keyleaf.dev', {
          status: 200,
          headers: { 'Content-Type': 'text/csv' },
        });
      }
      return new Response(
        JSON.stringify({
          range: '30d',
          generatedAt: 1765450000000,
          totals: {
            inputTokens: 1_000_000,
            outputTokens: 250_000,
            cachedInputTokens: 420_000,
            thoughtTokens: 50_000,
            totalTokens: 1_300_000,
            tokensSaved: 510_000,
            aiRequests: 800,
            cacheHits: { promptHits: 240, serverHits: 120, misses: 440, hitRatePct: 45 },
            grossCostUsd: 12.5,
            netCostUsd: 8.1,
            costSavedUsd: 4.4,
            savingsPct: 35.2,
            syncOps: 2400,
            audioUploadBytes: 50_000_000,
            r2StorageBytes: 500_000_000,
            errorCount: 5,
            rateLimitedCount: 3,
            p95ResponseMs: 410,
          },
          series: {
            timeline: [{ bucket: '2026-12-10', inputTokens: 1000, outputTokens: 300, cachedInputTokens: 400 }],
            byModel: [{ modelId: 'gemini-flash-lite-latest', displayName: 'Gemini Flash Lite', provider: 'gemini', requests: 800, inputTokens: 1_000_000, outputTokens: 250_000, cachedInputTokens: 420_000 }],
            byAction: [
              { action: 'chunk_synthesis', requests: 500, inputTokens: 700_000, outputTokens: 150_000 },
              { action: 'visual_grounding', requests: 25, inputTokens: 80_000, outputTokens: 12_000 },
            ],
          },
          cache: {
            enabled: true,
            ttlSec: 3600,
            activeEntries: 42,
            expiredEntries: 4,
            totalBytes: 820_000,
            totalHits: 190,
            totalCostSavedUsd: 4.4,
            totalTokensSaved: 510_000,
            runtime: {
              systemConfigCache: { hits: 1200, misses: 12 },
              jwksCache: { hits: 600, misses: 4 },
            },
          },
          user: { id: 'u_1', email: 'a@keyleaf.dev', usage: { monthlyCachedTokensUsed: 12_000 } },
          items: [
            {
              userId: 'u_1',
              email: 'a@keyleaf.dev',
              displayName: 'Alice',
              accessMode: 'hosted',
              period: { inputTokens: 5000, outputTokens: 1000, cachedInputTokens: 2000, netCostUsd: 0.42 },
              cacheFootprint: { activeEntries: 5, totalBytes: 96_000, totalHits: 14 },
            },
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
          purged: true,
          scope: 'user',
          userId: 'u_1',
          deletedEntries: 5,
          freedBytes: 96_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new AdminApiClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthCredential: () => 'adm_tok',
      fetchImpl: fetchSpy,
    });

    const summary = await client.getUsageSummary('30d');
    expect(summary.totals.cachedInputTokens).toBe(420_000);
    expect(summary.cache.runtime.systemConfigCache.hits).toBe(1200);
    expect(summary.series.byAction.map((row) => row.action)).toContain('visual_grounding');
    expect(
      summary.series.byAction.find((row) => row.action === 'visual_grounding')?.requests,
    ).toBe(25);

    const list = await client.listUsageUsers({
      range: '30d',
      quotaStatus: 'near_quota',
      sort: 'cachedTokens',
      order: 'desc',
    });
    expect(list.items[0]?.period.cachedInputTokens).toBe(2000);

    const csv = await client.exportUsageUsersCsv({ range: '7d', sort: 'cost' });
    expect(csv).toContain('a@keyleaf.dev');

    const detail = await client.getUsageUserDetail('u_1', '7d');
    expect(detail.user.usage.monthlyCachedTokensUsed).toBe(12_000);

    const purged = await client.purgeCache('user', 'u_1');
    expect(purged).toEqual({
      purged: true,
      scope: 'user',
      userId: 'u_1',
      deletedEntries: 5,
      freedBytes: 96_000,
    });

    expect(calls[0]?.url).toBe('https://api.keyleaf.dev/v1/admin/usage/summary?range=30d');
    expect(calls[1]?.url).toBe(
      'https://api.keyleaf.dev/v1/admin/usage/users?range=30d&quotaStatus=near_quota&sort=cachedTokens&order=desc',
    );
    expect(calls[2]).toMatchObject({
      url: 'https://api.keyleaf.dev/v1/admin/usage/users?range=7d&sort=cost&format=csv',
      accept: 'text/csv',
    });
    expect(calls[3]?.url).toBe('https://api.keyleaf.dev/v1/admin/usage/users/u_1?range=7d');
    expect(calls[4]).toMatchObject({
      method: 'POST',
      url: 'https://api.keyleaf.dev/v1/admin/cache/purge',
      body: { scope: 'user', userId: 'u_1' },
    });

    // Defensive normalization when sparse payload returned
    const sparse = normalizeUsageSummaryResponse({}, '7d');
    expect(sparse.totals.totalTokens).toBe(0);
    expect(sparse.cache.ttlSec).toBe(3600);
  });
});
