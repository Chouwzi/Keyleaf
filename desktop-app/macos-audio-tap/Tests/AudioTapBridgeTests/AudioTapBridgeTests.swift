import AudioTapBridge
import Dispatch
import Foundation
import XCTest

final class AudioTapBridgeTests: XCTestCase {
    func testSilentFrameWatchdogTriggersAtExactThresholdAndResetsOnRealAudio() {
        var watchdog = SilentFrameWatchdog(silentFrameThreshold: 3)
        let silentFrame = [Float](repeating: 0.0, count: 320)
        let nearSilentFrame = [Float](repeating: 1e-7, count: 320)
        let audibleFrame: [Float] = [0.0, 0.0, 0.05, -0.04]

        XCTAssertEqual(watchdog.observeFrame(silentFrame), .ok)
        XCTAssertEqual(watchdog.consecutiveSilentFrames, 1)
        XCTAssertFalse(watchdog.isDenied)

        XCTAssertEqual(watchdog.observeFrame(nearSilentFrame), .ok)
        XCTAssertEqual(watchdog.consecutiveSilentFrames, 2)
        XCTAssertFalse(watchdog.isDenied)

        XCTAssertEqual(watchdog.observeFrame(silentFrame), .tccSilentFrameDenied)
        XCTAssertEqual(watchdog.consecutiveSilentFrames, 3)
        XCTAssertTrue(watchdog.isDenied)

        // Non-finite samples must not clear TCC silent-frame denial.
        let nonFiniteFrame: [Float] = [Float.nan, Float.infinity, -Float.infinity]
        XCTAssertEqual(watchdog.observeFrame(nonFiniteFrame), .tccSilentFrameDenied)
        XCTAssertTrue(watchdog.isDenied)

        // Real audible frame resets immediately.
        XCTAssertEqual(watchdog.observeFrame(audibleFrame), .ok)
        XCTAssertEqual(watchdog.consecutiveSilentFrames, 0)
        XCTAssertFalse(watchdog.isDenied)
    }

    func testSessionStartStopLifecycleIdempotencyAndRecovery() {
        let driver = SyntheticAudioTapDriver()
        let session = AudioTapSession(
            sampleRateHz: 16_000,
            silentFrameThreshold: 2,
            driver: driver
        )

        XCTAssertEqual(session.pollStatus(), .idle)
        XCTAssertEqual(session.stop(), .ok)
        XCTAssertFalse(driver.isRunning)

        // Idempotent start
        XCTAssertEqual(session.start(), .ok)
        XCTAssertTrue(driver.isRunning)
        XCTAssertEqual(session.start(), .ok)
        XCTAssertEqual(session.pollStatus(), .ok)

        // Trigger TCC silent-frame denial
        let zeros = [Float](repeating: 0.0, count: 160)
        zeros.withUnsafeBufferPointer { buf in
            XCTAssertEqual(session.processPcmFrame(buf), .ok)
            XCTAssertEqual(session.processPcmFrame(buf), .tccSilentFrameDenied)
        }
        XCTAssertEqual(session.pollStatus(), .tccSilentFrameDenied)

        // Idempotent stop resets denial and stops driver
        XCTAssertEqual(session.stop(), .ok)
        XCTAssertFalse(driver.isRunning)
        XCTAssertEqual(session.stop(), .ok)
        XCTAssertEqual(session.pollStatus(), .idle)

        // Pushing while idle stays idle without tripping watchdog
        zeros.withUnsafeBufferPointer { buf in
            XCTAssertEqual(session.processPcmFrame(buf), .idle)
        }

        // Fresh start recovers cleanly
        XCTAssertEqual(session.start(), .ok)
        XCTAssertEqual(session.pollStatus(), .ok)
    }

    func testCAbiNullInvalidAndDestroyedHandlesFailSafely() {
        let invalidRaw = OpaquePointer(bitPattern: 0xDEAD_BEEF)
        let sample: [Float] = [0.25]

        // Invalid creation parameters return nil
        XCTAssertNil(keyleaf_audio_tap_create(0, 3, false))
        XCTAssertNil(keyleaf_audio_tap_create(16_000, 0, false))
        XCTAssertNil(keyleaf_audio_tap_create(999_999, 3, false))

        // Nil and bogus handles return INVALID_HANDLE without crashing
        for badHandle in [nil, invalidRaw] {
            XCTAssertEqual(
                keyleaf_audio_tap_start(badHandle),
                KeyleafAudioTapStatus.invalidHandle.rawValue
            )
            XCTAssertEqual(
                keyleaf_audio_tap_stop(badHandle),
                KeyleafAudioTapStatus.invalidHandle.rawValue
            )
            XCTAssertEqual(
                keyleaf_audio_tap_poll_status(badHandle),
                KeyleafAudioTapStatus.invalidHandle.rawValue
            )
            XCTAssertEqual(
                keyleaf_audio_tap_destroy(badHandle),
                KeyleafAudioTapStatus.invalidHandle.rawValue
            )
            sample.withUnsafeBufferPointer { buf in
                XCTAssertEqual(
                    keyleaf_audio_tap_push_pcm_for_test(badHandle, buf.baseAddress, UInt(buf.count)),
                    KeyleafAudioTapStatus.invalidHandle.rawValue
                )
            }
        }

        // Destroyed handle cannot be reused or double-destroyed
        let handle = keyleaf_audio_tap_create(16_000, 2, false)
        XCTAssertNotNil(handle)
        XCTAssertEqual(keyleaf_audio_tap_destroy(handle), KeyleafAudioTapStatus.ok.rawValue)
        XCTAssertEqual(
            keyleaf_audio_tap_destroy(handle),
            KeyleafAudioTapStatus.invalidHandle.rawValue
        )
        XCTAssertEqual(
            keyleaf_audio_tap_poll_status(handle),
            KeyleafAudioTapStatus.invalidHandle.rawValue
        )
    }

    func testCAbiRoundTripWatchdogAndArgumentBounds() {
        let handle = keyleaf_audio_tap_create(16_000, 3, false)
        XCTAssertNotNil(handle)
        defer { _ = keyleaf_audio_tap_destroy(handle) }

        XCTAssertEqual(keyleaf_audio_tap_poll_status(handle), KeyleafAudioTapStatus.idle.rawValue)
        XCTAssertEqual(keyleaf_audio_tap_start(handle), KeyleafAudioTapStatus.ok.rawValue)
        XCTAssertEqual(keyleaf_audio_tap_poll_status(handle), KeyleafAudioTapStatus.ok.rawValue)

        // Null pointer, zero length, and oversized frame are rejected cleanly
        XCTAssertEqual(
            keyleaf_audio_tap_push_pcm_for_test(handle, nil, 160),
            KeyleafAudioTapStatus.invalidArgument.rawValue
        )
        let silent = [Float](repeating: 0.0, count: 320)
        silent.withUnsafeBufferPointer { buf in
            XCTAssertEqual(
                keyleaf_audio_tap_push_pcm_for_test(handle, buf.baseAddress, 0),
                KeyleafAudioTapStatus.invalidArgument.rawValue
            )
            XCTAssertEqual(
                keyleaf_audio_tap_push_pcm_for_test(
                    handle,
                    buf.baseAddress,
                    UInt(AudioTapSession.maxTestFrameSamples + 1)
                ),
                KeyleafAudioTapStatus.invalidArgument.rawValue
            )

            // Frames 1..2 stay OK; frame 3 trips TCC_SILENT_FRAME_DENIED
            XCTAssertEqual(
                keyleaf_audio_tap_push_pcm_for_test(handle, buf.baseAddress, UInt(buf.count)),
                KeyleafAudioTapStatus.ok.rawValue
            )
            XCTAssertEqual(
                keyleaf_audio_tap_push_pcm_for_test(handle, buf.baseAddress, UInt(buf.count)),
                KeyleafAudioTapStatus.ok.rawValue
            )
            XCTAssertEqual(
                keyleaf_audio_tap_push_pcm_for_test(handle, buf.baseAddress, UInt(buf.count)),
                KeyleafAudioTapStatus.tccSilentFrameDenied.rawValue
            )
        }
        XCTAssertEqual(
            keyleaf_audio_tap_poll_status(handle),
            KeyleafAudioTapStatus.tccSilentFrameDenied.rawValue
        )

        // Non-silent frame clears denial back to OK
        let speech = [Float](repeating: 0.12, count: 320)
        speech.withUnsafeBufferPointer { buf in
            XCTAssertEqual(
                keyleaf_audio_tap_push_pcm_for_test(handle, buf.baseAddress, UInt(buf.count)),
                KeyleafAudioTapStatus.ok.rawValue
            )
        }
        XCTAssertEqual(keyleaf_audio_tap_poll_status(handle), KeyleafAudioTapStatus.ok.rawValue)

        // Stop transitions back to IDLE
        XCTAssertEqual(keyleaf_audio_tap_stop(handle), KeyleafAudioTapStatus.ok.rawValue)
        XCTAssertEqual(keyleaf_audio_tap_poll_status(handle), KeyleafAudioTapStatus.idle.rawValue)
    }

    func testConcurrentCAbiPushAndPollThreadSafety() {
        let handle = keyleaf_audio_tap_create(16_000, 100, false)
        XCTAssertNotNil(handle)
        defer { _ = keyleaf_audio_tap_destroy(handle) }

        XCTAssertEqual(keyleaf_audio_tap_start(handle), KeyleafAudioTapStatus.ok.rawValue)

        let rawBits = handle.map { UInt(bitPattern: $0) } ?? 0
        DispatchQueue.concurrentPerform(iterations: 64) { idx in
            let ptr = OpaquePointer(bitPattern: rawBits)
            let frame: [Float] = idx.isMultiple(of: 2) ? [0.0, 0.0, 0.0] : [0.2, -0.2, 0.1]
            frame.withUnsafeBufferPointer { buf in
                let pushStatus = keyleaf_audio_tap_push_pcm_for_test(ptr, buf.baseAddress, UInt(buf.count))
                XCTAssertTrue(
                    pushStatus == KeyleafAudioTapStatus.ok.rawValue
                        || pushStatus == KeyleafAudioTapStatus.tccSilentFrameDenied.rawValue
                )
            }
            let polled = keyleaf_audio_tap_poll_status(ptr)
            XCTAssertTrue(
                polled == KeyleafAudioTapStatus.ok.rawValue
                    || polled == KeyleafAudioTapStatus.tccSilentFrameDenied.rawValue
            )
        }
    }
}
