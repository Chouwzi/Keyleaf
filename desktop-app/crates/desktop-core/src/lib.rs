#![forbid(unsafe_code)]

//! OS-agnostic shared Rust core for Keyleaf Desktop (macOS & Windows).
//!
//! Exports the 4-frame `HostLink` contract, base-62 `FractionalIndex`,
//! bundled SQLite FTS5 `StorageSyncEngine`, `PcmInputPort` & RFC 7845 Ogg/Opus
//! `PlaybackEngine`, fail-closed `CredentialVault`, and 4-domain `HostLinkRouter`.

pub mod audio;
pub mod fractional_index;
pub mod host_link;
pub mod router;
pub mod storage;
pub mod vault;

pub use audio::{
    AudioError, CaptureSourceDescriptor, NullPcmInputPort, OggPage, OggPageHeader, OggSeekResult,
    OpusHead, OpusTags, PcmFrame, PcmInputPort, PlaybackEngine, PlaybackSeekOutcome,
    compute_rms_db, is_speech_active, ogg_crc32, seek_ogg_opus,
};
pub use fractional_index::FractionalIndex;
pub use host_link::{
    AbnormalTerminationInfo, AppTheme, BlockDelta, BlockStatus, BlockType, CalloutKind,
    CaptionSource, CaptionTelemetryPayload, CaptureDeltaPatch, CapturePace, CaptureProjection,
    CaptureSourceKind, CaptureSourceOption, CaptureState, CaptureTelemetryPayload, Course,
    DEFAULT_AI_MODEL, DocumentProjection, EndpointConfig, EndpointConfigPatch,
    EndpointHealthResult, ExportMode, FinalReviewDepth, HostCapabilities, HostDomain, HostError,
    HostErrorCode, HostLinkError, HostLinkFrame, HostToWebFrame, IntentOp, IntentOutcome,
    IntentReply, IntentRequest, Lecture, LectureStatus, NoteBlock, NoteSummaryStyle,
    NotebookDeltaPatch, PermissionKind, PermissionStatus, PlaybackDeltaPatch, PlaybackProjection,
    PlaybackTelemetryPayload, QaAppliedEditSummary, QaCitation, QaRole, QaTurn, RefinementPhase,
    RefinementStatus, RunAssistantPayload, SearchHit, SecretPatch, StatePatch, StatePatchBody,
    StatePatchKind, StudioPreferences, StudioPreferencesPatch, TelemetryFrame, VaultDeltaPatch,
    VaultProjection, VaultStatus, WriteOnlySecrets, encode_frame, encode_host_to_web_frame,
    parse_and_validate_frame, parse_and_validate_intent,
};
pub use router::{
    EndpointProbe, HostLinkRouter, OfflineEndpointProbe, TelemetrySink, VecTelemetrySink,
};
pub use storage::{OutboxOp, ReconcileReport, StorageError, StorageSyncEngine};
pub use vault::{
    CredentialVault, InMemorySecretStore, ResolvedSecrets, SECRET_KEY_API_KEY,
    SECRET_KEY_CF_ACCESS_CLIENT_SECRET, SecretStore, SecretStoreError, VaultError, VaultHealth,
};
