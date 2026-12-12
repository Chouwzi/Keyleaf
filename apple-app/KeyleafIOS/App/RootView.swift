import CoreSpotlight
import Foundation
import KeyleafCore
import SwiftUI
import UIKit

private final class ClosureTelemetrySink: TelemetrySink, @unchecked Sendable {
    private let handler: @Sendable (TelemetryFrame) -> Void

    init(_ handler: @escaping @Sendable (TelemetryFrame) -> Void) {
        self.handler = handler
    }

    func emit(_ frame: TelemetryFrame) {
        handler(frame)
    }
}

private struct IdentifiableURL: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

/// Main-actor coordinator bootstrapping KeyleafCore (`LoopbackAssetAdapter`, `KeyleafSQLiteStore`,
/// `KeychainVault`, `HostLinkRouter`) and iOS native engines (`IOSAudioCaptureEngine`,
/// `IOSAudioPlaybackEngine`, `LiveActivityCoordinator`, `SpotlightIndexer`, `HapticsCoordinator`,
/// `AppleSignInCoordinator`).
@MainActor
public final class KeyleafAppRuntime: ObservableObject, WebCanvasBridgeDelegate {
    @Published public private(set) var canvasURL: URL?
    @Published public private(set) var loopbackOrigin: LoopbackOriginSpec?
    @Published public var externalSafariURL: URL?
    @Published public private(set) var startupErrorMessage: String?

    public let captureEngine = IOSAudioCaptureEngine()
    public let playbackEngine = IOSAudioPlaybackEngine()
    public let liveActivity = LiveActivityCoordinator()
    public let spotlight = SpotlightIndexer()
    public let haptics = HapticsCoordinator()
    public let appleSignIn = AppleSignInCoordinator()

    private var loopbackAdapter: LoopbackAssetAdapter?
    private var router: HostLinkRouter?
    private var storage: KeyleafSQLiteStore?
    private let notePrivacy = NotePrivacyStorage()
    private var spotlightUpdate: Task<Void, Never>?
    private var pushSink: (@MainActor (String) -> Void)?
    private var bootstrapped = false
    private var lastLiveActivityUpdateSec: Int = -1
    private var activeCaptureTitle: String = NativeCopyCatalog.untitledLecture
    private var activeCaptureLectureId: String?

    public init() {}

    public func bootstrapIfNeeded() async {
        guard !bootstrapped else { return }
        bootstrapped = true

        do {
            let dbURL = try Self.resolveDatabaseURL()
            let sqliteStore = try KeyleafSQLiteStore.open(url: dbURL)
            self.storage = sqliteStore

            let keychainBackend = KeychainSecretBackend(
                service: KeychainSecretBackend.defaultService,
                accessGroup: nil
            )
            let vault = KeychainVault(backend: keychainBackend)

            let telemetrySink = ClosureTelemetrySink { [weak self] frame in
                guard let encoded = try? HostLinkCodec.encode(HostToWebFrame.telemetry(frame)) else { return }
                Task { @MainActor [weak self] in
                    self?.pushSink?(encoded)
                }
            }

            let hostRouter = HostLinkRouter(
                storage: sqliteStore,
                vault: vault,
                capturePort: captureEngine,
                capabilities: HostCapabilities(cloudSync: false, byokMode: true, assistantAvailable: false),
                telemetryMinIntervalMs: TelemetryCoalescer.defaultMinIntervalMs,
                telemetrySink: telemetrySink
            )
            await hostRouter.setPermissions(
                PermissionStatus(
                    microphoneGranted: IOSAudioCaptureEngine.currentMicrophonePermissionGranted(),
                    notificationsGranted: true,
                    batteryUnrestricted: true
                )
            )
            self.router = hostRouter

            wireNativeCallbacks(router: hostRouter)

            let webRootURL = try Self.resolveWebAssetsRootURL()
            let adapter = try LoopbackAssetAdapter(rootURL: webRootURL)
            let baseURL = try await adapter.start()
            guard let boundPort = adapter.port else {
                throw LoopbackAssetError.notStarted
            }

            self.loopbackAdapter = adapter
            self.loopbackOrigin = LoopbackOriginSpec(port: boundPort, launchToken: adapter.launchToken)
            self.canvasURL = baseURL
            self.startupErrorMessage = nil

            await refreshPrivateSpotlightEntries()
            await drainAppGroupHandoffs()
        } catch {
            self.startupErrorMessage = NativeCopyCatalog.startupFailed
            self.bootstrapped = false
        }
    }

    public func shutdown() {
        _ = try? captureEngine.stop()
        playbackEngine.stop()
        playbackEngine.teardownRemoteCommands()
        loopbackAdapter?.stop()
        loopbackAdapter = nil
    }

    // MARK: - WebCanvasBridgeDelegate

    public func webCanvasDidAttachPushSink(_ pushSink: (@MainActor (String) -> Void)?) {
        self.pushSink = pushSink
    }

    public func openExternalURLInSafari(_ url: URL) {
        externalSafariURL = url
    }

    public func notePrivacyDidChange(lectureId: String) async {
        await indexLectureInSpotlight(lectureId: lectureId, removePrevious: true)
    }

    public func handleInboundIntentJSON(_ rawJSON: String) async -> (replyJSON: String, statePatchJSONs: [String]) {
        guard let router else {
            let fallback = IntentReply.error(
                "unavailable",
                code: .internalError,
                userMessage: NativeCopyCatalog.startupFailed
            )
            let encoded = (try? HostLinkCodec.encode(HostToWebFrame.intentRes(fallback))) ?? "{}"
            return (encoded, [])
        }

        let intent: IntentRequest
        do {
            guard rawJSON.utf8.count <= HostLinkRouter.maxInboundFrameBytes else {
                throw HostLinkError.validation("frame too large")
            }
            intent = try HostLinkCodec.parseIntent(rawJSON)
        } catch {
            let reply = IntentReply.error(
                "invalid",
                code: .validationError,
                userMessage: HostLinkMessages.invalidRequest
            )
            let encoded = (try? HostLinkCodec.encode(HostToWebFrame.intentRes(reply))) ?? "{}"
            return (encoded, [])
        }

        if case .captureRequestPermissions = intent.op {
            let granted = await IOSAudioCaptureEngine.requestMicrophonePermission()
            await router.setPermissions(
                PermissionStatus(
                    microphoneGranted: granted,
                    notificationsGranted: true,
                    batteryUnrestricted: true
                )
            )
        }

        // The course deletion removes its lectures from storage before the native side effects run.
        let courseLectureIds: [String]
        if case .notebookDeleteCourse(let payload) = intent.op, let storage {
            courseLectureIds = (try? storage.listLectures(courseId: payload.courseId).map(\.id)) ?? []
        } else {
            courseLectureIds = []
        }
        let (reply, patches) = await router.handleIntent(intent)
        await applyNativeSideEffects(for: intent, reply: reply, courseLectureIds: courseLectureIds)

        let replyJSON = (try? HostLinkCodec.encode(HostToWebFrame.intentRes(reply))) ?? "{}"
        let patchJSONs = patches.compactMap { try? HostLinkCodec.encode(HostToWebFrame.statePatch($0)) }
        return (replyJSON, patchJSONs)
    }

    // MARK: - Deep Links, Spotlight & App Group Handoffs

    public func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == KeyleafSharedConstants.deepLinkScheme else { return }
        let host = url.host?.lowercased() ?? ""
        let pathComponents = url.pathComponents.filter { $0 != "/" }

        if host == "lecture",
           let rawId = pathComponents.first?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawId.isEmpty,
           rawId.count <= 128,
           !rawId.utf8.contains(where: { $0 <= 0x20 || $0 == 0x7F }) {
            selectLecture(rawId)
        } else if host == "capture", pathComponents.first == "toggle" {
            Task { @MainActor in
                await drainAppGroupHandoffs()
            }
        }
    }

    public func handleSpotlightActivity(_ userActivity: NSUserActivity) {
        if let lectureId = SpotlightIndexer.lectureId(from: userActivity) {
            selectLecture(lectureId)
        }
    }

    public func drainAppGroupHandoffs() async {
        // Guard cold-launch race: do not consume ControlWidget requests before router & storage are ready.
        guard let router, let storage else { return }

        // 1. Drain any pending ControlWidget recording request from App Group defaults
        if let defaults = UserDefaults(suiteName: KeyleafSharedConstants.appGroupIdentifier),
           let data = defaults.data(forKey: KeyleafSharedConstants.controlRequestDefaultsKey),
           let request = try? JSONDecoder().decode(ControlWidgetRecordingRequest.self, from: data) {
            defaults.removeObject(forKey: KeyleafSharedConstants.controlRequestDefaultsKey)
            switch request.action {
            case .stop:
                if let activeId = activeCaptureLectureId {
                    let stopIntent = IntentRequest(
                        intentId: "ctrl_stop_\(request.requestedAtMs)",
                        op: .captureStop(LectureIdPayload(lectureId: activeId))
                    )
                    let (reply, patches) = await router.handleIntent(stopIntent)
                    await applyNativeSideEffects(for: stopIntent, reply: reply, courseLectureIds: [])
                    for patch in patches {
                        if let json = try? HostLinkCodec.encode(HostToWebFrame.statePatch(patch)) {
                            pushSink?(json)
                        }
                    }
                } else {
                    await liveActivity.end()
                }

            case .start:
                if activeCaptureLectureId == nil,
                   IOSAudioCaptureEngine.currentMicrophonePermissionGranted(),
                   let courseId = (try? storage.listCourses())?.first?.id {
                    await router.setPermissions(
                        PermissionStatus(
                            microphoneGranted: true,
                            notificationsGranted: true,
                            batteryUnrestricted: true
                        )
                    )
                    let startIntent = IntentRequest(
                        intentId: "ctrl_start_\(request.requestedAtMs)",
                        op: .captureStart(
                            CaptureStartPayload(
                                courseId: courseId,
                                title: .value(NativeCopyCatalog.quickLectureTitle)
                            )
                        )
                    )
                    let (reply, patches) = await router.handleIntent(startIntent)
                    if reply.isOk {
                        // Replace placeholder Live Activity created in extension with active capture lecture.
                        await liveActivity.end()
                        await applyNativeSideEffects(for: startIntent, reply: reply, courseLectureIds: [])
                        for patch in patches {
                            if let json = try? HostLinkCodec.encode(HostToWebFrame.statePatch(patch)) {
                                pushSink?(json)
                            }
                        }
                    } else {
                        await liveActivity.end()
                    }
                } else if activeCaptureLectureId == nil {
                    // Clean up orphaned placeholder Live Activity if recording cannot start.
                    await liveActivity.end()
                }
            }
        }

        // 2. Inspect validated Share Extension inbox manifest inside App Group container
        //    (canonical non-symlink containment + <= 1 MiB byte cap).
        guard let containerURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: KeyleafSharedConstants.appGroupIdentifier
        ) else {
            return
        }
        guard let items = try? ShareInboxValidator.readValidatedManifest(containerURL: containerURL),
              !items.isEmpty else {
            return
        }
        // Keep validated ShareInbox items ready for user review; clear processed entries only after import.
        _ = items
    }

    // MARK: - Internal Wiring & Native Side-Effects

    private func selectLecture(_ lectureId: String) {
        guard let router else { return }
        Task { @MainActor in
            let req = IntentRequest(
                intentId: "deeplink_select_\(Int64(Date().timeIntervalSince1970 * 1000.0))",
                op: .notebookSelectLecture(LectureIdPayload(lectureId: lectureId))
            )
            let (_, patches) = await router.handleIntent(req)
            for patch in patches {
                if let json = try? HostLinkCodec.encode(HostToWebFrame.statePatch(patch)) {
                    pushSink?(json)
                }
            }
        }
    }

    private func wireNativeCallbacks(router: HostLinkRouter) {
        captureEngine.setMetricsHandler { [weak self] metrics in
            Task { @MainActor [weak self] in
                guard let self, let lectureId = self.activeCaptureLectureId else { return }
                let telemetry = TelemetryFrame.capture(
                    CaptureTelemetryPayload(
                        lectureId: lectureId,
                        captureState: .recording,
                        elapsedMs: metrics.elapsedMs,
                        rmsDb: metrics.rmsDb,
                        pendingChunks: metrics.pendingChunks,
                        isSilenced: metrics.isSilenced,
                        isSpeechActive: metrics.isSpeechActive
                    )
                )
                _ = await router.publishTelemetry(telemetry)

                let elapsedSec = Int(metrics.elapsedMs / 1_000)
                if elapsedSec != self.lastLiveActivityUpdateSec {
                    self.lastLiveActivityUpdateSec = elapsedSec
                    let snapshot = LiveActivitySnapshot(
                        lectureId: lectureId,
                        title: self.activeCaptureTitle,
                        captureState: .recording,
                        elapsedSeconds: elapsedSec,
                        isSilenced: metrics.isSilenced,
                        pendingChunks: metrics.pendingChunks
                    )
                    await self.liveActivity.update(snapshot: snapshot)
                }
            }
        }

        captureEngine.setInterruptionHandler { [weak self] event in
            Task { @MainActor [weak self] in
                guard let self, let lectureId = self.activeCaptureLectureId else { return }
                let silenced: Bool
                switch event {
                case .began, .routeUnavailable:
                    silenced = true
                case .ended(let shouldResume):
                    silenced = !shouldResume
                }
                let snapshot = LiveActivitySnapshot(
                    lectureId: lectureId,
                    title: self.activeCaptureTitle,
                    captureState: .recording,
                    elapsedSeconds: max(0, self.lastLiveActivityUpdateSec),
                    isSilenced: silenced,
                    pendingChunks: 0
                )
                await self.liveActivity.update(snapshot: snapshot)
            }
        }

        playbackEngine.setTelemetryObserver { [weak self] payload in
            guard let self, let router = self.router else { return }
            Task {
                _ = await router.publishTelemetry(.playback(payload))
            }
        }
    }

    private func applyNativeSideEffects(
        for intent: IntentRequest,
        reply: IntentReply,
        courseLectureIds: [String]
    ) async {
        guard reply.isOk else {
            haptics.actionFailed()
            return
        }

        switch intent.op {
        case .captureStart(let payload):
            if let lectureId = reply.data?["lectureId"]?.stringValue {
                activeCaptureLectureId = lectureId
                activeCaptureTitle = payload.title.flattenedValue ?? NativeCopyCatalog.untitledLecture
                lastLiveActivityUpdateSec = 0
                let snapshot = LiveActivitySnapshot(
                    lectureId: lectureId,
                    title: activeCaptureTitle,
                    captureState: .recording,
                    elapsedSeconds: 0,
                    isSilenced: false,
                    pendingChunks: 0
                )
                liveActivity.start(snapshot: snapshot)
                haptics.captureStarted()
            }

        case .capturePause(let payload):
            let snapshot = LiveActivitySnapshot(
                lectureId: payload.lectureId,
                title: activeCaptureTitle,
                captureState: .paused,
                elapsedSeconds: max(0, lastLiveActivityUpdateSec),
                isSilenced: false,
                pendingChunks: 0
            )
            await liveActivity.update(snapshot: snapshot)
            haptics.capturePaused()

        case .captureResume(let payload):
            let snapshot = LiveActivitySnapshot(
                lectureId: payload.lectureId,
                title: activeCaptureTitle,
                captureState: .recording,
                elapsedSeconds: max(0, lastLiveActivityUpdateSec),
                isSilenced: false,
                pendingChunks: 0
            )
            await liveActivity.update(snapshot: snapshot)
            haptics.captureStarted()

        case .captureStop(let payload):
            let finalSnapshot = LiveActivitySnapshot(
                lectureId: payload.lectureId,
                title: activeCaptureTitle,
                captureState: .idle,
                elapsedSeconds: max(0, lastLiveActivityUpdateSec),
                isSilenced: false,
                pendingChunks: 0
            )
            await liveActivity.end(snapshot: finalSnapshot)
            activeCaptureLectureId = nil
            lastLiveActivityUpdateSec = -1
            haptics.captureStopped()
            await indexLectureInSpotlight(lectureId: payload.lectureId)

        case .notebookEditBlock(let payload):
            haptics.noteSaved()
            await indexLectureInSpotlight(lectureId: payload.lectureId)

        case .notebookCreateBlock(let payload):
            haptics.noteSaved()
            await indexLectureInSpotlight(lectureId: payload.lectureId)

        case .notebookDeleteBlock(let payload):
            await indexLectureInSpotlight(lectureId: payload.lectureId, removePrevious: true)

        case .notebookDeleteLecture(let payload):
            await indexLectureInSpotlight(lectureId: payload.lectureId, removePrevious: true)

        case .notebookDeleteCourse:
            for lectureId in courseLectureIds {
                await indexLectureInSpotlight(lectureId: lectureId, removePrevious: true)
            }

        case .notebookExportMarkdown(let payload):
            if payload.mode == .clipboard,
               let content = reply.data?["content"]?.stringValue {
                UIPasteboard.general.string = content
                haptics.exportSucceeded()
            }

        case .playbackSeek(let payload):
            if playbackEngine.currentLectureId != payload.lectureId,
               let storage,
               let (lecture, _) = try? storage.getLecture(payload.lectureId),
               let localURL = Self.resolveLocalAudioURL(relativePath: lecture.audioPath) {
                try? playbackEngine.loadLocalAudio(
                    url: localURL,
                    lectureId: lecture.id,
                    title: lecture.title,
                    durationMs: lecture.durationMs
                )
            }
            if playbackEngine.currentLectureId == payload.lectureId {
                _ = try? playbackEngine.seekLocal(positionMs: payload.positionMs)
            }

        case .playbackTogglePlayPause(let payload):
            if let targetId = payload.lectureId.flattenedValue {
                if playbackEngine.currentLectureId != targetId,
                   let storage,
                   let (lecture, _) = try? storage.getLecture(targetId),
                   let localURL = Self.resolveLocalAudioURL(relativePath: lecture.audioPath) {
                    try? playbackEngine.loadLocalAudio(
                        url: localURL,
                        lectureId: lecture.id,
                        title: lecture.title,
                        durationMs: lecture.durationMs
                    )
                }
                playbackEngine.togglePlayPause()
            } else {
                playbackEngine.stop()
            }

        case .playbackSetSpeed(let payload):
            _ = playbackEngine.setSpeed(payload.speed)

        default:
            break
        }
    }

    private func refreshPrivateSpotlightEntries() async {
        guard let lectureIds = notePrivacy.savedLectureIDs() else {
            try? await spotlight.removeAllLectures()
            return
        }
        for lectureId in lectureIds {
            await indexLectureInSpotlight(lectureId: lectureId, removePrevious: true)
        }
    }

    private func indexLectureInSpotlight(lectureId: String, removePrevious: Bool = false) async {
        // A running update must finish before replacing or removing that searchable entry.
        let preceding = spotlightUpdate
        let update = Task { @MainActor [weak self] in
            await preceding?.value
            guard let self else { return }
            if removePrevious { try? await spotlight.removeLecture(lectureId: lectureId) }
            guard let storage, let (lecture, _) = try? storage.getLecture(lectureId) else { return }
            let courseTitle = (try? storage.getCourse(lecture.courseId))?.title ?? ""
            let blocks = (try? storage.listBlocks(lectureId: lectureId, includeReplacementHistory: true)) ?? []
            let visible = notePrivacy.publicBlocks(for: lectureId, from: blocks)
            try? await spotlight.indexLecture(lecture, courseTitle: courseTitle, blocks: visible)
        }
        spotlightUpdate = update
        await update.value
    }

    private static func resolveLocalAudioURL(relativePath: String) -> URL? {
        let trimmed = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.hasPrefix("/"),
              !trimmed.contains(".."),
              !trimmed.contains("\\"),
              !trimmed.contains("\0") else {
            return nil
        }
        for root in IOSAudioPlaybackEngine.defaultAllowedRoots() {
            let candidate = root.appendingPathComponent(trimmed, isDirectory: false)
            if FileManager.default.fileExists(atPath: candidate.path) {
                return candidate
            }
        }
        return nil
    }

    private static func resolveDatabaseURL() throws -> URL {
        if let appGroupDB = KeyleafSQLiteStore.appGroupDatabaseURL(
            appGroupIdentifier: KeyleafSharedConstants.appGroupIdentifier
        ) {
            return appGroupDB
        }
        let appSupport = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return appSupport
            .appendingPathComponent("Keyleaf", isDirectory: true)
            .appendingPathComponent("keyleaf.sqlite3", isDirectory: false)
    }

    private static func resolveWebAssetsRootURL() throws -> URL {
        if let bundled = Bundle.main.url(forResource: "web-canvas", withExtension: nil) {
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: bundled.path, isDirectory: &isDir), isDir.boolValue {
                return bundled
            }
        }
        let fallbackDir = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        ).appendingPathComponent("KeyleafWebFallback", isDirectory: true)
        try FileManager.default.createDirectory(at: fallbackDir, withIntermediateDirectories: true)
        let indexURL = fallbackDir.appendingPathComponent("index.html", isDirectory: false)
        if !FileManager.default.fileExists(atPath: indexURL.path) {
            let html = """
            <!doctype html>
            <html lang="en">
            <head>
              <meta charset="utf-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
              <title>\(NativeCopyCatalog.appTitle)</title>
              <style>
                html, body { margin: 0; padding: 0; font-family: -apple-system, sans-serif; }
                main { padding: calc(env(safe-area-inset-top) + 24px) 20px calc(env(safe-area-inset-bottom) + 24px); }
              </style>
            </head>
            <body>
              <main><h1>\(NativeCopyCatalog.appTitle)</h1><p>\(NativeCopyCatalog.loadingNotebook)</p></main>
            </body>
            </html>
            """
            try Data(html.utf8).write(to: indexURL, options: [.atomic])
        }
        return fallbackDir
    }
}

public struct RootView: View {
    @ObservedObject private var runtime: KeyleafAppRuntime

    public init(runtime: KeyleafAppRuntime) {
        self.runtime = runtime
    }

    public var body: some View {
        Group {
            if let url = runtime.canvasURL, let origin = runtime.loopbackOrigin {
                WebCanvasView(
                    initialURL: url,
                    loopbackOrigin: origin,
                    bridgeDelegate: runtime
                )
                .ignoresSafeArea()
            } else if let errorText = runtime.startupErrorMessage {
                VStack(spacing: 12) {
                    Text(NativeCopyCatalog.appTitle)
                        .font(.title2.weight(.semibold))
                    Text(errorText)
                        .font(.body)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
            } else {
                VStack(spacing: 12) {
                    ProgressView()
                    Text(NativeCopyCatalog.loadingNotebook)
                        .font(.body)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .sheet(
            item: Binding<IdentifiableURL?>(
                get: { runtime.externalSafariURL.map(IdentifiableURL.init(url:)) },
                set: { runtime.externalSafariURL = $0?.url }
            )
        ) { target in
            SafariSheetView(url: target.url)
                .ignoresSafeArea()
        }
    }
}
