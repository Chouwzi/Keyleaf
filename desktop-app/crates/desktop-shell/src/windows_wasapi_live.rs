//! Real Windows WASAPI audio capture backend (`LiveWasapiBackend`) implementing [`WasapiBackend`].
//!
//! Supports:
//! - `mic_default`: default active recording microphone (`eCapture`, shared mode).
//! - `system_loopback`: default system audio render endpoint (`eRender`, `AUDCLNT_STREAMFLAGS_LOOPBACK`).
//! - `app_loopback:<pid>`: Windows 10 20348+ / Windows 11 per-process loopback via
//!   `ActivateAudioInterfaceAsync` (`VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK`).
//! - Safe active capture endpoint enumeration (`list_live_capture_sources()`).
//!
//! Safety & lifetime invariants:
//! - Every `unsafe` block is strictly scoped to a single Win32/COM call and paired with a
//!   `// SAFETY:` justification.
//! - COM initialization uses a `!Send` RAII [`ComApartmentGuard`] (`COINIT_MULTITHREADED`), calling
//!   `CoUninitialize` ONLY when `CoInitializeEx` returned `S_OK` or `S_FALSE` (never on
//!   `RPC_E_CHANGED_MODE`). All COM interface pointers live in an inner scope dropped BEFORE the guard.
//! - Every Win32 handle (`HANDLE`), `PROPVARIANT`, `WAVEFORMATEX`, `PWSTR`, `IAudioClient::Start`,
//!   and `IAudioCaptureClient::GetBuffer` is wrapped in an RAII guard for leak-free teardown.
//! - The `VT_BLOB` `PROPVARIANT` passed to `ActivateAudioInterfaceAsync` wraps a stack-pinned
//!   `AUDIOCLIENT_ACTIVATION_PARAMS` inside `ManuallyDrop` so `PropVariantClear` NEVER calls
//!   `CoTaskMemFree` on stack memory.

use std::collections::HashSet;
use std::fmt;
use std::marker::PhantomData;
use std::mem::{ManuallyDrop, size_of};
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use desktop_core::{CaptureSourceKind, CaptureSourceOption, PcmFrame};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{
    CloseHandle, E_INVALIDARG as WIN32_E_INVALIDARG, E_NOINTERFACE, E_NOTIMPL, HANDLE, HWND,
    LPARAM, MAX_PATH, RPC_E_CHANGED_MODE, S_FALSE, S_OK, WAIT_OBJECT_0,
};
use windows::Win32::Media::Audio::{
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    ActivateAudioInterfaceAsync, DEVICE_STATE_ACTIVE, IActivateAudioInterfaceCompletionHandler,
    IAudioCaptureClient, IAudioClient, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVE_FORMAT_PCM, WAVEFORMATEX, WAVEFORMATEXTENSIBLE, eCapture, eConsole, eRender,
};
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::Media::Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT};
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0, PropVariantClear,
};
use windows::Win32::System::Com::{
    BLOB, CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
    CoUninitialize, STGM_READ,
};
use windows::Win32::System::Threading::{
    CreateEventW, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    QueryFullProcessImageNameW, SetEvent, WaitForMultipleObjects, WaitForSingleObject,
};
use windows::Win32::System::Variant::{VT_BLOB, VT_LPWSTR};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
};
use windows_core::{BOOL, HRESULT, IUnknown, Interface, PWSTR};

use crate::windows_wasapi::{
    AppLoopbackTarget, BoundedPcmRingBuffer, DEFAULT_RING_CAPACITY_FRAMES, MAX_FRAME_SAMPLES,
    MAX_INPUT_CHANNELS, MAX_INPUT_SAMPLE_RATE_HZ, MIN_INPUT_SAMPLE_RATE_HZ, SOURCE_ID_MIC_DEFAULT,
    SOURCE_ID_SYSTEM_LOOPBACK, TARGET_SAMPLE_RATE_HZ, WasapiBackend, WasapiError,
    WasapiSampleFormat, decode_pcm_bytes_to_f32, normalize_to_16khz_mono, sanitize_device_label,
};

/// Shared-mode WASAPI requested buffer duration: 200 ms in 100-nanosecond REFERENCE_TIME units.
const BUFFER_DURATION_100NS: i64 = 2_000_000;
/// Maximum time to wait for `ActivateAudioInterfaceAsync` completion callback.
const ACTIVATION_TIMEOUT_MS: u32 = 5_000;
/// Maximum time to wait on the capture worker thread startup handshake.
const STARTUP_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(6);
/// Event wait slice inside the capture thread so silent loopback stays responsive to shutdown.
const EVENT_WAIT_SLICE_MS: u32 = 50;
/// Polling sleep slice when a render loopback driver rejects `AUDCLNT_STREAMFLAGS_EVENTCALLBACK`.
const POLL_WAIT_SLICE_MS: u32 = 10;
/// Upper bound on WASAPI packets drained per wakeup before re-checking `stop_flag`.
const MAX_PACKETS_PER_WAKE: usize = 64;
/// Upper bound on enumerated active capture devices returned by `list_live_capture_sources`.
const MAX_ENUMERATED_DEVICES: usize = 32;
/// Upper bound on enumerated running desktop apps returned by `list_app_targets`.
const MAX_ENUMERATED_APPS: usize = 64;

/// `!Send` RAII guard owning COM MTA initialization on the current thread.
struct ComApartmentGuard {
    should_uninit: bool,
    _not_send: PhantomData<*const ()>,
}

impl ComApartmentGuard {
    #[allow(unsafe_code)]
    fn init_mta() -> Result<Self, WasapiError> {
        // SAFETY: `CoInitializeEx` is thread-local and accepts `None` reserved pointer with
        // `COINIT_MULTITHREADED`. We only record `should_uninit = true` for `S_OK` / `S_FALSE`.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self {
                should_uninit: true,
                _not_send: PhantomData,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            // Thread already initialized COM in another apartment model; MSDN mandates NOT calling
            // `CoUninitialize` in this case.
            Ok(Self {
                should_uninit: false,
                _not_send: PhantomData,
            })
        } else {
            Err(WasapiError::from_hresult(hr.0 as u32))
        }
    }
}

impl Drop for ComApartmentGuard {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if self.should_uninit {
            // SAFETY: Paired 1:1 with a prior `S_OK`/`S_FALSE` `CoInitializeEx` on this same thread
            // (`ComApartmentGuard` is `!Send`). All COM interface guards drop before this guard.
            unsafe {
                CoUninitialize();
            }
            self.should_uninit = false;
        }
    }
}

/// RAII wrapper for a Win32 event `HANDLE` shared safely via `Arc` across threads / COM callbacks.
struct OwnedEvent {
    handle: HANDLE,
}

// SAFETY: Win32 manual/auto-reset event handles are kernel objects explicitly safe to signal
// (`SetEvent`) and wait on (`WaitForSingleObject` / `WaitForMultipleObjects`) from any thread,
// and `CloseHandle` runs exactly once when the final `Arc<OwnedEvent>` is dropped.
#[allow(unsafe_code)]
unsafe impl Send for OwnedEvent {}
// SAFETY: See `Send` justification above; kernel event operations are thread-safe.
#[allow(unsafe_code)]
unsafe impl Sync for OwnedEvent {}

impl OwnedEvent {
    #[allow(unsafe_code)]
    fn new(manual_reset: bool) -> Result<Self, WasapiError> {
        // SAFETY: Creating an unnamed, non-inheritable event with default security descriptor.
        let handle = unsafe { CreateEventW(None, manual_reset, false, None) }
            .map_err(|err| WasapiError::from_hresult(err.code().0 as u32))?;
        if handle.is_invalid() || handle.0.is_null() {
            return Err(WasapiError::Hresult(0x8007_0006)); // E_HANDLE
        }
        Ok(Self { handle })
    }

    fn raw(&self) -> HANDLE {
        self.handle
    }

    #[allow(unsafe_code)]
    fn signal(&self) {
        // SAFETY: `self.handle` is a valid, unclosed Win32 event handle owned by `self`.
        let _ = unsafe { SetEvent(self.handle) };
    }
}

impl Drop for OwnedEvent {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if !self.handle.is_invalid() && !self.handle.0.is_null() {
            // SAFETY: `self.handle` was created by `CreateEventW` and is closed exactly once here.
            let _ = unsafe { CloseHandle(self.handle) };
            self.handle = HANDLE(ptr::null_mut());
        }
    }
}

/// RAII wrapper for a non-shared Win32 process/kernel `HANDLE`.
struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0.0.is_null() {
            // SAFETY: `self.0` is an owned Win32 handle opened by `OpenProcess` and closed once here.
            let _ = unsafe { CloseHandle(self.0) };
            self.0 = HANDLE(ptr::null_mut());
        }
    }
}

/// RAII wrapper freeing a `WAVEFORMATEX*` allocated by `IAudioClient::GetMixFormat`.
struct OwnedWaveFormat(*mut WAVEFORMATEX);

impl Drop for OwnedWaveFormat {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` was returned by `IAudioClient::GetMixFormat` via COM task allocator.
            unsafe {
                CoTaskMemFree(Some(self.0.cast()));
            }
            self.0 = ptr::null_mut();
        }
    }
}

/// RAII wrapper freeing a `PWSTR` allocated by `IMMDevice::GetId`.
struct OwnedCoTaskPwstr(PWSTR);

impl Drop for OwnedCoTaskPwstr {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` was returned by `IMMDevice::GetId` via COM task allocator.
            unsafe {
                CoTaskMemFree(Some(self.0.0.cast()));
            }
            self.0 = PWSTR::null();
        }
    }
}

/// RAII wrapper calling `PropVariantClear` on a COM-owned `PROPVARIANT` (e.g. from `IPropertyStore`).
struct OwnedPropVariant(PROPVARIANT);

impl Drop for OwnedPropVariant {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // SAFETY: `self.0` was populated by `IPropertyStore::GetValue` using COM allocation rules.
        // `PropVariantClear` frees any inner string/heap buffers and resets `vt` to `VT_EMPTY`.
        let _ = unsafe { PropVariantClear(&mut self.0) };
    }
}

/// RAII guard stopping an active `IAudioClient` stream on scope exit.
struct AudioClientRunGuard<'a>(&'a IAudioClient);

impl Drop for AudioClientRunGuard<'_> {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // SAFETY: `self.0` was successfully initialized and started on this thread.
        let _ = unsafe { self.0.Stop() };
    }
}

/// RAII guard releasing a WASAPI capture packet obtained via `IAudioCaptureClient::GetBuffer`.
struct CapturePacketGuard<'a> {
    client: &'a IAudioCaptureClient,
    frames: u32,
}

impl Drop for CapturePacketGuard<'_> {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // SAFETY: Paired 1:1 with a successful `GetBuffer` call returning `self.frames`.
        let _ = unsafe { self.client.ReleaseBuffer(self.frames) };
    }
}

#[allow(unsafe_code)]
mod completion_handler {
    use std::sync::Arc;

    use windows::Win32::Media::Audio::{
        IActivateAudioInterfaceAsyncOperation, IActivateAudioInterfaceCompletionHandler,
        IActivateAudioInterfaceCompletionHandler_Impl,
    };
    use windows::Win32::System::Com::{IAgileObject, IAgileObject_Impl};
    use windows_core::{Ref, implement};

    use super::OwnedEvent;

    /// Agile COM completion handler for `ActivateAudioInterfaceAsync`.
    /// Holds an `Arc<OwnedEvent>` so a late callback after wait timeout never touches a closed handle.
    // SAFETY: `#[implement(...)]` emits `windows-core`'s standard reference-counted COM vtable
    // implementation for `IActivateAudioInterfaceCompletionHandler` and `IAgileObject`. Its sole
    // field `Arc<OwnedEvent>` is `Send + Sync`, and `ActivateCompleted` only signals the owned event.
    #[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
    pub(super) struct ActivationCompletionHandler {
        pub(super) done_event: Arc<OwnedEvent>,
    }

    impl IAgileObject_Impl for ActivationCompletionHandler_Impl {}

    impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationCompletionHandler_Impl {
        fn ActivateCompleted(
            &self,
            _activateoperation: Ref<IActivateAudioInterfaceAsyncOperation>,
        ) -> windows_core::Result<()> {
            self.done_event.signal();
            Ok(())
        }
    }
}

use completion_handler::ActivationCompletionHandler;

#[derive(Debug, Clone, Copy)]
enum CaptureMode {
    MicDefault,
    SystemLoopback,
    AppLoopback { pid: u32 },
}

#[derive(Debug, Clone, Copy)]
struct ParsedWaveFormat {
    sample_rate_hz: u32,
    channels: u16,
    block_align: u16,
    sample_format: WasapiSampleFormat,
}

#[allow(unsafe_code)]
fn parse_wave_format(wfx_ptr: *const WAVEFORMATEX) -> Result<ParsedWaveFormat, WasapiError> {
    if wfx_ptr.is_null() {
        return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
    }
    // SAFETY: `wfx_ptr` is non-null and points to a valid `WAVEFORMATEX` returned by `GetMixFormat`
    // or constructed locally. `read_unaligned` avoids creating unaligned references to packed fields.
    let base = unsafe { ptr::read_unaligned(wfx_ptr) };
    let format_tag = u32::from(base.wFormatTag);
    let channels = base.nChannels;
    let sample_rate_hz = base.nSamplesPerSec;
    let bits_per_sample = base.wBitsPerSample;
    let block_align = base.nBlockAlign;
    let cb_size = base.cbSize;

    if channels == 0
        || channels > MAX_INPUT_CHANNELS
        || !(MIN_INPUT_SAMPLE_RATE_HZ..=MAX_INPUT_SAMPLE_RATE_HZ).contains(&sample_rate_hz)
        || block_align == 0
    {
        return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
    }

    let sample_format = if format_tag == WAVE_FORMAT_IEEE_FLOAT {
        if bits_per_sample != 32 {
            return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
        }
        WasapiSampleFormat::Float32
    } else if format_tag == WAVE_FORMAT_PCM {
        match bits_per_sample {
            16 => WasapiSampleFormat::Pcm16,
            24 => WasapiSampleFormat::Pcm24Packed,
            32 => WasapiSampleFormat::Pcm32,
            _ => return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32)),
        }
    } else if format_tag == WAVE_FORMAT_EXTENSIBLE {
        let min_ext_cb = size_of::<WAVEFORMATEXTENSIBLE>() - size_of::<WAVEFORMATEX>();
        if usize::from(cb_size) < min_ext_cb {
            return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
        }
        // SAFETY: `wFormatTag == WAVE_FORMAT_EXTENSIBLE` and `cbSize >= 22`, guaranteeing the
        // buffer covers the full `WAVEFORMATEXTENSIBLE` layout.
        let ext = unsafe { ptr::read_unaligned(wfx_ptr.cast::<WAVEFORMATEXTENSIBLE>()) };
        let sub_format = ext.SubFormat;
        // SAFETY: For PCM/IEEE float extensible formats, `Samples.wValidBitsPerSample` is active.
        let valid_bits = unsafe { ext.Samples.wValidBitsPerSample };
        if sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits_per_sample == 32 {
            WasapiSampleFormat::Float32
        } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM {
            match bits_per_sample {
                16 if valid_bits == 0 || valid_bits <= 16 => WasapiSampleFormat::Pcm16,
                24 if valid_bits == 0 || valid_bits <= 24 => WasapiSampleFormat::Pcm24Packed,
                // WASAPI 24-in-32 container is MSB-justified in a 32-bit signed word.
                32 if valid_bits == 0 || valid_bits == 24 || valid_bits == 32 => {
                    WasapiSampleFormat::Pcm32
                }
                _ => return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32)),
            }
        } else {
            return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
        }
    } else {
        return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
    };

    let expected_block_align = channels
        .checked_mul(sample_format.bytes_per_sample() as u16)
        .ok_or(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32))?;
    if block_align != expected_block_align {
        return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
    }

    Ok(ParsedWaveFormat {
        sample_rate_hz,
        channels,
        block_align,
        sample_format,
    })
}

fn make_stereo_48k_format(format_tag: u16, bits_per_sample: u16) -> WAVEFORMATEX {
    let channels: u16 = 2;
    let sample_rate: u32 = 48_000;
    let block_align = channels * (bits_per_sample / 8);
    let avg_bytes_per_sec = sample_rate * u32::from(block_align);
    WAVEFORMATEX {
        wFormatTag: format_tag,
        nChannels: channels,
        nSamplesPerSec: sample_rate,
        nAvgBytesPerSec: avg_bytes_per_sec,
        nBlockAlign: block_align,
        wBitsPerSample: bits_per_sample,
        cbSize: 0,
    }
}

struct LiveQueueState {
    ring: BoundedPcmRingBuffer,
    fatal_error: Option<WasapiError>,
}

struct ActiveWorker {
    stop_flag: Arc<AtomicBool>,
    stop_event: Arc<OwnedEvent>,
    join_handle: Option<JoinHandle<()>>,
}

impl ActiveWorker {
    fn stop_and_join(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        self.stop_event.signal();
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

/// Real Windows WASAPI capture backend backed by a dedicated MTA OS thread.
pub struct LiveWasapiBackend {
    queue: Arc<Mutex<LiveQueueState>>,
    ring_capacity: usize,
    worker: Option<ActiveWorker>,
}

impl fmt::Debug for LiveWasapiBackend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveWasapiBackend")
            .field("active", &self.worker.is_some())
            .field("ring_capacity", &self.ring_capacity)
            .finish()
    }
}

impl Default for LiveWasapiBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveWasapiBackend {
    pub fn new() -> Self {
        Self::with_ring_capacity(DEFAULT_RING_CAPACITY_FRAMES)
    }

    pub fn with_ring_capacity(ring_capacity: usize) -> Self {
        let ring = BoundedPcmRingBuffer::new(ring_capacity);
        let cap = ring.capacity();
        Self {
            queue: Arc::new(Mutex::new(LiveQueueState {
                ring,
                fatal_error: None,
            })),
            ring_capacity: cap,
            worker: None,
        }
    }

    /// Enumerates live Windows audio capture sources (`mic_default`, `system_loopback`, and active
    /// sanitized hardware microphones).
    pub fn enumerate_sources() -> Result<Vec<CaptureSourceOption>, WasapiError> {
        list_live_capture_sources()
    }

    fn start_mode(&mut self, mode: CaptureMode) -> Result<(), WasapiError> {
        self.stop_worker();
        if let Ok(mut state) = self.queue.lock() {
            state.ring.clear();
            state.fatal_error = None;
        }

        if let CaptureMode::AppLoopback { pid: 0 } = mode {
            return Err(WasapiError::ProcessNotFound(0));
        }

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_event = Arc::new(OwnedEvent::new(true)?);
        let (tx, rx) = mpsc::sync_channel::<Result<(), WasapiError>>(1);

        let worker_stop_flag = Arc::clone(&stop_flag);
        let worker_stop_event = Arc::clone(&stop_event);
        let worker_queue = Arc::clone(&self.queue);

        let join_handle = thread::Builder::new()
            .name("keyleaf-wasapi-capture".to_string())
            .spawn(move || {
                capture_thread_entry(mode, worker_stop_flag, worker_stop_event, worker_queue, tx);
            })
            .map_err(|_| WasapiError::Hresult(0x8007_000E))?; // E_OUTOFMEMORY

        let init_result = rx.recv_timeout(STARTUP_HANDSHAKE_TIMEOUT);
        match init_result {
            Ok(Ok(())) => {
                self.worker = Some(ActiveWorker {
                    stop_flag,
                    stop_event,
                    join_handle: Some(join_handle),
                });
                Ok(())
            }
            Ok(Err(err)) => {
                stop_flag.store(true, Ordering::Release);
                stop_event.signal();
                let _ = join_handle.join();
                Err(err)
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Release);
                stop_event.signal();
                let _ = join_handle.join();
                Err(WasapiError::Hresult(0x8007_05B4)) // ERROR_TIMEOUT
            }
        }
    }

    fn stop_worker(&mut self) {
        if let Some(mut worker) = self.worker.take() {
            worker.stop_and_join();
        }
    }
}

impl Drop for LiveWasapiBackend {
    fn drop(&mut self) {
        self.stop_worker();
    }
}

impl WasapiBackend for LiveWasapiBackend {
    fn list_app_targets(&self) -> Vec<AppLoopbackTarget> {
        enumerate_visible_app_targets()
    }

    fn open_mic(&mut self) -> Result<(), WasapiError> {
        self.start_mode(CaptureMode::MicDefault)
    }

    fn open_system_loopback(&mut self) -> Result<(), WasapiError> {
        self.start_mode(CaptureMode::SystemLoopback)
    }

    fn open_app_loopback(&mut self, pid: u32) -> Result<(), WasapiError> {
        if pid == 0 {
            return Err(WasapiError::ProcessNotFound(0));
        }
        self.start_mode(CaptureMode::AppLoopback { pid })
    }

    fn read_raw_frame(&mut self) -> Result<Option<PcmFrame>, WasapiError> {
        let mut state = self
            .queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(frame) = state.ring.pop() {
            return Ok(Some(frame));
        }
        if let Some(err) = state.fatal_error.take() {
            return Err(err);
        }
        Ok(None)
    }

    fn close(&mut self) -> Result<(), WasapiError> {
        self.stop_worker();
        if let Ok(mut state) = self.queue.lock() {
            state.ring.clear();
            state.fatal_error = None;
        }
        Ok(())
    }
}

fn capture_thread_entry(
    mode: CaptureMode,
    stop_flag: Arc<AtomicBool>,
    stop_event: Arc<OwnedEvent>,
    queue: Arc<Mutex<LiveQueueState>>,
    ready_tx: mpsc::SyncSender<Result<(), WasapiError>>,
) {
    // `_com` MUST be declared first so all COM objects created inside `run_capture_session`
    // are dropped strictly BEFORE `CoUninitialize()` runs.
    let _com = match ComApartmentGuard::init_mta() {
        Ok(guard) => guard,
        Err(err) => {
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    if let Err(err) = run_capture_session(mode, &stop_flag, &stop_event, &queue, ready_tx)
        && let Ok(mut state) = queue.lock()
    {
        state.fatal_error = Some(err);
    }
}

#[allow(unsafe_code)]
fn run_capture_session(
    mode: CaptureMode,
    stop_flag: &AtomicBool,
    stop_event: &OwnedEvent,
    queue: &Mutex<LiveQueueState>,
    ready_tx: mpsc::SyncSender<Result<(), WasapiError>>,
) -> Result<(), WasapiError> {
    let audio_client = init_audio_client(mode);
    let session = match audio_client {
        Ok(res) => res,
        Err(err) => {
            let _ = ready_tx.send(Err(err));
            return Ok(());
        }
    };

    // SAFETY: `session.audio_client` is initialized and not yet started on this MTA thread.
    if let Err(err) = unsafe { session.audio_client.Start() } {
        let mapped = map_com_error(&err, mode);
        let _ = ready_tx.send(Err(mapped));
        return Ok(());
    }
    let _run_guard = AudioClientRunGuard(&session.audio_client);

    // Notify caller that WASAPI capture is active.
    let _ = ready_tx.send(Ok(()));

    let started_at = Instant::now();
    while !stop_flag.load(Ordering::Acquire) {
        match &session.audio_event {
            Some(audio_event) => {
                let handles = [stop_event.raw(), audio_event.raw()];
                // SAFETY: Both event handles are valid and owned for the duration of this wait.
                let wait = unsafe { WaitForMultipleObjects(&handles, false, EVENT_WAIT_SLICE_MS) };
                if wait == WAIT_OBJECT_0 {
                    break;
                }
            }
            None => {
                // SAFETY: `stop_event` handle is valid and owned for the duration of this wait.
                let wait = unsafe { WaitForSingleObject(stop_event.raw(), POLL_WAIT_SLICE_MS) };
                if wait == WAIT_OBJECT_0 {
                    break;
                }
            }
        }

        if stop_flag.load(Ordering::Acquire) {
            break;
        }

        drain_available_packets(
            &session.capture_client,
            session.parsed_fmt,
            started_at,
            stop_flag,
            queue,
        )?;
    }

    Ok(())
}

/// Struct field declaration order enforces safe drop order:
/// 1. `capture_client` (`IAudioCaptureClient::Release`)
/// 2. `audio_client` (`IAudioClient::Release`)
/// 3. `audio_event` (`CloseHandle` — strictly AFTER `audio_client` releases the event handle!)
struct InitializedCapture {
    capture_client: IAudioCaptureClient,
    audio_client: IAudioClient,
    parsed_fmt: ParsedWaveFormat,
    audio_event: Option<OwnedEvent>,
}

#[allow(unsafe_code)]
fn init_audio_client(mode: CaptureMode) -> Result<InitializedCapture, WasapiError> {
    match mode {
        CaptureMode::MicDefault => {
            let audio_event = OwnedEvent::new(false)?;
            let enumerator = create_device_enumerator()?;
            // SAFETY: `enumerator` is a valid `IMMDeviceEnumerator` in this MTA apartment.
            let device: IMMDevice =
                unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) }
                    .map_err(|err| map_endpoint_error(&err, SOURCE_ID_MIC_DEFAULT))?;
            // SAFETY: Activating `IAudioClient` on a valid `IMMDevice`.
            let audio_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
                .map_err(|err| map_com_error(&err, mode))?;
            // SAFETY: `GetMixFormat` returns a COM task-allocated `WAVEFORMATEX*`.
            let wfx_raw =
                unsafe { audio_client.GetMixFormat() }.map_err(|err| map_com_error(&err, mode))?;
            let wfx_guard = OwnedWaveFormat(wfx_raw);
            let parsed = parse_wave_format(wfx_guard.0)?;

            // SAFETY: Shared-mode initialization with the device's own mix format pointer.
            unsafe {
                audio_client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    BUFFER_DURATION_100NS,
                    0,
                    wfx_guard.0,
                    None,
                )
            }
            .map_err(|err| map_com_error(&err, mode))?;
            // SAFETY: `audio_event` outlives `audio_client` both on error and inside `InitializedCapture`.
            unsafe { audio_client.SetEventHandle(audio_event.raw()) }
                .map_err(|err| map_com_error(&err, mode))?;
            // SAFETY: Obtaining `IAudioCaptureClient` after successful `Initialize`.
            let capture_client: IAudioCaptureClient =
                unsafe { audio_client.GetService() }.map_err(|err| map_com_error(&err, mode))?;
            Ok(InitializedCapture {
                capture_client,
                audio_client,
                parsed_fmt: parsed,
                audio_event: Some(audio_event),
            })
        }
        CaptureMode::SystemLoopback => {
            let audio_event = OwnedEvent::new(false)?;
            let enumerator = create_device_enumerator()?;
            // SAFETY: `enumerator` is a valid `IMMDeviceEnumerator` in this MTA apartment.
            let device: IMMDevice =
                unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
                    .map_err(|err| map_endpoint_error(&err, SOURCE_ID_SYSTEM_LOOPBACK))?;
            // SAFETY: Activating `IAudioClient` on the default render endpoint for loopback.
            let audio_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
                .map_err(|err| map_com_error(&err, mode))?;
            // SAFETY: `GetMixFormat` returns a COM task-allocated `WAVEFORMATEX*`.
            let wfx_raw =
                unsafe { audio_client.GetMixFormat() }.map_err(|err| map_com_error(&err, mode))?;
            let wfx_guard = OwnedWaveFormat(wfx_raw);
            let parsed = parse_wave_format(wfx_guard.0)?;

            let event_flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
            // SAFETY: Shared-mode render loopback initialization with valid `wfx_guard.0`.
            match unsafe {
                audio_client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    event_flags,
                    BUFFER_DURATION_100NS,
                    0,
                    wfx_guard.0,
                    None,
                )
            } {
                Ok(()) => {
                    // SAFETY: `audio_event` outlives `audio_client` both on error and inside `InitializedCapture`.
                    unsafe { audio_client.SetEventHandle(audio_event.raw()) }
                        .map_err(|err| map_com_error(&err, mode))?;
                    // SAFETY: Obtaining `IAudioCaptureClient` after successful `Initialize`.
                    let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
                        .map_err(|err| map_com_error(&err, mode))?;
                    Ok(InitializedCapture {
                        capture_client,
                        audio_client,
                        parsed_fmt: parsed,
                        audio_event: Some(audio_event),
                    })
                }
                Err(err) if err.code() == WIN32_E_INVALIDARG => {
                    // Some virtual render drivers disallow EVENTCALLBACK with LOOPBACK;
                    // re-activate a fresh `IAudioClient` in clean polling loopback mode.
                    // SAFETY: Activating a fresh `IAudioClient` after failed `Initialize`.
                    let poll_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
                        .map_err(|e| map_com_error(&e, mode))?;
                    // SAFETY: Polling loopback initialization with valid `wfx_guard.0`.
                    unsafe {
                        poll_client.Initialize(
                            AUDCLNT_SHAREMODE_SHARED,
                            AUDCLNT_STREAMFLAGS_LOOPBACK,
                            BUFFER_DURATION_100NS,
                            0,
                            wfx_guard.0,
                            None,
                        )
                    }
                    .map_err(|e| map_com_error(&e, mode))?;
                    // SAFETY: Obtaining `IAudioCaptureClient` after successful `Initialize`.
                    let capture_client: IAudioCaptureClient =
                        unsafe { poll_client.GetService() }.map_err(|e| map_com_error(&e, mode))?;
                    Ok(InitializedCapture {
                        capture_client,
                        audio_client: poll_client,
                        parsed_fmt: parsed,
                        audio_event: None,
                    })
                }
                Err(err) => Err(map_com_error(&err, mode)),
            }
        }
        CaptureMode::AppLoopback { pid } => {
            let candidates = [
                make_stereo_48k_format(WAVE_FORMAT_IEEE_FLOAT as u16, 32),
                make_stereo_48k_format(WAVE_FORMAT_PCM as u16, 16),
            ];
            let mut last_err = WasapiError::UnsupportedWindowsBuild;
            for wfx in candidates {
                let audio_event = OwnedEvent::new(false)?;
                let audio_client = activate_process_loopback_client(pid)?;
                let parsed = parse_wave_format(&raw const wfx)?;
                // SAFETY: `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK` does not support `GetMixFormat`;
                // MSDN specifies initializing with an explicit PCM/IEEE float `WAVEFORMATEX`.
                let res = unsafe {
                    audio_client.Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                        BUFFER_DURATION_100NS,
                        0,
                        &raw const wfx,
                        None,
                    )
                };
                match res {
                    Ok(()) => {
                        // SAFETY: `audio_event` outlives `audio_client` both on error and inside `InitializedCapture`.
                        unsafe { audio_client.SetEventHandle(audio_event.raw()) }
                            .map_err(|err| map_com_error(&err, mode))?;
                        // SAFETY: Obtaining `IAudioCaptureClient` after successful `Initialize`.
                        let capture_client: IAudioCaptureClient =
                            unsafe { audio_client.GetService() }
                                .map_err(|err| map_com_error(&err, mode))?;
                        return Ok(InitializedCapture {
                            capture_client,
                            audio_client,
                            parsed_fmt: parsed,
                            audio_event: Some(audio_event),
                        });
                    }
                    Err(err) => {
                        let mapped = map_com_error(&err, mode);
                        if matches!(
                            mapped,
                            WasapiError::AccessDenied
                                | WasapiError::AudioServiceStopped
                                | WasapiError::DeviceInvalidated
                                | WasapiError::UnsupportedWindowsBuild
                        ) {
                            return Err(mapped);
                        }
                        last_err = mapped;
                    }
                }
            }
            Err(last_err)
        }
    }
}

#[allow(unsafe_code)]
fn activate_process_loopback_client(pid: u32) -> Result<IAudioClient, WasapiError> {
    if pid == 0 {
        return Err(WasapiError::ProcessNotFound(0));
    }
    let done_event = Arc::new(OwnedEvent::new(true)?);
    let handler: IActivateAudioInterfaceCompletionHandler = ActivationCompletionHandler {
        done_event: Arc::clone(&done_event),
    }
    .into();

    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: pid,
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            },
        },
    };

    // Wrap in `ManuallyDrop` so `PROPVARIANT` can NEVER trigger `PropVariantClear` /
    // `CoTaskMemFree` against the stack-allocated `params` buffer.
    let prop_variant = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: (&raw mut params).cast::<u8>(),
                    },
                },
            }),
        },
    });

    // SAFETY: `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK` is a static NUL-terminated UTF-16 literal;
    // MSDN guarantees `ActivateAudioInterfaceAsync` copies `activationParams` synchronously before
    // returning, and `params` also stays pinned alive until after `WaitForSingleObject` completes;
    // `handler` implements both the callback interface and `IAgileObject` with `Arc<OwnedEvent>`
    // keeping the event handle valid even if a late callback fires after wait timeout.
    let operation = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&raw const *prop_variant),
            &handler,
        )
    }
    .map_err(map_process_activation_error)?;

    // SAFETY: `done_event` is owned by `Arc<OwnedEvent>` and valid for the wait duration.
    let wait = unsafe { WaitForSingleObject(done_event.raw(), ACTIVATION_TIMEOUT_MS) };
    if wait != WAIT_OBJECT_0 {
        return Err(WasapiError::Hresult(0x8007_05B4)); // ERROR_TIMEOUT
    }

    let mut activate_hr = HRESULT(0);
    let mut activated_unknown: Option<IUnknown> = None;
    // SAFETY: `ActivateCompleted` has already fired (`WAIT_OBJECT_0`), so `GetActivateResult`
    // is ready to write `activate_hr` and the activated interface out-pointer.
    unsafe { operation.GetActivateResult(&mut activate_hr, &mut activated_unknown) }
        .map_err(map_process_activation_error)?;

    if activate_hr.is_err() {
        return Err(map_process_activation_hresult(activate_hr));
    }

    let unknown = activated_unknown.ok_or(WasapiError::UnsupportedWindowsBuild)?;
    unknown
        .cast::<IAudioClient>()
        .map_err(map_process_activation_error)
}

#[allow(unsafe_code)]
fn drain_available_packets(
    capture_client: &IAudioCaptureClient,
    fmt: ParsedWaveFormat,
    started_at: Instant,
    stop_flag: &AtomicBool,
    queue: &Mutex<LiveQueueState>,
) -> Result<(), WasapiError> {
    for _ in 0..MAX_PACKETS_PER_WAKE {
        if stop_flag.load(Ordering::Acquire) {
            break;
        }
        // SAFETY: `capture_client` is active on this MTA thread.
        let packet_frames = unsafe { capture_client.GetNextPacketSize() }
            .map_err(|err| WasapiError::from_hresult(err.code().0 as u32))?;
        if packet_frames == 0 {
            break;
        }

        let mut data_ptr: *mut u8 = ptr::null_mut();
        let mut num_frames: u32 = 0;
        let mut flags: u32 = 0;
        // SAFETY: `GetBuffer` populates `data_ptr`, `num_frames`, and `flags` for the next packet.
        // Immediately guarded by `CapturePacketGuard` so `ReleaseBuffer` runs on every exit path.
        unsafe { capture_client.GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None) }
            .map_err(|err| WasapiError::from_hresult(err.code().0 as u32))?;
        let _packet_guard = CapturePacketGuard {
            client: capture_client,
            frames: num_frames,
        };

        if num_frames == 0 {
            break;
        }
        let frame_count = num_frames as usize;
        if frame_count > MAX_FRAME_SAMPLES {
            return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
        }

        let is_silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0;
        let interleaved = if is_silent {
            let sample_count = frame_count
                .checked_mul(usize::from(fmt.channels))
                .ok_or(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32))?;
            vec![0.0_f32; sample_count]
        } else {
            if data_ptr.is_null() {
                return Err(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32));
            }
            let byte_len = frame_count
                .checked_mul(usize::from(fmt.block_align))
                .ok_or(WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32))?;
            // SAFETY: `data_ptr` is non-null, not marked silent, and WASAPI guarantees
            // `num_frames * nBlockAlign` readable bytes until `_packet_guard` calls `ReleaseBuffer`.
            let raw_bytes = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
            decode_pcm_bytes_to_f32(raw_bytes, fmt.sample_format, fmt.channels)
                .map_err(|_| WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32))?
        };

        let normalized = normalize_to_16khz_mono(&interleaved, fmt.sample_rate_hz, fmt.channels)
            .map_err(|_| WasapiError::Hresult(WIN32_E_INVALIDARG.0 as u32))?;
        if normalized.is_empty() {
            continue;
        }
        let timestamp_ms = u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
        let mut state = queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.ring.push(PcmFrame {
            samples: normalized,
            sample_rate_hz: TARGET_SAMPLE_RATE_HZ,
            channels: 1,
            timestamp_ms,
        });
    }
    Ok(())
}

#[allow(unsafe_code)]
fn create_device_enumerator() -> Result<IMMDeviceEnumerator, WasapiError> {
    // SAFETY: Caller has initialized COM on the current thread via `ComApartmentGuard`.
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
        .map_err(|err| WasapiError::from_hresult(err.code().0 as u32))
}

fn map_endpoint_error(err: &windows_core::Error, source_id: &str) -> WasapiError {
    let hr = err.code().0 as u32;
    // HRESULT_FROM_WIN32(ERROR_NOT_FOUND) = 0x80070490
    if hr == 0x8007_0490 {
        return WasapiError::DeviceNotFound(source_id.to_string());
    }
    WasapiError::from_hresult(hr)
}

fn map_com_error(err: &windows_core::Error, mode: CaptureMode) -> WasapiError {
    let hr = err.code().0 as u32;
    if hr == 0x8007_0490 {
        return match mode {
            CaptureMode::MicDefault => WasapiError::DeviceNotFound(SOURCE_ID_MIC_DEFAULT.into()),
            CaptureMode::SystemLoopback => {
                WasapiError::DeviceNotFound(SOURCE_ID_SYSTEM_LOOPBACK.into())
            }
            CaptureMode::AppLoopback { pid } => WasapiError::ProcessNotFound(pid),
        };
    }
    WasapiError::from_hresult(hr)
}

fn map_process_activation_error(err: windows_core::Error) -> WasapiError {
    map_process_activation_hresult(err.code())
}

fn map_process_activation_hresult(hr: HRESULT) -> WasapiError {
    // Windows builds prior to 10.0.20348 return E_NOTIMPL, E_NOINTERFACE, REGDB_E_CLASSNOTREG,
    // or ERROR_NOT_SUPPORTED / ERROR_FILE_NOT_FOUND for `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK`.
    let raw = hr.0 as u32;
    if hr == E_NOTIMPL
        || hr == E_NOINTERFACE
        || matches!(raw, 0x8004_0154 | 0x8007_0032 | 0x8007_0002)
    {
        return WasapiError::UnsupportedWindowsBuild;
    }
    WasapiError::from_hresult(raw)
}

/// Enumerates real active Windows input endpoints along with the canonical default microphone
/// and system loopback entries, sanitizing and filtering labels against internal/virtual jargon.
pub fn list_live_capture_sources() -> Result<Vec<CaptureSourceOption>, WasapiError> {
    let _com = ComApartmentGuard::init_mta()?;
    list_live_capture_sources_inner()
}

#[allow(unsafe_code)]
fn list_live_capture_sources_inner() -> Result<Vec<CaptureSourceOption>, WasapiError> {
    let mut sources = vec![
        CaptureSourceOption {
            id: SOURCE_ID_MIC_DEFAULT.to_string(),
            label: "Microphone".to_string(),
            kind: CaptureSourceKind::Mic,
        },
        CaptureSourceOption {
            id: SOURCE_ID_SYSTEM_LOOPBACK.to_string(),
            label: "System Audio".to_string(),
            kind: CaptureSourceKind::System,
        },
    ];

    let enumerator = create_device_enumerator()?;
    // SAFETY: `enumerator` is a valid COM object in this apartment.
    let collection = unsafe { enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) }
        .map_err(|err| WasapiError::from_hresult(err.code().0 as u32))?;
    // SAFETY: `collection` is a valid `IMMDeviceCollection`.
    let count = unsafe { collection.GetCount() }
        .map_err(|err| WasapiError::from_hresult(err.code().0 as u32))?;

    let mut seen_labels = HashSet::new();
    seen_labels.insert("microphone".to_string());
    seen_labels.insert("system audio".to_string());

    let capped_count = (count as usize).min(MAX_ENUMERATED_DEVICES);
    for idx in 0..capped_count {
        // SAFETY: `idx < count` on valid `IMMDeviceCollection`.
        let Ok(device) = (unsafe { collection.Item(idx as u32) }) else {
            continue;
        };
        let Some(raw_label) = read_device_friendly_name(&device) else {
            continue;
        };
        let Some(clean_label) = sanitize_device_label(&raw_label) else {
            continue;
        };
        if !seen_labels.insert(clean_label.to_lowercase()) {
            continue;
        }
        let id = read_safe_device_source_id(&device, idx);
        sources.push(CaptureSourceOption {
            id,
            label: clean_label,
            kind: CaptureSourceKind::Mic,
        });
    }

    Ok(sources)
}

#[allow(unsafe_code)]
fn read_device_friendly_name(device: &IMMDevice) -> Option<String> {
    // SAFETY: `OpenPropertyStore` in read-only mode on a valid `IMMDevice`.
    let store = unsafe { device.OpenPropertyStore(STGM_READ) }.ok()?;
    // SAFETY: `PKEY_Device_FriendlyName` is a valid static `PROPERTYKEY`.
    let raw_prop = unsafe { store.GetValue(&PKEY_Device_FriendlyName) }.ok()?;
    let prop = OwnedPropVariant(raw_prop);

    // SAFETY: Inspecting the discriminant `vt` of a valid COM `PROPVARIANT`; only reading `pwszVal`
    // when `vt == VT_LPWSTR` and `pwszVal` is non-null.
    unsafe {
        let inner = &prop.0.Anonymous.Anonymous;
        if inner.vt != VT_LPWSTR {
            return None;
        }
        let pwsz = inner.Anonymous.pwszVal;
        if pwsz.is_null() {
            return None;
        }
        pwsz.to_string().ok()
    }
}

#[allow(unsafe_code)]
fn read_safe_device_source_id(device: &IMMDevice, fallback_idx: usize) -> String {
    // SAFETY: `GetId` allocates a NUL-terminated UTF-16 string freed by `OwnedCoTaskPwstr`.
    let Ok(raw_id) = (unsafe { device.GetId() }) else {
        return format!("mic_device_{fallback_idx}");
    };
    let guard = OwnedCoTaskPwstr(raw_id);
    if guard.0.is_null() {
        return format!("mic_device_{fallback_idx}");
    }
    // SAFETY: `guard.0` is non-null NUL-terminated UTF-16 returned by `IMMDevice::GetId`.
    let text = unsafe { guard.0.to_string() }.unwrap_or_default();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in text.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("mic_device_{hash:016x}")
}

struct EnumWindowsState {
    self_pid: u32,
    seen_pids: HashSet<u32>,
    targets: Vec<AppLoopbackTarget>,
}

#[allow(unsafe_code)]
fn enumerate_visible_app_targets() -> Vec<AppLoopbackTarget> {
    let mut state = EnumWindowsState {
        self_pid: std::process::id(),
        seen_pids: HashSet::new(),
        targets: Vec::new(),
    };
    // SAFETY: `enum_windows_proc` runs synchronously inside `EnumWindows` and receives a valid
    // mutable pointer to `state` which remains alive on this stack frame until `EnumWindows` returns.
    let _ = unsafe { EnumWindows(Some(enum_windows_proc), LPARAM((&raw mut state) as isize)) };
    state.targets
}

#[allow(unsafe_code)]
unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if lparam.0 == 0 {
        return BOOL(0);
    }
    // SAFETY: `lparam` was passed by `enumerate_visible_app_targets` pointing to a live
    // `EnumWindowsState` uniquely accessed inside this synchronous single-threaded callback.
    let state = unsafe { &mut *(lparam.0 as *mut EnumWindowsState) };
    if state.targets.len() >= MAX_ENUMERATED_APPS {
        return BOOL(0);
    }
    // SAFETY: Querying visibility and title length of a window handle supplied by `EnumWindows`.
    if unsafe { !IsWindowVisible(hwnd).as_bool() } {
        return BOOL(1);
    }
    // SAFETY: `GetWindowTextLengthW` reads only window metadata for `hwnd`.
    let title_len = unsafe { GetWindowTextLengthW(hwnd) };
    if title_len <= 0 {
        return BOOL(1);
    }

    let mut pid: u32 = 0;
    // SAFETY: `pid` is a valid writable `u32` out-parameter.
    let _ = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if pid == 0 || pid == 4 || pid == state.self_pid || !state.seen_pids.insert(pid) {
        return BOOL(1);
    }

    let raw_name = query_process_display_name(pid).or_else(|| read_window_title(hwnd));
    let Some(name) = raw_name else {
        return BOOL(1);
    };
    if is_ignored_windows_host_process(&name) {
        return BOOL(1);
    }
    let Some(clean) = sanitize_device_label(&name) else {
        return BOOL(1);
    };
    if let Some(target) = AppLoopbackTarget::new(pid, clean) {
        state.targets.push(target);
    }
    BOOL(1)
}

#[allow(unsafe_code)]
fn query_process_display_name(pid: u32) -> Option<String> {
    // SAFETY: Opening a process with least-privilege `PROCESS_QUERY_LIMITED_INFORMATION` only.
    let raw_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let handle = OwnedHandle(raw_handle);

    let mut buf = vec![0u16; (MAX_PATH as usize) * 2];
    let mut len = buf.len() as u32;
    // SAFETY: `handle.0` is an open handle and `buf` holds `len` writable UTF-16 code units.
    unsafe {
        QueryFullProcessImageNameW(
            handle.0,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    }
    .ok()?;
    let actual_len = (len as usize).min(buf.len());
    let full_path = String::from_utf16_lossy(&buf[..actual_len]);
    let stem = Path::new(&full_path)
        .file_stem()?
        .to_string_lossy()
        .into_owned();
    (!stem.trim().is_empty()).then_some(stem)
}

#[allow(unsafe_code)]
fn read_window_title(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; 128];
    // SAFETY: `buf` is a valid fixed-size writable UTF-16 slice passed to `GetWindowTextW`.
    let copied = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if copied <= 0 {
        return None;
    }
    let actual = (copied as usize).min(buf.len());
    let text = String::from_utf16_lossy(&buf[..actual]);
    (!text.trim().is_empty()).then_some(text)
}

fn is_ignored_windows_host_process(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "applicationframehost"
            | "textinputhost"
            | "shellexperiencehost"
            | "startmenuexperiencehost"
            | "searchhost"
            | "lockapp"
            | "systemsettings"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_wasapi_backend_enumerates_sources_and_rejects_pid_zero() {
        let sources = LiveWasapiBackend::enumerate_sources().expect("enumerate WASAPI sources");
        assert!(sources.len() >= 2);
        assert_eq!(sources[0].id, SOURCE_ID_MIC_DEFAULT);
        assert_eq!(sources[0].kind, CaptureSourceKind::Mic);
        assert_eq!(sources[1].id, SOURCE_ID_SYSTEM_LOOPBACK);
        assert_eq!(sources[1].kind, CaptureSourceKind::System);
        for src in &sources {
            assert!(!src.id.trim().is_empty());
            assert!(!src.label.trim().is_empty());
        }

        let mut backend = LiveWasapiBackend::new();
        assert_eq!(
            backend.open_app_loopback(0),
            Err(WasapiError::ProcessNotFound(0))
        );
        assert!(backend.close().is_ok());

        // App target enumeration must succeed safely and exclude PID 0 and self PID.
        let apps = backend.list_app_targets();
        let self_pid = std::process::id();
        assert!(apps.len() <= MAX_ENUMERATED_APPS);
        assert!(apps.iter().all(|a| a.pid > 0 && a.pid != self_pid));
    }

    #[test]
    fn parse_wave_format_supports_float32_pcm16_pcm24_and_pcm32_and_rejects_invalid() {
        let f32_wfx = make_stereo_48k_format(WAVE_FORMAT_IEEE_FLOAT as u16, 32);
        let parsed = parse_wave_format(&raw const f32_wfx).expect("float32");
        assert_eq!(parsed.sample_format, WasapiSampleFormat::Float32);
        assert_eq!(parsed.sample_rate_hz, 48_000);
        assert_eq!(parsed.channels, 2);

        let p16 = make_stereo_48k_format(WAVE_FORMAT_PCM as u16, 16);
        assert_eq!(
            parse_wave_format(&raw const p16).unwrap().sample_format,
            WasapiSampleFormat::Pcm16
        );

        let p24 = make_stereo_48k_format(WAVE_FORMAT_PCM as u16, 24);
        assert_eq!(
            parse_wave_format(&raw const p24).unwrap().sample_format,
            WasapiSampleFormat::Pcm24Packed
        );

        let p32 = make_stereo_48k_format(WAVE_FORMAT_PCM as u16, 32);
        assert_eq!(
            parse_wave_format(&raw const p32).unwrap().sample_format,
            WasapiSampleFormat::Pcm32
        );

        assert!(parse_wave_format(ptr::null()).is_err());

        let mut bad_align = p16;
        bad_align.nBlockAlign = 99;
        assert!(parse_wave_format(&raw const bad_align).is_err());
    }
}
