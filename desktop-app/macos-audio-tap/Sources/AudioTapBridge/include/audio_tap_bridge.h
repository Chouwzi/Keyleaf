#ifndef KEYLEAF_AUDIO_TAP_BRIDGE_H
#define KEYLEAF_AUDIO_TAP_BRIDGE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Opaque handle owned by AudioTapBridge's thread-safe handle registry. */
typedef struct KeyleafAudioTap KeyleafAudioTap;

/** Status codes returned by the macOS AudioTapBridge C ABI. */
typedef enum KeyleafAudioTapStatus {
    KEYLEAF_AUDIO_TAP_OK = 0,
    KEYLEAF_AUDIO_TAP_IDLE = 1,
    KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED = 2,
    KEYLEAF_AUDIO_TAP_INVALID_HANDLE = -1,
    KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE = -2,
    KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT = -3
} KeyleafAudioTapStatus;

/**
 * Allocates a new audio tap session.
 * Returns NULL if sample_rate_hz is outside [8000, 192000] or silent_frame_threshold == 0.
 * Pass use_hardware_tap=true for CoreAudio Process Tap capture, or false for synthetic test injection.
 */
KeyleafAudioTap *keyleaf_audio_tap_create(
    uint32_t sample_rate_hz,
    uint32_t silent_frame_threshold,
    bool use_hardware_tap
);

/** Starts capture idempotently. Returns KEYLEAF_AUDIO_TAP_OK or a negative error status. */
int32_t keyleaf_audio_tap_start(KeyleafAudioTap *handle);

/** Stops capture idempotently and resets the watchdog. */
int32_t keyleaf_audio_tap_stop(KeyleafAudioTap *handle);

/** Stops and destroys the handle. Subsequent calls with the same handle return INVALID_HANDLE. */
int32_t keyleaf_audio_tap_destroy(KeyleafAudioTap *handle);

/**
 * Injects a PCM float frame into an active session to deterministically verify
 * the Silent-Frame TCC Watchdog over the C ABI.
 */
int32_t keyleaf_audio_tap_push_pcm_for_test(
    KeyleafAudioTap *handle,
    const float *samples,
    size_t sample_count
);

/** Returns the current KeyleafAudioTapStatus for the handle. */
int32_t keyleaf_audio_tap_poll_status(KeyleafAudioTap *handle);

#ifdef __cplusplus
}
#endif

#endif /* KEYLEAF_AUDIO_TAP_BRIDGE_H */
