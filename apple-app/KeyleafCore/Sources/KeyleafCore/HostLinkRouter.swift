import Foundation

// 4-domain actor HostLinkRouter (`notebook`, `capture`, `playback`, `vault`) routing
// IntentRequest -> (IntentReply, [StatePatch]) with monotonic per-domain generation counters
// and a 15–30 Hz coalesced telemetry throttle (33 ms default for iOS WebKit).

public enum HostLinkMessages: Sendable {
    public static let unsupportedAssistant = "Assistant tools are not available on this device yet."
    public static let vaultCorrupted = "Saved access credentials need to be re-entered."
    public static let enterCourseName = "Enter a course name."
    public static let courseNotFound = "That course could not be found."
    public static let sessionNotFound = "That session could not be found."
    public static let sessionNameRequired = "Enter a session name."
    public static let blockNotFound = "That note block could not be found."
    public static let stopBeforeDeleteCourse = "Stop recording before deleting this course."
    public static let stopBeforeDeleteSession = "Stop recording before deleting this session."
    public static let recordingInProgress = "Recording is already in progress."
    public static let noActiveRecording = "No active recording matches this session."
    public static let allowMicrophone = "Allow microphone access to start recording."
    public static let sourceUnavailable = "Selected audio source is not available."
    public static let captureStartFailed = "Could not start recording on this device."
    public static let captureStopFailed = "Could not stop recording on this device."
    public static let audioNotFound = "Audio for that session could not be found."
    public static let saveNoteFailed = "Could not save that note change."
    public static let insertBlockFailed = "Could not insert note block."
    public static let deleteBlockFailed = "Could not remove note block."
    public static let copyNotesFailed = "Could not copy notes."
    public static let saveNotesFailed = "Could not save notes."
    public static let copied = "Copied"
    public static let saved = "Saved"
    public static let invalidSpeed = "Could not update playback speed."
    public static let enterServerAddress = "Enter a valid server address."
    public static let enterFastNoteMode = "Enter a fast note mode name."
    public static let enterAccessKey = "Enter an access key to test the connection."
    public static let connectionFallback = "Could not reach server. Check the server address or connection."
    public static let invalidRequest = "That request is not valid."
    public static let savePrefsFailed = "Could not save your preferences."
    public static let saveSettingsFailed = "Could not save your settings."

    /// Exhaustive catalog of every user-facing message emitted by `HostLinkRouter`,
    /// verified against `contracts/lexicon/ux-rules.json` (zero jargon, zero emojis).
    public static let all: [String] = [
        unsupportedAssistant,
        vaultCorrupted,
        enterCourseName,
        courseNotFound,
        sessionNotFound,
        sessionNameRequired,
        blockNotFound,
        stopBeforeDeleteCourse,
        stopBeforeDeleteSession,
        recordingInProgress,
        noActiveRecording,
        allowMicrophone,
        sourceUnavailable,
        captureStartFailed,
        captureStopFailed,
        audioNotFound,
        saveNoteFailed,
        insertBlockFailed,
        deleteBlockFailed,
        copyNotesFailed,
        saveNotesFailed,
        copied,
        saved,
        invalidSpeed,
        enterServerAddress,
        enterFastNoteMode,
        enterAccessKey,
        connectionFallback,
        invalidRequest,
        savePrefsFailed,
        saveSettingsFailed,
    ]
}

// ============================================================================
// Capture Input, Playback State, Endpoint Probe & Coalesced Telemetry Seams
// ============================================================================

public enum CapturePortError: Error, Sendable, Equatable {
    case permissionDenied
    case unknownSource(String)
    case internalFailure(String)
}

public protocol CaptureInputPort: Sendable {
    func listSources() -> [CaptureSourceOption]
    func start(sourceId: String) throws
    func stop() throws
}

public final class DefaultCaptureInputPort: CaptureInputPort, @unchecked Sendable {
    private let lock = NSLock()
    private let sources: [CaptureSourceOption]
    private var activeSourceId: String?

    public init(sources: [CaptureSourceOption] = [
        CaptureSourceOption(id: "mic_default", label: "Microphone", kind: .mic),
    ]) {
        self.sources = sources
    }

    public func listSources() -> [CaptureSourceOption] {
        sources
    }

    public func start(sourceId: String) throws {
        guard sources.contains(where: { $0.id == sourceId }) else {
            throw CapturePortError.unknownSource(sourceId)
        }
        lock.withLock { activeSourceId = sourceId }
    }

    public func stop() throws {
        lock.withLock { activeSourceId = nil }
    }

    public var currentSourceId: String? {
        lock.withLock { activeSourceId }
    }
}

public struct PlaybackSeekOutcome: Sendable, Equatable {
    public let lectureId: String
    public let positionMs: UInt64
    public let preRollMs: UInt64
    public let durationMs: UInt64
}

public struct PlaybackStateEngine: Sendable, Equatable {
    public static let minSpeed: Double = 0.5
    public static let maxSpeed: Double = 2.5

    public private(set) var lectureId: String?
    public private(set) var durationMs: UInt64
    public private(set) var positionMs: UInt64
    public private(set) var isPlaying: Bool
    public private(set) var speed: Double
    public private(set) var available: Bool

    public init() {
        self.lectureId = nil
        self.durationMs = 0
        self.positionMs = 0
        self.isPlaying = false
        self.speed = 1.0
        self.available = false
    }

    public mutating func seek(lectureId: String, durationMs: UInt64, positionMs: UInt64) -> PlaybackSeekOutcome {
        let clampedPos = durationMs > 0 ? min(positionMs, durationMs) : positionMs
        let preRollMs = clampedPos >= OggConstants.seekPreRollMs ? (clampedPos - OggConstants.seekPreRollMs) : 0
        self.lectureId = lectureId
        self.durationMs = durationMs
        self.positionMs = preRollMs
        self.isPlaying = true
        self.available = true
        return PlaybackSeekOutcome(
            lectureId: lectureId,
            positionMs: clampedPos,
            preRollMs: preRollMs,
            durationMs: durationMs
        )
    }

    public mutating func togglePlayPause(lectureId: String?, durationMs: UInt64?) {
        let trimmed = lectureId?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let targetId = trimmed, !targetId.isEmpty else {
            stop()
            return
        }
        if self.lectureId == targetId {
            self.isPlaying.toggle()
            self.available = true
        } else {
            self.lectureId = targetId
            self.durationMs = durationMs ?? 0
            self.positionMs = 0
            self.isPlaying = true
            self.available = true
        }
    }

    public mutating func setSpeed(lectureId: String?, speed: Double) throws -> Double {
        guard speed.isFinite, speed > 0.0 else {
            throw HostLinkError.validation("playback speed must be > 0")
        }
        let clamped = min(max(speed, Self.minSpeed), Self.maxSpeed)
        if let id = lectureId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !id.isEmpty,
           self.lectureId == nil {
            self.lectureId = id
        }
        self.speed = clamped
        return clamped
    }

    public mutating func stop() {
        self.lectureId = nil
        self.durationMs = 0
        self.positionMs = 0
        self.isPlaying = false
        self.available = false
    }

    public func projection(fallbackAvailable: Bool) -> PlaybackProjection {
        PlaybackProjection(
            lectureId: lectureId,
            durationMs: durationMs,
            isPlaying: isPlaying,
            speed: speed,
            available: available || fallbackAvailable
        )
    }

    public func telemetry() -> PlaybackTelemetryPayload {
        PlaybackTelemetryPayload(
            lectureId: lectureId,
            positionMs: positionMs,
            durationMs: durationMs,
            isPlaying: isPlaying,
            speed: speed
        )
    }
}

public protocol EndpointProbe: Sendable {
    func probe(config: EndpointConfig, secrets: ResolvedSecrets) -> EndpointHealthResult
}

public struct OfflineEndpointProbe: EndpointProbe, Sendable {
    public init() {}

    public func probe(config: EndpointConfig, secrets: ResolvedSecrets) -> EndpointHealthResult {
        let baseUrl = config.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let validScheme = baseUrl.hasPrefix("https://") || baseUrl.hasPrefix("http://")
        let hasHost: Bool
        if validScheme, let range = baseUrl.range(of: "://") {
            let rest = String(baseUrl[range.upperBound...])
            hasHost = !rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !rest.hasPrefix("/")
        } else {
            hasHost = false
        }
        if !hasHost {
            return EndpointHealthResult(
                ok: false,
                latencyMs: 0,
                model: config.liveModel,
                error: .value(HostLinkMessages.enterServerAddress)
            )
        }
        if config.liveModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return EndpointHealthResult(
                ok: false,
                latencyMs: 0,
                model: "",
                error: .value(HostLinkMessages.enterFastNoteMode)
            )
        }
        if secrets.apiKey.map({ $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) ?? true {
            return EndpointHealthResult(
                ok: false,
                latencyMs: 0,
                model: config.liveModel,
                error: .value(HostLinkMessages.enterAccessKey)
            )
        }
        return EndpointHealthResult(
            ok: true,
            latencyMs: 0,
            model: config.liveModel,
            error: .null
        )
    }
}

public protocol TelemetrySink: Sendable {
    func emit(_ frame: TelemetryFrame)
}

public final class RecordingTelemetrySink: TelemetrySink, @unchecked Sendable {
    private let lock = NSLock()
    private var _frames: [TelemetryFrame] = []

    public init() {}

    public func emit(_ frame: TelemetryFrame) {
        lock.withLock { _frames.append(frame) }
    }

    public var frames: [TelemetryFrame] {
        lock.withLock { _frames }
    }

    public func drain() -> [TelemetryFrame] {
        lock.withLock {
            let copy = _frames
            _frames.removeAll()
            return copy
        }
    }
}

/// Lossy 15–30 Hz coalesced telemetry throttle tailored for iOS WKWebView (`minIntervalMs = 33` ms default).
/// Coalesces rapid `capture` and `playback` frames latest-wins per kind while ensuring distinct
/// caption lines are flushed rather than silently overwritten.
public struct TelemetryCoalescer: Sendable {
    public static let defaultMinIntervalMs: Int64 = 33 // ~30 Hz ceiling

    public let minIntervalMs: Int64
    private var lastEmittedMs: [TelemetryKind: Int64] = [:]
    private var pending: [TelemetryKind: TelemetryFrame] = [:]

    public init(minIntervalMs: Int64 = defaultMinIntervalMs) {
        self.minIntervalMs = max(0, minIntervalMs)
    }

    public mutating func submit(_ frame: TelemetryFrame, nowMs: Int64) -> [TelemetryFrame] {
        let kind = frame.kind
        var emitted: [TelemetryFrame] = []

        // If a new distinct caption line arrives while an older caption line is buffered,
        // flush the older line first so completed captions are never dropped.
        if case .caption(let incoming) = frame,
           case .caption(let buffered) = pending[.caption] {
            let sameLine = incoming.lineId != .omitted
                && incoming.lineId != .null
                && incoming.lineId == buffered.lineId
            if !sameLine {
                emitted.append(.caption(buffered))
                pending.removeValue(forKey: .caption)
                lastEmittedMs[.caption] = nowMs
            }
        }

        if let last = lastEmittedMs[kind], nowMs - last < minIntervalMs {
            pending[kind] = frame
            return emitted
        }

        lastEmittedMs[kind] = nowMs
        pending.removeValue(forKey: kind)
        emitted.append(frame)
        return emitted
    }

    public mutating func flush(nowMs: Int64, force: Bool = false) -> [TelemetryFrame] {
        let orderedKinds: [TelemetryKind] = [.capture, .playback, .caption]
        var emitted: [TelemetryFrame] = []
        for kind in orderedKinds {
            guard let frame = pending[kind] else { continue }
            if force || lastEmittedMs[kind].map({ nowMs - $0 >= minIntervalMs }) ?? true {
                pending.removeValue(forKey: kind)
                lastEmittedMs[kind] = nowMs
                emitted.append(frame)
            }
        }
        return emitted
    }
}

// ============================================================================
// 4-Domain Swift 6 Actor HostLinkRouter
// ============================================================================

public actor HostLinkRouter {
    public static let noiseFloorDb: Double = -96.0
    public static let maxInboundFrameBytes: Int = 1_048_576 // 1 MiB ceiling for Web -> Host intents

    public let storage: KeyleafSQLiteStore
    public let vault: KeychainVault
    private let capturePort: any CaptureInputPort
    private let endpointProbe: any EndpointProbe
    private let capabilities: HostCapabilities
    private let clock: @Sendable () -> Int64
    private var telemetryCoalescer: TelemetryCoalescer
    private var telemetrySink: (any TelemetrySink)?

    private var playback = PlaybackStateEngine()
    private var notebookGen: UInt64 = 0
    private var captureGen: UInt64 = 0
    private var playbackGen: UInt64 = 0
    private var vaultGen: UInt64 = 0

    private var activeCourseId: String?
    private var activeLectureId: String?
    private var captureLectureId: String?
    private var captureState: CaptureState = .idle
    private var activeSourceId: String
    private var pendingChunks: UInt32 = 0
    private var isSilenced: Bool = false
    private var captureElapsedMs: UInt64 = 0
    private var captureRmsDb: Double = HostLinkRouter.noiseFloorDb
    private var captureSpeechActive: Bool = false
    private var permissions = PermissionStatus()
    private var lastAbnormalTermination: AbnormalTerminationInfo?
    private var idSeq: UInt64 = 0

    public init(
        storage: KeyleafSQLiteStore,
        vault: KeychainVault,
        capturePort: any CaptureInputPort = DefaultCaptureInputPort(),
        capabilities: HostCapabilities = .defaultValue,
        endpointProbe: any EndpointProbe = OfflineEndpointProbe(),
        telemetryMinIntervalMs: Int64 = TelemetryCoalescer.defaultMinIntervalMs,
        telemetrySink: (any TelemetrySink)? = nil,
        clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) }
    ) {
        self.storage = storage
        self.vault = vault
        self.capturePort = capturePort
        self.capabilities = capabilities
        self.endpointProbe = endpointProbe
        self.telemetryCoalescer = TelemetryCoalescer(minIntervalMs: telemetryMinIntervalMs)
        self.telemetrySink = telemetrySink
        self.clock = clock
        self.activeSourceId = capturePort.listSources().first?.id ?? "mic_default"
    }

    public func setPermissions(_ permissions: PermissionStatus) {
        self.permissions = permissions
    }

    public func setLastAbnormalTermination(_ info: AbnormalTerminationInfo?) {
        self.lastAbnormalTermination = info
    }

    public func setTelemetrySink(_ sink: (any TelemetrySink)?) {
        self.telemetrySink = sink
    }

    public func currentGeneration(for domain: HostDomain) -> UInt64 {
        switch domain {
        case .notebook: return notebookGen
        case .capture: return captureGen
        case .playback: return playbackGen
        case .vault: return vaultGen
        }
    }

    /// Parses and strictly validates raw JSON into an `IntentRequest`, then dispatches it.
    public func handleRawJSON(_ rawJSON: String) throws -> (IntentReply, [StatePatch]) {
        guard rawJSON.utf8.count <= Self.maxInboundFrameBytes else {
            throw HostLinkError.validation("inbound HostLink frame exceeds \(Self.maxInboundFrameBytes) byte limit")
        }
        let req = try HostLinkCodec.parseIntent(rawJSON)
        return handleIntent(req)
    }

    /// Routes a validated `IntentRequest` across the 4 domains (`notebook`, `capture`,
    /// `playback`, `vault`), returning a correlated `IntentReply` and ordered `StatePatch`es.
    public func handleIntent(_ request: IntentRequest) -> (IntentReply, [StatePatch]) {
        do {
            try request.validate()
        } catch {
            return (
                IntentReply.error(request.intentId, code: .validationError, userMessage: HostLinkMessages.invalidRequest),
                []
            )
        }

        let intentId = request.intentId
        switch request.op {
        case .notebookReady:
            return handleNotebookReady(intentId)
        case .notebookSelectCourse(let p):
            return handleNotebookSelectCourse(intentId, courseId: p.courseId)
        case .notebookSaveCourse(let p):
            return handleNotebookSaveCourse(intentId, payload: p)
        case .notebookDeleteCourse(let p):
            return handleNotebookDeleteCourse(intentId, courseId: p.courseId)
        case .notebookSelectLecture(let p):
            return handleNotebookSelectLecture(intentId, lectureId: p.lectureId)
        case .notebookDeleteLecture(let p):
            return handleNotebookDeleteLecture(intentId, lectureId: p.lectureId)
        case .notebookRenameLecture(let p):
            return handleNotebookRenameLecture(intentId, lectureId: p.lectureId, title: p.title)
        case .notebookEditBlock(let p):
            return handleNotebookEditBlock(intentId, payload: p)
        case .notebookCreateBlock(let p):
            return handleNotebookCreateBlock(intentId, payload: p)
        case .notebookDeleteBlock(let p):
            return handleNotebookDeleteBlock(intentId, payload: p)
        case .notebookSearch(let p):
            return handleNotebookSearch(intentId, query: p.query)
        case .notebookSearchTasks:
            do {
                let hits = try storage.searchTaskBlocks(limit: 200)
                return (IntentReply.ok(intentId, data: .object(["hits": encodeToJSONValue(hits) ?? .array([])])), [])
            } catch {
                return (IntentReply.error(intentId, code: .internalError, userMessage: "Could not search for tasks"), [])
            }
        case .notebookExportMarkdown(let p):
            return handleNotebookExportMarkdown(intentId, lectureId: p.lectureId, mode: p.mode)
        case .notebookSaveAnchor(let p):
            return handleNotebookSaveAnchor(intentId, lectureId: p.lectureId, blockId: p.blockId)
        case .notebookRunAssistant:
            return (
                IntentReply.error(
                    intentId,
                    code: .unsupportedCapability,
                    userMessage: HostLinkMessages.unsupportedAssistant
                ),
                []
            )

        case .captureStart(let p):
            return handleCaptureStart(intentId, payload: p)
        case .capturePause(let p):
            return handleCapturePause(intentId, lectureId: p.lectureId)
        case .captureResume(let p):
            return handleCaptureResume(intentId, lectureId: p.lectureId)
        case .captureStop(let p):
            return handleCaptureStop(intentId, lectureId: p.lectureId)
        case .captureSelectSource(let p):
            return handleCaptureSelectSource(intentId, sourceId: p.sourceId)
        case .captureRequestPermissions:
            return (IntentReply.ok(intentId), [makeCaptureReset()])

        case .playbackSeek(let p):
            return handlePlaybackSeek(intentId, lectureId: p.lectureId, positionMs: p.positionMs)
        case .playbackTogglePlayPause(let p):
            return handlePlaybackToggle(intentId, lectureId: p.lectureId.flattenedValue)
        case .playbackSetSpeed(let p):
            return handlePlaybackSetSpeed(intentId, lectureId: p.lectureId.flattenedValue, speed: p.speed)

        case .vaultSetTheme(let p):
            return handleVaultSetTheme(intentId, theme: p.theme)
        case .vaultUpdatePreferences(let p):
            return handleVaultUpdatePreferences(intentId, patch: p)
        case .vaultUpdateEndpoint(let p):
            return handleVaultUpdateEndpoint(intentId, payload: p)
        case .vaultTestEndpoint(let p):
            return handleVaultTestEndpoint(intentId, payload: p)
        case .vaultReset:
            return handleVaultReset(intentId)
        }
    }

    // ========================================================================
    // High-Frequency 15–30 Hz Coalesced Telemetry Publishing
    // ========================================================================

    @discardableResult
    public func publishTelemetry(_ frame: TelemetryFrame) -> [TelemetryFrame] {
        let now = clock()
        let emitted = telemetryCoalescer.submit(frame, nowMs: now)
        if let sink = telemetrySink {
            for f in emitted { sink.emit(f) }
        }
        return emitted
    }

    @discardableResult
    public func flushPendingTelemetry(force: Bool = false) -> [TelemetryFrame] {
        let now = clock()
        let emitted = telemetryCoalescer.flush(nowMs: now, force: force)
        if let sink = telemetrySink {
            for f in emitted { sink.emit(f) }
        }
        return emitted
    }

    public func buildCaptureTelemetry() -> TelemetryFrame {
        .capture(
            CaptureTelemetryPayload(
                lectureId: captureLectureId,
                captureState: captureState,
                elapsedMs: captureElapsedMs,
                rmsDb: captureRmsDb,
                pendingChunks: pendingChunks,
                isSilenced: isSilenced,
                isSpeechActive: captureSpeechActive
            )
        )
    }

    public func buildPlaybackTelemetry() -> TelemetryFrame {
        .playback(playback.telemetry())
    }

    // ========================================================================
    // Domain Projections & Monotonic Generation Helpers
    // ========================================================================

    private func nextGeneration(for domain: HostDomain) -> UInt64 {
        switch domain {
        case .notebook:
            notebookGen += 1
            return notebookGen
        case .capture:
            captureGen += 1
            return captureGen
        case .playback:
            playbackGen += 1
            return playbackGen
        case .vault:
            vaultGen += 1
            return vaultGen
        }
    }

    private func nextEntityId(prefix: String) -> String {
        idSeq += 1
        return "\(prefix)_\(clock())_\(idSeq)"
    }

    private func isCapturingLecture(_ lectureId: String) -> Bool {
        captureState != .idle && captureLectureId == lectureId
    }

    public func buildDocumentProjection() -> DocumentProjection {
        let courses = (try? storage.listCourses()) ?? []
        let resolvedCourseId: String?
        if let saved = activeCourseId, courses.contains(where: { $0.id == saved }) {
            resolvedCourseId = saved
        } else {
            resolvedCourseId = courses.first?.id
        }
        activeCourseId = resolvedCourseId

        let lectures = (try? storage.listLectures(courseId: nil)) ?? []
        let resolvedLectureId: String?
        if let saved = activeLectureId, lectures.contains(where: { $0.id == saved }) {
            resolvedLectureId = saved
        } else if let cid = resolvedCourseId {
            resolvedLectureId = lectures.first(where: { $0.courseId == cid })?.id
        } else {
            resolvedLectureId = nil
        }
        activeLectureId = resolvedLectureId

        let blocks: [NoteBlock]
        let revision: UInt64
        if let lid = resolvedLectureId {
            revision = (try? storage.getLecture(lid))?.1 ?? 0
            blocks = (try? storage.listBlocks(lectureId: lid, includeReplacementHistory: true)) ?? []
        } else {
            revision = 0
            blocks = []
        }

        return DocumentProjection(
            courses: courses,
            activeCourseId: resolvedCourseId,
            lectures: lectures,
            activeLectureId: resolvedLectureId,
            blocks: blocks,
            revision: revision,
            qaTurns: [],
            refinement: .idle(lectureId: resolvedLectureId)
        )
    }

    public func buildCaptureProjection() -> CaptureProjection {
        var sources = capturePort.listSources()
        if sources.isEmpty {
            sources = [CaptureSourceOption(id: activeSourceId, label: "Microphone", kind: .mic)]
        }
        let termPatch: NullablePatch<AbnormalTerminationInfo> = lastAbnormalTermination.map { .value($0) } ?? .omitted
        return CaptureProjection(
            lectureId: captureLectureId,
            captureState: captureState,
            activeSourceId: activeSourceId,
            captureSources: sources,
            pendingChunks: pendingChunks,
            isSilenced: isSilenced,
            permissions: permissions,
            lastAbnormalTermination: termPatch
        )
    }

    public func buildPlaybackProjection() -> PlaybackProjection {
        let fallbackAvailable: Bool
        if let lid = activeLectureId,
           let (lecture, _) = try? storage.getLecture(lid) {
            fallbackAvailable = !lecture.audioPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        } else {
            fallbackAvailable = false
        }
        return playback.projection(fallbackAvailable: fallbackAvailable)
    }

    public func buildVaultProjection(health: VaultHealth? = nil) -> VaultProjection {
        let effectiveHealth = health ?? vault.health()
        let (theme, endpoint) = (try? storage.getThemeAndEndpoint()) ?? (.light, .defaultValue)
        let prefs = (try? storage.getPreferences()) ?? .defaultValue
        return vault.project(
            health: effectiveHealth,
            theme: theme,
            endpoint: endpoint,
            preferences: prefs,
            capabilities: capabilities
        )
    }

    private func makeNotebookReset() -> StatePatch {
        let projection = buildDocumentProjection()
        let gen = nextGeneration(for: .notebook)
        return StatePatch(generation: gen, revision: projection.revision, body: .notebookReset(projection))
    }

    private func makeCaptureReset() -> StatePatch {
        let projection = buildCaptureProjection()
        let gen = nextGeneration(for: .capture)
        return StatePatch(generation: gen, revision: nil, body: .captureReset(projection))
    }

    private func makePlaybackReset() -> StatePatch {
        let projection = buildPlaybackProjection()
        let gen = nextGeneration(for: .playback)
        return StatePatch(generation: gen, revision: nil, body: .playbackReset(projection))
    }

    private func makeVaultReset(health: VaultHealth? = nil) -> StatePatch {
        let projection = buildVaultProjection(health: health)
        let gen = nextGeneration(for: .vault)
        return StatePatch(generation: gen, revision: nil, body: .vaultReset(projection))
    }

    // ========================================================================
    // Notebook Handlers
    // ========================================================================

    private func handleNotebookReady(_ intentId: String) -> (IntentReply, [StatePatch]) {
        let patches = [
            makeNotebookReset(),
            makeCaptureReset(),
            makePlaybackReset(),
            makeVaultReset(),
        ]
        return (IntentReply.ok(intentId), patches)
    }

    private func handleNotebookSelectCourse(_ intentId: String, courseId: String) -> (IntentReply, [StatePatch]) {
        do {
            guard try storage.getCourse(courseId) != nil else {
                return (IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.courseNotFound), [])
            }
            activeCourseId = courseId
            activeLectureId = (try? storage.listLectures(courseId: courseId))?.first?.id
            return (IntentReply.ok(intentId), [makeNotebookReset(), makePlaybackReset()])
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed), [])
        }
    }

    private func handleNotebookSaveCourse(_ intentId: String, payload: SaveCoursePayload) -> (IntentReply, [StatePatch]) {
        let title = payload.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            return (IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.enterCourseName), [])
        }
        if (try? storage.hasOutboxOp(intentId)) == true {
            return (IntentReply.ok(intentId), [])
        }

        let now = clock()
        let trimmedColor = payload.colorHex.trimmingCharacters(in: .whitespacesAndNewlines)
        let colorHex = trimmedColor.isEmpty ? "#2563EB" : trimmedColor
        let glossaryHint = payload.glossaryHint?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let existingId = payload.id.flattenedValue?.trimmingCharacters(in: .whitespacesAndNewlines)

        let course: Course
        let isNew: Bool
        if let id = existingId, !id.isEmpty {
            let createdAt = (try? storage.getCourse(id))?.createdAt ?? now
            course = Course(
                id: id,
                title: title,
                colorHex: colorHex,
                glossaryHint: glossaryHint,
                createdAt: createdAt,
                updatedAt: now
            )
            isNew = false
        } else {
            let id = nextEntityId(prefix: "c")
            course = Course(
                id: id,
                title: title,
                colorHex: colorHex,
                glossaryHint: glossaryHint,
                createdAt: now,
                updatedAt: now
            )
            isNew = true
        }

        do {
            try storage.upsertCourse(course)
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed), [])
        }

        let opPayload = (try? HostLinkCodec.encodeValue(course)) ?? "{}"
        _ = try? storage.recordOutboxOp(
            clientOpId: intentId,
            domain: .notebook,
            op: "notebook.saveCourse",
            payloadJSON: opPayload,
            createdAt: now
        )

        if isNew {
            activeCourseId = course.id
            activeLectureId = nil
        }

        return (
            IntentReply.ok(intentId, data: .object(["courseId": .string(course.id)])),
            [makeNotebookReset()]
        )
    }

    private func handleNotebookDeleteCourse(_ intentId: String, courseId: String) -> (IntentReply, [StatePatch]) {
        if (try? storage.hasOutboxOp(intentId)) == true {
            return (IntentReply.ok(intentId), [])
        }
        let lectures = (try? storage.listLectures(courseId: courseId)) ?? []
        if lectures.contains(where: { isCapturingLecture($0.id) }) {
            return (
                IntentReply.error(intentId, code: .conflict, userMessage: HostLinkMessages.stopBeforeDeleteCourse),
                [makeNotebookReset()]
            )
        }
        var stoppedPlayback = false
        if let playingId = playback.lectureId, lectures.contains(where: { $0.id == playingId }) {
            playback.stop()
            stoppedPlayback = true
        }
        do {
            _ = try storage.deleteCourse(courseId)
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed), [])
        }
        let now = clock()
        let opPayload = (try? HostLinkCodec.encodeValue(["courseId": courseId])) ?? "{}"
        _ = try? storage.recordOutboxOp(
            clientOpId: intentId,
            domain: .notebook,
            op: "notebook.deleteCourse",
            payloadJSON: opPayload,
            createdAt: now
        )
        if activeCourseId == courseId {
            activeCourseId = nil
            activeLectureId = nil
        }
        var patches = [makeNotebookReset()]
        if stoppedPlayback {
            patches.append(makePlaybackReset())
        }
        return (IntentReply.ok(intentId), patches)
    }

    private func handleNotebookSelectLecture(_ intentId: String, lectureId: String) -> (IntentReply, [StatePatch]) {
        do {
            guard let (lecture, _) = try storage.getLecture(lectureId) else {
                return (IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.sessionNotFound), [])
            }
            activeCourseId = lecture.courseId
            activeLectureId = lecture.id
            return (IntentReply.ok(intentId), [makeNotebookReset(), makePlaybackReset()])
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed), [])
        }
    }

    private func handleNotebookDeleteLecture(_ intentId: String, lectureId: String) -> (IntentReply, [StatePatch]) {
        if (try? storage.hasOutboxOp(intentId)) == true {
            return (IntentReply.ok(intentId), [])
        }
        if isCapturingLecture(lectureId) {
            return (
                IntentReply.error(intentId, code: .conflict, userMessage: HostLinkMessages.stopBeforeDeleteSession),
                [makeNotebookReset()]
            )
        }
        var stoppedPlayback = false
        if playback.lectureId == lectureId {
            playback.stop()
            stoppedPlayback = true
        }
        do {
            _ = try storage.deleteLecture(lectureId)
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed), [])
        }
        let now = clock()
        let opPayload = (try? HostLinkCodec.encodeValue(["lectureId": lectureId])) ?? "{}"
        _ = try? storage.recordOutboxOp(
            clientOpId: intentId,
            domain: .notebook,
            op: "notebook.deleteLecture",
            payloadJSON: opPayload,
            createdAt: now
        )
        if activeLectureId == lectureId {
            activeLectureId = nil
        }
        var patches = [makeNotebookReset()]
        if stoppedPlayback {
            patches.append(makePlaybackReset())
        }
        return (IntentReply.ok(intentId), patches)
    }

    private func handleNotebookCreateBlock(_ intentId: String, payload: CreateBlockPayload) -> (IntentReply, [StatePatch]) {
        if (try? storage.hasOutboxOp(intentId)) == true {
            return (IntentReply.ok(intentId), [])
        }
        let blockId = nextEntityId(prefix: "b")
        let afterBlockId = payload.afterBlockId.flattenedValue
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
        let codeLang = payload.codeLang.flattenedValue
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { trimmed in
                (trimmed.isEmpty || trimmed.caseInsensitiveCompare("plaintext") == .orderedSame) ? nil : trimmed
            }
        let elapsed = captureLectureId == payload.lectureId ? captureElapsedMs : 0
        let now = clock()

        do {
            let (block, newRev) = try storage.createBlockLocal(
                lectureId: payload.lectureId,
                blockId: blockId,
                afterBlockId: afterBlockId,
                blockType: payload.type,
                contentMd: payload.contentMd,
                codeLang: codeLang,
                calloutKind: payload.calloutKind.flattenedValue,
                audioStartMs: elapsed,
                audioEndMs: elapsed,
                nowMs: now
            )
            let opPayload = (try? HostLinkCodec.encodeValue(block)) ?? "{}"
            _ = try? storage.recordOutboxOp(
                clientOpId: intentId,
                domain: .notebook,
                op: "notebook.createBlock",
                payloadJSON: opPayload,
                createdAt: now
            )
            let afterPatch: NullablePatch<String> = afterBlockId.map { .value($0) } ?? .null
            let delta = NotebookDeltaPatch(
                lectureId: payload.lectureId,
                revision: newRev,
                mutations: [.insert(block: block, afterBlockId: afterPatch)]
            )
            let patch = StatePatch(
                generation: currentGeneration(for: .notebook),
                revision: newRev,
                body: .notebookDelta(delta)
            )
            return (
                IntentReply.ok(
                    intentId,
                    data: .object(["blockId": .string(block.id), "revision": .integer(clampUInt64ToInt64(newRev))])
                ),
                [patch]
            )
        } catch SQLiteStoreError.notFound {
            return (
                IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.sessionNotFound),
                [makeNotebookReset()]
            )
        } catch SQLiteStoreError.conflict, SQLiteStoreError.sortKeyExhausted {
            return (
                IntentReply.error(intentId, code: .conflict, userMessage: HostLinkMessages.insertBlockFailed),
                [makeNotebookReset()]
            )
        } catch {
            return (
                IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.insertBlockFailed),
                []
            )
        }
    }

    private func handleNotebookRenameLecture(_ intentId: String, lectureId: String, title: String) -> (IntentReply, [StatePatch]) {
        if (try? storage.hasOutboxOp(intentId)) == true {
            return (IntentReply.ok(intentId), [])
        }
        let collapsed = title
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
        let trimmed = String(collapsed.prefix(120))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return (
                IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.sessionNameRequired),
                [makeNotebookReset()]
            )
        }
        let now = clock()
        do {
            guard try storage.renameLecture(lectureId, title: trimmed) else {
                return (
                    IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.sessionNotFound),
                    [makeNotebookReset()]
                )
            }
        } catch {
            return (
                IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed),
                []
            )
        }
        let opPayload = (try? HostLinkCodec.encodeValue(["lectureId": lectureId, "title": trimmed])) ?? "{}"
        _ = try? storage.recordOutboxOp(
            clientOpId: intentId,
            domain: .notebook,
            op: "notebook.renameLecture",
            payloadJSON: opPayload,
            createdAt: now
        )
        return (IntentReply.ok(intentId), [makeNotebookReset()])
    }

    private func handleNotebookEditBlock(_ intentId: String, payload: EditBlockPayload) -> (IntentReply, [StatePatch]) {
        if (try? storage.hasOutboxOp(intentId)) == true {
            return (IntentReply.ok(intentId), [])
        }
        let now = clock()
        do {
            let (updated, newRev) = try storage.editBlockLocal(
                lectureId: payload.lectureId,
                blockId: payload.blockId,
                newType: payload.type.flattenedValue,
                contentMd: payload.contentMd,
                codeLangPatch: payload.codeLang,
                nowMs: now
            )
            let opPayload = (try? HostLinkCodec.encodeValue(updated)) ?? "{}"
            _ = try? storage.recordOutboxOp(
                clientOpId: intentId,
                domain: .notebook,
                op: "notebook.editBlock",
                payloadJSON: opPayload,
                createdAt: now
            )
            let delta = NotebookDeltaPatch(
                lectureId: payload.lectureId,
                revision: newRev,
                mutations: [.update(block: updated)]
            )
            let patch = StatePatch(
                generation: currentGeneration(for: .notebook),
                revision: newRev,
                body: .notebookDelta(delta)
            )
            return (
                IntentReply.ok(intentId, data: .object(["revision": .integer(clampUInt64ToInt64(newRev))])),
                [patch]
            )
        } catch SQLiteStoreError.notFound {
            return (
                IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.blockNotFound),
                [makeNotebookReset()]
            )
        } catch {
            return (
                IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed),
                []
            )
        }
    }

    private func handleNotebookDeleteBlock(_ intentId: String, payload: DeleteBlockPayload) -> (IntentReply, [StatePatch]) {
        if (try? storage.hasOutboxOp(intentId)) == true {
            return (IntentReply.ok(intentId), [])
        }
        let now = clock()
        do {
            let newRev = try storage.deleteBlockLocal(
                lectureId: payload.lectureId,
                blockId: payload.blockId,
                nowMs: now
            )
            let opPayload = (try? HostLinkCodec.encodeValue([
                "lectureId": payload.lectureId,
                "blockId": payload.blockId,
            ])) ?? "{}"
            _ = try? storage.recordOutboxOp(
                clientOpId: intentId,
                domain: .notebook,
                op: "notebook.deleteBlock",
                payloadJSON: opPayload,
                createdAt: now
            )
            let delta = NotebookDeltaPatch(
                lectureId: payload.lectureId,
                revision: newRev,
                mutations: [.retract(blockId: payload.blockId)]
            )
            let patch = StatePatch(
                generation: currentGeneration(for: .notebook),
                revision: newRev,
                body: .notebookDelta(delta)
            )
            return (
                IntentReply.ok(intentId, data: .object(["revision": .integer(clampUInt64ToInt64(newRev))])),
                [patch]
            )
        } catch SQLiteStoreError.notFound {
            return (
                IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.blockNotFound),
                [makeNotebookReset()]
            )
        } catch {
            return (
                IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.deleteBlockFailed),
                []
            )
        }
    }

    private func handleNotebookSearch(_ intentId: String, query: String) -> (IntentReply, [StatePatch]) {
        let hits = (try? storage.searchBlocks(rawQuery: query, limit: 40)) ?? []
        let delta = NotebookDeltaPatch(searchQuery: query, searchHits: hits)
        let patch = StatePatch(
            generation: currentGeneration(for: .notebook),
            revision: nil,
            body: .notebookDelta(delta)
        )
        let hitsJSON = encodeToJSONValue(hits) ?? .array([])
        return (
            IntentReply.ok(intentId, data: .object(["query": .string(query), "hits": hitsJSON])),
            [patch]
        )
    }

    private func handleNotebookExportMarkdown(
        _ intentId: String,
        lectureId: String,
        mode: ExportMode
    ) -> (IntentReply, [StatePatch]) {
        do {
            let (title, content) = try storage.exportLectureMarkdown(lectureId: lectureId)
            let msg = mode == .clipboard ? HostLinkMessages.copied : HostLinkMessages.saved
            return (
                IntentReply.ok(
                    intentId,
                    data: .object([
                        "ok": .bool(true),
                        "mode": .string(mode.rawValue),
                        "title": .string(title),
                        "content": .string(content),
                        "message": .string(msg),
                    ])
                ),
                []
            )
        } catch {
            let msg = mode == .clipboard ? HostLinkMessages.copyNotesFailed : HostLinkMessages.saveNotesFailed
            return (IntentReply.error(intentId, code: .notFound, userMessage: msg), [])
        }
    }

    private func handleNotebookSaveAnchor(
        _ intentId: String,
        lectureId: String,
        blockId: String?
    ) -> (IntentReply, [StatePatch]) {
        do {
            let updated = try storage.saveAnchor(lectureId: lectureId, blockId: blockId)
            if updated {
                return (IntentReply.ok(intentId), [])
            }
            return (IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.sessionNotFound), [])
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveNoteFailed), [])
        }
    }

    // ========================================================================
    // Capture Handlers
    // ========================================================================

    private func handleCaptureStart(_ intentId: String, payload: CaptureStartPayload) -> (IntentReply, [StatePatch]) {
        if captureState != .idle {
            return (
                IntentReply.error(intentId, code: .conflict, userMessage: HostLinkMessages.recordingInProgress),
                [makeCaptureReset(), makeNotebookReset()]
            )
        }
        guard (try? storage.getCourse(payload.courseId)) != nil else {
            return (IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.courseNotFound), [])
        }
        let sources = capturePort.listSources()
        let selectedSource: String
        if let requested = payload.sourceId.flattenedValue?.trimmingCharacters(in: .whitespacesAndNewlines),
           !requested.isEmpty {
            selectedSource = requested
        } else {
            selectedSource = activeSourceId
        }
        guard sources.contains(where: { $0.id == selectedSource }) else {
            return (IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.sourceUnavailable), [])
        }
        guard permissions.microphoneGranted else {
            return (
                IntentReply.error(intentId, code: .permissionDenied, userMessage: HostLinkMessages.allowMicrophone),
                [makeCaptureReset()]
            )
        }

        do {
            try capturePort.start(sourceId: selectedSource)
        } catch CapturePortError.permissionDenied {
            permissions.microphoneGranted = false
            return (
                IntentReply.error(intentId, code: .permissionDenied, userMessage: HostLinkMessages.allowMicrophone),
                [makeCaptureReset()]
            )
        } catch CapturePortError.unknownSource {
            return (
                IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.sourceUnavailable),
                [makeCaptureReset()]
            )
        } catch {
            return (
                IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.captureStartFailed),
                [makeCaptureReset()]
            )
        }

        activeSourceId = selectedSource
        playback.stop()

        let now = clock()
        let lectureId = nextEntityId(prefix: "l")
        let titleCandidate = payload.title.flattenedValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = (titleCandidate?.isEmpty == false) ? titleCandidate! : "Untitled Lecture"
        let lecture = Lecture(
            id: lectureId,
            courseId: payload.courseId,
            title: title,
            startedAt: now,
            endedAt: nil,
            durationMs: 0,
            audioPath: "recordings/\(lectureId).ogg",
            status: .recording
        )
        do {
            try storage.upsertLecture(lecture)
        } catch {
            _ = try? capturePort.stop()
            return (
                IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.captureStartFailed),
                [makeCaptureReset()]
            )
        }

        activeCourseId = payload.courseId
        activeLectureId = lectureId
        captureLectureId = lectureId
        captureState = .recording
        captureElapsedMs = 0
        captureRmsDb = Self.noiseFloorDb
        captureSpeechActive = false

        let patches = [makePlaybackReset(), makeCaptureReset(), makeNotebookReset()]
        return (IntentReply.ok(intentId, data: .object(["lectureId": .string(lectureId)])), patches)
    }

    private func handleCapturePause(_ intentId: String, lectureId: String) -> (IntentReply, [StatePatch]) {
        guard captureState == .recording, captureLectureId == lectureId else {
            return (IntentReply.error(intentId, code: .conflict, userMessage: HostLinkMessages.noActiveRecording), [])
        }
        captureState = .paused
        _ = try? storage.updateLectureStatus(
            lectureId: lectureId,
            status: .paused,
            endedAt: nil,
            durationMs: captureElapsedMs
        )
        return (IntentReply.ok(intentId), [makeCaptureReset(), makeNotebookReset()])
    }

    private func handleCaptureResume(_ intentId: String, lectureId: String) -> (IntentReply, [StatePatch]) {
        guard captureState == .paused, captureLectureId == lectureId else {
            return (IntentReply.error(intentId, code: .conflict, userMessage: HostLinkMessages.noActiveRecording), [])
        }
        captureState = .recording
        _ = try? storage.updateLectureStatus(
            lectureId: lectureId,
            status: .recording,
            endedAt: nil,
            durationMs: captureElapsedMs
        )
        return (IntentReply.ok(intentId), [makeCaptureReset(), makeNotebookReset()])
    }

    private func handleCaptureStop(_ intentId: String, lectureId: String) -> (IntentReply, [StatePatch]) {
        guard isCapturingLecture(lectureId) else {
            return (IntentReply.error(intentId, code: .conflict, userMessage: HostLinkMessages.noActiveRecording), [])
        }
        do {
            try capturePort.stop()
        } catch {
            return (
                IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.captureStopFailed),
                [makeCaptureReset()]
            )
        }
        let now = clock()
        _ = try? storage.updateLectureStatus(
            lectureId: lectureId,
            status: .completed,
            endedAt: now,
            durationMs: captureElapsedMs
        )
        captureState = .idle
        captureLectureId = nil
        captureSpeechActive = false
        captureRmsDb = Self.noiseFloorDb
        _ = flushPendingTelemetry(force: true)

        return (
            IntentReply.ok(intentId),
            [makeCaptureReset(), makeNotebookReset(), makePlaybackReset()]
        )
    }

    private func handleCaptureSelectSource(_ intentId: String, sourceId: String) -> (IntentReply, [StatePatch]) {
        let sources = capturePort.listSources()
        guard sources.contains(where: { $0.id == sourceId }) else {
            return (IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.sourceUnavailable), [])
        }
        activeSourceId = sourceId
        let delta = CaptureDeltaPatch(activeSourceId: sourceId)
        let patch = StatePatch(
            generation: currentGeneration(for: .capture),
            revision: nil,
            body: .captureDelta(delta)
        )
        return (IntentReply.ok(intentId), [patch])
    }

    // ========================================================================
    // Playback Handlers
    // ========================================================================

    private func handlePlaybackSeek(
        _ intentId: String,
        lectureId: String,
        positionMs: UInt64
    ) -> (IntentReply, [StatePatch]) {
        guard let (lecture, _) = try? storage.getLecture(lectureId) else {
            return (IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.audioNotFound), [])
        }
        let outcome = playback.seek(lectureId: lecture.id, durationMs: lecture.durationMs, positionMs: positionMs)
        return (
            IntentReply.ok(
                intentId,
                data: .object([
                    "lectureId": .string(outcome.lectureId),
                    "positionMs": .integer(clampUInt64ToInt64(outcome.positionMs)),
                    "preRollMs": .integer(clampUInt64ToInt64(outcome.preRollMs)),
                ])
            ),
            [makePlaybackReset()]
        )
    }

    private func handlePlaybackToggle(_ intentId: String, lectureId: String?) -> (IntentReply, [StatePatch]) {
        let trimmed = lectureId?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let targetId = trimmed, !targetId.isEmpty else {
            playback.stop()
            return (IntentReply.ok(intentId), [makePlaybackReset()])
        }
        let durationMs: UInt64?
        if playback.lectureId == targetId {
            durationMs = nil
        } else {
            guard let (lecture, _) = try? storage.getLecture(targetId) else {
                return (IntentReply.error(intentId, code: .notFound, userMessage: HostLinkMessages.audioNotFound), [])
            }
            durationMs = lecture.durationMs
        }
        playback.togglePlayPause(lectureId: targetId, durationMs: durationMs)
        return (IntentReply.ok(intentId), [makePlaybackReset()])
    }

    private func handlePlaybackSetSpeed(
        _ intentId: String,
        lectureId: String?,
        speed: Double
    ) -> (IntentReply, [StatePatch]) {
        do {
            let clamped = try playback.setSpeed(lectureId: lectureId, speed: speed)
            return (
                IntentReply.ok(intentId, data: .object(["speed": .number(clamped)])),
                [makePlaybackReset()]
            )
        } catch {
            return (IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.invalidSpeed), [])
        }
    }

    // ========================================================================
    // Vault & Preferences Handlers
    // ========================================================================

    private func handleVaultSetTheme(_ intentId: String, theme: AppTheme) -> (IntentReply, [StatePatch]) {
        do {
            try storage.setTheme(theme)
            return (IntentReply.ok(intentId), [makeVaultReset()])
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveSettingsFailed), [])
        }
    }

    private func handleVaultUpdatePreferences(
        _ intentId: String,
        patch: StudioPreferencesPatch
    ) -> (IntentReply, [StatePatch]) {
        do {
            _ = try storage.updatePreferences(patch)
            return (IntentReply.ok(intentId), [makeVaultReset()])
        } catch {
            return (IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.savePrefsFailed), [])
        }
    }

    private func handleVaultUpdateEndpoint(
        _ intentId: String,
        payload: VaultUpdateEndpointPayload
    ) -> (IntentReply, [StatePatch]) {
        do {
            _ = try storage.updateEndpointConfig(payload.config)
        } catch {
            return (IntentReply.error(intentId, code: .internalError, userMessage: HostLinkMessages.saveSettingsFailed), [])
        }

        let attemptedSecretEdit = payload.writeOnlySecrets?.hasAnyEdit ?? false
        let health: VaultHealth
        if let secrets = payload.writeOnlySecrets {
            do {
                health = try vault.applyPatch(secrets)
            } catch VaultError.validation {
                return (
                    IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.invalidRequest),
                    [makeVaultReset()]
                )
            } catch {
                return (
                    IntentReply.error(intentId, code: .vaultCorrupted, userMessage: HostLinkMessages.vaultCorrupted),
                    [makeVaultReset(health: .corrupted)]
                )
            }
        } else {
            health = vault.health()
        }

        let patches = [makeVaultReset(health: health)]
        if attemptedSecretEdit && health.vaultStatus == .corrupted {
            return (
                IntentReply.error(intentId, code: .vaultCorrupted, userMessage: HostLinkMessages.vaultCorrupted),
                patches
            )
        }
        return (IntentReply.ok(intentId), patches)
    }

    private func handleVaultTestEndpoint(
        _ intentId: String,
        payload: VaultTestEndpointPayload
    ) -> (IntentReply, [StatePatch]) {
        let (_, storedConfig) = (try? storage.getThemeAndEndpoint()) ?? (.light, .defaultValue)
        let effectiveConfig = payload.config.map { storedConfig.applying($0) } ?? storedConfig

        let resolvedSecrets: ResolvedSecrets
        do {
            resolvedSecrets = try vault.resolveSecrets(overrides: payload.writeOnlySecrets)
        } catch VaultError.validation {
            return (
                IntentReply.error(intentId, code: .validationError, userMessage: HostLinkMessages.invalidRequest),
                []
            )
        } catch {
            return (
                IntentReply.error(intentId, code: .vaultCorrupted, userMessage: HostLinkMessages.vaultCorrupted),
                [makeVaultReset(health: .corrupted)]
            )
        }

        let result = endpointProbe.probe(config: effectiveConfig, secrets: resolvedSecrets)
        return (IntentReply.ok(intentId, data: encodeToJSONValue(result)), [])
    }

    private func handleVaultReset(_ intentId: String) -> (IntentReply, [StatePatch]) {
        let health = vault.reset()
        let patches = [makeVaultReset(health: health)]
        if health.vaultStatus == .corrupted {
            return (
                IntentReply.error(intentId, code: .vaultCorrupted, userMessage: HostLinkMessages.vaultCorrupted),
                patches
            )
        }
        return (IntentReply.ok(intentId), patches)
    }

    private func clampUInt64ToInt64(_ value: UInt64) -> Int64 {
        value > UInt64(Int64.max) ? Int64.max : Int64(value)
    }

    private func encodeToJSONValue<T: Encodable>(_ value: T) -> JSONValue? {
        guard let data = try? JSONEncoder().encode(value),
              let decoded = try? JSONDecoder().decode(JSONValue.self, from: data) else {
            return nil
        }
        return decoded
    }
}
