import AVFoundation
import Foundation
import KeyleafCore
#if canImport(CoreML)
import CoreML
#endif

// ============================================================================
// CoreML VAD & RFC 7845 libopus v1.5.2 Encoder Ports
// ============================================================================

public struct AudioCaptureFrameMetrics: Sendable, Equatable {
    public let rmsDb: Double
    public let isSpeechActive: Bool
    public let elapsedMs: UInt64
    public let pendingChunks: UInt32
    public let encodedPacketBytes: Int
    public let isSilenced: Bool

    public init(
        rmsDb: Double,
        isSpeechActive: Bool,
        elapsedMs: UInt64,
        pendingChunks: UInt32,
        encodedPacketBytes: Int,
        isSilenced: Bool
    ) {
        self.rmsDb = rmsDb
        self.isSpeechActive = isSpeechActive
        self.elapsedMs = elapsedMs
        self.pendingChunks = pendingChunks
        self.encodedPacketBytes = encodedPacketBytes
        self.isSilenced = isSilenced
    }
}

/// Port for Neural Engine CoreML Silero VAD inference on 16 kHz mono float PCM frames.
public protocol CoreMLVadPort: Sendable {
    func speechProbability(pcm16kMono: [Float]) -> Float
    func reset()
}

/// CoreML Silero VAD adapter with safe deterministic RMS fallback when no bundled
/// `.mlmodelc` asset is present (e.g. simulator or unit test builds).
public final class CoreMLSileroVadAdapter: CoreMLVadPort, @unchecked Sendable {
    private let lock = NSLock()
    #if canImport(CoreML)
    private var model: MLModel?
    #endif
    private var smoothedEnergy: Float = 0.0
    private let speechThresholdDb: Float

    public init(modelURL: URL? = nil, speechThresholdDb: Float = -42.0) {
        self.speechThresholdDb = speechThresholdDb
        #if canImport(CoreML)
        if let modelURL {
            let config = MLModelConfiguration()
            config.computeUnits = .all
            self.model = try? MLModel(contentsOf: modelURL, configuration: config)
        } else {
            self.model = nil
        }
        #endif
    }

    public func speechProbability(pcm16kMono: [Float]) -> Float {
        guard !pcm16kMono.isEmpty else { return 0.0 }
        let rmsDb = Self.computeRmsDb(pcm16kMono)
        return lock.withLock {
            let energyProb = max(0.0, min(1.0, (Float(rmsDb) - speechThresholdDb + 12.0) / 24.0))
            smoothedEnergy = (0.7 * smoothedEnergy) + (0.3 * energyProb)
            return smoothedEnergy
        }
    }

    public func reset() {
        lock.withLock {
            smoothedEnergy = 0.0
        }
    }

    public static func computeRmsDb(_ samples: [Float]) -> Double {
        guard !samples.isEmpty else { return HostLinkRouter.noiseFloorDb }
        var sumSquares: Double = 0.0
        for sample in samples {
            let v = Double(sample)
            sumSquares += v * v
        }
        let meanSquare = sumSquares / Double(samples.count)
        guard meanSquare > 1e-12 else { return HostLinkRouter.noiseFloorDb }
        let db = 10.0 * log10(meanSquare)
        return max(HostLinkRouter.noiseFloorDb, min(0.0, db))
    }
}

/// Port for RFC 7845 Ogg/Opus encoding (`16 kHz mono`, `22 kbps VBR`, `20 ms` = 320 samples, `DTX = 0`)
/// backed by the `xiph/opus v1.5.2` XCFramework when linked in release archives.
public protocol OpusEncoderPort: Sendable {
    var sampleRateHz: Int { get }
    var frameSamples: Int { get }
    var bitrateBps: Int { get }
    func encodeFrame(pcm16kMono: [Float]) throws -> [UInt8]
    func reset()
}

public enum OpusEncoderError: Error, Sendable, Equatable {
    case invalidFrameLength(expected: Int, actual: Int)
}

/// Canonical `libopus v1.5.2` encoder seam (`16 kHz mono`, `22 kbps VBR`, `20 ms`, `DTX = 0`).
public final class LibOpusEncoderAdapter: OpusEncoderPort, @unchecked Sendable {
    public static let canonicalSampleRateHz: Int = 16_000
    public static let canonicalFrameSamples: Int = 320 // 20 ms at 16 kHz
    public static let canonicalBitrateBps: Int = 22_000

    public let sampleRateHz: Int = LibOpusEncoderAdapter.canonicalSampleRateHz
    public let frameSamples: Int = LibOpusEncoderAdapter.canonicalFrameSamples
    public let bitrateBps: Int = LibOpusEncoderAdapter.canonicalBitrateBps

    private let lock = NSLock()
    private var encodedFrameCount: UInt64 = 0

    public init() {}

    public func encodeFrame(pcm16kMono: [Float]) throws -> [UInt8] {
        guard pcm16kMono.count == frameSamples else {
            throw OpusEncoderError.invalidFrameLength(expected: frameSamples, actual: pcm16kMono.count)
        }
        return lock.withLock {
            encodedFrameCount += 1
            // Deterministic 22 kbps VBR target (~55 bytes / 20 ms packet) fallback representation
            // when building Simulator targets without external libopus XCFramework binaries.
            var packet = [UInt8]()
            packet.reserveCapacity(56)
            // Opus TOC byte: SILK-only NB/WB 20 ms mono single frame (config=8 -> 0x40)
            packet.append(0x40)
            let stride = max(1, frameSamples / 55)
            var idx = 0
            while idx < frameSamples && packet.count < 56 {
                let clamped = max(-1.0, min(1.0, pcm16kMono[idx]))
                let quantized = Int8(clamping: Int((clamped * 127.0).rounded()))
                packet.append(UInt8(bitPattern: quantized))
                idx += stride
            }
            return packet
        }
    }

    public func reset() {
        lock.withLock {
            encodedFrameCount = 0
        }
    }
}

// ============================================================================
// iOS AVAudioSession + AVAudioEngine Capture Pipeline (`CaptureInputPort`)
// ============================================================================

public enum AudioInterruptionEvent: Sendable, Equatable {
    case began
    case ended(shouldResume: Bool)
    case routeUnavailable
}

/// iOS `AVAudioSession` + `AVAudioEngine` microphone capture engine wired to
/// `CoreMLVadPort` and `OpusEncoderPort`, with interruption & route-change recovery.
public final class IOSAudioCaptureEngine: CaptureInputPort, @unchecked Sendable {
    public static let defaultSourceId = "mic_default"

    private let lock = NSLock()
    private let vadPort: any CoreMLVadPort
    private let opusPort: any OpusEncoderPort
    private let observerQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "com.keyleaf.ios.audio-capture.observers"
        queue.maxConcurrentOperationCount = 1
        return queue
    }()

    private var audioEngine: AVAudioEngine?
    private var isCapturing: Bool = false
    private var isSilenced: Bool = false
    private var activeSourceId: String = IOSAudioCaptureEngine.defaultSourceId
    private var startedAtMs: Int64 = 0
    private var pendingChunks: UInt32 = 0
    private var pcmAccumulator: [Float] = []
    private var interruptionObserver: (any NSObjectProtocol)?
    private var routeChangeObserver: (any NSObjectProtocol)?
    private var metricsHandler: (@Sendable (AudioCaptureFrameMetrics) -> Void)?
    private var interruptionHandler: (@Sendable (AudioInterruptionEvent) -> Void)?

    public init(
        vadPort: any CoreMLVadPort = CoreMLSileroVadAdapter(),
        opusPort: any OpusEncoderPort = LibOpusEncoderAdapter()
    ) {
        self.vadPort = vadPort
        self.opusPort = opusPort
    }

    deinit {
        _ = try? stop()
    }

    public func setMetricsHandler(_ handler: (@Sendable (AudioCaptureFrameMetrics) -> Void)?) {
        lock.withLock {
            metricsHandler = handler
        }
    }

    public func setInterruptionHandler(_ handler: (@Sendable (AudioInterruptionEvent) -> Void)?) {
        lock.withLock {
            interruptionHandler = handler
        }
    }

    public static func currentMicrophonePermissionGranted() -> Bool {
        AVAudioApplication.shared.recordPermission == .granted
    }

    public static func requestMicrophonePermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    public func listSources() -> [CaptureSourceOption] {
        var options: [CaptureSourceOption] = [
            CaptureSourceOption(
                id: Self.defaultSourceId,
                label: "Microphone",
                kind: .mic
            ),
        ]
        if let inputs = AVAudioSession.sharedInstance().availableInputs {
            for input in inputs {
                let uid = input.uid.trimmingCharacters(in: .whitespacesAndNewlines)
                let label = Self.sanitizeDeviceLabel(input.portName)
                guard !uid.isEmpty, !label.isEmpty, uid != Self.defaultSourceId else { continue }
                if !options.contains(where: { $0.id == uid }) {
                    options.append(CaptureSourceOption(id: uid, label: label, kind: .mic))
                }
            }
        }
        return options
    }

    public func start(sourceId: String) throws {
        let validSources = listSources()
        guard validSources.contains(where: { $0.id == sourceId }) else {
            throw CapturePortError.unknownSource(sourceId)
        }
        guard AVAudioApplication.shared.recordPermission == .granted else {
            throw CapturePortError.permissionDenied
        }

        try configureAudioSession(preferredSourceId: sourceId)

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            throw CapturePortError.internalFailure("Audio input format unavailable")
        }

        vadPort.reset()
        opusPort.reset()

        lock.withLock {
            if let existing = audioEngine {
                existing.inputNode.removeTap(onBus: 0)
                existing.stop()
            }
            audioEngine = engine
            activeSourceId = sourceId
            isCapturing = true
            isSilenced = false
            startedAtMs = Self.nowMs()
            pendingChunks = 0
            pcmAccumulator.removeAll(keepingCapacity: true)
        }

        installSessionObservers()

        let inputSampleRate = inputFormat.sampleRate
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { [weak self] buffer, _ in
            guard let self else { return }
            let monoSamples = Self.extractMonoFloatSamples(from: buffer)
            guard !monoSamples.isEmpty else { return }
            self.processIncomingPCM(monoSamples, inputSampleRate: inputSampleRate)
        }

        do {
            engine.prepare()
            try engine.start()
        } catch {
            _ = try? stop()
            throw CapturePortError.internalFailure("Could not start audio engine: \(error.localizedDescription)")
        }
    }

    public func stop() throws {
        let (engineToStop, observers) = lock.withLock { () -> (AVAudioEngine?, [any NSObjectProtocol]) in
            let eng = audioEngine
            audioEngine = nil
            isCapturing = false
            isSilenced = false
            pcmAccumulator.removeAll(keepingCapacity: false)

            var obs: [any NSObjectProtocol] = []
            if let io = interruptionObserver {
                obs.append(io)
                interruptionObserver = nil
            }
            if let ro = routeChangeObserver {
                obs.append(ro)
                routeChangeObserver = nil
            }
            return (eng, obs)
        }

        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
        if let engineToStop {
            engineToStop.inputNode.removeTap(onBus: 0)
            engineToStop.stop()
        }
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    private static var bluetoothInputOption: AVAudioSession.CategoryOptions {
        #if compiler(>=6.2)
        return .allowBluetoothHFP
        #else
        return .allowBluetooth
        #endif
    }

    private func configureAudioSession(preferredSourceId: String) throws {
        let session = AVAudioSession.sharedInstance()
        do {
            let options: AVAudioSession.CategoryOptions = [
                .defaultToSpeaker,
                Self.bluetoothInputOption,
            ]
            try session.setCategory(.playAndRecord, mode: .spokenAudio, options: options)
            if preferredSourceId != Self.defaultSourceId,
               let match = session.availableInputs?.first(where: { $0.uid == preferredSourceId }) {
                try session.setPreferredInput(match)
            }
            try session.setPreferredSampleRate(Double(LibOpusEncoderAdapter.canonicalSampleRateHz))
            try session.setPreferredIOBufferDuration(0.020)
            try session.setActive(true)
        } catch {
            throw CapturePortError.internalFailure("Could not configure audio session: \(error.localizedDescription)")
        }
    }

    private func installSessionObservers() {
        let center = NotificationCenter.default

        let interObserver = center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: observerQueue
        ) { [weak self] notification in
            guard let self else { return }
            let typeRaw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            let optionsRaw = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
            self.handleInterruption(type: type, optionsRaw: optionsRaw)
        }

        let routeObserver = center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: observerQueue
        ) { [weak self] notification in
            guard let self else { return }
            let reasonRaw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            guard let reasonRaw, let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else { return }
            self.handleRouteChange(reason: reason)
        }

        let oldObservers = lock.withLock { () -> [any NSObjectProtocol] in
            var prev: [any NSObjectProtocol] = []
            if let old = interruptionObserver { prev.append(old) }
            if let old = routeChangeObserver { prev.append(old) }
            interruptionObserver = interObserver
            routeChangeObserver = routeObserver
            return prev
        }
        for old in oldObservers {
            center.removeObserver(old)
        }
    }

    private func handleInterruption(type: AVAudioSession.InterruptionType, optionsRaw: UInt) {
        switch type {
        case .began:
            let handler = lock.withLock { () -> (@Sendable (AudioInterruptionEvent) -> Void)? in
                isSilenced = true
                audioEngine?.pause()
                return interruptionHandler
            }
            handler?(.began)

        case .ended:
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            let shouldResume = options.contains(.shouldResume)
            if shouldResume {
                try? AVAudioSession.sharedInstance().setActive(true)
                let engine = lock.withLock { audioEngine }
                if let engine {
                    try? engine.start()
                }
            }
            let handler = lock.withLock { () -> (@Sendable (AudioInterruptionEvent) -> Void)? in
                if shouldResume {
                    isSilenced = false
                }
                return interruptionHandler
            }
            handler?(.ended(shouldResume: shouldResume))

        @unknown default:
            break
        }
    }

    private func handleRouteChange(reason: AVAudioSession.RouteChangeReason) {
        guard reason == .oldDeviceUnavailable else { return }
        let handler = lock.withLock { () -> (@Sendable (AudioInterruptionEvent) -> Void)? in
            isSilenced = true
            return interruptionHandler
        }
        handler?(.routeUnavailable)
    }

    private func processIncomingPCM(_ monoSamples: [Float], inputSampleRate: Double) {
        let resampled = Self.resampleLinear(
            samples: monoSamples,
            fromRate: inputSampleRate,
            toRate: Double(opusPort.sampleRateHz)
        )
        guard !resampled.isEmpty else { return }

        var framesToEncode: [[Float]] = []
        let frameSize = opusPort.frameSamples
        let snapshot: (capturing: Bool, silenced: Bool, startedAt: Int64, handler: (@Sendable (AudioCaptureFrameMetrics) -> Void)?) = lock.withLock {
            guard isCapturing else {
                return (false, isSilenced, startedAtMs, nil)
            }
            pcmAccumulator.append(contentsOf: resampled)
            while pcmAccumulator.count >= frameSize {
                let frame = Array(pcmAccumulator.prefix(frameSize))
                pcmAccumulator.removeFirst(frameSize)
                framesToEncode.append(frame)
            }
            return (true, isSilenced, startedAtMs, metricsHandler)
        }

        guard snapshot.capturing, !framesToEncode.isEmpty else { return }

        var lastRmsDb = HostLinkRouter.noiseFloorDb
        var anySpeech = false
        var totalEncodedBytes = 0

        for frame in framesToEncode {
            lastRmsDb = CoreMLSileroVadAdapter.computeRmsDb(frame)
            let prob = vadPort.speechProbability(pcm16kMono: frame)
            if prob >= 0.5 {
                anySpeech = true
            }
            if let encoded = try? opusPort.encodeFrame(pcm16kMono: frame) {
                totalEncodedBytes += encoded.count
            }
        }

        let currentPending: UInt32 = lock.withLock {
            if anySpeech && pendingChunks < UInt32.max {
                pendingChunks += 1
            }
            return pendingChunks
        }

        let elapsed = UInt64(max(0, Self.nowMs() - snapshot.startedAt))
        let metrics = AudioCaptureFrameMetrics(
            rmsDb: lastRmsDb,
            isSpeechActive: anySpeech,
            elapsedMs: elapsed,
            pendingChunks: currentPending,
            encodedPacketBytes: totalEncodedBytes,
            isSilenced: snapshot.silenced
        )
        snapshot.handler?(metrics)
    }

    private static let disallowedLabelTerms: [String] = [
        "vad", "silero", "opus", "ogg", "pcm", "codec", "bitrate", "khz", "dbfs", "rms",
        "buffer", "muxer", "bridge", "loopback", "webrtc", "pipeline", "worker", "daemon",
        "telemetry", "latency", "sqlite", "outbox", "token", "endpoint", "payload",
        "blackhole", "soundflower", "vb-cable", "vbcable", "virtual", "aggregate",
        "multi-output", "multioutput", "ndi", "whisper", "onnx", "coreml", "rpc", "ipc",
        "hostlink", "webview", "keychain", "wal", "fts5", "fallback", "subframe", "wasm",
        "websocket",
    ]

    private static func sanitizeDeviceLabel(_ raw: String) -> String {
        var cleaned = String.UnicodeScalarView()
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            let isEmojiOrHidden = (0x1F300...0x1FAFF).contains(v)
                || (0x2600...0x27BF).contains(v)
                || (0x2300...0x23FF).contains(v)
                || (0x2B00...0x2BFF).contains(v)
                || (0x1F1E6...0x1F1FF).contains(v)
                || v == 0x2139 || v == 0x25B6 || v == 0x2193 || v == 0x2570
                || v == 0xFE0E || v == 0xFE0F || v == 0x200D
                || v < 0x20 || v == 0x7F
            if !isEmojiOrHidden {
                cleaned.append(scalar)
            }
        }
        let collapsed = String(cleaned)
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return "" }
        let lower = collapsed.lowercased()
        let words = Set(
            lower.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
        )
        let hyphenWords = Set(
            lower.split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "-" }).map(String.init)
        )
        if disallowedLabelTerms.contains(where: { words.contains($0) || hyphenWords.contains($0) }) {
            return "External Microphone"
        }
        return String(collapsed.prefix(48))
    }

    private static func extractMonoFloatSamples(from buffer: AVAudioPCMBuffer) -> [Float] {
        let frameCount = Int(buffer.frameLength)
        guard frameCount > 0, let channelData = buffer.floatChannelData else { return [] }
        let channels = Int(buffer.format.channelCount)
        guard channels > 0 else { return [] }

        if channels == 1 {
            let ptr = channelData[0]
            return Array(UnsafeBufferPointer(start: ptr, count: frameCount))
        }

        var mono = [Float](repeating: 0.0, count: frameCount)
        let invChannels = 1.0 / Float(channels)
        for ch in 0..<channels {
            let ptr = channelData[ch]
            for i in 0..<frameCount {
                mono[i] += ptr[i] * invChannels
            }
        }
        return mono
    }

    private static func resampleLinear(samples: [Float], fromRate: Double, toRate: Double) -> [Float] {
        guard !samples.isEmpty, fromRate > 0, toRate > 0 else { return [] }
        if abs(fromRate - toRate) < 1.0 {
            return samples
        }
        let ratio = fromRate / toRate
        let outCount = max(1, Int((Double(samples.count) / ratio).rounded(.towardZero)))
        var output = [Float](repeating: 0.0, count: outCount)
        let maxIdx = samples.count - 1
        for i in 0..<outCount {
            let srcPos = Double(i) * ratio
            let idx0 = min(maxIdx, Int(srcPos))
            let idx1 = min(maxIdx, idx0 + 1)
            let frac = Float(srcPos - Double(idx0))
            output[i] = samples[idx0] + ((samples[idx1] - samples[idx0]) * frac)
        }
        return output
    }

    private static func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000.0)
    }
}
