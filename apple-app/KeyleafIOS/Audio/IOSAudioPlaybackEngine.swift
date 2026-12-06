import AVFoundation
import Foundation
import KeyleafCore
import MediaPlayer

public enum PlaybackEngineError: Error, Sendable, Equatable {
    case audioUnavailable
    case disallowedLocalPath
    case remoteSeekFailed(String)
}

/// iOS `AVAudioEngine` + `AVAudioPlayerNode` + `AVAudioUnitTimePitch` playback engine
/// supporting pitch-safe speed (`0.5x...2.5x`), `MPNowPlayingInfoCenter` integration,
/// and Cloudflare R2 remote Ogg/Opus HTTP `Range` bisection with 80 ms pre-roll.
@MainActor
public final class IOSAudioPlaybackEngine {
    public private(set) var currentLectureId: String?
    public private(set) var currentTitle: String = NativeCopyCatalog.untitledLecture
    public private(set) var durationMs: UInt64 = 0
    public private(set) var positionMs: UInt64 = 0
    public private(set) var isPlaying: Bool = false
    public private(set) var speed: Double = 1.0

    private let allowedAudioRoots: [URL]
    private let engine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private let timePitch = AVAudioUnitTimePitch()
    private var loadedFile: AVAudioFile?
    private var playStartFrame: AVAudioFramePosition = 0
    private var remoteCommandTargets: [(MPRemoteCommand, Any)] = []
    private var onRemoteCommand: (@MainActor (PlaybackTelemetryPayload) -> Void)?

    public init(allowedAudioRoots: [URL] = IOSAudioPlaybackEngine.defaultAllowedRoots()) {
        self.allowedAudioRoots = allowedAudioRoots.map { $0.standardizedFileURL.resolvingSymlinksInPath() }
        engine.attach(playerNode)
        engine.attach(timePitch)
        timePitch.rate = 1.0
        timePitch.pitch = 0.0
        engine.connect(playerNode, to: timePitch, format: nil)
        engine.connect(timePitch, to: engine.mainMixerNode, format: nil)
        registerRemoteCommands()
    }

    nonisolated public static func defaultAllowedRoots() -> [URL] {
        var roots: [URL] = []
        if let appGroup = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: KeyleafSharedConstants.appGroupIdentifier
        ) {
            roots.append(appGroup)
        }
        if let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            roots.append(appSupport)
        }
        if let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
            roots.append(docs)
        }
        return roots
    }

    public func setTelemetryObserver(_ observer: (@MainActor (PlaybackTelemetryPayload) -> Void)?) {
        self.onRemoteCommand = observer
    }

    public func loadLocalAudio(
        url: URL,
        lectureId: String,
        title: String,
        durationMs fallbackDurationMs: UInt64
    ) throws {
        guard isAllowedLocalAudioURL(url) else {
            throw PlaybackEngineError.disallowedLocalPath
        }
        stop()
        let audioFile = try AVAudioFile(forReading: url)
        self.loadedFile = audioFile
        self.currentLectureId = lectureId
        self.currentTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? NativeCopyCatalog.untitledLecture
            : title
        let fileDurationMs = audioFile.processingFormat.sampleRate > 0
            ? UInt64((Double(audioFile.length) / audioFile.processingFormat.sampleRate) * 1000.0)
            : fallbackDurationMs
        self.durationMs = max(fileDurationMs, fallbackDurationMs)
        self.positionMs = 0
        self.playStartFrame = 0
        updateNowPlayingInfo()
    }

    /// Seeks local audio with canonical 80 ms pre-roll clamped `>= 0 ms`.
    @discardableResult
    public func seekLocal(positionMs requestedPositionMs: UInt64) throws -> UInt64 {
        guard let audioFile = loadedFile else {
            throw PlaybackEngineError.audioUnavailable
        }
        let clampedMs = durationMs > 0 ? min(requestedPositionMs, durationMs) : requestedPositionMs
        let preRollMs = clampedMs >= OggConstants.seekPreRollMs ? (clampedMs - OggConstants.seekPreRollMs) : 0
        let sampleRate = audioFile.processingFormat.sampleRate
        let maxFrames = max(0, audioFile.length)
        let targetFrame: AVAudioFramePosition
        if sampleRate > 0 && sampleRate.isFinite && maxFrames > 0 {
            let maxFramesDouble = Double(maxFrames)
            let rawFrames = (Double(preRollMs) / 1000.0) * sampleRate
            if !rawFrames.isFinite || rawFrames >= maxFramesDouble {
                targetFrame = maxFrames
            } else if rawFrames <= 0 {
                targetFrame = 0
            } else {
                targetFrame = min(maxFrames, AVAudioFramePosition(rawFrames))
            }
        } else {
            targetFrame = 0
        }
        let remainingFrames = max(0, maxFrames - targetFrame)

        playerNode.stop()
        playStartFrame = targetFrame
        self.positionMs = preRollMs

        if remainingFrames > 0 {
            try startEngineIfNeeded()
            playerNode.scheduleSegment(
                audioFile,
                startingFrame: targetFrame,
                frameCount: AVAudioFrameCount(min(remainingFrames, AVAudioFramePosition(UInt32.max))),
                at: nil
            )
            playerNode.play()
            isPlaying = true
        } else {
            isPlaying = false
        }
        updateNowPlayingInfo()
        notifyObserver()
        return preRollMs
    }

    /// Executes bitrate-interpolated HTTP `Range` Ogg/Opus bisection over a remote R2 HTTPS URL
    /// with canonical 80 ms pre-roll and zero `.ogg.idx` sidecar.
    public func seekRemoteR2(
        url: URL,
        headers: [String: String] = [:],
        lectureId: String,
        title: String,
        requestedPositionMs: UInt64
    ) async throws -> OggSeekResult {
        let dataSource = URLSessionOggRangeDataSource(url: url, headers: headers)
        do {
            let result = try await OggRangeBisection.seek(
                dataSource: dataSource,
                requestedPositionMs: requestedPositionMs
            )
            self.currentLectureId = lectureId
            self.currentTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? NativeCopyCatalog.untitledLecture
                : title
            self.durationMs = result.durationMs
            self.positionMs = result.preRollTargetMs
            updateNowPlayingInfo()
            notifyObserver()
            return result
        } catch {
            throw PlaybackEngineError.remoteSeekFailed(error.localizedDescription)
        }
    }

    public func togglePlayPause() {
        if isPlaying {
            pause()
        } else {
            play()
        }
    }

    public func play() {
        guard loadedFile != nil else { return }
        do {
            try startEngineIfNeeded()
            if !playerNode.isPlaying {
                if let file = loadedFile, playStartFrame < file.length {
                    let remaining = file.length - playStartFrame
                    playerNode.scheduleSegment(
                        file,
                        startingFrame: playStartFrame,
                        frameCount: AVAudioFrameCount(min(remaining, AVAudioFramePosition(UInt32.max))),
                        at: nil
                    )
                }
                playerNode.play()
            }
            isPlaying = true
            updateNowPlayingInfo()
            notifyObserver()
        } catch {
            isPlaying = false
        }
    }

    public func pause() {
        if let currentFrame = currentRenderedFrame() {
            playStartFrame = currentFrame
            if let rate = loadedFile?.processingFormat.sampleRate, rate > 0 {
                positionMs = UInt64((Double(currentFrame) / rate) * 1000.0)
            }
        }
        playerNode.pause()
        isPlaying = false
        updateNowPlayingInfo()
        notifyObserver()
    }

    @discardableResult
    public func setSpeed(_ requestedSpeed: Double) -> Double {
        let safeSpeed = requestedSpeed.isFinite && requestedSpeed > 0 ? requestedSpeed : 1.0
        let clamped = min(max(safeSpeed, PlaybackStateEngine.minSpeed), PlaybackStateEngine.maxSpeed)
        speed = clamped
        timePitch.rate = Float(clamped)
        timePitch.pitch = 0.0
        updateNowPlayingInfo()
        notifyObserver()
        return clamped
    }

    public func stop() {
        playerNode.stop()
        engine.stop()
        loadedFile = nil
        currentLectureId = nil
        durationMs = 0
        positionMs = 0
        playStartFrame = 0
        isPlaying = false
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    public func currentTelemetry() -> PlaybackTelemetryPayload {
        if isPlaying,
           let currentFrame = currentRenderedFrame(),
           let rate = loadedFile?.processingFormat.sampleRate,
           rate > 0 {
            positionMs = min(durationMs, UInt64((Double(currentFrame) / rate) * 1000.0))
        }
        return PlaybackTelemetryPayload(
            lectureId: currentLectureId,
            positionMs: positionMs,
            durationMs: durationMs,
            isPlaying: isPlaying,
            speed: speed
        )
    }

    public func teardownRemoteCommands() {
        for (command, token) in remoteCommandTargets {
            command.removeTarget(token)
        }
        remoteCommandTargets.removeAll()
    }

    private func isAllowedLocalAudioURL(_ url: URL) -> Bool {
        guard url.isFileURL else { return false }
        let resolvedPath = url.standardizedFileURL.resolvingSymlinksInPath().path
        guard !resolvedPath.isEmpty, !resolvedPath.contains("\0") else { return false }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolvedPath, isDirectory: &isDir),
              !isDir.boolValue else {
            return false
        }
        for root in allowedAudioRoots {
            let prefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
            if resolvedPath.hasPrefix(prefix) {
                return true
            }
        }
        return false
    }

    private func startEngineIfNeeded() throws {
        if !engine.isRunning {
            engine.prepare()
            try engine.start()
        }
    }

    private func currentRenderedFrame() -> AVAudioFramePosition? {
        guard let nodeTime = playerNode.lastRenderTime,
              let playerTime = playerNode.playerTime(forNodeTime: nodeTime) else {
            return nil
        }
        return max(0, playStartFrame + playerTime.sampleTime)
    }

    private func updateNowPlayingInfo() {
        guard currentLectureId != nil else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: currentTitle,
            MPMediaItemPropertyArtist: NativeCopyCatalog.appTitle,
            MPMediaItemPropertyPlaybackDuration: Double(durationMs) / 1000.0,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: Double(positionMs) / 1000.0,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? speed : 0.0,
        ]
        info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = speed
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func registerRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()

        let playToken = center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.play()
            }
            return .success
        }
        let pauseToken = center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.pause()
            }
            return .success
        }
        let toggleToken = center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.togglePlayPause()
            }
            return .success
        }
        let seekToken = center.changePlaybackPositionCommand.addTarget { [weak self] event in
            let targetSec = (event as? MPChangePlaybackPositionCommandEvent)?.positionTime
            Task { @MainActor [weak self] in
                guard let self, let targetSec, targetSec.isFinite, targetSec >= 0 else { return }
                let maxSafeMs = Double(max(self.durationMs, UInt64(Int64.max / 2)))
                let rawMs = (targetSec * 1000.0).rounded()
                guard rawMs.isFinite, rawMs >= 0 else { return }
                let clampedMs = UInt64(min(rawMs, maxSafeMs))
                _ = try? self.seekLocal(positionMs: clampedMs)
            }
            return .success
        }

        remoteCommandTargets = [
            (center.playCommand, playToken),
            (center.pauseCommand, pauseToken),
            (center.togglePlayPauseCommand, toggleToken),
            (center.changePlaybackPositionCommand, seekToken),
        ]
    }

    private func notifyObserver() {
        onRemoteCommand?(currentTelemetry())
    }
}
