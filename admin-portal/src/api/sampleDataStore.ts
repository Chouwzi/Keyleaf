import { AdminApiError, type AdminDataSource } from './adminApiClient';
import type {
  AddGeminiKeyEntry,
  AddGeminiKeysResponse,
  AdminAudioRow,
  AdminAuditLogRow,
  AdminCourseRow,
  AdminErrorLogRow,
  AdminLectureRow,
  AdminMeResponse,
  AdminModelRecord,
  AdminProviderKeyRecord,
  AdminProvidersResponse,
  AdminRange,
  AdminSystemConfig,
  AdminUserRecord,
  AudioListResponse,
  CachePurgeResponse,
  CachePurgeScope,
  CreateModelInput,
  CreateUserInput,
  ErrorSeverity,
  GeminiKeyPoolResponse,
  GeminiKeyTestResult,
  KeyPoolStrategy,
  LectureStatus,
  LoginResponse,
  ModelsListResponse,
  ModelTestResult,
  OrphanCleanupResponse,
  OverviewResponse,
  PaginationMeta,
  ProviderHealthCheckResult,
  RevokeUserSessionsResponse,
  SystemConfigPatch,
  UpdateGeminiKeyPatch,
  UpdateModelInput,
  UpdateUserInput,
  UsageActionBreakdownRow,
  UsageModelBreakdownRow,
  UsageQuotaStatusFilter,
  UsageRange,
  UsageSummaryResponse,
  UsageTimelinePoint,
  UsageUserCacheFootprint,
  UsageUserDetailResponse,
  UsageUserLeaderboardRow,
  UsageUsersListResponse,
  UsageUsersSort,
  UserDetailResponse,
  UsersListResponse,
} from './types';

function paginate<T>(items: T[], page = 1, pageSize = 25): { items: T[]; pagination: PaginationMeta } {
  const safeSize = Math.max(1, Math.min(100, pageSize));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const safePage = Math.max(1, Math.min(totalPages, page));
  const start = (safePage - 1) * safeSize;
  return {
    items: items.slice(start, start + safeSize),
    pagination: { page: safePage, pageSize: safeSize, total, totalPages },
  };
}

function buildDateRange(days: number): string[] {
  const dates: string[] = [];
  const base = new Date('2026-12-11T00:00:00Z');
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(base.getTime() - i * 86_400_000);
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

export class SampleAdminDataStore implements AdminDataSource {
  private readonly currentAdminId = '11111111-1111-4111-8111-111111111111';
  private defaultFastModelId = 'gemini-flash-lite-latest';
  private defaultDeepModelId = 'gemini-flash-lite-latest';
  private models: AdminModelRecord[];
  private users: AdminUserRecord[];
  private courses: AdminCourseRow[];
  private lectures: AdminLectureRow[];
  private audioObjects: AdminAudioRow[];
  private config: AdminSystemConfig;
  private geminiKeyStrategy: KeyPoolStrategy = 'smart';
  private geminiKeys: AdminProviderKeyRecord[];
  private geminiKeyFingerprints: Set<string>;
  private geminiKeyFingerprintById: Map<string, string>;
  private auditLogs: AdminAuditLogRow[];
  private errorLogs: AdminErrorLogRow[];
  private userCacheFootprints: Map<string, UsageUserCacheFootprint>;
  private expiredCacheEntries = 19;
  private expiredCacheBytes = 428_000;
  private runtimeConfigHits = 4_812;
  private runtimeConfigMisses = 164;
  private runtimeJwksHits = 2_940;
  private runtimeJwksMisses = 28;

  constructor() {
    this.models = [
      {
        id: 'gemini-flash-lite-latest',
        displayName: 'Gemini Flash Lite (Latest)',
        provider: 'gemini',
        tier: 'fast',
        enabled: true,
        supportsAudio: true,
        supportsNativeOgg: true,
        supportsStreaming: true,
        priority: 10,
        maxContextTokens: 1_000_000,
        inputCostPer1mUsd: 0.075,
        outputCostPer1mUsd: 0.3,
        description: 'Default low-cost bilingual lecture synthesis and deep summary mode.',
        requests30d: 48_920,
        estimatedCost30dUsd: 34.18,
        updatedAt: Date.parse('2026-12-10T14:22:00Z'),
      },
      {
        id: 'gemini-2.5-flash',
        displayName: 'Gemini 2.5 Flash',
        provider: 'gemini',
        tier: 'balanced',
        enabled: true,
        supportsAudio: true,
        supportsNativeOgg: true,
        supportsStreaming: true,
        priority: 20,
        maxContextTokens: 1_000_000,
        inputCostPer1mUsd: 0.3,
        outputCostPer1mUsd: 2.5,
        description: 'Higher reasoning depth for technical math derivations and bilingual study guides.',
        requests30d: 14_310,
        estimatedCost30dUsd: 48.62,
        updatedAt: Date.parse('2026-12-09T09:15:00Z'),
      },
      {
        id: 'gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        provider: 'gemini',
        tier: 'deep',
        enabled: true,
        supportsAudio: true,
        supportsNativeOgg: true,
        supportsStreaming: true,
        priority: 30,
        maxContextTokens: 2_000_000,
        inputCostPer1mUsd: 1.25,
        outputCostPer1mUsd: 10.0,
        description: 'Maximum precision post-lecture polish for graduate courses and proofs.',
        requests30d: 3_140,
        estimatedCost30dUsd: 29.45,
        updatedAt: Date.parse('2026-12-05T11:40:00Z'),
      },
      {
        id: 'gpt-4o-mini-transcribe',
        displayName: 'GPT-4o Mini Transcribe',
        provider: 'openai_transcriptions',
        tier: 'fast',
        enabled: true,
        supportsAudio: true,
        supportsNativeOgg: false,
        supportsStreaming: true,
        priority: 40,
        maxContextTokens: 128_000,
        inputCostPer1mUsd: 0.15,
        outputCostPer1mUsd: 0.6,
        description: 'OpenAI speech capture fallback for mixed English and Vietnamese lectures.',
        requests30d: 5_480,
        estimatedCost30dUsd: 12.14,
        updatedAt: Date.parse('2026-12-03T16:05:00Z'),
      },
      {
        id: 'gpt-4o-audio-preview',
        displayName: 'GPT-4o Audio Studio',
        provider: 'openai_chat_input_audio',
        tier: 'deep',
        enabled: false,
        supportsAudio: true,
        supportsNativeOgg: false,
        supportsStreaming: false,
        priority: 50,
        maxContextTokens: 128_000,
        inputCostPer1mUsd: 2.5,
        outputCostPer1mUsd: 10.0,
        description: 'Disabled high-cost audio reasoning model reserved for faculty testing.',
        requests30d: 420,
        estimatedCost30dUsd: 7.9,
        updatedAt: Date.parse('2026-11-28T08:00:00Z'),
      },
    ];

    this.users = [
      {
        id: this.currentAdminId,
        email: 'admin@keyleaf.dev',
        displayName: 'Chouwzi (Operator)',
        role: 'admin',
        status: 'active',
        accessMode: 'hosted',
        quotas: {
          monthlyRequestLimit: 25_000,
          monthlyTokenLimit: 40_000_000,
          r2StorageLimitBytes: 20 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 3_420,
          monthlyTokensUsed: 5_180_000,
          r2StorageUsedBytes: 2.4 * 1024 ** 3,
          courseCount: 8,
          lectureCount: 46,
        },
        lastActiveAt: Date.parse('2026-12-11T12:45:00Z'),
        createdAt: Date.parse('2026-06-15T08:00:00Z'),
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'minh.nguyen@hcmut.edu.vn',
        displayName: 'Nguyen Hoang Minh',
        role: 'user',
        status: 'active',
        accessMode: 'hosted',
        quotas: {
          monthlyRequestLimit: 2_000,
          monthlyTokenLimit: 4_000_000,
          r2StorageLimitBytes: 5 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 1_880,
          monthlyTokensUsed: 3_710_000,
          r2StorageUsedBytes: 4.15 * 1024 ** 3,
          courseCount: 6,
          lectureCount: 38,
        },
        lastActiveAt: Date.parse('2026-12-11T12:12:00Z'),
        createdAt: Date.parse('2026-08-22T10:15:00Z'),
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        email: 'linh.tran@uit.edu.vn',
        displayName: 'Tran Khanh Linh',
        role: 'user',
        status: 'active',
        accessMode: 'hybrid',
        quotas: {
          monthlyRequestLimit: 2_000,
          monthlyTokenLimit: 4_000_000,
          r2StorageLimitBytes: 5 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 1_640,
          monthlyTokensUsed: 3_190_000,
          r2StorageUsedBytes: 2.8 * 1024 ** 3,
          courseCount: 5,
          lectureCount: 29,
        },
        lastActiveAt: Date.parse('2026-12-11T11:30:00Z'),
        createdAt: Date.parse('2026-09-01T07:40:00Z'),
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        email: 'bao.le@keyleaf.dev',
        displayName: 'Le Quoc Bao',
        role: 'admin',
        status: 'active',
        accessMode: 'hybrid',
        quotas: {
          monthlyRequestLimit: 10_000,
          monthlyTokenLimit: 20_000_000,
          r2StorageLimitBytes: 10 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 2_190,
          monthlyTokensUsed: 3_420_000,
          r2StorageUsedBytes: 1.9 * 1024 ** 3,
          courseCount: 4,
          lectureCount: 21,
        },
        lastActiveAt: Date.parse('2026-12-11T10:08:00Z'),
        createdAt: Date.parse('2026-07-04T11:20:00Z'),
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        email: 'thien.pham@hust.edu.vn',
        displayName: 'Pham Duc Thien',
        role: 'user',
        status: 'active',
        accessMode: 'byok',
        quotas: {
          monthlyRequestLimit: 2_000,
          monthlyTokenLimit: 4_000_000,
          r2StorageLimitBytes: 5 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 120,
          monthlyTokensUsed: 240_000,
          r2StorageUsedBytes: 0.62 * 1024 ** 3,
          courseCount: 4,
          lectureCount: 19,
        },
        lastActiveAt: Date.parse('2026-12-10T21:40:00Z'),
        createdAt: Date.parse('2026-09-14T13:00:00Z'),
      },
      {
        id: '66666666-6666-4666-8666-666666666666',
        email: 'hannah.vu@stanford.edu',
        displayName: 'Hannah Vu',
        role: 'user',
        status: 'active',
        accessMode: 'hosted',
        quotas: {
          monthlyRequestLimit: 2_000,
          monthlyTokenLimit: 4_000_000,
          r2StorageLimitBytes: 5 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 1_940,
          monthlyTokensUsed: 3_880_000,
          r2StorageUsedBytes: 4.55 * 1024 ** 3,
          courseCount: 7,
          lectureCount: 42,
        },
        lastActiveAt: Date.parse('2026-12-11T09:50:00Z'),
        createdAt: Date.parse('2026-08-11T16:30:00Z'),
      },
      {
        id: '77777777-7777-4777-8777-777777777777',
        email: 'david.chen@mit.edu',
        displayName: 'David Chen',
        role: 'user',
        status: 'suspended',
        suspendedReason: 'Automated burst traffic exceeded acceptable lecture capture cadence.',
        accessMode: 'hosted',
        quotas: {
          monthlyRequestLimit: 2_000,
          monthlyTokenLimit: 4_000_000,
          r2StorageLimitBytes: 5 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 2_000,
          monthlyTokensUsed: 4_000_000,
          r2StorageUsedBytes: 1.15 * 1024 ** 3,
          courseCount: 2,
          lectureCount: 9,
        },
        lastActiveAt: Date.parse('2026-12-08T15:11:00Z'),
        createdAt: Date.parse('2026-10-03T19:45:00Z'),
      },
      {
        id: '88888888-8888-4888-8888-888888888888',
        email: 'vy.doan@vnu.edu.vn',
        displayName: 'Doan Tuong Vy',
        role: 'user',
        status: 'active',
        accessMode: 'byok',
        quotas: {
          monthlyRequestLimit: 2_000,
          monthlyTokenLimit: 4_000_000,
          r2StorageLimitBytes: 5 * 1024 ** 3,
        },
        usage: {
          monthlyRequestsUsed: 410,
          monthlyTokensUsed: 810_000,
          r2StorageUsedBytes: 0.94 * 1024 ** 3,
          courseCount: 3,
          lectureCount: 14,
        },
        lastActiveAt: Date.parse('2026-12-11T08:15:00Z'),
        createdAt: Date.parse('2026-10-18T06:20:00Z'),
      },
    ];

    this.courses = [
      {
        id: 'crs_cs229',
        userId: '66666666-6666-4666-8666-666666666666',
        ownerEmail: 'hannah.vu@stanford.edu',
        title: 'CS229 Machine Learning',
        colorHex: '#2563eb',
        lectureCount: 18,
        blockCount: 1_420,
        audioBytes: 1.62 * 1024 ** 3,
        deletedAt: null,
        updatedAt: Date.parse('2026-12-11T09:42:00Z'),
      },
      {
        id: 'crs_dsa_hcmut',
        userId: '22222222-2222-4222-8222-222222222222',
        ownerEmail: 'minh.nguyen@hcmut.edu.vn',
        title: 'CO2003 Data Structures & Algorithms',
        colorHex: '#0d9488',
        lectureCount: 14,
        blockCount: 1_088,
        audioBytes: 1.38 * 1024 ** 3,
        deletedAt: null,
        updatedAt: Date.parse('2026-12-11T12:10:00Z'),
      },
      {
        id: 'crs_os_uit',
        userId: '33333333-3333-4333-8333-333333333333',
        ownerEmail: 'linh.tran@uit.edu.vn',
        title: 'IT007 Operating Systems',
        colorHex: '#7c3aed',
        lectureCount: 12,
        blockCount: 890,
        audioBytes: 980 * 1024 ** 2,
        deletedAt: null,
        updatedAt: Date.parse('2026-12-11T11:22:00Z'),
      },
      {
        id: 'crs_calc3',
        userId: '55555555-5555-4555-8555-555555555555',
        ownerEmail: 'thien.pham@hust.edu.vn',
        title: 'MI1131 Multivariable Calculus',
        colorHex: '#d97706',
        lectureCount: 11,
        blockCount: 745,
        audioBytes: 620 * 1024 ** 2,
        deletedAt: null,
        updatedAt: Date.parse('2026-12-10T21:35:00Z'),
      },
      {
        id: 'crs_archived_01',
        userId: '77777777-7777-4777-8777-777777777777',
        ownerEmail: 'david.chen@mit.edu',
        title: '6.824 Distributed Systems (Old Term)',
        colorHex: '#64748b',
        lectureCount: 6,
        blockCount: 310,
        audioBytes: 410 * 1024 ** 2,
        deletedAt: Date.parse('2026-11-29T18:00:00Z'),
        updatedAt: Date.parse('2026-11-29T18:00:00Z'),
      },
    ];

    this.lectures = [
      {
        id: 'lec_backprop_12',
        courseId: 'crs_cs229',
        courseTitle: 'CS229 Machine Learning',
        userId: '66666666-6666-4666-8666-666666666666',
        ownerEmail: 'hannah.vu@stanford.edu',
        title: 'Lecture 12: Backpropagation & Regularization',
        status: 'COMPLETED',
        durationMs: 4_860_000,
        blockCount: 142,
        lockedBlockCount: 19,
        rebalanceEpoch: 2,
        maxSortKeyLength: 56,
        needsRebalance: true,
        audioObject: {
          r2Key: 'audio/66666666-6666-4666-8666-666666666666/lec_backprop_12.audio',
          sizeBytes: 94_200_000,
        },
        updatedAt: Date.parse('2026-12-11T09:42:00Z'),
      },
      {
        id: 'lec_avl_trees_09',
        courseId: 'crs_dsa_hcmut',
        courseTitle: 'CO2003 Data Structures & Algorithms',
        userId: '22222222-2222-4222-8222-222222222222',
        ownerEmail: 'minh.nguyen@hcmut.edu.vn',
        title: 'Week 9: AVL Rotations and Red-Black Balancing',
        status: 'COMPLETED',
        durationMs: 5_210_000,
        blockCount: 168,
        lockedBlockCount: 24,
        rebalanceEpoch: 1,
        maxSortKeyLength: 52,
        needsRebalance: true,
        audioObject: {
          r2Key: 'audio/22222222-2222-4222-8222-222222222222/lec_avl_trees_09.audio',
          sizeBytes: 108_400_000,
        },
        updatedAt: Date.parse('2026-12-11T12:10:00Z'),
      },
      {
        id: 'lec_vm_paging_07',
        courseId: 'crs_os_uit',
        courseTitle: 'IT007 Operating Systems',
        userId: '33333333-3333-4333-8333-333333333333',
        ownerEmail: 'linh.tran@uit.edu.vn',
        title: 'Virtual Memory & Multi-Level Page Tables',
        status: 'RECORDING',
        durationMs: 2_315_000,
        blockCount: 74,
        lockedBlockCount: 6,
        rebalanceEpoch: 1,
        maxSortKeyLength: 18,
        needsRebalance: false,
        audioObject: {
          r2Key: 'audio/33333333-3333-4333-8333-333333333333/lec_vm_paging_07.audio',
          sizeBytes: 44_900_000,
        },
        updatedAt: Date.parse('2026-12-11T11:30:00Z'),
      },
      {
        id: 'lec_stokes_theorem',
        courseId: 'crs_calc3',
        courseTitle: 'MI1131 Multivariable Calculus',
        userId: '55555555-5555-4555-8555-555555555555',
        ownerEmail: 'thien.pham@hust.edu.vn',
        title: 'Vector Fields, Divergence and Stokes Theorem',
        status: 'COMPLETED',
        durationMs: 3_780_000,
        blockCount: 98,
        lockedBlockCount: 14,
        rebalanceEpoch: 3,
        maxSortKeyLength: 14,
        needsRebalance: false,
        audioObject: {
          r2Key: 'audio/55555555-5555-4555-8555-555555555555/lec_stokes_theorem.audio',
          sizeBytes: 72_100_000,
        },
        updatedAt: Date.parse('2026-12-10T21:35:00Z'),
      },
      {
        id: 'lec_raft_consensus',
        courseId: 'crs_archived_01',
        courseTitle: '6.824 Distributed Systems (Old Term)',
        userId: '77777777-7777-4777-8777-777777777777',
        ownerEmail: 'david.chen@mit.edu',
        title: 'Raft Leader Election & Log Replication',
        status: 'PAUSED',
        durationMs: 4_120_000,
        blockCount: 83,
        lockedBlockCount: 0,
        rebalanceEpoch: 1,
        maxSortKeyLength: 12,
        needsRebalance: false,
        audioObject: null,
        updatedAt: Date.parse('2026-11-29T18:00:00Z'),
      },
    ];

    this.audioObjects = [
      {
        r2Key: 'audio/66666666-6666-4666-8666-666666666666/lec_backprop_12.audio',
        userId: '66666666-6666-4666-8666-666666666666',
        ownerEmail: 'hannah.vu@stanford.edu',
        lectureId: 'lec_backprop_12',
        lectureTitle: 'Lecture 12: Backpropagation & Regularization',
        sizeBytes: 94_200_000,
        state: 'linked',
        updatedAt: Date.parse('2026-12-11T09:42:00Z'),
      },
      {
        r2Key: 'audio/22222222-2222-4222-8222-222222222222/lec_avl_trees_09.audio',
        userId: '22222222-2222-4222-8222-222222222222',
        ownerEmail: 'minh.nguyen@hcmut.edu.vn',
        lectureId: 'lec_avl_trees_09',
        lectureTitle: 'Week 9: AVL Rotations and Red-Black Balancing',
        sizeBytes: 108_400_000,
        state: 'linked',
        updatedAt: Date.parse('2026-12-11T12:10:00Z'),
      },
      {
        r2Key: 'audio/33333333-3333-4333-8333-333333333333/lec_vm_paging_07.audio',
        userId: '33333333-3333-4333-8333-333333333333',
        ownerEmail: 'linh.tran@uit.edu.vn',
        lectureId: 'lec_vm_paging_07',
        lectureTitle: 'Virtual Memory & Multi-Level Page Tables',
        sizeBytes: 44_900_000,
        state: 'linked',
        updatedAt: Date.parse('2026-12-11T11:30:00Z'),
      },
      {
        r2Key: 'audio/77777777-7777-4777-8777-777777777777/lec_deleted_01.audio',
        userId: '77777777-7777-4777-8777-777777777777',
        ownerEmail: 'david.chen@mit.edu',
        lectureId: null,
        lectureTitle: null,
        sizeBytes: 136_800_000,
        state: 'orphan_r2',
        updatedAt: Date.parse('2026-11-24T13:18:00Z'),
      },
      {
        r2Key: 'audio/22222222-2222-4222-8222-222222222222/lec_cancelled_test.audio',
        userId: '22222222-2222-4222-8222-222222222222',
        ownerEmail: 'minh.nguyen@hcmut.edu.vn',
        lectureId: null,
        lectureTitle: null,
        sizeBytes: 82_500_000,
        state: 'orphan_r2',
        updatedAt: Date.parse('2026-11-30T07:05:00Z'),
      },
      {
        r2Key: 'audio/66666666-6666-4666-8666-666666666666/lec_aborted_upload_03.audio',
        userId: '66666666-6666-4666-8666-666666666666',
        ownerEmail: 'hannah.vu@stanford.edu',
        lectureId: null,
        lectureTitle: null,
        sizeBytes: 64_100_000,
        state: 'orphan_r2',
        updatedAt: Date.parse('2026-12-02T19:40:00Z'),
      },
    ];

    this.config = {
      corsAllowedOrigins: [
        'https://app.keyleaf.dev',
        'https://admin.keyleaf.dev',
        'http://127.0.0.1:5173',
      ],
      allowedUpstreamHosts: [
        'generativelanguage.googleapis.com',
        'api.openai.com',
      ],
      rateLimits: {
        synthesisPerMin: 30,
        synthesisPerDay: 1000,
        syncOpsPerMin: 120,
        audioUploadsPerHour: 60,
        authPerMin: 20,
        adminPerMin: 120,
        globalPerMin: 600,
      },
      defaultUserQuotas: {
        monthlyRequestLimit: 2_000,
        monthlyTokenLimit: 5_000_000,
        r2StorageLimitBytes: 5 * 1024 ** 3,
      },
      uploadCaps: {
        maxAudioUploadBytes: 52_428_800,
        maxSynthesisBodyBytes: 8_388_608,
        maxJsonBodyBytes: 1_048_576,
      },
      features: {
        hostedSynthesisEnabled: true,
        byokAllowed: true,
        registrationEnabled: true,
        maintenanceMode: false,
        maintenanceNotice: '',
        responseCacheEnabled: true,
        responseCacheTtlSec: 3600,
      },
      providers: [
        {
          id: 'gemini',
          displayName: 'Google Gemini',
          pinnedHost: 'generativelanguage.googleapis.com',
          secretConfigured: true,
          secretHint: '****7K9p',
          enabledModelCount: 3,
          status: 'healthy',
          keyCount: 3,
          healthyKeyCount: 2,
          strategy: 'smart',
        },
        {
          id: 'openai',
          displayName: 'OpenAI',
          pinnedHost: 'api.openai.com',
          secretConfigured: true,
          secretHint: '****94Qx',
          enabledModelCount: 1,
          status: 'healthy',
        },
      ],
      updatedAt: Date.parse('2026-12-11T10:15:00Z'),
    };

    this.geminiKeys = [
      {
        id: 'key_gem_primary',
        provider: 'gemini',
        label: 'Primary Studio Key',
        maskedHint: 'AIza...7K9p',
        source: 'db',
        enabled: true,
        weight: 5,
        status: 'healthy',
        cooldownUntil: null,
        consecutiveErrors: 0,
        lastErrorCode: null,
        lastUsedAt: Date.parse('2026-12-11T12:41:00Z'),
        lastLatencyMs: 248,
        ewmaLatencyMs: 262,
        totalRequests: 31_420,
        totalErrors: 14,
        rpmWindowCount: 18,
        createdAt: Date.parse('2026-10-01T08:00:00Z'),
        updatedAt: Date.parse('2026-12-11T12:41:00Z'),
      },
      {
        id: 'key_gem_burst',
        provider: 'gemini',
        label: 'Exam Peak Pool #2',
        maskedHint: 'AIza...4M2x',
        source: 'db',
        enabled: true,
        weight: 3,
        status: 'cooldown',
        cooldownUntil: Date.now() + 120_000,
        consecutiveErrors: 1,
        lastErrorCode: 'RATE_LIMITED',
        lastUsedAt: Date.parse('2026-12-11T12:38:00Z'),
        lastLatencyMs: 412,
        ewmaLatencyMs: 385,
        totalRequests: 14_890,
        totalErrors: 42,
        rpmWindowCount: 9,
        createdAt: Date.parse('2026-10-14T10:15:00Z'),
        updatedAt: Date.parse('2026-12-11T12:38:00Z'),
      },
      {
        id: 'env-a7b3c9d1',
        provider: 'gemini',
        label: 'Worker Env Secret #1',
        maskedHint: 'AIza...9Q1w',
        source: 'env',
        enabled: true,
        weight: 2,
        status: 'healthy',
        cooldownUntil: null,
        consecutiveErrors: 0,
        lastErrorCode: null,
        lastUsedAt: Date.parse('2026-12-11T12:35:00Z'),
        lastLatencyMs: 295,
        ewmaLatencyMs: 304,
        totalRequests: 8_110,
        totalErrors: 3,
        rpmWindowCount: 5,
        createdAt: Date.parse('2026-09-12T06:00:00Z'),
        updatedAt: Date.parse('2026-12-11T12:35:00Z'),
      },
    ];
    this.geminiKeyFingerprints = new Set(['seed:primary', 'seed:burst', 'seed:env1']);
    this.geminiKeyFingerprintById = new Map([
      [this.geminiKeys[0]!.id, 'seed:primary'],
      [this.geminiKeys[1]!.id, 'seed:burst'],
      [this.geminiKeys[2]!.id, 'seed:env1'],
    ]);

    this.auditLogs = [
      {
        id: 104,
        createdAt: Date.parse('2026-12-11T11:48:00Z'),
        actorId: this.currentAdminId,
        actorEmail: 'admin@keyleaf.dev',
        action: 'model.set_default',
        targetType: 'ai_model',
        targetId: 'gemini-flash-lite-latest',
        outcome: 'success',
        summary: 'Set gemini-flash-lite-latest as default Fast and Deep model.',
        sourceIp: 'vn-hcm-edge-19',
        beforeState: {
          defaultFastModelId: 'gemini-2.5-flash',
          defaultDeepModelId: 'gemini-2.5-flash',
        },
        afterState: {
          defaultFastModelId: 'gemini-flash-lite-latest',
          defaultDeepModelId: 'gemini-flash-lite-latest',
        },
      },
      {
        id: 103,
        createdAt: Date.parse('2026-12-11T10:15:00Z'),
        actorId: '44444444-4444-4444-8444-444444444444',
        actorEmail: 'bao.le@keyleaf.dev',
        action: 'system.update_config',
        targetType: 'system_config',
        targetId: 'singleton',
        outcome: 'success',
        summary: 'Raised sync ops rate limit from 90 to 120 per minute.',
        sourceIp: 'vn-han-edge-44',
        beforeState: { syncOpsPerMin: 90, byokAllowed: true },
        afterState: { syncOpsPerMin: 120, byokAllowed: true },
      },
      {
        id: 102,
        createdAt: Date.parse('2026-12-10T18:22:00Z'),
        actorId: this.currentAdminId,
        actorEmail: 'admin@keyleaf.dev',
        action: 'user.update',
        targetType: 'user',
        targetId: '77777777-7777-4777-8777-777777777777',
        outcome: 'success',
        summary: 'Paused david.chen@mit.edu after automated burst traffic alert.',
        sourceIp: 'vn-hcm-edge-19',
        beforeState: { status: 'active' },
        afterState: {
          status: 'suspended',
          suspendedReason: 'Automated burst traffic exceeded acceptable lecture capture cadence.',
        },
      },
      {
        id: 101,
        createdAt: Date.parse('2026-12-10T09:05:00Z'),
        actorId: '44444444-4444-4444-8444-444444444444',
        actorEmail: 'bao.le@keyleaf.dev',
        action: 'model.delete',
        targetType: 'ai_model',
        targetId: 'gemini-flash-lite-latest',
        outcome: 'denied',
        summary: 'Blocked attempt to remove active default model.',
        sourceIp: 'vn-han-edge-44',
        beforeState: { enabled: true, isDefaultFast: true },
        afterState: null,
      },
    ];

    this.errorLogs = [
      {
        id: 504,
        requestId: 'req_9f4b2c1a',
        createdAt: Date.parse('2026-12-11T12:34:12Z'),
        route: '/v1/synthesis/live',
        statusCode: 429,
        errorCode: 'RATE_LIMITED',
        severity: 'warn',
        modelId: 'gemini-flash-lite-latest',
        userId: '22222222-2222-4222-8222-222222222222',
        latencyMs: 18,
        summary: 'Per-minute synthesis request cap reached for user.',
      },
      {
        id: 503,
        requestId: 'req_8e1a9d40',
        createdAt: Date.parse('2026-12-11T11:51:04Z'),
        route: '/v1/synthesis/polish',
        statusCode: 429,
        errorCode: 'QUOTA_EXCEEDED',
        severity: 'warn',
        modelId: 'gemini-2.5-flash',
        userId: '66666666-6666-4666-8666-666666666666',
        latencyMs: 22,
        summary: 'Monthly usage allocation exceeded threshold.',
      },
      {
        id: 502,
        requestId: 'req_7c3d551e',
        createdAt: Date.parse('2026-12-11T10:19:45Z'),
        route: '/v1/synthesis/live',
        statusCode: 503,
        errorCode: 'SYNTHESIS_UNAVAILABLE',
        severity: 'error',
        modelId: 'gpt-4o-mini-transcribe',
        userId: '33333333-3333-4333-8333-333333333333',
        latencyMs: 4_820,
        summary: 'Upstream provider returned temporary overload status.',
      },
      {
        id: 501,
        requestId: 'req_6b01ef29',
        createdAt: Date.parse('2026-12-11T08:44:31Z'),
        route: '/v1/admin/models',
        statusCode: 403,
        errorCode: 'ADMIN_FORBIDDEN',
        severity: 'info',
        modelId: null,
        userId: '55555555-5555-4555-8555-555555555555',
        latencyMs: 9,
        summary: 'Standard account attempted to open an administrator route.',
      },
    ];

    this.userCacheFootprints = new Map(
      this.users.map((u, idx) => {
        const activeEntries = u.accessMode === 'byok' ? 0 : Math.max(4, 34 - idx * 4);
        const totalBytes = activeEntries * (19_400 + idx * 1_100);
        const totalHits = activeEntries * (6 + (idx % 3) * 2);
        const tokensSaved = totalHits * 2_450;
        const costSavedUsd = Number((tokensSaved * 0.00000024).toFixed(2));
        return [
          u.id,
          { activeEntries, totalBytes, totalHits, tokensSaved, costSavedUsd },
        ];
      }),
    );
  }

  private appendAudit(
    action: string,
    targetType: string,
    targetId: string,
    summary: string,
    beforeState: Record<string, unknown> | null,
    afterState: Record<string, unknown> | null,
    outcome: 'success' | 'denied' | 'error' = 'success',
  ): void {
    this.auditLogs.unshift({
      id: Date.now(),
      createdAt: Date.now(),
      actorId: this.currentAdminId,
      actorEmail: 'admin@keyleaf.dev',
      action,
      targetType,
      targetId,
      outcome,
      summary,
      sourceIp: '127.0.0.1',
      beforeState,
      afterState,
    });
  }

  async login(email: string): Promise<LoginResponse> {
    return {
      accessToken: 'preview-session-credential',
      user: {
        userId: this.currentAdminId,
        email: email || 'admin@keyleaf.dev',
        displayName: 'Chouwzi (Preview)',
        role: 'admin',
      },
    };
  }

  async getMe(): Promise<AdminMeResponse> {
    return {
      userId: this.currentAdminId,
      email: 'admin@keyleaf.dev',
      displayName: 'Chouwzi (Operator)',
      role: 'admin',
      serviceVersion: '1.5.0',
      environment: 'preview',
      serverTime: Date.now(),
    };
  }

  async getOverview(range: AdminRange): Promise<OverviewResponse> {
    const days = range === '7d' ? 7 : range === '30d' ? 30 : 90;
    const dates = buildDateRange(days);
    const scale = range === '7d' ? 0.28 : range === '30d' ? 1 : 2.7;

    const dailyUsage = dates.map((bucket, index) => {
      const wave = Math.sin((index + 1) * 0.55) * 0.14 + Math.cos(index * 0.28) * 0.08;
      const growth = 0.85 + (index / Math.max(1, days - 1)) * 0.3;
      const activeUsers = Math.round(145 * growth * (1 + wave));
      const lecturesRecorded = Math.round(68 * growth * (1 + wave * 1.1));
      const aiRequests = Math.round(2_380 * growth * (1 + wave * 1.15));
      return {
        bucket,
        activeUsers,
        lecturesRecorded,
        aiRequests,
        audioMinutes: lecturesRecorded * 48,
        syncOps: aiRequests * 3,
      };
    });

    let runningBytes = 14.2 * 1024 ** 3;
    const storageGrowth = dates.map((bucket, index) => {
      const addedBytes = Math.round((240 + ((index * 37) % 180)) * 1024 ** 2);
      runningBytes += addedBytes;
      return {
        bucket,
        cumulativeBytes: runningBytes,
        addedBytes,
        objectCount: 410 + index * 14,
      };
    });

    const errorTimeline = dates.map((bucket, index) => ({
      bucket,
      rateLimited429: 6 + ((index * 5) % 14),
      auth401: 2 + ((index * 3) % 6),
      server5xx: index % 4 === 0 ? 3 : 1,
      client4xx: 3 + ((index * 2) % 7),
    }));

    const usageByModel = this.models.map((m) => ({
      modelId: m.id,
      displayName: m.displayName,
      provider: m.provider,
      requests: Math.round((m.requests30d ?? 600) * scale),
      totalTokens: Math.round((m.requests30d ?? 600) * scale * 1_680),
      estimatedCostUsd: Number(((m.estimatedCost30dUsd ?? 1.2) * scale).toFixed(2)),
    }));

    const totalRequests = usageByModel.reduce((acc, m) => acc + m.requests, 0);
    const totalCost = usageByModel.reduce((acc, m) => acc + m.estimatedCostUsd, 0);
    const totalTokens = usageByModel.reduce((acc, m) => acc + m.totalTokens, 0);
    const totalLectures = dailyUsage.reduce((acc, d) => acc + d.lecturesRecorded, 0);
    const totalRateLimited = errorTimeline.reduce((acc, d) => acc + d.rateLimited429, 0);
    const totalErrors = errorTimeline.reduce(
      (acc, d) => acc + d.rateLimited429 + d.auth401 + d.server5xx + d.client4xx,
      0,
    );
    const orphanCount = this.audioObjects.filter((a) => a.state === 'orphan_r2').length;
    const nearQuotaUsers = this.users.filter(
      (u) => u.usage.monthlyRequestsUsed / Math.max(1, u.quotas.monthlyRequestLimit) >= 0.85,
    ).length;
    const rebalanceCount = this.lectures.filter((l) => l.needsRebalance).length;

    const hostedUsers = this.users.filter((u) => u.accessMode === 'hosted').length * 36;
    const byokUsers = this.users.filter((u) => u.accessMode === 'byok').length * 36;
    const hybridUsers = this.users.filter((u) => u.accessMode === 'hybrid').length * 36;

    const recentAlerts: OverviewResponse['recentAlerts'] = [];
    if (nearQuotaUsers > 0) {
      recentAlerts.push({
        id: 'alert_quota',
        severity: 'warning',
        title: `${nearQuotaUsers} accounts above 85% monthly quota`,
        detail: 'Review high-volume hosted learners to adjust allocations or reset usage.',
        route: '/users',
        metricLabel: `${nearQuotaUsers} accounts`,
      });
    }
    if (orphanCount > 0) {
      const orphanBytes = this.audioObjects
        .filter((a) => a.state === 'orphan_r2')
        .reduce((acc, a) => acc + a.sizeBytes, 0);
      recentAlerts.push({
        id: 'alert_orphans',
        severity: 'warning',
        title: `${orphanCount} unreferenced audio files in storage`,
        detail: `Reclaim ${(orphanBytes / 1024 ** 2).toFixed(0)} MB using dry-run orphan cleanup.`,
        route: '/content',
        metricLabel: `${orphanCount} files`,
      });
    }
    if (rebalanceCount > 0) {
      recentAlerts.push({
        id: 'alert_rebalance',
        severity: 'info',
        title: `${rebalanceCount} lectures ready for order rebalance`,
        detail: 'Long block sort keys detected; 1-click server rebalance keeps editing fast.',
        route: '/content',
        metricLabel: `${rebalanceCount} lectures`,
      });
    }
    const disabledDefault = this.models.find(
      (m) => (m.id === this.defaultFastModelId || m.id === this.defaultDeepModelId) && !m.enabled,
    );
    if (disabledDefault) {
      recentAlerts.push({
        id: 'alert_default_disabled',
        severity: 'danger',
        title: `Default model ${disabledDefault.id} is disabled`,
        detail: 'Reassign or re-enable the default model immediately.',
        route: '/models',
      });
    }

    return {
      range,
      generatedAt: Date.now(),
      kpis: {
        activeUsers: Math.round(218 * (range === '7d' ? 0.88 : range === '30d' ? 1 : 1.24)),
        totalUsers: 342,
        activeUsersDeltaPct: range === '7d' ? 6.4 : range === '30d' ? 14.2 : 28.5,
        lecturesRecorded: totalLectures,
        lecturesDeltaPct: range === '7d' ? 8.1 : range === '30d' ? 18.6 : 34.0,
        aiRequests: totalRequests,
        aiRequestsDeltaPct: range === '7d' ? 5.2 : range === '30d' ? 12.9 : 24.4,
        estimatedAiCostUsd: Number(totalCost.toFixed(2)),
        estimatedCostDeltaPct: -11.4,
        totalTokens,
        r2StorageBytes: storageGrowth[storageGrowth.length - 1]?.cumulativeBytes ?? 18 * 1024 ** 3,
        audioObjectCount: this.audioObjects.length + 512,
        orphanAudioCount: orphanCount,
        storageDeltaPct: 9.3,
        errorRatePct: Number(((totalErrors / Math.max(1, totalRequests)) * 100).toFixed(2)),
        errorRateDeltaPct: -0.4,
        p95ResponseMs: 640,
        rateLimitedCount: totalRateLimited,
      },
      activeDefaults: {
        fastModelId: this.defaultFastModelId,
        deepModelId: this.defaultDeepModelId,
        enabledModelCount: this.models.filter((m) => m.enabled).length,
        providerStatus: this.config.providers.map((p) => ({ ...p })),
      },
      series: {
        dailyUsage,
        usageByModel,
        storageGrowth,
        errorBreakdown: {
          timeline: errorTimeline,
          byCode: [
            { code: 'RATE_LIMITED', count: totalRateLimited },
            {
              code: 'CLIENT_ERROR',
              count: errorTimeline.reduce((a, b) => a + b.client4xx, 0),
            },
            {
              code: 'AUTH_DENIED',
              count: errorTimeline.reduce((a, b) => a + b.auth401, 0),
            },
            {
              code: 'SERVER_ERROR',
              count: errorTimeline.reduce((a, b) => a + b.server5xx, 0),
            },
          ],
        },
        modeShare: {
          hostedUsers,
          byokUsers,
          hybridUsers,
          hostedRequests: totalRequests,
          byokReportedSessions: Math.round(totalLectures * 0.42),
          trend: dates.slice(-7).map((bucket, idx) => ({
            bucket,
            hostedRequests: 68 + idx,
            byokSessions: 32 - idx,
          })),
        },
      },
      recentAlerts,
    };
  }

  async listModels(filters?: {
    provider?: string;
    enabled?: string;
    tier?: string;
    search?: string;
  }): Promise<ModelsListResponse> {
    const q = (filters?.search ?? '').trim().toLowerCase();
    const items = this.models
      .filter((m) => {
        if (filters?.provider && filters.provider !== 'all' && m.provider !== filters.provider)
          return false;
        if (filters?.tier && filters.tier !== 'all' && m.tier !== filters.tier) return false;
        if (filters?.enabled === 'true' && !m.enabled) return false;
        if (filters?.enabled === 'false' && m.enabled) return false;
        if (q && !m.id.toLowerCase().includes(q) && !m.displayName.toLowerCase().includes(q))
          return false;
        return true;
      })
      .sort((a, b) => a.priority - b.priority)
      .map((m) => ({
        ...m,
        isDefaultFast: m.id === this.defaultFastModelId,
        isDefaultDeep: m.id === this.defaultDeepModelId,
      }));

    return {
      items,
      defaultFastModelId: this.defaultFastModelId,
      defaultDeepModelId: this.defaultDeepModelId,
      total: items.length,
    };
  }

  async createModel(input: CreateModelInput): Promise<{ model: AdminModelRecord }> {
    const trimmedId = input.id.trim();
    if (this.models.some((m) => m.id === trimmedId)) {
      throw new AdminApiError(409, 'MODEL_DUPLICATE', 'A model with this identifier already exists.');
    }
    const created: AdminModelRecord = {
      id: trimmedId,
      displayName: input.displayName.trim(),
      provider: input.provider,
      tier: input.tier,
      enabled: input.enabled,
      supportsAudio: input.supportsAudio,
      supportsNativeOgg: input.supportsNativeOgg,
      supportsStreaming: input.supportsStreaming,
      priority: input.priority,
      maxContextTokens: input.maxContextTokens ?? 256_000,
      inputCostPer1mUsd: input.inputCostPer1mUsd,
      outputCostPer1mUsd: input.outputCostPer1mUsd,
      description: input.description.trim(),
      requests30d: 0,
      estimatedCost30dUsd: 0,
      updatedAt: Date.now(),
    };
    this.models.push(created);
    if (input.setAsDefaultFast && created.enabled) this.defaultFastModelId = created.id;
    if (input.setAsDefaultDeep && created.enabled) this.defaultDeepModelId = created.id;
    this.appendAudit(
      'model.create',
      'ai_model',
      created.id,
      `Added model ${created.displayName}.`,
      null,
      {
        id: created.id,
        provider: created.provider,
        tier: created.tier,
        enabled: created.enabled,
      },
    );
    return { model: created };
  }

  async updateModel(modelId: string, patch: UpdateModelInput): Promise<{ model: AdminModelRecord }> {
    const target = this.models.find((m) => m.id === modelId);
    if (!target) {
      throw new AdminApiError(404, 'MODEL_NOT_FOUND', 'The selected note model was not found.');
    }
    const isDefault = modelId === this.defaultFastModelId || modelId === this.defaultDeepModelId;
    if (patch.enabled === false && isDefault) {
      throw new AdminApiError(
        409,
        'MODEL_IN_USE',
        'Reassign the default model before disabling this entry.',
      );
    }
    const before = { displayName: target.displayName, enabled: target.enabled, tier: target.tier };
    Object.assign(target, patch, { updatedAt: Date.now() });
    this.appendAudit(
      'model.update',
      'ai_model',
      modelId,
      `Updated configuration for ${target.displayName}.`,
      before,
      { displayName: target.displayName, enabled: target.enabled, tier: target.tier },
    );
    return { model: { ...target } };
  }

  async setDefaultModel(
    modelId: string,
    slot: 'fast' | 'deep' | 'both',
  ): Promise<{ defaultFastModelId: string; defaultDeepModelId: string; model: AdminModelRecord }> {
    const target = this.models.find((m) => m.id === modelId);
    if (!target) {
      throw new AdminApiError(404, 'MODEL_NOT_FOUND', 'The selected note model was not found.');
    }
    if (!target.enabled) {
      throw new AdminApiError(409, 'MODEL_DISABLED', 'Enable this model before setting it as default.');
    }
    const before = {
      defaultFastModelId: this.defaultFastModelId,
      defaultDeepModelId: this.defaultDeepModelId,
    };
    if (slot === 'fast' || slot === 'both') this.defaultFastModelId = target.id;
    if (slot === 'deep' || slot === 'both') this.defaultDeepModelId = target.id;
    this.appendAudit(
      'model.set_default',
      'ai_model',
      target.id,
      `Assigned ${target.id} as default for ${slot}.`,
      before,
      {
        defaultFastModelId: this.defaultFastModelId,
        defaultDeepModelId: this.defaultDeepModelId,
      },
    );
    return {
      defaultFastModelId: this.defaultFastModelId,
      defaultDeepModelId: this.defaultDeepModelId,
      model: { ...target },
    };
  }

  async testModel(modelId: string): Promise<ModelTestResult> {
    const target = this.models.find((m) => m.id === modelId);
    if (!target) {
      throw new AdminApiError(404, 'MODEL_NOT_FOUND', 'The selected note model was not found.');
    }
    const baseMs = target.tier === 'fast' ? 285 : target.tier === 'balanced' ? 460 : 790;
    const ok = target.enabled;
    return {
      modelId: target.id,
      ok,
      responseMs: baseMs,
      providerStatus: ok ? '200 OK' : 'Disabled in catalog',
      checkedAt: Date.now(),
      summary: ok
        ? `Model ${target.displayName} responded cleanly in ${baseMs} ms with valid structured notes.`
        : 'Model is currently disabled in the catalog. Enable it before serving traffic.',
      sampleTotalUnits: ok ? 148 : 0,
      sampleInputUnits: ok ? 64 : 0,
      sampleOutputUnits: ok ? 84 : 0,
    };
  }

  async deleteModel(modelId: string): Promise<{ deleted: true; id: string }> {
    const index = this.models.findIndex((m) => m.id === modelId);
    if (index === -1) {
      throw new AdminApiError(404, 'MODEL_NOT_FOUND', 'The selected note model was not found.');
    }
    if (modelId === this.defaultFastModelId || modelId === this.defaultDeepModelId) {
      throw new AdminApiError(
        409,
        'MODEL_IN_USE',
        'Reassign the default model before removing this entry.',
      );
    }
    const enabledCount = this.models.filter((m) => m.enabled).length;
    if (this.models[index]?.enabled && enabledCount <= 1) {
      throw new AdminApiError(
        409,
        'MODEL_IN_USE',
        'At least one enabled model must remain in the catalog.',
      );
    }
    const [removed] = this.models.splice(index, 1);
    this.appendAudit(
      'model.delete',
      'ai_model',
      modelId,
      `Removed model ${removed?.displayName ?? modelId}.`,
      { id: modelId, provider: removed?.provider },
      null,
    );
    return { deleted: true, id: modelId };
  }

  async listUsers(filters?: {
    search?: string;
    role?: string;
    status?: string;
    mode?: string;
    sort?: 'createdAt' | 'lastActiveAt' | 'requests' | 'tokens' | 'storage' | 'email';
    order?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  }): Promise<UsersListResponse> {
    const q = (filters?.search ?? '').trim().toLowerCase();
    const filtered = this.users.filter((u) => {
      if (filters?.role && filters.role !== 'all' && u.role !== filters.role) return false;
      if (filters?.status && filters.status !== 'all' && u.status !== filters.status) return false;
      if (filters?.mode && filters.mode !== 'all' && u.accessMode !== filters.mode) return false;
      if (
        q &&
        !u.email.toLowerCase().includes(q) &&
        !u.displayName.toLowerCase().includes(q) &&
        !u.id.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    const sortBy = filters?.sort ?? 'lastActiveAt';
    filtered.sort((a, b) => {
      if (sortBy === 'requests') {
        return b.usage.monthlyRequestsUsed - a.usage.monthlyRequestsUsed;
      }
      if (sortBy === 'storage') {
        return b.usage.r2StorageUsedBytes - a.usage.r2StorageUsedBytes;
      }
      return Number(b.lastActiveAt ?? 0) - Number(a.lastActiveAt ?? 0);
    });

    const paged = paginate(filtered, filters?.page ?? 1, filters?.pageSize ?? 25);
    const nearQuotaCount = this.users.filter(
      (u) => u.usage.monthlyRequestsUsed / Math.max(1, u.quotas.monthlyRequestLimit) >= 0.8,
    ).length;

    return {
      items: paged.items,
      pagination: paged.pagination,
      summary: {
        totalUsers: this.users.length,
        activeUsers: this.users.filter((u) => u.status === 'active').length,
        suspendedUsers: this.users.filter((u) => u.status === 'suspended').length,
        adminUsers: this.users.filter((u) => u.role === 'admin').length,
        nearQuotaCount,
      },
    };
  }

  async getUserDetail(userId: string): Promise<UserDetailResponse> {
    const user = this.users.find((u) => u.id === userId);
    if (!user) {
      throw new AdminApiError(404, 'USER_NOT_FOUND', 'The requested account was not found.');
    }
    const dates = buildDateRange(30);
    const dailyBase = Math.max(4, Math.round(user.usage.monthlyRequestsUsed / 30));
    const dailyUsage30d = dates.map((bucket, idx) => {
      const requests = Math.max(1, Math.round(dailyBase * (0.65 + ((idx * 17) % 10) * 0.08)));
      return { bucket, requests, tokens: requests * 1_850 };
    });
    const recentLectures = this.lectures
      .filter((l) => l.userId === userId)
      .map((l) => ({
        id: l.id,
        courseTitle: l.courseTitle,
        title: l.title,
        status: l.status,
        durationMs: l.durationMs,
        updatedAt: l.updatedAt,
      }));
    return { user: { ...user }, dailyUsage30d, recentLectures };
  }

  async createUser(input: CreateUserInput): Promise<{ user: AdminUserRecord }> {
    const email = input.email.trim().toLowerCase();
    if (!email || !email.includes('@')) {
      throw new AdminApiError(400, 'CONFIG_INVALID', 'Enter a valid email address.');
    }
    if (this.users.some((u) => u.email.toLowerCase() === email)) {
      throw new AdminApiError(409, 'USER_DUPLICATE', 'An account with this email already exists.');
    }
    const created: AdminUserRecord = {
      id: `99999999-9999-4999-8999-${String(Date.now()).slice(-12)}`,
      email,
      displayName: input.displayName?.trim() || email.split('@')[0] || 'New User',
      role: input.role ?? 'user',
      status: 'active',
      accessMode: input.accessMode ?? 'hosted',
      quotas: {
        monthlyRequestLimit:
          input.quotas?.monthlyRequestLimit ?? this.config.defaultUserQuotas.monthlyRequestLimit,
        monthlyTokenLimit:
          input.quotas?.monthlyTokenLimit ?? this.config.defaultUserQuotas.monthlyTokenLimit,
        r2StorageLimitBytes:
          input.quotas?.r2StorageLimitBytes ?? this.config.defaultUserQuotas.r2StorageLimitBytes,
      },
      usage: {
        monthlyRequestsUsed: 0,
        monthlyTokensUsed: 0,
        r2StorageUsedBytes: 0,
        courseCount: 0,
        lectureCount: 0,
      },
      lastActiveAt: null,
      createdAt: Date.now(),
    };
    this.users.unshift(created);
    this.appendAudit('user.create', 'user', created.id, `Created account ${created.email}.`, null, {
      email: created.email,
      role: created.role,
    });
    return { user: created };
  }

  async updateUser(userId: string, patch: UpdateUserInput): Promise<{ user: AdminUserRecord }> {
    const target = this.users.find((u) => u.id === userId);
    if (!target) {
      throw new AdminApiError(404, 'USER_NOT_FOUND', 'The requested account was not found.');
    }
    if (userId === this.currentAdminId && (patch.status === 'suspended' || patch.role === 'user')) {
      throw new AdminApiError(
        400,
        'SELF_ACTION_BLOCKED',
        'You cannot pause, demote, or delete your own administrator account.',
      );
    }
    const before = {
      displayName: target.displayName,
      role: target.role,
      status: target.status,
      accessMode: target.accessMode,
      quotas: { ...target.quotas },
    };
    if (patch.displayName !== undefined) target.displayName = patch.displayName.trim();
    if (patch.role !== undefined) target.role = patch.role;
    if (patch.status !== undefined) target.status = patch.status;
    if (patch.accessMode !== undefined) target.accessMode = patch.accessMode;
    if (patch.suspendedReason !== undefined) target.suspendedReason = patch.suspendedReason;
    if (patch.quotas) {
      target.quotas = { ...target.quotas, ...patch.quotas };
    }
    this.appendAudit(
      'user.update',
      'user',
      userId,
      `Updated account settings for ${target.email}.`,
      before,
      {
        displayName: target.displayName,
        role: target.role,
        status: target.status,
        accessMode: target.accessMode,
        quotas: { ...target.quotas },
      },
    );
    return { user: { ...target } };
  }

  async resetUserQuota(
    userId: string,
    scope: 'requests' | 'tokens' | 'all',
    reason?: string,
  ): Promise<{ user: AdminUserRecord; resetAt: number }> {
    const target = this.users.find((u) => u.id === userId);
    if (!target) {
      throw new AdminApiError(404, 'USER_NOT_FOUND', 'The requested account was not found.');
    }
    const before = {
      monthlyRequestsUsed: target.usage.monthlyRequestsUsed,
      monthlyTokensUsed: target.usage.monthlyTokensUsed,
    };
    if (scope === 'requests' || scope === 'all') target.usage.monthlyRequestsUsed = 0;
    if (scope === 'tokens' || scope === 'all') {
      target.usage.monthlyTokensUsed = 0;
      target.usage.monthlyCachedTokensUsed = 0;
    }
    const resetAt = Date.now();
    this.appendAudit(
      'user.reset_quota',
      'user',
      userId,
      `Reset ${scope} usage counters for ${target.email}${reason ? ` (${reason})` : ''}.`,
      before,
      {
        monthlyRequestsUsed: target.usage.monthlyRequestsUsed,
        monthlyTokensUsed: target.usage.monthlyTokensUsed,
      },
    );
    return { user: { ...target }, resetAt };
  }

  async revokeUserSessions(userId: string): Promise<RevokeUserSessionsResponse> {
    const target = this.users.find((u) => u.id === userId);
    if (!target) {
      throw new AdminApiError(404, 'USER_NOT_FOUND', 'The requested account was not found.');
    }
    const revokedCount = target.status === 'active' ? 2 : 0;
    this.appendAudit(
      'user.revoke_sessions',
      'user',
      userId,
      `Signed out all active sessions for ${target.email} (${revokedCount} revoked).`,
      null,
      { revokedCount },
    );
    return { revoked: true, userId, revokedCount };
  }

  async deleteUser(
    userId: string,
    purgeAudio: boolean,
  ): Promise<{ deleted: true; userId: string; purgedAudioObjects: number }> {
    if (userId === this.currentAdminId) {
      throw new AdminApiError(
        400,
        'SELF_ACTION_BLOCKED',
        'You cannot pause, demote, or delete your own administrator account.',
      );
    }
    const idx = this.users.findIndex((u) => u.id === userId);
    if (idx === -1) {
      throw new AdminApiError(404, 'USER_NOT_FOUND', 'The requested account was not found.');
    }
    const [removed] = this.users.splice(idx, 1);
    let purgedAudioObjects = 0;
    if (purgeAudio) {
      const beforeLen = this.audioObjects.length;
      this.audioObjects = this.audioObjects.filter((a) => a.userId !== userId);
      purgedAudioObjects = beforeLen - this.audioObjects.length;
    }
    this.courses = this.courses.filter((c) => c.userId !== userId);
    this.lectures = this.lectures.filter((l) => l.userId !== userId);
    this.appendAudit(
      'user.delete',
      'user',
      userId,
      `Deleted account ${removed?.email ?? userId}${purgeAudio ? ` and removed ${purgedAudioObjects} audio files` : ''}.`,
      { email: removed?.email },
      null,
    );
    return { deleted: true, userId, purgedAudioObjects };
  }

  async listCourses(filters?: {
    userId?: string;
    search?: string;
    includeDeleted?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }> {
    const q = (filters?.search ?? '').trim().toLowerCase();
    const rows = this.courses.filter((c) => {
      if (!filters?.includeDeleted && c.deletedAt !== null) return false;
      if (filters?.userId && c.userId !== filters.userId) return false;
      if (
        q &&
        !c.title.toLowerCase().includes(q) &&
        !c.ownerEmail.toLowerCase().includes(q) &&
        !c.id.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    return paginate(rows, filters?.page ?? 1, filters?.pageSize ?? 25);
  }

  async deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{
    deleted: true;
    deletedLectures: number;
    deletedAudioObjects: number;
    freedBytes: number;
  }> {
    const course = this.courses.find((c) => c.userId === userId && c.id === courseId);
    this.courses = this.courses.filter((c) => !(c.userId === userId && c.id === courseId));
    const removedLectures = this.lectures.filter(
      (l) => l.userId === userId && l.courseId === courseId,
    );
    const removedLectureIds = new Set(removedLectures.map((l) => l.id));
    this.lectures = this.lectures.filter((l) => !(l.userId === userId && l.courseId === courseId));
    const removedAudio = this.audioObjects.filter(
      (a) => a.lectureId && removedLectureIds.has(a.lectureId),
    );
    const freedBytes = removedAudio.reduce((acc, a) => acc + a.sizeBytes, 0);
    this.audioObjects = this.audioObjects.filter(
      (a) => !(a.lectureId && removedLectureIds.has(a.lectureId)),
    );
    this.appendAudit(
      'content.delete_course',
      'course',
      courseId,
      `Deleted course ${course?.title ?? courseId} and ${removedLectures.length} lectures.`,
      { title: course?.title, lectures: removedLectures.length },
      null,
    );
    return {
      deleted: true,
      deletedLectures: removedLectures.length,
      deletedAudioObjects: removedAudio.length,
      freedBytes,
    };
  }

  async listLectures(filters?: {
    userId?: string;
    courseId?: string;
    status?: LectureStatus;
    hasAudio?: boolean;
    needsRebalance?: boolean;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }> {
    const q = (filters?.search ?? '').trim().toLowerCase();
    const rows = this.lectures.filter((l) => {
      if (filters?.userId && l.userId !== filters.userId) return false;
      if (filters?.courseId && l.courseId !== filters.courseId) return false;
      if (filters?.status && l.status !== filters.status) return false;
      if (filters?.needsRebalance && !l.needsRebalance) return false;
      if (filters?.hasAudio && !l.audioObject) return false;
      if (
        q &&
        !l.title.toLowerCase().includes(q) &&
        !l.courseTitle.toLowerCase().includes(q) &&
        !l.ownerEmail.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    return paginate(rows, filters?.page ?? 1, filters?.pageSize ?? 25);
  }

  async rebalanceLecture(
    userId: string,
    lectureId: string,
  ): Promise<{
    lectureId: string;
    userId: string;
    rebalanceEpoch: number;
    serverSeq: number;
    updatedCount: number;
  }> {
    const lecture = this.lectures.find((l) => l.userId === userId && l.id === lectureId);
    if (!lecture) {
      throw new AdminApiError(404, 'NOT_FOUND', 'Lecture was not found.');
    }
    const prevEpoch = lecture.rebalanceEpoch;
    lecture.rebalanceEpoch += 1;
    lecture.maxSortKeyLength = 8;
    lecture.needsRebalance = false;
    lecture.updatedAt = Date.now();
    this.appendAudit(
      'content.rebalance_lecture',
      'lecture',
      lectureId,
      `Rebalanced ${lecture.blockCount} blocks in ${lecture.title}.`,
      { rebalanceEpoch: prevEpoch, needsRebalance: true },
      { rebalanceEpoch: lecture.rebalanceEpoch, needsRebalance: false },
    );
    return {
      lectureId,
      userId,
      rebalanceEpoch: lecture.rebalanceEpoch,
      serverSeq: lecture.rebalanceEpoch * 100 + lecture.blockCount,
      updatedCount: lecture.blockCount,
    };
  }

  async deleteLecture(
    userId: string,
    lectureId: string,
    audioOnly: boolean,
  ): Promise<{ deleted: true; audioOnly: boolean; freedBytes: number }> {
    const lecture = this.lectures.find((l) => l.userId === userId && l.id === lectureId);
    const freedBytes = lecture?.audioObject?.sizeBytes ?? 0;
    if (lecture?.audioObject) {
      const key = lecture.audioObject.r2Key;
      this.audioObjects = this.audioObjects.filter((a) => a.r2Key !== key);
      lecture.audioObject = null;
    }
    if (!audioOnly) {
      this.lectures = this.lectures.filter((l) => !(l.userId === userId && l.id === lectureId));
    }
    this.appendAudit(
      audioOnly ? 'content.delete_lecture_audio' : 'content.delete_lecture',
      'lecture',
      lectureId,
      audioOnly
        ? `Removed audio recording for ${lecture?.title ?? lectureId}.`
        : `Deleted lecture ${lecture?.title ?? lectureId}.`,
      { title: lecture?.title, freedBytes },
      null,
    );
    return { deleted: true, audioOnly, freedBytes };
  }

  async listAudio(filters?: {
    orphansOnly?: boolean;
    userId?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<AudioListResponse> {
    const q = (filters?.search ?? '').trim().toLowerCase();
    const rows = this.audioObjects.filter((a) => {
      if (filters?.orphansOnly && a.state !== 'orphan_r2') return false;
      if (filters?.userId && a.userId !== filters.userId) return false;
      if (
        q &&
        !a.r2Key.toLowerCase().includes(q) &&
        !(a.ownerEmail ?? '').toLowerCase().includes(q) &&
        !(a.lectureTitle ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    const paged = paginate(rows, filters?.page ?? 1, filters?.pageSize ?? 25);
    const orphans = this.audioObjects.filter((a) => a.state === 'orphan_r2');
    return {
      items: paged.items,
      pagination: paged.pagination,
      summary: {
        totalObjects: this.audioObjects.length,
        totalBytes: this.audioObjects.reduce((acc, a) => acc + a.sizeBytes, 0),
        orphanR2Count: orphans.length,
        orphanR2Bytes: orphans.reduce((acc, a) => acc + a.sizeBytes, 0),
        missingBlobCount: this.audioObjects.filter((a) => a.state === 'missing_blob').length,
      },
    };
  }

  async cleanupOrphanAudio(dryRun: boolean, r2Keys?: string[]): Promise<OrphanCleanupResponse> {
    const candidates = this.audioObjects.filter(
      (a) => a.state === 'orphan_r2' && (!r2Keys || r2Keys.includes(a.r2Key)),
    );
    const matchedKeys = candidates.map((c) => c.r2Key);
    const freedBytes = candidates.reduce((acc, c) => acc + c.sizeBytes, 0);
    if (!dryRun && matchedKeys.length > 0) {
      const keySet = new Set(matchedKeys);
      this.audioObjects = this.audioObjects.filter((a) => !keySet.has(a.r2Key));
      this.appendAudit(
        'content.audio_orphan_cleanup',
        'audio_storage',
        'r2',
        `Cleaned ${matchedKeys.length} unreferenced audio objects.`,
        { orphanCount: matchedKeys.length },
        { orphanCount: 0, freedBytes },
      );
    }
    return {
      dryRun,
      scannedCount: this.audioObjects.length + (dryRun ? 0 : matchedKeys.length),
      matchedKeys,
      deletedCount: dryRun ? 0 : matchedKeys.length,
      freedBytes,
    };
  }

  async deleteAudioObject(r2Key: string): Promise<{ deleted: true; r2Key: string; freedBytes: number }> {
    const target = this.audioObjects.find((a) => a.r2Key === r2Key);
    const freedBytes = target?.sizeBytes ?? 0;
    this.audioObjects = this.audioObjects.filter((a) => a.r2Key !== r2Key);
    for (const lec of this.lectures) {
      if (lec.audioObject?.r2Key === r2Key) lec.audioObject = null;
    }
    this.appendAudit(
      'content.audio_delete',
      'audio_object',
      r2Key,
      `Deleted audio object ${r2Key}.`,
      { r2Key, sizeBytes: freedBytes },
      null,
    );
    return { deleted: true, r2Key, freedBytes };
  }

  async getSystemConfig(): Promise<AdminSystemConfig> {
    return structuredClone(this.config);
  }

  async updateSystemConfig(patch: SystemConfigPatch): Promise<{ config: AdminSystemConfig }> {
    if (patch.corsAllowedOrigins?.some((o) => o.trim() === '*')) {
      throw new AdminApiError(
        400,
        'CONFIG_INVALID',
        'Wildcard origins are not allowed. Specify explicit HTTPS or localhost web addresses.',
      );
    }
    const before = {
      rateLimits: { ...this.config.rateLimits },
      features: { ...this.config.features },
    };
    this.config = {
      ...this.config,
      ...patch,
      rateLimits: patch.rateLimits
        ? { ...this.config.rateLimits, ...patch.rateLimits }
        : this.config.rateLimits,
      defaultUserQuotas: patch.defaultUserQuotas
        ? { ...this.config.defaultUserQuotas, ...patch.defaultUserQuotas }
        : this.config.defaultUserQuotas,
      uploadCaps: patch.uploadCaps
        ? { ...this.config.uploadCaps, ...patch.uploadCaps }
        : this.config.uploadCaps,
      features: patch.features
        ? { ...this.config.features, ...patch.features }
        : this.config.features,
      updatedAt: Date.now(),
    };
    this.appendAudit(
      'system.update_config',
      'system_config',
      'singleton',
      'Updated global rate limits, quotas, and service toggles.',
      before,
      {
        rateLimits: { ...this.config.rateLimits },
        features: { ...this.config.features },
      },
    );
    return { config: structuredClone(this.config) };
  }

  async getProviders(): Promise<AdminProvidersResponse> {
    return {
      providers: this.config.providers.map((p) => ({ ...p })),
      oauth: {
        google: {
          configured: true,
          envKeys: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
        },
        facebook: {
          configured: false,
          envKeys: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
        },
        github: {
          configured: false,
          envKeys: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
        },
      },
    };
  }

  async runProviderHealthCheck(providerId: 'gemini' | 'openai'): Promise<ProviderHealthCheckResult> {
    const provider = this.config.providers.find((p) => p.id === providerId);
    const responseMs = providerId === 'gemini' ? 274 : 392;
    const checkedAt = Date.now();
    if (provider) {
      provider.status = provider.secretConfigured ? 'healthy' : 'unconfigured';
    }
    return {
      provider: providerId,
      ok: Boolean(provider?.secretConfigured),
      status: provider?.secretConfigured ? 'healthy' : 'unconfigured',
      responseMs,
      checkedAt,
      summary: provider?.secretConfigured
        ? `${provider.displayName} responded normally in ${responseMs} ms.`
        : 'Provider secret is not configured in server environment.',
    };
  }

  private syncGeminiProviderSummary(): void {
    const gemini = this.config.providers.find((p) => p.id === 'gemini');
    if (!gemini) return;
    const active = this.geminiKeys.filter((k) => k.enabled);
    const healthy = this.geminiKeys.filter((k) => k.enabled && k.status === 'healthy');
    gemini.keyCount = this.geminiKeys.length;
    gemini.healthyKeyCount = healthy.length;
    gemini.strategy = this.geminiKeyStrategy;
    gemini.secretConfigured = active.length > 0;
    gemini.status = healthy.length > 0 ? 'healthy' : active.length > 0 ? 'degraded' : 'unconfigured';
  }

  async listGeminiKeys(): Promise<GeminiKeyPoolResponse> {
    const latencies = this.geminiKeys
      .map((k) => k.ewmaLatencyMs ?? k.lastLatencyMs)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((acc, n) => acc + n, 0) / latencies.length)
        : null;

    return {
      strategy: this.geminiKeyStrategy,
      summary: {
        total: this.geminiKeys.length,
        active: this.geminiKeys.filter((k) => k.status === 'healthy' || k.status === 'cooldown').length,
        healthy: this.geminiKeys.filter((k) => k.status === 'healthy').length,
        cooldown: this.geminiKeys.filter((k) => k.status === 'cooldown').length,
        invalid: this.geminiKeys.filter((k) => k.status === 'invalid').length,
        disabled: this.geminiKeys.filter((k) => k.status === 'disabled').length,
        totalRequests: this.geminiKeys.reduce((acc, k) => acc + k.totalRequests, 0),
        totalErrors: this.geminiKeys.reduce((acc, k) => acc + k.totalErrors, 0),
        avgLatencyMs,
      },
      items: this.geminiKeys.map((k) => ({ ...k })),
    };
  }

  async addGeminiKeys(keys: AddGeminiKeyEntry[]): Promise<AddGeminiKeysResponse> {
    const created: AdminProviderKeyRecord[] = [];
    let skippedDuplicates = 0;
    const now = Date.now();

    for (const entry of keys.slice(0, 50)) {
      const secret = entry.apiKey.trim();
      if (!secret) continue;
      const fp = `raw:${secret}`;
      if (this.geminiKeyFingerprints.has(fp)) {
        skippedDuplicates += 1;
        continue;
      }
      this.geminiKeyFingerprints.add(fp);
      const maskedHint =
        secret.length > 8 ? `${secret.slice(0, 4)}...${secret.slice(-4)}` : `****${secret.slice(-4)}`;
      const enabled = entry.enabled !== false;
      const weight = Math.max(1, Math.min(10, Math.round(entry.weight ?? 1)));
      const record: AdminProviderKeyRecord = {
        id: `key_gem_${now}_${created.length + 1}`,
        provider: 'gemini',
        label: entry.label?.trim() || `Gemini Key #${this.geminiKeys.length + 1}`,
        maskedHint,
        source: 'db',
        enabled,
        weight,
        status: enabled ? 'healthy' : 'disabled',
        cooldownUntil: null,
        consecutiveErrors: 0,
        lastErrorCode: null,
        lastUsedAt: null,
        lastLatencyMs: null,
        ewmaLatencyMs: null,
        totalRequests: 0,
        totalErrors: 0,
        rpmWindowCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      this.geminiKeys.unshift(record);
      this.geminiKeyFingerprintById.set(record.id, fp);
      created.push({ ...record });
    }

    this.syncGeminiProviderSummary();
    if (created.length > 0) {
      this.appendAudit(
        'provider_key.create',
        'provider_key',
        created.length === 1 ? created[0]!.id : 'gemini',
        `Added ${created.length} Gemini pool ${created.length === 1 ? 'key' : 'keys'}.`,
        null,
        { createdCount: created.length, skippedDuplicates },
      );
    }
    return { created, skippedDuplicates };
  }

  async updateGeminiKey(
    keyId: string,
    patch: UpdateGeminiKeyPatch,
  ): Promise<{ key: AdminProviderKeyRecord }> {
    const target = this.geminiKeys.find((k) => k.id === keyId);
    if (!target) {
      throw new AdminApiError(404, 'KEY_NOT_FOUND', 'The selected key was not found.');
    }
    if (
      target.source === 'env' &&
      (patch.label !== undefined || patch.weight !== undefined || patch.enabled !== undefined)
    ) {
      throw new AdminApiError(
        400,
        'ENV_KEY_READONLY',
        'Environment-managed keys cannot be edited here. Only health reset is supported.',
      );
    }

    const before = {
      label: target.label,
      weight: target.weight,
      enabled: target.enabled,
      status: target.status,
    };

    if (patch.label !== undefined) target.label = patch.label.trim() || target.label;
    if (patch.weight !== undefined) {
      target.weight = Math.max(1, Math.min(10, Math.round(patch.weight)));
    }
    if (patch.enabled !== undefined) {
      target.enabled = patch.enabled;
      target.status = patch.enabled ? (target.status === 'disabled' ? 'healthy' : target.status) : 'disabled';
    }
    if (patch.resetHealth) {
      target.consecutiveErrors = 0;
      target.cooldownUntil = null;
      target.lastErrorCode = null;
      target.status = target.enabled ? 'healthy' : 'disabled';
    }
    target.updatedAt = Date.now();
    this.syncGeminiProviderSummary();

    this.appendAudit(
      'provider_key.update',
      'provider_key',
      target.id,
      `Updated Gemini key ${target.label}.`,
      before,
      { label: target.label, weight: target.weight, enabled: target.enabled, status: target.status },
    );
    return { key: { ...target } };
  }

  async testGeminiKey(keyId: string): Promise<GeminiKeyTestResult> {
    const target = this.geminiKeys.find((k) => k.id === keyId);
    if (!target) {
      throw new AdminApiError(404, 'KEY_NOT_FOUND', 'The selected key was not found.');
    }
    const latencyMs = target.source === 'env' ? 286 : 242;
    const checkedAt = Date.now();
    target.lastLatencyMs = latencyMs;
    target.ewmaLatencyMs = target.ewmaLatencyMs
      ? Math.round(0.3 * latencyMs + 0.7 * target.ewmaLatencyMs)
      : latencyMs;
    target.lastUsedAt = checkedAt;
    target.consecutiveErrors = 0;
    target.cooldownUntil = null;
    target.lastErrorCode = null;
    target.status = target.enabled ? 'healthy' : 'disabled';
    target.updatedAt = checkedAt;
    this.syncGeminiProviderSummary();

    return {
      keyId: target.id,
      ok: true,
      status: 'healthy',
      latencyMs,
      checkedAt,
      summary: `${target.label} responded normally in ${latencyMs} ms.`,
    };
  }

  async deleteGeminiKey(keyId: string): Promise<{ deleted: true; id: string }> {
    const idx = this.geminiKeys.findIndex((k) => k.id === keyId);
    if (idx === -1) {
      throw new AdminApiError(404, 'KEY_NOT_FOUND', 'The selected key was not found.');
    }
    const target = this.geminiKeys[idx]!;
    if (target.source === 'env') {
      throw new AdminApiError(
        400,
        'ENV_KEY_READONLY',
        'Environment-managed keys must be removed from worker secrets.',
      );
    }
    this.geminiKeys.splice(idx, 1);
    const fp = this.geminiKeyFingerprintById.get(keyId);
    if (fp) {
      this.geminiKeyFingerprints.delete(fp);
      this.geminiKeyFingerprintById.delete(keyId);
    }
    this.syncGeminiProviderSummary();
    this.appendAudit(
      'provider_key.delete',
      'provider_key',
      keyId,
      `Removed Gemini key ${target.label} (${target.maskedHint}).`,
      { label: target.label, maskedHint: target.maskedHint },
      null,
    );
    return { deleted: true, id: keyId };
  }

  async updateGeminiKeyStrategy(strategy: KeyPoolStrategy): Promise<{ strategy: KeyPoolStrategy }> {
    const before = { strategy: this.geminiKeyStrategy };
    this.geminiKeyStrategy = strategy;
    this.syncGeminiProviderSummary();
    this.appendAudit(
      'provider_key.update_strategy',
      'provider_key_pool',
      'gemini',
      `Set Gemini key rotation mode to ${strategy}.`,
      before,
      { strategy },
    );
    return { strategy };
  }

  async listAuditLogs(filters?: {
    action?: string;
    actorId?: string;
    targetType?: string;
    outcome?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }> {
    const q = (filters?.search ?? '').trim().toLowerCase();
    const rows = this.auditLogs.filter((row) => {
      if (filters?.action && filters.action !== 'all' && !row.action.startsWith(filters.action))
        return false;
      if (
        filters?.targetType &&
        filters.targetType !== 'all' &&
        row.targetType !== filters.targetType
      )
        return false;
      if (filters?.outcome && filters.outcome !== 'all' && row.outcome !== filters.outcome)
        return false;
      if (
        q &&
        !row.summary.toLowerCase().includes(q) &&
        !row.actorEmail.toLowerCase().includes(q) &&
        !row.targetId.toLowerCase().includes(q) &&
        !row.action.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    return paginate(rows, filters?.page ?? 1, filters?.pageSize ?? 25);
  }

  async listErrorLogs(filters?: {
    search?: string;
    code?: string;
    route?: string;
    severity?: ErrorSeverity;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminErrorLogRow[]; pagination: PaginationMeta }> {
    const q = (filters?.search ?? '').trim().toLowerCase();
    const rows = this.errorLogs.filter((row) => {
      if (filters?.code && filters.code !== 'all' && row.errorCode !== filters.code) return false;
      if (filters?.severity && row.severity !== filters.severity) return false;
      if (filters?.route && !row.route.toLowerCase().includes(filters.route.toLowerCase()))
        return false;
      if (
        q &&
        !row.requestId.toLowerCase().includes(q) &&
        !row.route.toLowerCase().includes(q) &&
        !row.errorCode.toLowerCase().includes(q) &&
        !row.summary.toLowerCase().includes(q) &&
        !(row.modelId ?? '').toLowerCase().includes(q) &&
        !(row.userId ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    return paginate(rows, filters?.page ?? 1, filters?.pageSize ?? 25);
  }

  private buildSampleUserLeaderboard(range: UsageRange): UsageUserLeaderboardRow[] {
    const scale = range === '24h' ? 0.05 : range === '7d' ? 0.28 : range === '30d' ? 1 : 2.6;
    return this.users.map((u, idx) => {
      const footprint = this.userCacheFootprints.get(u.id) ?? {
        activeEntries: 0,
        totalBytes: 0,
        totalHits: 0,
        tokensSaved: 0,
        costSavedUsd: 0,
      };
      const baseTokens = Math.max(12_000, Math.round(u.usage.monthlyTokensUsed * scale));
      const inputTokens = Math.round(baseTokens * 0.64);
      const outputTokens = Math.round(baseTokens * 0.28);
      const thoughtTokens = Math.round(baseTokens * 0.08);
      const cachedInputTokens = Math.round(inputTokens * (u.accessMode === 'byok' ? 0.08 : 0.42 - (idx % 3) * 0.05));
      const aiRequests = Math.max(4, Math.round(u.usage.monthlyRequestsUsed * scale));
      const promptHits = Math.round(aiRequests * 0.28);
      const serverHits = Math.min(aiRequests - promptHits, Math.round(footprint.totalHits * Math.min(1, scale)));
      const misses = Math.max(0, aiRequests - promptHits - serverHits);
      const cacheHitRatePct =
        aiRequests > 0 ? Number((((promptHits + serverHits) / aiRequests) * 100).toFixed(1)) : 0;
      const tokensSaved = cachedInputTokens + Math.round(footprint.tokensSaved * Math.min(1, scale));
      const grossCostUsd = Number(((inputTokens * 0.1 + (outputTokens + thoughtTokens) * 0.4) / 1_000_000).toFixed(2));
      const costSavedUsd = Number(
        Math.min(grossCostUsd * 0.65, (cachedInputTokens * 0.075) / 1_000_000 + footprint.costSavedUsd * Math.min(1, scale)).toFixed(2),
      );
      const netCostUsd = Number(Math.max(0, grossCostUsd - costSavedUsd).toFixed(2));
      const monthlyCachedTokensUsed =
        u.usage.monthlyCachedTokensUsed ?? Math.round(u.usage.monthlyTokensUsed * 0.26);
      const quotaPct = Math.round(
        Math.max(
          u.usage.monthlyRequestsUsed / Math.max(1, u.quotas.monthlyRequestLimit),
          u.usage.monthlyTokensUsed / Math.max(1, u.quotas.monthlyTokenLimit),
          u.usage.r2StorageUsedBytes / Math.max(1, u.quotas.r2StorageLimitBytes),
        ) * 100,
      );
      return {
        userId: u.id,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        status: u.status,
        accessMode: u.accessMode,
        quotas: { ...u.quotas },
        monthlyUsage: {
          requestsUsed: u.usage.monthlyRequestsUsed,
          tokensUsed: u.usage.monthlyTokensUsed,
          cachedTokensUsed: monthlyCachedTokensUsed,
          r2StorageUsedBytes: u.usage.r2StorageUsedBytes,
          quotaPct,
        },
        period: {
          inputTokens,
          outputTokens,
          cachedInputTokens,
          thoughtTokens,
          totalTokens: inputTokens + outputTokens + thoughtTokens,
          tokensSaved,
          aiRequests,
          promptHits,
          serverHits,
          misses,
          cacheHitRatePct,
          grossCostUsd,
          netCostUsd,
          costSavedUsd,
          syncOps: Math.round(aiRequests * 2.8),
          audioUploadBytes: Math.round(u.usage.r2StorageUsedBytes * Math.min(1, scale * 0.45)),
          errorCount: idx % 3 === 0 ? 4 : 1,
          rateLimitedCount: quotaPct >= 80 ? 9 : idx % 2,
        },
        cacheFootprint: { ...footprint },
        lastActiveAt: u.lastActiveAt,
      };
    });
  }

  async getUsageSummary(range: UsageRange): Promise<UsageSummaryResponse> {
    const days = range === '24h' ? 1 : range === '7d' ? 7 : range === '30d' ? 30 : 90;
    const scale = range === '24h' ? 0.05 : range === '7d' ? 0.28 : range === '30d' ? 1 : 2.6;
    const dates = buildDateRange(Math.max(7, days));
    const timeline: UsageTimelinePoint[] = dates.map((bucket, idx) => {
      const wave = 1 + Math.sin((idx + 1) * 0.5) * 0.14;
      const inputTokens = Math.round(620_000 * wave);
      const outputTokens = Math.round(240_000 * wave);
      const thoughtTokens = Math.round(68_000 * wave);
      const cachedInputTokens = Math.round(inputTokens * (0.36 + (idx % 5) * 0.025));
      const aiRequests = Math.round(2_240 * wave);
      const promptHits = Math.round(aiRequests * 0.31);
      const serverHits = Math.round(aiRequests * 0.14);
      const misses = Math.max(0, aiRequests - promptHits - serverHits);
      const hitRatePct = Number((((promptHits + serverHits) / Math.max(1, aiRequests)) * 100).toFixed(1));
      const tokensSaved = cachedInputTokens + serverHits * 1_900;
      const grossCostUsd = Number((((inputTokens * 0.1) + (outputTokens + thoughtTokens) * 0.4) / 1_000_000).toFixed(2));
      const costSavedUsd = Number((grossCostUsd * 0.34).toFixed(2));
      const netCostUsd = Number((grossCostUsd - costSavedUsd).toFixed(2));
      return {
        bucket,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        thoughtTokens,
        totalTokens: inputTokens + outputTokens + thoughtTokens,
        tokensSaved,
        aiRequests,
        promptHits,
        serverHits,
        misses,
        hitRatePct,
        grossCostUsd,
        netCostUsd,
        costSavedUsd,
        syncOps: aiRequests * 3,
        audioUploadBytes: Math.round(260 * 1024 * 1024 * wave),
      };
    });

    const byModel: UsageModelBreakdownRow[] = this.models.map((m, idx) => {
      const requests = Math.round((m.requests30d ?? 800) * scale);
      const inputTokens = requests * 1_120;
      const outputTokens = requests * 420;
      const thoughtTokens = m.tier === 'deep' ? requests * 260 : requests * 60;
      const cachedInputTokens = Math.round(inputTokens * (m.provider === 'gemini' ? 0.42 : 0.24));
      const grossCostUsd = Number(
        ((inputTokens * m.inputCostPer1mUsd + (outputTokens + thoughtTokens) * m.outputCostPer1mUsd) / 1_000_000).toFixed(2),
      );
      const costSavedUsd = Number((grossCostUsd * (m.provider === 'gemini' ? 0.34 : 0.18)).toFixed(2));
      return {
        modelId: m.id,
        displayName: m.displayName,
        provider: m.provider,
        requests,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        thoughtTokens,
        totalTokens: inputTokens + outputTokens + thoughtTokens,
        tokensSaved: cachedInputTokens + Math.round(requests * 280),
        hitRatePct: Number((m.provider === 'gemini' ? 46.2 - idx * 3.1 : 27.5).toFixed(1)),
        grossCostUsd,
        netCostUsd: Number(Math.max(0, grossCostUsd - costSavedUsd).toFixed(2)),
        costSavedUsd,
      };
    });

    const totalReq = byModel.reduce((acc, m) => acc + m.requests, 0);
    const totalInput = byModel.reduce((acc, m) => acc + m.inputTokens, 0);
    const totalOutput = byModel.reduce((acc, m) => acc + m.outputTokens, 0);
    const totalThought = byModel.reduce((acc, m) => acc + m.thoughtTokens, 0);
    const totalCached = byModel.reduce((acc, m) => acc + m.cachedInputTokens, 0);
    const totalGross = Number(byModel.reduce((acc, m) => acc + m.grossCostUsd, 0).toFixed(2));
    const totalSaved = Number(byModel.reduce((acc, m) => acc + m.costSavedUsd, 0).toFixed(2));
    const totalNet = Number(Math.max(0, totalGross - totalSaved).toFixed(2));

    const actionShares: Array<{
      action: UsageActionBreakdownRow['action'];
      share: number;
      promptRate: number;
      serverRate: number;
    }> = [
      { action: 'chunk_synthesis', share: 0.54, promptRate: 0.38, serverRate: 0 },
      { action: 'ask', share: 0.22, promptRate: 0.26, serverRate: 0.34 },
      { action: 'polish', share: 0.15, promptRate: 0.22, serverRate: 0.28 },
      { action: 'rebuild', share: 0.09, promptRate: 0.18, serverRate: 0.21 },
    ];
    const byAction: UsageActionBreakdownRow[] = actionShares.map((item) => {
      const requests = Math.max(1, Math.round(totalReq * item.share));
      const inputTokens = Math.round(totalInput * item.share);
      const outputTokens = Math.round(totalOutput * item.share);
      const thoughtTokens = Math.round(totalThought * item.share);
      const cachedInputTokens = Math.round(totalCached * item.share);
      const promptHits = Math.round(requests * item.promptRate);
      const serverHits = Math.round(requests * item.serverRate);
      const grossCostUsd = Number((totalGross * item.share).toFixed(2));
      const costSavedUsd = Number((totalSaved * item.share).toFixed(2));
      return {
        action: item.action,
        requests,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        thoughtTokens,
        totalTokens: inputTokens + outputTokens + thoughtTokens,
        tokensSaved: cachedInputTokens + serverHits * 2_100,
        promptHits,
        serverHits,
        hitRatePct: Number((((promptHits + serverHits) / requests) * 100).toFixed(1)),
        grossCostUsd,
        netCostUsd: Number(Math.max(0, grossCostUsd - costSavedUsd).toFixed(2)),
        costSavedUsd,
      };
    });

    const allFootprints = Array.from(this.userCacheFootprints.values());
    const activeEntries = allFootprints.reduce((acc, f) => acc + f.activeEntries, 0);
    const totalCacheBytes = allFootprints.reduce((acc, f) => acc + f.totalBytes, 0);
    const totalCacheHits = allFootprints.reduce((acc, f) => acc + f.totalHits, 0);
    const totalCacheTokensSaved = allFootprints.reduce((acc, f) => acc + f.tokensSaved, 0);
    const totalCacheCostSaved = Number(
      allFootprints.reduce((acc, f) => acc + f.costSavedUsd, 0).toFixed(2),
    );

    const promptHits = byAction.reduce((acc, a) => acc + a.promptHits, 0);
    const serverHits = byAction.reduce((acc, a) => acc + a.serverHits, 0);
    const misses = Math.max(0, totalReq - promptHits - serverHits);

    return {
      range,
      generatedAt: Date.now(),
      totals: {
        inputTokens: totalInput,
        outputTokens: totalOutput,
        cachedInputTokens: totalCached,
        thoughtTokens: totalThought,
        totalTokens: totalInput + totalOutput + totalThought,
        tokensSaved: totalCached + totalCacheTokensSaved,
        aiRequests: totalReq,
        cacheHits: {
          promptHits,
          serverHits,
          misses,
          hitRatePct: Number((((promptHits + serverHits) / Math.max(1, totalReq)) * 100).toFixed(1)),
        },
        grossCostUsd: totalGross,
        netCostUsd: totalNet,
        costSavedUsd: totalSaved,
        savingsPct: totalGross > 0 ? Number(((totalSaved / totalGross) * 100).toFixed(1)) : 0,
        syncOps: timeline.reduce((acc, p) => acc + p.syncOps, 0),
        audioUploadBytes: timeline.reduce((acc, p) => acc + p.audioUploadBytes, 0),
        r2StorageBytes: this.audioObjects.reduce((acc, a) => acc + a.sizeBytes, 0) + 16 * 1024 ** 3,
        errorCount: this.errorLogs.length * Math.max(1, Math.round(scale * 4)),
        rateLimitedCount: Math.max(8, Math.round(92 * scale)),
        p95ResponseMs: 580,
      },
      series: {
        timeline,
        byModel,
        byAction,
      },
      cache: {
        enabled: this.config.features.responseCacheEnabled !== false,
        ttlSec: this.config.features.responseCacheTtlSec ?? 3600,
        activeEntries,
        expiredEntries: this.expiredCacheEntries,
        totalBytes: totalCacheBytes + this.expiredCacheBytes,
        totalHits: totalCacheHits,
        totalCostSavedUsd: totalCacheCostSaved,
        totalTokensSaved: totalCacheTokensSaved,
        runtime: {
          systemConfigCache: {
            hits: this.runtimeConfigHits,
            misses: this.runtimeConfigMisses,
            entries: 1,
            ttlSec: 10,
          },
          jwksCache: {
            hits: this.runtimeJwksHits,
            misses: this.runtimeJwksMisses,
            entries: 2,
            ttlSec: 300,
          },
        },
      },
    };
  }

  async listUsageUsers(filters?: {
    range?: UsageRange;
    search?: string;
    mode?: string;
    quotaStatus?: UsageQuotaStatusFilter;
    sort?: UsageUsersSort;
    order?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  }): Promise<UsageUsersListResponse> {
    const range = filters?.range ?? '30d';
    const q = (filters?.search ?? '').trim().toLowerCase();
    const filtered = this.buildSampleUserLeaderboard(range).filter((row) => {
      if (filters?.mode && filters.mode !== 'all' && row.accessMode !== filters.mode) return false;
      if (filters?.quotaStatus === 'near_quota' && row.monthlyUsage.quotaPct < 80) return false;
      if (filters?.quotaStatus === 'over_limit' && row.monthlyUsage.quotaPct < 100) return false;
      if (
        q &&
        !row.email.toLowerCase().includes(q) &&
        !row.displayName.toLowerCase().includes(q) &&
        !row.userId.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    const sort = filters?.sort ?? 'totalTokens';
    const dir = filters?.order === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      switch (sort) {
        case 'cachedTokens':
          return (a.period.cachedInputTokens - b.period.cachedInputTokens) * dir;
        case 'cacheHitRate':
          return (a.period.cacheHitRatePct - b.period.cacheHitRatePct) * dir;
        case 'cost':
          return (a.period.netCostUsd - b.period.netCostUsd) * dir;
        case 'requests':
          return (a.period.aiRequests - b.period.aiRequests) * dir;
        case 'storage':
          return (a.monthlyUsage.r2StorageUsedBytes - b.monthlyUsage.r2StorageUsedBytes) * dir;
        case 'quotaPct':
          return (a.monthlyUsage.quotaPct - b.monthlyUsage.quotaPct) * dir;
        default:
          return (a.period.totalTokens - b.period.totalTokens) * dir;
      }
    });

    const paged = paginate(filtered, filters?.page ?? 1, filters?.pageSize ?? 25);
    return {
      range,
      items: paged.items,
      pagination: paged.pagination,
    };
  }

  async exportUsageUsersCsv(filters?: {
    range?: UsageRange;
    search?: string;
    mode?: string;
    quotaStatus?: UsageQuotaStatusFilter;
    sort?: UsageUsersSort;
    order?: 'asc' | 'desc';
  }): Promise<string> {
    const res = await this.listUsageUsers({ ...filters, page: 1, pageSize: 100 });
    const escapeCsv = (val: string | number): string => {
      const str = String(val);
      const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
      return /[",\n\r]/.test(neutralized) ? `"${neutralized.replace(/"/g, '""')}"` : neutralized;
    };
    const header = [
      'user_id',
      'email',
      'display_name',
      'access_mode',
      'ai_units_total',
      'ai_units_input',
      'ai_units_output',
      'ai_units_cached',
      'ai_units_saved',
      'cache_hit_rate_pct',
      'requests',
      'net_spend_usd',
      'cost_saved_usd',
      'storage_bytes',
      'sync_ops',
      'quota_pct',
    ].join(',');
    const rows = res.items.map((r) =>
      [
        r.userId,
        r.email,
        r.displayName,
        r.accessMode,
        r.period.totalTokens,
        r.period.inputTokens,
        r.period.outputTokens,
        r.period.cachedInputTokens,
        r.period.tokensSaved,
        r.period.cacheHitRatePct,
        r.period.aiRequests,
        r.period.netCostUsd,
        r.period.costSavedUsd,
        r.monthlyUsage.r2StorageUsedBytes,
        r.period.syncOps,
        r.monthlyUsage.quotaPct,
      ]
        .map(escapeCsv)
        .join(','),
    );
    return [header, ...rows].join('\n');
  }

  async getUsageUserDetail(userId: string, range: UsageRange): Promise<UsageUserDetailResponse> {
    const userDetail = await this.getUserDetail(userId);
    const leaderboard = this.buildSampleUserLeaderboard(range);
    const row = leaderboard.find((r) => r.userId === userId);
    if (!row) {
      throw new AdminApiError(404, 'USER_NOT_FOUND', 'The requested account was not found.');
    }
    const days = range === '24h' ? 7 : range === '7d' ? 7 : range === '30d' ? 30 : 90;
    const dates = buildDateRange(days);
    const perDayInput = Math.max(1_000, Math.round(row.period.inputTokens / days));
    const perDayOutput = Math.max(500, Math.round(row.period.outputTokens / days));
    const perDayCached = Math.max(0, Math.round(row.period.cachedInputTokens / days));
    const perDayThought = Math.max(0, Math.round(row.period.thoughtTokens / days));
    const perDayReq = Math.max(1, Math.round(row.period.aiRequests / days));
    const timeline: UsageTimelinePoint[] = dates.map((bucket, idx) => {
      const wave = 0.72 + ((idx * 13) % 9) * 0.07;
      const inputTokens = Math.round(perDayInput * wave);
      const outputTokens = Math.round(perDayOutput * wave);
      const cachedInputTokens = Math.round(perDayCached * wave);
      const thoughtTokens = Math.round(perDayThought * wave);
      const aiRequests = Math.max(1, Math.round(perDayReq * wave));
      const promptHits = Math.round(aiRequests * 0.28);
      const serverHits = Math.round(aiRequests * 0.14);
      const misses = Math.max(0, aiRequests - promptHits - serverHits);
      const grossCostUsd = Number(((inputTokens * 0.1 + (outputTokens + thoughtTokens) * 0.4) / 1_000_000).toFixed(3));
      const costSavedUsd = Number((grossCostUsd * 0.32).toFixed(3));
      return {
        bucket,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        thoughtTokens,
        totalTokens: inputTokens + outputTokens + thoughtTokens,
        tokensSaved: cachedInputTokens + serverHits * 1_600,
        aiRequests,
        promptHits,
        serverHits,
        misses,
        hitRatePct: Number((((promptHits + serverHits) / aiRequests) * 100).toFixed(1)),
        grossCostUsd,
        netCostUsd: Number(Math.max(0, grossCostUsd - costSavedUsd).toFixed(3)),
        costSavedUsd,
        syncOps: aiRequests * 3,
        audioUploadBytes: Math.round(row.period.audioUploadBytes / days),
      };
    });

    const summary = await this.getUsageSummary(range);
    const scaleFactor =
      summary.totals.totalTokens > 0 ? row.period.totalTokens / summary.totals.totalTokens : 0.1;
    const byModel: UsageModelBreakdownRow[] = summary.series.byModel.slice(0, 3).map((m) => ({
      ...m,
      requests: Math.max(1, Math.round(m.requests * scaleFactor)),
      inputTokens: Math.round(m.inputTokens * scaleFactor),
      outputTokens: Math.round(m.outputTokens * scaleFactor),
      cachedInputTokens: Math.round(m.cachedInputTokens * scaleFactor),
      thoughtTokens: Math.round(m.thoughtTokens * scaleFactor),
      totalTokens: Math.round(m.totalTokens * scaleFactor),
      tokensSaved: Math.round(m.tokensSaved * scaleFactor),
      grossCostUsd: Number((m.grossCostUsd * scaleFactor).toFixed(2)),
      netCostUsd: Number((m.netCostUsd * scaleFactor).toFixed(2)),
      costSavedUsd: Number((m.costSavedUsd * scaleFactor).toFixed(2)),
    }));
    const byAction: UsageActionBreakdownRow[] = summary.series.byAction.map((a) => ({
      ...a,
      requests: Math.max(1, Math.round(a.requests * scaleFactor)),
      inputTokens: Math.round(a.inputTokens * scaleFactor),
      outputTokens: Math.round(a.outputTokens * scaleFactor),
      cachedInputTokens: Math.round(a.cachedInputTokens * scaleFactor),
      thoughtTokens: Math.round(a.thoughtTokens * scaleFactor),
      totalTokens: Math.round(a.totalTokens * scaleFactor),
      tokensSaved: Math.round(a.tokensSaved * scaleFactor),
      promptHits: Math.round(a.promptHits * scaleFactor),
      serverHits: Math.round(a.serverHits * scaleFactor),
      grossCostUsd: Number((a.grossCostUsd * scaleFactor).toFixed(2)),
      netCostUsd: Number((a.netCostUsd * scaleFactor).toFixed(2)),
      costSavedUsd: Number((a.costSavedUsd * scaleFactor).toFixed(2)),
    }));

    return {
      range,
      user: userDetail.user,
      period: row.period,
      timeline,
      byModel,
      byAction,
      cacheFootprint: row.cacheFootprint,
      recentLectures: userDetail.recentLectures,
    };
  }

  async purgeCache(scope: CachePurgeScope, userId?: string): Promise<CachePurgeResponse> {
    let deletedEntries = 0;
    let freedBytes = 0;
    if (scope === 'expired') {
      deletedEntries = this.expiredCacheEntries;
      freedBytes = this.expiredCacheBytes;
      this.expiredCacheEntries = 0;
      this.expiredCacheBytes = 0;
    } else if (scope === 'user' && userId) {
      const existing = this.userCacheFootprints.get(userId);
      if (existing) {
        deletedEntries = existing.activeEntries;
        freedBytes = existing.totalBytes;
        this.userCacheFootprints.set(userId, {
          activeEntries: 0,
          totalBytes: 0,
          totalHits: 0,
          tokensSaved: existing.tokensSaved,
          costSavedUsd: existing.costSavedUsd,
        });
      }
    } else {
      for (const [uid, entry] of this.userCacheFootprints.entries()) {
        deletedEntries += entry.activeEntries;
        freedBytes += entry.totalBytes;
        this.userCacheFootprints.set(uid, {
          activeEntries: 0,
          totalBytes: 0,
          totalHits: 0,
          tokensSaved: entry.tokensSaved,
          costSavedUsd: entry.costSavedUsd,
        });
      }
      deletedEntries += this.expiredCacheEntries;
      freedBytes += this.expiredCacheBytes;
      this.expiredCacheEntries = 0;
      this.expiredCacheBytes = 0;
    }

    this.appendAudit(
      'cache.purge',
      'synthesis_cache',
      scope === 'user' && userId ? userId : scope,
      `Purged ${deletedEntries} cached entries (${freedBytes} bytes) for scope ${scope}.`,
      { deletedEntries, freedBytes },
      { activeEntries: scope === 'all' ? 0 : undefined },
    );

    return {
      purged: true,
      scope,
      userId: scope === 'user' ? (userId ?? null) : null,
      deletedEntries,
      freedBytes,
    };
  }
}
