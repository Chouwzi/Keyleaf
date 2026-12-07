import Foundation
#if os(macOS)
import AudioToolbox
import CoreAudio
import Darwin
#endif

/// Canonical status codes mirroring `include/audio_tap_bridge.h` and Rust `desktop_shell::macos_tap`.
public enum KeyleafAudioTapStatus: Int32, Sendable, Equatable {
    case ok = 0
    case idle = 1
    case tccSilentFrameDenied = 2
    case invalidHandle = -1
    case hardwareUnavailable = -2
    case invalidArgument = -3
}

/// Deterministic watchdog detecting macOS 14.2+ silent-frame TCC System Audio permission denials.
///
/// When System Audio Recording permission is revoked on macOS, `AudioHardwareCreateProcessTap`
/// may succeed yet deliver continuous all-zero PCM buffers. This watchdog counts consecutive
/// silent frames while capture is active and flips to `.tccSilentFrameDenied` once the configured
/// threshold is reached, resetting immediately on any valid non-silent frame.
public struct SilentFrameWatchdog: Sendable, Equatable {
    public static let defaultAmplitudeEpsilon: Float = 1e-5

    public let silentFrameThreshold: UInt32
    public let amplitudeEpsilon: Float
    public private(set) var consecutiveSilentFrames: UInt32 = 0
    public private(set) var isDenied: Bool = false

    public init(
        silentFrameThreshold: UInt32,
        amplitudeEpsilon: Float = SilentFrameWatchdog.defaultAmplitudeEpsilon
    ) {
        self.silentFrameThreshold = max(1, silentFrameThreshold)
        self.amplitudeEpsilon = amplitudeEpsilon.isFinite && amplitudeEpsilon > 0
            ? amplitudeEpsilon
            : SilentFrameWatchdog.defaultAmplitudeEpsilon
    }

    /// Evaluates one PCM frame while capture is active.
    /// Non-finite samples (`NaN` / `Inf`) are ignored rather than counted as audible signal.
    @discardableResult
    public mutating func observeFrame(_ samples: UnsafeBufferPointer<Float>) -> KeyleafAudioTapStatus {
        var hasAudibleSample = false
        for sample in samples {
            if sample.isFinite && abs(sample) >= amplitudeEpsilon {
                hasAudibleSample = true
                break
            }
        }
        return recordFrameResult(hasAudibleSample: hasAudibleSample)
    }

    /// Convenience overload for Swift callers passing an array slice.
    @discardableResult
    public mutating func observeFrame(_ samples: [Float]) -> KeyleafAudioTapStatus {
        samples.withUnsafeBufferPointer { observeFrame($0) }
    }

    public mutating func reset() {
        consecutiveSilentFrames = 0
        isDenied = false
    }

    private mutating func recordFrameResult(hasAudibleSample: Bool) -> KeyleafAudioTapStatus {
        if hasAudibleSample {
            consecutiveSilentFrames = 0
            isDenied = false
            return .ok
        }

        if consecutiveSilentFrames < UInt32.max {
            consecutiveSilentFrames += 1
        }
        if consecutiveSilentFrames >= silentFrameThreshold {
            isDenied = true
            return .tccSilentFrameDenied
        }
        return .ok
    }
}

/// Hardware abstraction allowing real macOS 14.2+ CoreAudio Process Taps in production
/// and deterministic synthetic drivers in unit tests.
public protocol AudioTapHardwareDriver: Sendable {
    func startTap() -> KeyleafAudioTapStatus
    func stopTap()
}

/// Deterministic no-hardware driver used for unit tests and headless CI runs.
public final class SyntheticAudioTapDriver: AudioTapHardwareDriver, @unchecked Sendable {
    private let lock = NSLock()
    private var running = false

    public init() {}

    public func startTap() -> KeyleafAudioTapStatus {
        lock.lock()
        running = true
        lock.unlock()
        return .ok
    }

    public func stopTap() {
        lock.lock()
        running = false
        lock.unlock()
    }

    public var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return running
    }
}

#if os(macOS)
/// Native macOS 14.2+ CoreAudio Process Tap driver excluding Keyleaf's own PID.
@available(macOS 14.2, *)
public final class CoreAudioProcessTapDriver: AudioTapHardwareDriver, @unchecked Sendable {
    private let lock = NSLock()
    private var tapID: AudioObjectID = AudioObjectID(kAudioObjectUnknown)

    public init() {}

    public func startTap() -> KeyleafAudioTapStatus {
        lock.lock()
        defer { lock.unlock() }
        if tapID != AudioObjectID(kAudioObjectUnknown) {
            return .ok
        }

        let excludedObjects = Self.resolveCurrentProcessObjectID().map { [$0] } ?? []
        let description = CATapDescription(monoGlobalTapButExcludeProcesses: excludedObjects)
        description.name = "Keyleaf System Audio"
        description.isPrivate = true
        description.muteBehavior = .unmuted

        var createdTapID = AudioObjectID(kAudioObjectUnknown)
        let status = AudioHardwareCreateProcessTap(description, &createdTapID)
        guard status == noErr, createdTapID != AudioObjectID(kAudioObjectUnknown) else {
            return .hardwareUnavailable
        }

        tapID = createdTapID
        return .ok
    }

    public func stopTap() {
        lock.lock()
        let activeTapID = tapID
        tapID = AudioObjectID(kAudioObjectUnknown)
        lock.unlock()

        if activeTapID != AudioObjectID(kAudioObjectUnknown) {
            _ = AudioHardwareDestroyProcessTap(activeTapID)
        }
    }

    deinit {
        stopTap()
    }

    private static func resolveCurrentProcessObjectID() -> AudioObjectID? {
        var pid = getpid()
        var processObjectID = AudioObjectID(kAudioObjectUnknown)
        var dataSize = UInt32(MemoryLayout<AudioObjectID>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            UInt32(MemoryLayout<pid_t>.size),
            &pid,
            &dataSize,
            &processObjectID
        )
        guard status == noErr, processObjectID != AudioObjectID(kAudioObjectUnknown) else {
            return nil
        }
        return processObjectID
    }
}
#endif

/// Thread-safe audio tap session owning lifecycle state, driver handle, and TCC watchdog.
public final class AudioTapSession: @unchecked Sendable {
    public static let minSampleRateHz: UInt32 = 8_000
    public static let maxSampleRateHz: UInt32 = 192_000
    public static let maxTestFrameSamples: Int = 1_048_576

    public let sampleRateHz: UInt32

    private let lock = NSLock()
    private let driver: any AudioTapHardwareDriver
    private var watchdog: SilentFrameWatchdog
    private var isActive: Bool = false

    public init(
        sampleRateHz: UInt32,
        silentFrameThreshold: UInt32,
        driver: any AudioTapHardwareDriver
    ) {
        self.sampleRateHz = sampleRateHz
        self.driver = driver
        self.watchdog = SilentFrameWatchdog(silentFrameThreshold: silentFrameThreshold)
    }

    public func start() -> KeyleafAudioTapStatus {
        lock.lock()
        defer { lock.unlock() }
        if isActive {
            return watchdog.isDenied ? .tccSilentFrameDenied : .ok
        }

        let startStatus = driver.startTap()
        guard startStatus == .ok else {
            return startStatus
        }

        watchdog.reset()
        isActive = true
        return .ok
    }

    public func stop() -> KeyleafAudioTapStatus {
        lock.lock()
        defer { lock.unlock() }
        let wasActive = isActive
        isActive = false
        watchdog.reset()

        if wasActive {
            driver.stopTap()
        }
        return .ok
    }

    public func processPcmFrame(_ samples: UnsafeBufferPointer<Float>) -> KeyleafAudioTapStatus {
        lock.lock()
        defer { lock.unlock() }
        guard isActive else {
            return .idle
        }
        return watchdog.observeFrame(samples)
    }

    public func pollStatus() -> KeyleafAudioTapStatus {
        lock.lock()
        defer { lock.unlock() }
        guard isActive else {
            return .idle
        }
        return watchdog.isDenied ? .tccSilentFrameDenied : .ok
    }

    deinit {
        _ = stop()
    }
}

/// Monotonic handle table preventing use-after-free, double-destroy, and forged pointer derefs.
private final class HandleRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var nextID: UInt = 1
    private var sessions: [UInt: AudioTapSession] = [:]

    func insert(_ session: AudioTapSession) -> OpaquePointer? {
        lock.lock()
        defer { lock.unlock() }
        while nextID == 0 || sessions[nextID] != nil {
            nextID &+= 1
        }
        let id = nextID
        nextID &+= 1
        sessions[id] = session
        return OpaquePointer(bitPattern: id)
    }

    func session(for handle: OpaquePointer?) -> AudioTapSession? {
        guard let handle else { return nil }
        let id = UInt(bitPattern: handle)
        lock.lock()
        defer { lock.unlock() }
        return sessions[id]
    }

    func remove(for handle: OpaquePointer?) -> AudioTapSession? {
        guard let handle else { return nil }
        let id = UInt(bitPattern: handle)
        lock.lock()
        defer { lock.unlock() }
        return sessions.removeValue(forKey: id)
    }
}

private let globalHandleRegistry = HandleRegistry()

private func makeHardwareDriver() -> (any AudioTapHardwareDriver)? {
    #if os(macOS)
    if #available(macOS 14.2, *) {
        return CoreAudioProcessTapDriver()
    }
    return nil
    #else
    return nil
    #endif
}

@_cdecl("keyleaf_audio_tap_create")
public func keyleaf_audio_tap_create(
    _ sampleRateHz: UInt32,
    _ silentFrameThreshold: UInt32,
    _ useHardwareTap: Bool
) -> OpaquePointer? {
    guard
        sampleRateHz >= AudioTapSession.minSampleRateHz,
        sampleRateHz <= AudioTapSession.maxSampleRateHz,
        silentFrameThreshold > 0
    else {
        return nil
    }

    let driver: any AudioTapHardwareDriver
    if useHardwareTap {
        guard let hardwareDriver = makeHardwareDriver() else {
            return nil
        }
        driver = hardwareDriver
    } else {
        driver = SyntheticAudioTapDriver()
    }

    let session = AudioTapSession(
        sampleRateHz: sampleRateHz,
        silentFrameThreshold: silentFrameThreshold,
        driver: driver
    )
    return globalHandleRegistry.insert(session)
}

@_cdecl("keyleaf_audio_tap_start")
public func keyleaf_audio_tap_start(_ handle: OpaquePointer?) -> Int32 {
    guard let session = globalHandleRegistry.session(for: handle) else {
        return KeyleafAudioTapStatus.invalidHandle.rawValue
    }
    return session.start().rawValue
}

@_cdecl("keyleaf_audio_tap_stop")
public func keyleaf_audio_tap_stop(_ handle: OpaquePointer?) -> Int32 {
    guard let session = globalHandleRegistry.session(for: handle) else {
        return KeyleafAudioTapStatus.invalidHandle.rawValue
    }
    return session.stop().rawValue
}

@_cdecl("keyleaf_audio_tap_destroy")
public func keyleaf_audio_tap_destroy(_ handle: OpaquePointer?) -> Int32 {
    guard let session = globalHandleRegistry.remove(for: handle) else {
        return KeyleafAudioTapStatus.invalidHandle.rawValue
    }
    _ = session.stop()
    return KeyleafAudioTapStatus.ok.rawValue
}

@_cdecl("keyleaf_audio_tap_push_pcm_for_test")
public func keyleaf_audio_tap_push_pcm_for_test(
    _ handle: OpaquePointer?,
    _ samples: UnsafePointer<Float>?,
    _ sampleCount: UInt
) -> Int32 {
    guard let session = globalHandleRegistry.session(for: handle) else {
        return KeyleafAudioTapStatus.invalidHandle.rawValue
    }
    guard
        let samples,
        sampleCount > 0,
        sampleCount <= UInt(AudioTapSession.maxTestFrameSamples),
        let count = Int(exactly: sampleCount)
    else {
        return KeyleafAudioTapStatus.invalidArgument.rawValue
    }

    let buffer = UnsafeBufferPointer(start: samples, count: count)
    return session.processPcmFrame(buffer).rawValue
}

@_cdecl("keyleaf_audio_tap_poll_status")
public func keyleaf_audio_tap_poll_status(_ handle: OpaquePointer?) -> Int32 {
    guard let session = globalHandleRegistry.session(for: handle) else {
        return KeyleafAudioTapStatus.invalidHandle.rawValue
    }
    return session.pollStatus().rawValue
}
