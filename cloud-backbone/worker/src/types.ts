export const CLOUD_BACKBONE_VERSION = '2.0.1';

export type BlockType =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'paragraph'
  | 'bullet'
  | 'numbered'
  | 'callout'
  | 'code'
  | 'math'
  | 'divider'
  | 'audio_bookmark';

export type BlockStatus = 'draft' | 'stable' | 'retracted' | 'user_locked';

export type CalloutKind = 'definition' | 'warning' | 'exam_tip' | 'note';

export type NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom';
export type NoteLanguage =
  | 'auto'
  | 'vi'
  | 'en'
  | 'ja'
  | 'ko'
  | 'zh'
  | 'fr'
  | 'de'
  | 'es'
  | 'pt'
  | 'th'
  | 'id';
export type FinalReviewDepth = 'thorough' | 'standard' | 'off';
export type CapturePace = 'balanced' | 'fast';

export interface StudioPreferences {
  summaryStyle: NoteSummaryStyle;
  noteLanguage?: NoteLanguage;
  customSummaryPrompt: string;
  finalReviewDepth: FinalReviewDepth;
  capturePace: CapturePace;
  micSensitivity: number;
  noiseSuppression: boolean;
  autoRecordMeetings: boolean;
  saveLocalAudioBackup: boolean;
}

export interface NoteBlockRecord {
  id: string;
  userId: string;
  lectureId: string;
  sortKey: string;
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
  calloutKind: CalloutKind | null;
  audioStartMs: number;
  audioEndMs: number;
  status: BlockStatus;
  supersededBy: string | null;
  revision: number;
  updatedAt: number;
}

export const VALID_BLOCK_TYPES: ReadonlySet<BlockType> = new Set([
  'h1',
  'h2',
  'h3',
  'paragraph',
  'bullet',
  'numbered',
  'callout',
  'code',
  'math',
  'divider',
  'audio_bookmark',
]);

export const VALID_BLOCK_STATUSES: ReadonlySet<BlockStatus> = new Set([
  'draft',
  'stable',
  'retracted',
  'user_locked',
]);

export const VALID_CALLOUT_KINDS: ReadonlySet<CalloutKind> = new Set([
  'definition',
  'warning',
  'exam_tip',
  'note',
]);

export const VALID_SUMMARY_STYLES: ReadonlySet<string> = new Set<NoteSummaryStyle>([
  'auto',
  'study',
  'meeting',
  'concise',
  'custom',
]);

export const VALID_NOTE_LANGUAGES: ReadonlySet<string> = new Set<NoteLanguage>([
  'auto',
  'vi',
  'en',
  'ja',
  'ko',
  'zh',
  'fr',
  'de',
  'es',
  'pt',
  'th',
  'id',
]);

export const VALID_FINAL_REVIEW_DEPTHS: ReadonlySet<string> = new Set<FinalReviewDepth>([
  'thorough',
  'standard',
  'off',
]);

export const VALID_CAPTURE_PACES: ReadonlySet<string> = new Set<CapturePace>([
  'balanced',
  'fast',
]);

export const AI_USAGE_ACTIONS = [
  'chunk_synthesis',
  'ask',
  'polish',
  'rebuild',
  'visual_grounding',
] as const;

export type AiUsageAction = (typeof AI_USAGE_ACTIONS)[number];

export const VALID_SYNTHESIS_ACTIONS: ReadonlySet<string> = new Set(AI_USAGE_ACTIONS);

export function isAiUsageAction(action: string): action is AiUsageAction {
  return VALID_SYNTHESIS_ACTIONS.has(action);
}

export type Box2dTuple = [number, number, number, number];

export type VisualCueIntent =
  | 'question_exercise'
  | 'visual_deixis'
  | 'reference_artifact'
  | 'state_milestone';

export type VisualCueTemporalHint = 'past' | 'now' | 'upcoming';

export interface SynthesisVisualCue {
  intent: VisualCueIntent;
  targetRef: string;
  temporalHint: VisualCueTemporalHint;
  anchorBlockAlias: string | null;
  utteranceOffsetMs: number;
  confidence: number;
}

export type VisualGroundingMode = 'triage' | 'ground';
export type VisualGroundingFrameMimeType = 'image/webp' | 'image/jpeg';

export type VisualGroundingArtifactType =
  | 'question_exercise'
  | 'quiz_poll'
  | 'diagram_chart'
  | 'code_block'
  | 'math_derivation'
  | 'table_data'
  | 'slide_summary'
  | 'none_noise';

export type VisualGroundingEntityAction =
  | 'create_new'
  | 'noop_duplicate'
  | 'upgrade_inplace'
  | 'append_revision';

export type VisualGroundingContentState =
  | 'prompt'
  | 'partial'
  | 'solved_annotated'
  | 'corrected'
  | 'reference';

export interface VisualGroundingFrameInput {
  mimeType: VisualGroundingFrameMimeType;
  base64: string;
  capturedAtMs: number;
}

export interface VisualGroundingCueContext {
  intent?: VisualCueIntent | string;
  targetRef?: string;
  transcriptSnippet?: string;
}

export interface VisualGroundingActiveEntity {
  entityId: string;
  artifactType: VisualGroundingArtifactType | string;
  canonicalLabel: string;
}

export interface VisualGroundingRequestInput {
  lectureId: string;
  mode: VisualGroundingMode;
  model?: string;
  upstreamUrl?: string;
  frames: readonly VisualGroundingFrameInput[];
  cue?: VisualGroundingCueContext;
  activeEntities?: readonly VisualGroundingActiveEntity[];
  pointerHintBox2d?: readonly [number, number, number, number] | null;
}

export interface VisualGroundingResult {
  action: 'visual_grounding';
  lectureId: string;
  mode: VisualGroundingMode;
  provider: 'gemini';
  model: string;
  selectedFrameIndex: number;
  isCapturableArtifact: boolean;
  visualAddsValue: boolean;
  artifactType: VisualGroundingArtifactType;
  entityAction: VisualGroundingEntityAction;
  matchedEntityId: string | null;
  canonicalLabel: string;
  contentState: VisualGroundingContentState;
  stageBox2d: Box2dTuple;
  targetBox2d: Box2dTuple;
  visibleItemsCount: number;
  multiItemDisambiguation: string | null;
  ocrSummary: string;
  needsZoomRefine: boolean;
  confidence: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    latencyMs: number;
    audioBytes: number;
  };
}

export const VALID_VISUAL_CUE_INTENTS: ReadonlySet<string> = new Set<VisualCueIntent>([
  'question_exercise',
  'visual_deixis',
  'reference_artifact',
  'state_milestone',
]);

export const VALID_VISUAL_CUE_TEMPORAL_HINTS: ReadonlySet<string> = new Set<VisualCueTemporalHint>([
  'past',
  'now',
  'upcoming',
]);

export const VALID_VISUAL_GROUNDING_MODES: ReadonlySet<string> = new Set<VisualGroundingMode>([
  'triage',
  'ground',
]);

export const VALID_VISUAL_GROUNDING_MIME_TYPES: ReadonlySet<string> =
  new Set<VisualGroundingFrameMimeType>(['image/webp', 'image/jpeg']);

export const VALID_VISUAL_ARTIFACT_TYPES: ReadonlySet<string> =
  new Set<VisualGroundingArtifactType>([
    'question_exercise',
    'quiz_poll',
    'diagram_chart',
    'code_block',
    'math_derivation',
    'table_data',
    'slide_summary',
    'none_noise',
  ]);

export const VALID_VISUAL_ENTITY_ACTIONS: ReadonlySet<string> =
  new Set<VisualGroundingEntityAction>([
    'create_new',
    'noop_duplicate',
    'upgrade_inplace',
    'append_revision',
  ]);

export const VALID_VISUAL_CONTENT_STATES: ReadonlySet<string> =
  new Set<VisualGroundingContentState>([
    'prompt',
    'partial',
    'solved_annotated',
    'corrected',
    'reference',
  ]);

export const VALID_MODEL_PROVIDERS: ReadonlySet<string> = new Set<ModelProvider>([
  'gemini',
  'openai_transcriptions',
  'openai_chat_input_audio',
]);

// ---------------------------------------------------------------------------
// Minimal Web-Standard Cloudflare Workers Structural Bindings (Zero npm deps)
// ---------------------------------------------------------------------------
interface R2Range {
  offset?: number;
  length?: number;
  suffix?: number;
}

interface R2HTTPMetadata {
  contentType?: string;
  cacheControl?: string;
}

export interface R2PutOptions {
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

export interface R2GetOptions {
  range?: R2Range;
}

export interface R2ListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
}

export interface R2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly uploaded?: Date;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ObjectsLike {
  readonly objects: readonly R2ObjectLike[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export interface R2BucketLike {
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
    options?: R2PutOptions,
  ): Promise<R2ObjectLike>;
  delete(key: string): Promise<void>;
  list?(options?: R2ListOptions): Promise<R2ObjectsLike>;
}

interface D1MetaLike {
  readonly changes?: number;
  readonly last_row_id?: number;
  readonly duration?: number;
}

export interface D1ResultLike<T = Record<string, unknown>> {
  readonly results: T[];
  readonly success: boolean;
  readonly meta?: D1MetaLike;
}

export interface D1ExecResultLike {
  readonly count: number;
  readonly duration: number;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]>;
  exec?(query: string): Promise<D1ExecResultLike>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

interface RateLimitOutcomeLike {
  readonly success: boolean;
}

export interface RateLimitLike {
  limit(options: { key: string }): Promise<RateLimitOutcomeLike>;
}

interface AssetsFetcherLike {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv {
  DB?: D1DatabaseLike;
  R2_AUDIO?: R2BucketLike;
  ASSETS?: AssetsFetcherLike;
  RATE_LIMITER?: RateLimitLike;
  ENVIRONMENT?: string;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  SUPABASE_ISSUER?: string;
  SUPABASE_AUDIENCE?: string;
  SUPABASE_JWKS_URL?: string;
  SUPABASE_JWKS_JSON?: string;
  AUTH_JWT_PRIVATE_JWK?: string;
  AUTH_JWT_ISSUER?: string;
  ADMIN_BOOTSTRAP_EMAIL?: string;
  ADMIN_BOOTSTRAP_PASSWORD?: string;
  ADMIN_BOOTSTRAP_SECRET?: string;
  ADMIN_EMAILS?: string;
  ADMIN_USER_IDS?: string;
  AVAILABLE_MODELS_JSON?: string;
  DEFAULT_FAST_MODEL?: string;
  DEFAULT_DEEP_MODEL?: string;
  DEFAULT_GEMINI_MODEL?: string;
  DEFAULT_VISION_MODEL?: string;
  TRUST_X_FORWARDED_FOR?: string;
  ALLOWED_ORIGINS?: string;
  ALLOWED_UPSTREAM_HOSTS?: string;
  MAX_AUDIO_UPLOAD_BYTES?: string;
  MAX_JSON_BODY_BYTES?: string;
  MAX_SYNTHESIS_BODY_BYTES?: string;
  KEY_ENCRYPTION_SECRET?: string;
  GEMINI_API_KEY?: string;
  GEMINI_API_KEYS?: string;
  OPENAI_API_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  FACEBOOK_APP_ID?: string;
  FACEBOOK_APP_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  OAUTH_STATE_SECRET?: string;
}

// ---------------------------------------------------------------------------
// Control-Plane Domain Models (Aligned with Contracts #5 & #7)
// ---------------------------------------------------------------------------
export type ModelProvider = 'gemini' | 'openai_transcriptions' | 'openai_chat_input_audio';
export type ModelTier = 'fast' | 'balanced' | 'deep';
export type ModelRole = 'fast' | 'deep';

export interface AdminModelRecord {
  id: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  roles: ModelRole[];
  enabled: boolean;
  supportsAudio: boolean;
  supportsNativeOgg: boolean;
  supportsStreaming: boolean;
  priority: number;
  maxContextTokens: number;
  inputCostPer1mUsd: number;
  outputCostPer1mUsd: number;
  description: string;
  isDefaultFast: boolean;
  isDefaultDeep: boolean;
  requests30d: number;
  tokens30d: number;
  estimatedCost30dUsd: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicModelDescriptor {
  id: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  roles: ModelRole[];
  supportsAudio: boolean;
  supportsNativeOgg: boolean;
  supportsStreaming: boolean;
  priority: number;
  description: string;
  isDefaultFast: boolean;
  isDefaultDeep: boolean;
}

export interface PublicModelCatalogResponse {
  catalogVersion: number;
  updatedAt: number;
  defaultFastModel: string;
  defaultDeepModel: string;
  defaultFastModelId: string;
  defaultDeepModelId: string;
  serverModeAvailable: boolean;
  serverModeReason?: 'disabled' | 'no_provider_keys';
  byokAllowed: boolean;
  authenticated: boolean;
  serverVersion: string;
  models: PublicModelDescriptor[];
  userQuota?: {
    monthlyRequestLimit: number;
    monthlyRequestsUsed: number;
    monthlyTokenLimit: number;
    monthlyTokensUsed: number;
    r2StorageLimitBytes: number;
    r2StorageUsedBytes: number;
  };
}

export type UserRole = 'user' | 'admin';
export type UserStatus = 'active' | 'suspended';
export type AccessMode = 'hosted' | 'byok' | 'hybrid';

export interface UserQuotas {
  monthlyRequestLimit: number;
  monthlyTokenLimit: number;
  r2StorageLimitBytes: number;
}

export interface AdminUserRecord {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  suspendedReason: string | null;
  accessMode: AccessMode;
  quotas: UserQuotas;
  usage: {
    monthlyRequestsUsed: number;
    monthlyTokensUsed: number;
    monthlyCachedTokensUsed: number;
    r2StorageUsedBytes: number;
    courseCount: number;
    lectureCount: number;
    estimatedCost30dUsd: number;
  };
  quotaResetAt: number;
  lastActiveAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredUserRecord {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string | null;
  role: UserRole;
  status: UserStatus;
  suspendedReason: string | null;
  accessMode: AccessMode;
  monthlyRequestLimit: number;
  monthlyTokenLimit: number;
  r2StorageLimitBytes: number;
  monthlyRequestsUsed: number;
  monthlyTokensUsed: number;
  monthlyCachedTokensUsed: number;
  quotaResetAt: number;
  lastActiveAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CourseRecord {
  id: string;
  userId: string;
  title: string;
  colorHex: string;
  glossaryHint: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface AudioObjectRecord {
  userId: string;
  lectureId: string;
  r2Key: string;
  sizeBytes: number;
  sha256Hex: string;
  durationMs: number;
  createdAt: number;
  updatedAt: number;
}

export interface AdminCourseRow {
  id: string;
  userId: string;
  ownerEmail: string;
  title: string;
  colorHex: string;
  lectureCount: number;
  blockCount: number;
  audioBytes: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface AdminLectureRow {
  id: string;
  userId: string;
  ownerEmail: string;
  courseId: string;
  courseTitle: string;
  title: string;
  status: 'RECORDING' | 'PAUSED' | 'COMPLETED';
  durationMs: number;
  blockCount: number;
  lockedBlockCount: number;
  rebalanceEpoch: number;
  maxSortKeyLength: number;
  needsRebalance: boolean;
  audioObject: AudioObjectRecord | null;
  startedAt: number;
  endedAt: number | null;
  updatedAt: number;
  deletedAt: number | null;
}

export interface AdminAudioRow {
  r2Key: string;
  userId: string | null;
  ownerEmail: string | null;
  lectureId: string | null;
  lectureTitle: string | null;
  sizeBytes: number;
  sha256Hex: string | null;
  durationMs: number;
  state: 'linked' | 'orphan_r2' | 'missing_blob';
  updatedAt: number;
}

export interface RateLimitsConfig {
  synthesisPerMin: number;
  synthesisPerDay: number;
  syncOpsPerMin: number;
  audioUploadsPerHour: number;
  authPerMin: number;
  adminPerMin: number;
  globalPerMin: number;
}

export interface UploadCapsConfig {
  maxAudioUploadBytes: number;
  maxJsonBodyBytes: number;
  maxSynthesisBodyBytes: number;
}

export interface SystemFeaturesConfig {
  hostedSynthesisEnabled: boolean;
  byokAllowed: boolean;
  registrationEnabled: boolean;
  maintenanceMode: boolean;
  maintenanceNotice: string;
  responseCacheEnabled: boolean;
  responseCacheTtlSec: number;
}

export type KeyPoolStrategy = 'smart' | 'round_robin' | 'least_loaded';
export type ProviderKeySource = 'db' | 'env';
export type ProviderKeyStatus = 'healthy' | 'cooldown' | 'invalid' | 'disabled';

const VALID_KEY_POOL_STRATEGIES: ReadonlySet<KeyPoolStrategy> = new Set([
  'smart',
  'round_robin',
  'least_loaded',
]);

export function isValidKeyPoolStrategy(value: unknown): value is KeyPoolStrategy {
  return typeof value === 'string' && VALID_KEY_POOL_STRATEGIES.has(value as KeyPoolStrategy);
}

export interface StoredProviderKeyRecord {
  id: string;
  provider: 'gemini';
  label: string;
  maskedHint: string;
  keyFingerprint: string;
  encryptedSecret: string;
  enabled: boolean;
  weight: number;
  status: ProviderKeyStatus;
  cooldownUntil: number | null;
  consecutiveErrors: number;
  lastErrorCode: string | null;
  lastUsedAt: number | null;
  lastLatencyMs: number | null;
  ewmaLatencyMs: number | null;
  totalRequests: number;
  totalErrors: number;
  createdAt: number;
  updatedAt: number;
}

export interface AdminProviderKeyRecord {
  id: string;
  provider: 'gemini';
  label: string;
  maskedHint: string;
  source: ProviderKeySource;
  enabled: boolean;
  weight: number;
  status: ProviderKeyStatus;
  cooldownUntil: number | null;
  consecutiveErrors: number;
  lastErrorCode: string | null;
  lastUsedAt: number | null;
  lastLatencyMs: number | null;
  ewmaLatencyMs: number | null;
  totalRequests: number;
  totalErrors: number;
  rpmWindowCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface AdminProviderKeyPoolSummary {
  total: number;
  active: number;
  healthy: number;
  cooldown: number;
  invalid: number;
  disabled: number;
  totalRequests: number;
  totalErrors: number;
  avgLatencyMs: number;
}

export interface AdminProviderKeyPoolResponse {
  strategy: KeyPoolStrategy;
  summary: AdminProviderKeyPoolSummary;
  items: AdminProviderKeyRecord[];
}

export interface SystemConfigRecord {
  corsAllowedOrigins: string[];
  allowedUpstreamHosts: string[];
  rateLimits: RateLimitsConfig;
  defaultUserQuotas: UserQuotas;
  uploadCaps: UploadCapsConfig;
  features: SystemFeaturesConfig;
  keyPoolStrategy: KeyPoolStrategy;
  updatedAt: number;
  updatedBy: string | null;
}

export interface ProviderStatusSummary {
  id: 'gemini' | 'openai';
  displayName: string;
  pinnedHost: string;
  secretConfigured: boolean;
  secretHint: string | null;
  enabledModelCount: number;
  status: 'healthy' | 'unconfigured' | 'degraded';
  keyCount?: number;
  healthyKeyCount?: number;
  strategy?: KeyPoolStrategy;
}

export type OAuthProviderId = 'google' | 'facebook' | 'github';

export interface OAuthIdentityRecord {
  provider: OAuthProviderId;
  providerUserId: string;
  userId: string;
  providerEmail: string | null;
  emailVerified: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OAuthProvidersPublicResponse {
  emailPassword: true;
  registrationEnabled: boolean;
  providers: Record<OAuthProviderId, { enabled: boolean; displayName: string }>;
}

export interface AdminOAuthProviderStatus {
  configured: boolean;
  envKeys: readonly [string, string];
}

export type AdminOAuthProvidersMap = Record<OAuthProviderId, AdminOAuthProviderStatus>;

export interface AdminSystemConfigResponse extends SystemConfigRecord {
  providers: ProviderStatusSummary[];
  oauth?: AdminOAuthProvidersMap;
}

export type AuditOutcome = 'success' | 'denied' | 'error';

export interface AdminAuditLogRow {
  id: number;
  actorId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  outcome: AuditOutcome;
  summary: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  sourceIp: string;
  createdAt: number;
}

export type ErrorSeverity = 'info' | 'warn' | 'error';

export interface ServerErrorLogRow {
  id: number;
  requestId: string;
  route: string;
  method: string;
  statusCode: number;
  errorCode: string;
  severity: ErrorSeverity;
  userId: string | null;
  modelId: string | null;
  latencyMs: number;
  summary: string;
  createdAt: number;
}

export type SynthesisCacheStatus = 'miss' | 'prompt_hit' | 'server_hit';
export type CacheableSynthesisAction = 'ask' | 'polish' | 'rebuild';
export type AdminUsageActionKey = AiUsageAction;

export interface SynthesisCacheEntry {
  userId: string;
  cacheKey: string;
  lectureId: string;
  action: CacheableSynthesisAction;
  provider: string;
  modelId: string;
  responseJson: string;
  sizeBytes: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  estimatedCostUsd: number;
  hitCount: number;
  lastHitAt: number | null;
  expiresAt: number;
  createdAt: number;
}

export interface RuntimeCacheStatsSnapshot {
  systemConfigCache: {
    hits: number;
    misses: number;
    ttlSec: number;
    ttlMs: number;
  };
  jwksCache: {
    hits: number;
    misses: number;
    entries: number;
    ttlSec: number;
    ttlMs: number;
  };
}

export interface UsageEventInput {
  userId: string;
  lectureId?: string | null;
  action:
    | 'chunk_synthesis'
    | 'ask'
    | 'polish'
    | 'rebuild'
    | 'visual_grounding'
    | 'sync'
    | 'audio_upload'
    | 'byok_session';
  provider: string;
  modelId: string;
  clientMode?: 'hosted' | 'byok';
  statusCode: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  thoughtTokens?: number;
  tokensSaved?: number;
  estimatedCostUsd: number;
  grossCostUsd?: number;
  costSavedUsd?: number;
  cacheStatus?: SynthesisCacheStatus;
  cacheKey?: string | null;
  audioBytes?: number;
  errorCode?: string | null;
  createdAt?: number;
}

export interface UsageEventRecord extends UsageEventInput {
  id: number;
  lectureId: string | null;
  clientMode: 'hosted' | 'byok';
  cachedInputTokens: number;
  thoughtTokens: number;
  tokensSaved: number;
  grossCostUsd: number;
  costSavedUsd: number;
  cacheStatus: SynthesisCacheStatus;
  cacheKey: string | null;
  audioBytes: number;
  errorCode: string | null;
  createdAt: number;
}

export interface AdminUsageTimelinePoint {
  bucket: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  requests: number;
  promptHits: number;
  serverHits: number;
  misses: number;
  cacheHitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
}

export interface AdminUsageModelBreakdown {
  modelId: string;
  displayName: string;
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  promptHits: number;
  serverHits: number;
  misses: number;
  cacheHitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
}

export interface AdminUsageActionBreakdown {
  action: AdminUsageActionKey;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  promptHits: number;
  serverHits: number;
  misses: number;
  cacheHitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
}

export interface AdminUsageSummaryResponse {
  range: AdminOverviewRange;
  generatedAt: number;
  totals: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    tokensSaved: number;
    totalTokensDeltaPct: number;
    aiRequests: number;
    aiRequestsDeltaPct: number;
    cacheHits: {
      promptHits: number;
      serverHits: number;
      misses: number;
      hitRatePct: number;
    };
    grossCostUsd: number;
    netCostUsd: number;
    costSavedUsd: number;
    savingsPct: number;
    syncOps: number;
    audioUploadBytes: number;
    r2StorageBytes: number;
    errorCount: number;
    rateLimitedCount: number;
    p95ResponseMs: number;
  };
  series: {
    timeline: AdminUsageTimelinePoint[];
    byModel: AdminUsageModelBreakdown[];
    byAction: AdminUsageActionBreakdown[];
  };
  cache: {
    enabled: boolean;
    ttlSec: number;
    activeEntries: number;
    expiredEntries: number;
    totalBytes: number;
    totalHits: number;
    totalCostSavedUsd: number;
    totalTokensSaved: number;
    runtime: RuntimeCacheStatsSnapshot;
  };
}

export type AdminUsageUsersSort =
  | 'totalTokens'
  | 'cachedTokens'
  | 'cacheHitRate'
  | 'cost'
  | 'requests'
  | 'storage'
  | 'quotaPct';

export type AdminQuotaStatusFilter = 'all' | 'near_quota' | 'over_limit';

export interface AdminUsageUserCacheFootprint {
  activeEntries: number;
  totalBytes: number;
  totalHits: number;
  tokensSaved: number;
  costSavedUsd: number;
}

export interface AdminUserUsagePeriodStats {
  aiRequests: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  promptHits: number;
  serverHits: number;
  misses: number;
  cacheHitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
  syncOps: number;
  audioUploadBytes: number;
  errorCount: number;
  rateLimitedCount: number;
}

export interface AdminUserUsageRow {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  accessMode: AccessMode;
  quotas: UserQuotas;
  monthlyUsage: {
    monthlyRequestsUsed: number;
    monthlyTokensUsed: number;
    monthlyCachedTokensUsed: number;
    r2StorageUsedBytes: number;
    quotaPct: number;
    quotaResetAt: number;
  };
  period: AdminUserUsagePeriodStats;
  cacheFootprint: AdminUsageUserCacheFootprint;
  lastActiveAt: number | null;
}

export interface AdminUsageUsersResponse {
  range: AdminOverviewRange;
  generatedAt: number;
  items: AdminUserUsageRow[];
  pagination: PaginationMeta;
  totals: {
    usersCount: number;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    tokensSaved: number;
    cacheHitRatePct: number;
    grossCostUsd: number;
    netCostUsd: number;
    costSavedUsd: number;
    r2StorageBytes: number;
    cacheEntries: number;
    cacheBytes: number;
  };
}

export interface AdminUsageUserDetailResponse {
  range: AdminOverviewRange;
  generatedAt: number;
  user: AdminUserRecord;
  period: AdminUserUsagePeriodStats;
  timeline: AdminUsageTimelinePoint[];
  byModel: AdminUsageModelBreakdown[];
  byAction: AdminUsageActionBreakdown[];
  cacheFootprint: AdminUsageUserCacheFootprint;
  recentLectures: AdminLectureRow[];
}

export type CachePurgeScope = 'expired' | 'all' | 'user';

export interface AdminCachePurgeResult {
  purged: true;
  scope: CachePurgeScope;
  userId: string | null;
  deletedEntries: number;
  freedBytes: number;
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export type AdminOverviewRange = '24h' | '7d' | '30d' | '90d';

export interface AdminOverviewAlert {
  id: string;
  severity: 'info' | 'warning' | 'danger';
  title: string;
  detail: string;
  route: '/models' | '/users' | '/content' | '/system';
}

export interface AdminOverviewResponse {
  range: AdminOverviewRange;
  generatedAt: number;
  kpis: {
    activeUsers: number;
    totalUsers: number;
    activeUsersDeltaPct: number;
    lecturesRecorded: number;
    lecturesDeltaPct: number;
    aiRequests: number;
    aiRequestsDeltaPct: number;
    estimatedAiCostUsd: number;
    estimatedCostDeltaPct: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    r2StorageBytes: number;
    audioObjectCount: number;
    orphanAudioCount: number;
    errorRatePct: number;
    rateLimitedCount: number;
    p95ResponseMs: number;
  };
  activeDefaults: {
    fastModelId: string;
    deepModelId: string;
    enabledModelCount: number;
    providerStatus: ProviderStatusSummary[];
  };
  series: {
    dailyUsage: Array<{
      bucket: string;
      activeUsers: number;
      lecturesRecorded: number;
      aiRequests: number;
      syncOps: number;
      audioMinutes: number;
    }>;
    usageByModel: Array<{
      modelId: string;
      displayName: string;
      provider: string;
      requests: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      estimatedCostUsd: number;
    }>;
    storageGrowth: Array<{
      bucket: string;
      addedBytes: number;
      cumulativeBytes: number;
      objectCount: number;
    }>;
    errorBreakdown: {
      timeline: Array<{
        bucket: string;
        rateLimited429: number;
        auth401: number;
        server5xx: number;
        client4xx: number;
      }>;
      byCode: Array<{
        code: string;
        count: number;
      }>;
    };
    modeShare: {
      hostedUsers: number;
      byokUsers: number;
      hybridUsers: number;
      hostedRequests: number;
      byokReportedSessions: number;
      trend: Array<{
        bucket: string;
        hostedRequests: number;
        byokSessions: number;
      }>;
    };
  };
  recentAlerts: AdminOverviewAlert[];
}

/**
 * Plain-language, jargon-free, emoji-free user error messages.
 * Verified by unit tests directly against contracts/lexicon/ux-rules.json.
 */
export const USER_ERROR_MESSAGES = {
  AUTH_REQUIRED: 'Please sign in again to continue.',
  FORBIDDEN: 'You do not have access to this lecture.',
  ADMIN_FORBIDDEN: 'Administrator access is required for this area.',
  USER_SUSPENDED: 'This account is currently paused. Contact support for help.',
  ORIGIN_NOT_ALLOWED: 'This app location is not permitted.',
  INVALID_REQUEST: 'The request could not be processed. Please try again.',
  BODY_TOO_LARGE: 'The request is too large to process.',
  NOT_FOUND: 'The requested item was not found.',
  METHOD_NOT_ALLOWED: 'This action is not supported here.',
  INVALID_LECTURE_ID: 'This lecture identifier is not valid.',
  INVALID_AUDIO_FORMAT: 'This recording file could not be read. Please record again.',
  AUDIO_TOO_LARGE: 'This recording is too large to upload.',
  AUDIO_NOT_FOUND: 'Audio for this lecture was not found.',
  AUDIO_RANGE_INVALID: 'The requested audio position is outside this recording.',
  STORAGE_UNAVAILABLE: 'Cloud audio storage is not available right now.',
  STORAGE_QUOTA_EXCEEDED: 'Your audio storage limit has been reached.',
  SYNC_ITEM_LOCKED: 'This note was edited by you and was kept unchanged.',
  SYNC_ORDER_INVALID: 'Note ordering could not be verified. Please refresh and try again.',
  SYNC_STALE_CHANGE: 'A newer version of this note is already saved. Please refresh and try again.',
  UPSTREAM_HOST_BLOCKED: 'The selected note service address is not allowed.',
  SYNTHESIS_UNAVAILABLE: 'The note service is temporarily unavailable. Please try again shortly.',
  SYNTHESIS_AUDIO_UNSUPPORTED: 'This note service requires a different recording format.',
  RATE_LIMITED: 'Too many requests right now. Please wait a moment and try again.',
  QUOTA_EXCEEDED: 'Your monthly usage limit has been reached.',
  MODEL_NOT_FOUND: 'The selected note mode was not found.',
  MODEL_NOT_AVAILABLE: 'This note mode is currently unavailable. Please choose another option.',
  MODEL_DISABLED: 'The selected note mode is currently unavailable.',
  MODEL_IN_USE: 'Reassign the default note mode before removing this entry.',
  MODEL_DUPLICATE: 'A note mode with this identifier already exists.',
  USER_NOT_FOUND: 'The requested account was not found.',
  USER_DUPLICATE: 'An account with this email already exists.',
  INVALID_CREDENTIALS: 'The email or password is not valid.',
  PROVIDER_NOT_CONFIGURED: 'This sign-in option is not enabled on this server yet.',
  CONFIG_INVALID: 'One or more settings values are not valid.',
  KEY_VAULT_UNAVAILABLE: 'Key storage encryption is not configured on this server.',
  KEY_NOT_FOUND: 'The requested access key was not found.',
  KEY_READ_ONLY: 'Environment-managed access keys cannot be edited or removed here.',
  KEY_INVALID: 'Please enter a valid access key.',
  KEY_POOL_LIMIT_EXCEEDED: 'You can import up to 50 access keys at once.',
  KEY_POOL_EXHAUSTED: 'All access keys are temporarily cooling down. Please try again shortly.',
  SELF_ACTION_BLOCKED: 'You cannot pause, demote, or delete your own administrator account.',
  LAST_ADMIN_BLOCKED: 'At least one active administrator account must remain.',
  SERVICE_MAINTENANCE: 'The note service is undergoing maintenance. Please try again shortly.',
  SERVICE_UNAVAILABLE: 'The note service is temporarily unavailable. Please try again shortly.',
  INTERNAL_ERROR: 'Something went wrong. Please try again shortly.',
} as const;

type UserErrorCode = keyof typeof USER_ERROR_MESSAGES;

export class CloudApiError extends Error {
  readonly status: number;
  readonly code: UserErrorCode;
  readonly userMessage: string;
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    code: UserErrorCode,
    customUserMessage?: string,
    retryAfterSeconds?: number,
  ) {
    const safeMessage = customUserMessage ?? USER_ERROR_MESSAGES[code];
    super(safeMessage);
    this.name = 'CloudApiError';
    this.status = status;
    this.code = code;
    this.userMessage = safeMessage;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

const EMAIL_REGEX = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function normalizeUuid(value: string): string {
  if (!isValidUuid(value)) {
    throw new CloudApiError(401, 'AUTH_REQUIRED');
  }
  return value.toLowerCase();
}

export function isValidEntityId(value: unknown): value is string {
  return typeof value === 'string' && ENTITY_ID_REGEX.test(value);
}

export function isValidModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    MODEL_ID_REGEX.test(value) &&
    !value.includes('..')
  );
}

export function isValidEmail(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 320 || !EMAIL_REGEX.test(trimmed)) {
    return false;
  }
  const lastDot = trimmed.lastIndexOf('.');
  return lastDot > 0 && trimmed.length - lastDot - 1 >= 2;
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function maskSecretHint(secret: string | undefined): {
  secretConfigured: boolean;
  secretHint: string | null;
} {
  const trimmed = secret?.trim() ?? '';
  if (!trimmed || trimmed.startsWith('REPLACE_WITH_')) {
    return { secretConfigured: false, secretHint: null };
  }
  if (trimmed.length < 8) {
    return { secretConfigured: true, secretHint: 'configured' };
  }
  return { secretConfigured: true, secretHint: `****${trimmed.slice(-4)}` };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function validateCorsOriginEntry(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed || trimmed === '*' || trimmed.includes('\\') || hasControlChar(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (
      url.username !== '' ||
      url.password !== '' ||
      (url.pathname !== '' && url.pathname !== '/') ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null;
    }
    const isHttps = url.protocol === 'https:';
    const isLoopbackHttp =
      url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
    if ((isHttps || isLoopbackHttp) && url.origin !== 'null') {
      return url.origin;
    }
  } catch {
    return null;
  }
  return null;
}

export const GEMINI_AI_STUDIO_HOST = 'generativelanguage.googleapis.com';
export const GEMINI_VERTEX_EXPRESS_HOST = 'aiplatform.googleapis.com';

export type GeminiApiSurface = 'ai_studio' | 'vertex_express';

export const DEFAULT_ALLOWED_UPSTREAM_HOSTS: readonly string[] = [
  GEMINI_AI_STUDIO_HOST,
  GEMINI_VERTEX_EXPRESS_HOST,
  'api.openai.com',
];

/**
 * Wraps `globalThis.fetch` (or an injected test `fetch`) in a plain arrow function so
 * invoking `this.fetchFn(...)` as a class method never binds `this` to a class instance
 * and never throws `TypeError: Illegal invocation` in Cloudflare `workerd`.
 */
export function bindDefaultFetch(customFetch?: typeof fetch): typeof fetch {
  if (customFetch) {
    return (input, init) => customFetch(input, init);
  }
  return (input, init) => globalThis.fetch(input, init);
}

/**
 * Detects Google `AQ.` authentication keys, which Google issues for BOTH Google AI Studio
 * (`generativelanguage.googleapis.com`) and Vertex AI Express Mode (`aiplatform.googleapis.com`).
 */
export function isGoogleAqApiKey(apiKey: string | null | undefined): boolean {
  return typeof apiKey === 'string' && apiKey.trim().startsWith('AQ.');
}

export function getGeminiSurfaceHost(surface: GeminiApiSurface): string {
  return surface === 'vertex_express' ? GEMINI_VERTEX_EXPRESS_HOST : GEMINI_AI_STUDIO_HOST;
}

/**
 * Resolves the ordered list of allowed Gemini API surfaces for an API key.
 * - `AIza...` (legacy AI Studio) keys target `ai_studio` only.
 * - `AQ.` keys try their cached preferred surface first (defaulting to `ai_studio`) and fall
 *   back to the alternate surface (`vertex_express` / `ai_studio`) if allowed by `allowedHosts`.
 */
export function resolveGeminiCandidateSurfaces(
  apiKey: string | null | undefined,
  allowedHosts: readonly string[],
  preferredSurface?: GeminiApiSurface,
): GeminiApiSurface[] {
  const configuredSet = new Set(allowedHosts.map((h) => h.trim().toLowerCase()));
  const allowAiStudio = configuredSet.has(GEMINI_AI_STUDIO_HOST);
  const allowVertex = configuredSet.has(GEMINI_VERTEX_EXPRESS_HOST);

  if (!isGoogleAqApiKey(apiKey)) {
    return allowAiStudio ? ['ai_studio'] : [];
  }

  const ordered: GeminiApiSurface[] =
    preferredSurface === 'vertex_express'
      ? ['vertex_express', 'ai_studio']
      : ['ai_studio', 'vertex_express'];
  return ordered.filter((surface) =>
    surface === 'vertex_express' ? allowVertex : allowAiStudio,
  );
}

/**
 * Builds the canonical Gemini `generateContent` / `streamGenerateContent` URL for a given
 * surface (`ai_studio` or `vertex_express`).
 */
export function buildGeminiGenerateContentUrl(
  model: string,
  surface: GeminiApiSurface = 'ai_studio',
  stream: boolean = false,
): string {
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  if (surface === 'vertex_express') {
    return `https://${GEMINI_VERTEX_EXPRESS_HOST}/v1/publishers/google/models/${model}:${action}`;
  }
  return `https://${GEMINI_AI_STUDIO_HOST}/v1beta/models/${model}:${action}`;
}

function isIpv4NumericOrPrivateHost(host: string): boolean {
  // Reject IPv6 literals or bracketed addresses
  if (host.startsWith('[') || host.endsWith(']') || host.includes(':')) {
    return true;
  }
  // Reject pure integer / hex / octal numeric IP encodings (e.g. 2130706433, 0x7f000001)
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) {
    return true;
  }
  // Reject any dotted numeric IPv4 form (including shorthand 127.1 or octal 0177.0.0.1)
  const labels = host.split('.');
  if (labels.every((part) => /^(?:\d+|0x[0-9a-f]+)$/i.test(part))) {
    return true;
  }
  return false;
}

export function isPrivateOrBlockedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) {
    return true;
  }
  if (/[\s\\/@?#%\u0000-\u001f\u007f]/.test(host)) {
    return true;
  }
  if (host.endsWith('.')) {
    return true;
  }
  if (isIpv4NumericOrPrivateHost(host)) {
    return true;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.arpa') ||
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host === 'instance-data'
  ) {
    return true;
  }
  // Require at least one dot for a public FQDN and valid DNS label syntax
  const labels = host.split('.');
  if (labels.length < 2) {
    return true;
  }
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return true;
    }
  }
  return false;
}

/**
 * Strict SSRF guard for all outbound Worker requests (AI gateways, Supabase & JWKS).
 * Enforces HTTPS-only, zero credentials, default 443 port, non-private public DNS host,
 * and exact case-insensitive membership in an explicit allowlist.
 */
export function validateUpstreamUrl(
  rawUrl: string,
  allowedHosts: readonly string[] = DEFAULT_ALLOWED_UPSTREAM_HOSTS,
): URL {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }
  if (rawUrl.includes('\\') || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  if (parsed.protocol !== 'https:') {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (isPrivateOrBlockedHost(normalizedHost)) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  const safeAllowlist = new Set(
    allowedHosts
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0 && !isPrivateOrBlockedHost(entry)),
  );

  if (!safeAllowlist.has(normalizedHost)) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  return parsed;
}

export function parseCsvAllowlist(raw: string | undefined, fallback: readonly string[]): string[] {
  if (!raw || !raw.trim()) {
    return [...fallback];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function jsonResponse(
  body: unknown,
  status: number = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
  });
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

interface Uint8ArrayWithNativeBase64 extends Uint8Array {
  toBase64?: () => string;
}

interface Uint8ArrayConstructorWithNativeBase64 extends Uint8ArrayConstructor {
  fromBase64?: (
    input: string,
    options?: {
      alphabet?: 'base64' | 'base64url';
      lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial';
    },
  ) => Uint8Array;
}

const BASE64_CHUNK_SIZE = 0x8000; // 32 KiB per String.fromCharCode.apply chunk (zero stack overflow)

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) {
    return '';
  }
  const nativeToBase64 = (bytes as Uint8ArrayWithNativeBase64).toBase64;
  if (typeof nativeToBase64 === 'function') {
    return nativeToBase64.call(bytes);
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_SIZE, bytes.byteLength));
    chunks.push(String.fromCharCode.apply(null, slice as unknown as number[]));
  }
  return btoa(chunks.join(''));
}

export function base64ToBytes(raw: string, stripWhitespace: boolean = false): Uint8Array | null {
  const hasWhitespace = /\s/.test(raw);
  if (!stripWhitespace && hasWhitespace) {
    return null;
  }
  const cleaned = stripWhitespace && hasWhitespace ? raw.replace(/\s+/g, '') : raw;
  if (!cleaned || cleaned.length % 4 !== 0) {
    return null;
  }
  const nativeFromBase64 = (Uint8Array as Uint8ArrayConstructorWithNativeBase64).fromBase64;
  if (typeof nativeFromBase64 === 'function') {
    try {
      return nativeFromBase64(cleaned, { alphabet: 'base64', lastChunkHandling: 'loose' });
    } catch {
      return null;
    }
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  let binary: string;
  try {
    binary = atob(cleaned);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return msg.includes('unique constraint') || msg.includes('primary key');
}

export class StreamBodyExceededError extends Error {
  constructor(message = 'Stream body exceeded maximum allowed bytes') {
    super(message);
    this.name = 'StreamBodyExceededError';
  }
}

function concatByteChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (total === 0) {
    return new Uint8Array(0);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function readStreamChunksStrict(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new StreamBodyExceededError();
    }
    chunks.push(value);
  }
  return concatByteChunks(chunks, total);
}

async function readStreamChunksTruncated(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    await reader.cancel().catch(() => undefined);
  }
  return concatByteChunks(chunks, total);
}

/**
 * Shared byte-bounded ReadableStream reader supporting both strict rejection (default)
 * and non-throwing prefix truncation (`truncate: true`, e.g. for upstream error snippets).
 */
export async function readStreamBytesLimited(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  options?: { truncate?: boolean },
): Promise<Uint8Array> {
  const reader = stream.getReader();
  try {
    return options?.truncate === true
      ? await readStreamChunksTruncated(reader, maxBytes)
      : await readStreamChunksStrict(reader, maxBytes);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel.
    }
  }
}

/**
 * Reads an upstream Response body with Content-Length pre-check and streaming byte cap.
 * Returns `null` when `response.body` is absent; throws `StreamBodyExceededError` on overflow.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    const declared = Number.parseInt(contentLength.trim(), 10);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new StreamBodyExceededError();
    }
  }
  if (!response.body) {
    return null;
  }
  return readStreamBytesLimited(response.body, maxBytes);
}

/**
 * Streaming byte-limited reader so chunked requests cannot bypass Content-Length caps.
 */
export async function readLimitedBytes(
  request: Request,
  maxBytes: number,
  tooLargeCode: UserErrorCode,
): Promise<Uint8Array> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const declaredLength = Number.parseInt(contentLengthHeader.trim(), 10);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      throw new CloudApiError(413, tooLargeCode);
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  try {
    return await readStreamBytesLimited(request.body, maxBytes);
  } catch (err) {
    if (err instanceof StreamBodyExceededError) {
      throw new CloudApiError(413, tooLargeCode);
    }
    throw err;
  }
}
